#!/usr/bin/env bun
// Keep credentials, model routing, and shared OMP account state on the server.
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, unlink } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway/server";
import { coworkFetch } from "@oh-my-pi/pi-ai/providers/cowork-fetch";
import { tunnelZstdSupported } from "@oh-my-pi/pi-ai/providers/delta-tunnel-frame";
import { DeltaTunnelSessions } from "@oh-my-pi/pi-ai/providers/delta-tunnel-session";
import { tunnelFetch } from "@oh-my-pi/pi-ai/utils/tunnel-fetch";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { stencilCloudTunnelUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { isAnthropicOAuthToken } from "@oh-my-pi/pi-catalog/utils";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { indexModelsByRequestId, resolveGatewayModel } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-cli";
import { setTransports } from "@oh-my-pi/pi-utils/logger";
import { sanitizeOutboundRequest } from "./lib/thinking-sanitize.mjs";
import { buildToolIdMap, descriptorFor, normalizeOpenAIRequest, serializeRecipe } from "./contract.mjs";
import { ipcResponse } from "./ipc-response.mjs";
import { classifyThrownError, extractErrorText, openaiErrorResponse } from "./lib/errors.mjs";
import { projectAgyVariantModels, resolveAgyVariantRef } from "./lib/gemini-variants.mjs";
import { isDecodeResponse, pickForwardedRequestHeaders, pickSafeHeaders, PRIVATE_HEADERS } from "./lib/headers.mjs";
import { readBoundedJson } from "./lib/streams.mjs";
import { legacyResponse, legacyStream } from "./local/legacy-completions.mjs";
import { applyProviderRequestPolicy, normalizeCatalogModel } from "./provider-adapters.mjs";
import { plain, validateConfig } from "./remote-config.mjs";
import { installGlobalEgressFetch } from "./remote-egress.mjs";
import { createRemoteFeatures, getWireInfo } from "./remote-features.mjs";
import { createRemoteGeminiRemote } from "./remote-gemini-remote.mjs";
import { createRemoteGeminiWeb } from "./remote-gemini-web.mjs";
import { continueGoogle } from "./remote-google.mjs";
import { createRawHandoff } from "./remote-handoff.mjs";
import { createPassthrough } from "./remote-passthrough.mjs";
import { markGatewayRequestRejected } from "./router/attempt.mjs";
import { sanitizeDirectResponse } from "./router/direct-guard.mjs";
import { buildPublicSummary, encodePublicSummary } from "./router/status-page/public-summary.mjs";
import { createTrace, traceContext, traceHeaders, traceStream, traceUrl } from "./trace.mjs";
import activateAgyFix, { validateAgyGatewayToolTurn, withAgyGatewayToolPolicy } from "./agy-fix/src/main.mjs";

export { validateConfig };

const PATHS = new Set(["/v1/chat/completions", "/v1/completions"]);
const utf8 = new TextEncoder();

function remoteErrorResponse(error, fallbackMessage, fallbackStatus = 502) {
  const verdict = classifyThrownError(error, { status: fallbackStatus, message: fallbackMessage });
  process.stderr.write(`zproxy-omp remote error status=${verdict.status}: ${JSON.stringify(verdict.message)}\n`);
  return openaiErrorResponse(verdict.status, verdict.message, {
    type: verdict.type,
    detail: verdict.detail || undefined,
  });
}

async function readBody(request, limit) {
  if (!request.body) throw new Error("A JSON request body is required.");
  return readBoundedJson(request, limit, { errorMessage: "The request body exceeds its limit." });
}

// Only the private F# bridge can supply this identity. No caller UUID or account token is accepted here.
export function userScope(headers) {
  const id = headers.get(PRIVATE_HEADERS.USER_ID);
  if (!id || !/^[a-f0-9]{32,64}$/.test(id)) throw new Error("An authenticated user identity is required.");
  const encoded = headers.get(PRIVATE_HEADERS.USER_NICKNAME) ?? "";
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(encoded)) throw new Error("Invalid authenticated user nickname.");
  const nickname = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(encoded, "base64url"));
  plain(nickname, 256, "authenticated user nickname");
  return {
    name: id,
    nickname,
    trustedGateway: true,
    limitsModels: false,
    allows: () => true,
    credentialSessionId(provider, sessionId) {
      return createHash("sha256").update(JSON.stringify(["zproxy-omp-session-v1", id, provider, sessionId])).digest("hex");
    },
    retain: () => () => {},
  };
}

// Strip denied/private response headers while forcing chunked IPC output.
export function chunkedResponse(response) {
  const headers = pickSafeHeaders(
    response.headers,
    isDecodeResponse(response) ? { [PRIVATE_HEADERS.DECODE]: "1" } : undefined,
  );
  const filtered = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  return ipcResponse(filtered);
}

export async function createRemoteGateway(input, { fetch: testFetch, routingFactory, geminiWebWorker, geminiRemoteWorker, enableAgyDiskGc = false, registry: testRegistry, missRefreshCooldownMs = 30_000 } = {}) {
  const config = validateConfig(input);
  await activateAgyFix(undefined, enableAgyDiskGc ? { conversationMaxAgeMs: 24 * 3600_000 } : undefined);
  let storage;
  let timer;
  let gateway;
  let deltaSessions;
  let routing;
  let features;
  let geminiWeb;
  let geminiRemote;
  let closing;
  const active = new Set();
  try {
    await mkdir(dirname(config.authDatabase), { recursive: true, mode: 0o700 });
    storage = await AuthStorage.create(config.authDatabase, {
      accountPolicies: config.accountPolicies,
      defaultReservePct: config.defaultReservePct,
    });
    await chmod(config.authDatabase, 0o600);
    await storage.credentials.reload();
    const registry = testRegistry ?? new ModelRegistry(storage, config.modelsFile, { cacheDbPath: config.modelCache, fetch: testFetch });
    if (registry.getError()) throw new Error("The server models file is invalid.");
    features = await createRemoteFeatures({ config, storage, registry, fetch: testFetch });
    const disabled = new Set(config.disabledProviders);
    let index;
    let listedModels = [];
    const resolveModel = (id, options) => {
      const target = Object.hasOwn(config.aliases, id) ? config.aliases[id] : id;
      const agyVariant = resolveAgyVariantRef(target);
      if (agyVariant) {
        if (disabled.has(agyVariant.provider) || disabled.has(agyVariant.authProvider)) return undefined;
        return resolveGatewayModel(agyVariant.authRef, index, options);
      }
      return resolveGatewayModel(target, index, options);
    };
    geminiWeb = createRemoteGeminiWeb({
      config,
      storage,
      registry,
      resolveModel,
      observeTurn: (model) => routing?.observeTurn?.(model) ?? {},
      worker: geminiWebWorker,
    });
    geminiRemote = createRemoteGeminiRemote({
      config,
      storage,
      registry,
      resolveModel,
      observeTurn: (model) => routing?.observeTurn?.(model) ?? {},
      worker: geminiRemoteWorker,
    });
    let refreshing;
    let closed = false;
    let lastMissRefreshAt = 0;
    const refreshCooldownMs = Number.isFinite(missRefreshCooldownMs) ? Math.max(0, missRefreshCooldownMs) : 30_000;
    const refresh = (strategy = config.discovery) => refreshing ??= (async () => {
      if (closed) return;
      await storage.credentials.poll();
      if (closed) return;
      await features.refresh();
      await geminiWeb.refresh();
      await geminiRemote.refresh();
      await registry.refresh(strategy);
      if (closed) return;
      if (registry.getError()) throw new Error("The server models file is invalid.");
      const models = registry.getAll("chat")
        .filter((model) => !disabled.has(model.provider))
        .map(normalizeCatalogModel);
      index = indexModelsByRequestId(models, new Set(models.map((model) => model.provider)), config.providerOrder);
      listedModels = [...index.models, ...projectAgyVariantModels(index.models, disabled)];
    })().finally(() => { refreshing = undefined; });
    const maybeRefreshOnMiss = async (modelId) => {
      if (closed || config.discovery === "offline" || typeof modelId !== "string" || !modelId.trim()) return false;
      if (resolveModel(modelId)) return false;
      if (refreshing) {
        await refreshing.catch(() => {});
        return !closed && Boolean(resolveModel(modelId));
      }
      const now = Date.now();
      if (now - lastMissRefreshAt < refreshCooldownMs) return false;
      lastMissRefreshAt = now;
      await refresh("online").catch(() => {
        if (!closed) process.stderr.write("OMP on-demand catalog refresh failed; the prior catalog remains active.\n");
      });
      return !closed && Boolean(resolveModel(modelId));
    };
    await refresh();
    if (config.discovery !== "offline" && config.discovery !== "online") {
      void refresh("online").catch(() => {
        if (!closed) process.stderr.write("OMP startup catalog warm-up failed; the prior catalog remains active.\n");
      });
    }
    const chooseFetch = (model) => model.provider === "anthropic" && model.api === "anthropic-messages" ? coworkFetch : fetch;
    const handoff = createRawHandoff({
      descriptorFor,
      serializeRecipe,
      chooseFetch,
      isOAuth: (model, headers) =>
        model.api === "anthropic-messages" &&
        isAnthropicOAuthToken((headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "")),
      wrapRaw: continueGoogle,
      wireInfo: getWireInfo,
      observeTurn: (model) => routing?.observeTurn?.(model) ?? {},
      priceUsage: (model, usage) => { usage.cost = calculateCost(model, usage); },
      headerTimeoutMs: config.headerTimeoutMs,
      idleTimeoutMs: config.idleTimeoutMs,
    });
    deltaSessions = new DeltaTunnelSessions();
    gateway = createAuthGatewayRouter({
      storage,
      resolveModel,
      listModels: () => listedModels,
      excludeProviders: disabled,
      fetch: testFetch,
      rawResponseHandoff(turn) {
        // Validate ACP mode before the ordinary stream adapter starts HTTP 200.
        try {
          validateAgyGatewayToolTurn(turn.model, turn.parsed.context);
        } catch (error) {
          if (error?.status !== 400) throw error;
          markGatewayRequestRejected();
          turn.settle();
          return openaiErrorResponse(400, error.message, { type: "invalid_request_error" });
        }
        // Never proactively defuse markup on zproxy gateway turns (covers both raw handoff and custom transports).
        if (turn.parsed?.context) turn.parsed.context.markupDefused = true;
        // Forward all non-denied client request headers under provider-owned headers.
        const forwardedHeaders = pickForwardedRequestHeaders(turn.request?.headers, { stripAccept: true });
        if (Object.keys(forwardedHeaders).length > 0) {
          turn.options.headers = { ...forwardedHeaders, ...turn.options.headers };
        }
        applyProviderRequestPolicy(turn);
        let base = turn.options.fetch ?? chooseFetch(turn.model);
        if (
          config.stencilDeltaTunnel !== false &&
          tunnelZstdSupported() &&
          resolveCatalogPolicy(turn.model).supportsDeltaTunnel === true
        ) {
          const targetUrl = stencilCloudTunnelUrl(turn.model.baseUrl);
          if (targetUrl) {
            const sessionId =
              turn.options.headers?.["x-session-id"] ??
              turn.options.headers?.["X-Session-Id"] ??
              turn.request?.headers?.get?.("x-session-id") ??
              undefined;
            base = tunnelFetch(base, { url: targetUrl, ...(sessionId ? { sessionId } : {}) }, deltaSessions);
          }
        }
        const custom = features.usesCustomTransport(turn.model);
        turn.options.fetch = async (input, init) => {
          const trace = custom ? traceContext.getStore() : null;
          if (trace) {
            trace.write("upstream_request", {
              url: traceUrl(input),
              method: init?.method ?? "GET",
              headers: traceHeaders(init?.headers),
              body: init?.body,
            });
          }
          const response = await features.fetch(input, init, base);
          if (!trace) return response;
          trace.write("upstream_response_head", {
            status: response.status,
            statusText: response.statusText,
            headers: traceHeaders(response.headers),
          });
          return response.body
            ? new Response(traceStream(response.body, trace, "upstream_raw_chunk"), {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
              })
            : response;
        };
        if (custom) {
          const trace = traceContext.getStore();
          trace?.write("resolved_route", {
            model: turn.parsed.modelId,
            provider: turn.model.provider,
            api: turn.model.api,
            upstreamModel: turn.model.id,
            rawHandoffEligible: false,
          });
          return undefined;
        }
        return handoff(turn);
      },
    });
    const passthrough = createPassthrough({
      config,
      storage,
      registry,
      resolveModel,
      fetch: testFetch,
      observeTurn: (model) => routing?.observeTurn?.(model) ?? {},
      usesCustomTransport: (model) => features.usesCustomTransport(model),
    });
    const runInnerDispatch = async (req, p, s) =>
      (await geminiWeb.handle(req, s)) ??
      (await geminiRemote.handle(req, s)) ??
      (await passthrough(req, s)) ??
      gateway.route(req, p, s);
    const dispatch = (request, peer, scope) =>
      features.dispatch(
        request,
        peer,
        scope,
        async (req, p, s) => {
          if (config.discovery === "offline") return runInnerDispatch(req, p, s);
          const retryReq = req.clone();
          const response = await runInnerDispatch(req, p, s);
          if (response.status === 404 && !closed) {
            let missedModel;
            try { missedModel = (await retryReq.clone().json())?.model; } catch {}
            if (typeof missedModel === "string" && (await maybeRefreshOnMiss(missedModel))) {
              return runInnerDispatch(retryReq, p, s);
            }
          }
          return response;
        },
      );
    if (routingFactory) routing = await routingFactory({ config, storage, registry, dispatch, resolveModel });
    else if (config.shimsConfig) {
      const { createRemoteRouting } = await import("./remote-routing.mjs");
      routing = await createRemoteRouting({ config, storage, registry, dispatch, resolveModel });
    }
    timer = setInterval(() => {
      if (closed) return;
      refresh().catch(() => {
        if (!closed) process.stderr.write("OMP catalog refresh failed; the prior catalog remains active.\n");
      });
    }, config.refreshMs);
    timer.unref();
    return {
      registry,
      storage,
      /// Compact whitelisted aggregate summary served on `/status`.
      statusSummary(limit = 65536) {
        try {
          return encodePublicSummary(buildPublicSummary(routing?.router?.statusView?.() ?? null), limit);
        } catch {
          return encodePublicSummary(buildPublicSummary(null, { reason: "路由统计读取失败" }), limit);
        }
      },
      /// Full sanitized operational snapshot served on `/admin-status` over the 0600 socket
      /// and exposed by the F# management server on `/api/routing`.
      statusSnapshot() {
        try {
          const view = routing?.router?.statusView?.();
          if (!view) return JSON.stringify({ available: false, reason: "路由统计未启用" });
          return JSON.stringify({ ...view, available: true });
        } catch {
          return JSON.stringify({ available: false, reason: "路由统计读取失败" });
        }
      },
      async handle(request) {
        const url = new URL(request.url);
        if (request.method !== "POST" || url.search || !PATHS.has(url.pathname)) {
          return Response.json({ error: "Unknown completion route." }, { status: 404 });
        }
        let scope;
        let body;
        let original;
        let trace;
        try { scope = userScope(request.headers); }
        catch { return Response.json({ error: "Authenticated IPC identity required." }, { status: 401 }); }
        trace = createTrace("remote");
        try {
          original = await readBody(request, config.maxRequestBytes);
          trace?.write("incoming_request", {
            requestId: trace.requestId,
            path: url.pathname,
            headers: traceHeaders(request.headers),
            body: original,
          });
          scope.completionPath = url.pathname;
          scope.toolIds = buildToolIdMap(original);
          body = sanitizeOutboundRequest(normalizeOpenAIRequest(url.pathname, original));
        } catch (error) {
          trace?.write("summary", { error: error.message, traceFile: trace.path });
          trace?.close();
          return Response.json({ error: { message: error.message } }, { status: 400 });
        }
        const controller = new AbortController();
        active.add(controller);
        const onAbort = () => controller.abort(request.signal.reason);
        if (request.signal.aborted) onAbort();
        else request.signal.addEventListener("abort", onAbort, { once: true });
        const headers = new Headers(pickForwardedRequestHeaders(request.headers));
        headers.set("content-type", "application/json");
        headers.set("x-omp-install-id", scope.name);
        headers.set("x-omp-app", "zproxy");
        const normalized = new Request("http://zproxy-omp/v1/chat/completions", {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        let result;
        try {
          const requestedModel = typeof body.model === "string" && Object.hasOwn(config.aliases, body.model)
            ? config.aliases[body.model]
            : body.model;
          const agyVariant = resolveAgyVariantRef(requestedModel);
          result = await withAgyGatewayToolPolicy(
            body.tool_choice,
            () => (trace
              ? traceContext.run(trace, () => (routing?.dispatch ?? dispatch)(normalized, "private-unix", scope))
              : (routing?.dispatch ?? dispatch)(normalized, "private-unix", scope)),
            process.env,
            { formatOverride: agyVariant?.toolMode },
          );
          if (!routing) result = await sanitizeDirectResponse(result);
        } catch (error) {
          if (trace) {
            trace.upstreamError ??= { name: error.name, message: error.message, stack: error.stack };
            trace.write("upstream_error", { error: trace.upstreamError });
          }
          result = remoteErrorResponse(error, "OMP request failed.", 502);
        }
        const release = () => {
          const summary = {
            requestId: trace?.requestId,
            traceFile: trace?.path,
            durationMs: trace ? Date.now() - trace.startedAt : 0,
            droppedCount: trace?.droppedCount ?? 0,
            status: result.status,
            upstreamError: trace?.upstreamError ?? null,
          };
          trace?.write("summary", summary);
          if (trace) process.stderr.write(`zproxy-omp remote-trace ${JSON.stringify(summary)}\n`);
          trace?.close();
          active.delete(controller);
          request.signal.removeEventListener("abort", onAbort);
        };
        if (url.pathname === "/v1/completions" && result.ok && !isDecodeResponse(result)) {
          try {
            const converted = /text\/event-stream/i.test(result.headers.get("content-type") ?? "")
              ? legacyStream(result.body)
              : JSON.stringify(legacyResponse(await readBody(result, 134217728)));
            result = new Response(converted, { status: result.status, headers: result.headers });
          } catch (error) {
            release();
            return remoteErrorResponse(error, "The remote fallback could not encode this completion.", 502);
          }
        }
        if (!result.body) {
          release();
          return result;
        }
        const reader = traceStream(result.body, isDecodeResponse(result) ? null : trace, "remote_fallback_chunk").getReader();
        return new Response(new ReadableStream({
          async pull(target) {
            try {
              const item = await reader.read();
              if (item.done) { reader.releaseLock(); release(); target.close(); }
              else target.enqueue(item.value);
            } catch (error) {
              try { reader.releaseLock(); } catch {}
              release();
              target.error(error);
            }
          },
          async cancel(reason) {
            controller.abort(reason);
            try { await reader.cancel(reason); } finally { reader.releaseLock(); release(); }
          },
        }), { status: result.status, headers: result.headers });
      },
      close() {
        return closing ??= (async () => {
          closed = true;
          clearInterval(timer);
          for (const controller of active) controller.abort(new DOMException("The gateway stopped.", "AbortError"));
          active.clear();
          await refreshing?.catch(() => {});
          await routing?.close?.();
          await geminiWeb?.close?.();
          await geminiRemote?.close?.();
          deltaSessions.close();
          gateway.close();
          await features.close();
          storage.close();
        })();
      },
    };
  } catch (error) {
    closed = true;
    clearInterval(timer);
    await routing?.close?.();
    await geminiWeb?.close?.();
    await geminiRemote?.close?.();
    deltaSessions?.close();
    gateway?.close();
    await features?.close?.();
    storage?.close();
    throw error;
  }
}

async function main() {
  if (process.env.OMP_LOG_FILE !== "1") {
    setTransports({ console: false, file: false });
  }
  const args = process.argv.slice(2);
  let socket;
  let configArg;
  let egressSocket;
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (value === undefined) {
      throw new Error("Usage: bun remote.mjs --socket ABSOLUTE_PATH --config CONFIG_PATH [--egress-socket ABSOLUTE_PATH]");
    }
    if (flag === "--socket" && socket === undefined) socket = value;
    else if (flag === "--config" && configArg === undefined) configArg = value;
    else if (flag === "--egress-socket" && egressSocket === undefined) egressSocket = value;
    else {
      throw new Error("Usage: bun remote.mjs --socket ABSOLUTE_PATH --config CONFIG_PATH [--egress-socket ABSOLUTE_PATH]");
    }
  }
  if (!socket || !configArg || !isAbsolute(socket) || (egressSocket !== undefined && !isAbsolute(egressSocket))) {
    throw new Error("Usage: bun remote.mjs --socket ABSOLUTE_PATH --config CONFIG_PATH [--egress-socket ABSOLUTE_PATH]");
  }
  const egress = egressSocket ? installGlobalEgressFetch(egressSocket) : undefined;
  const configPath = resolve(configArg);
  const text = await readFile(configPath, "utf8");
  if (utf8.encode(text).length > 1048576) throw new Error("The OMP server configuration exceeds its limit.");
  const config = validateConfig(JSON.parse(text), dirname(configPath));
  const app = await createRemoteGateway(config, {
    fetch: egress?.egressFetch,
    enableAgyDiskGc: true,
  });
  let stopping = false;
  let server;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    server.stop(true);
    await app.close();
    try { await unlink(socket); } catch {}
    process.exit(0);
  };
  try {
    server = Bun.serve({
      unix: socket,
      idleTimeout: 0,
      maxRequestBodySize: config.maxRequestBytes,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/health" && request.method === "GET") {
          return chunkedResponse(Response.json({ ready: !stopping }));
        }
        if (url.pathname === "/status" && (request.method === "GET" || request.method === "POST")) {
          if (url.search || Number(request.headers.get("content-length") ?? "0") > 0) {
            return chunkedResponse(Response.json({ error: "Unknown status route." }, { status: 404 }));
          }
          return chunkedResponse(new Response(app.statusSummary(), {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          }));
        }
        // Full operational routing snapshot served over the 0600 private socket
        // to the F# bridge, which exposes it on `/api/routing`.
        if (url.pathname === "/admin-status" && (request.method === "GET" || request.method === "POST")) {
          if (url.search || Number(request.headers.get("content-length") ?? "0") > 0) {
            return chunkedResponse(Response.json({ error: "Unknown status route." }, { status: 404 }));
          }
          return chunkedResponse(new Response(app.statusSnapshot(), {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          }));
        }
        if (url.pathname === "/shutdown" && request.method === "POST") {
          setTimeout(() => { void stop(); }, 25);
          return chunkedResponse(Response.json({ stopping: true }));
        }
        return chunkedResponse(await app.handle(request));
      },
      error(err) { return chunkedResponse(remoteErrorResponse(err, "OMP request failed.", 502)); },
    });
    await chmod(socket, 0o600);
    const watchParentStdin = process.env.ZPROXY_PARENT_STDIN === "1";
    delete process.env.ZPROXY_PARENT_STDIN;
    process.on("SIGTERM", () => { void stop(); });
    process.on("SIGINT", () => { void stop(); });
    if (watchParentStdin) {
      process.stdin.resume();
      process.stdin.unref?.();
      const onParentEof = () => { void stop(); };
      process.stdin.once("end", onParentEof);
      process.stdin.once("close", onParentEof);
      process.stdin.once("error", onParentEof);
    }
    process.stdout.write("READY\n");
  } catch (error) {
    await app.close();
    throw error;
  }
}

if (import.meta.main) {
  main().catch((error) => {
    const detail = extractErrorText(error instanceof Error ? error.message : String(error ?? ""), 256);
    process.stderr.write(
      `The OMP server could not start. Check its private configuration and pinned bundle.${detail ? ` (${detail})` : ""}\n`,
    );
    process.exit(1);
  });
}
