#!/usr/bin/env bun
// The local worker has no account store, upstream URL, or network fetch path.
import { chmod, lstat, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { decodeUpstream, errorResponse, jsonResponse } from "./local-codec.mjs";
import { extractErrorText, MAX_ERROR_DETAIL_CHARS } from "./lib/errors.mjs";
import { createPrefixReader, readLengthPrefixedJson } from "./lib/decode-frame.mjs";
import { PRIVATE_HEADERS } from "./lib/headers.mjs";
import {
  IPC_TOKEN_ENV,
  IPC_TOKEN_HEADER,
  parseIpcEndpoint,
  verifyIpcToken,
} from "./lib/worker-process.mjs";
import { ipcResponse } from "./ipc-response.mjs";
import { createForgeWorker } from "./forge-worker.mjs";
import { request as httpRequest } from "node:http";
import { createTrace } from "./trace.mjs";

const MAX_ENVELOPE = 65536;
const MAX_REQUEST = 64 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export async function readDecodeRequest(request) {
  const input = createPrefixReader(request.body);
  try {
    const envelope = await readLengthPrefixedJson(input, MAX_ENVELOPE, {
      limitMessage: "Invalid decoder envelope size.",
    });
    if (envelope.version !== 1 || !Number.isInteger(envelope.requestBytes) || envelope.requestBytes <= 0 || envelope.requestBytes > MAX_REQUEST) {
      throw new Error("Invalid decoder request length or version.");
    }
    if (envelope.path !== "/v1/chat/completions" && envelope.path !== "/v1/completions") throw new Error("Invalid decoder route.");
    if (envelope.metadata?.decoder !== "omp-response" || envelope.metadata?.version !== 2 || typeof envelope.metadata.recipe !== "string") throw new Error("Invalid decoder metadata.");
    if (!Number.isInteger(envelope.status) || envelope.status < 200 || envelope.status >= 300) throw new Error("Invalid upstream status.");
    if (!Array.isArray(envelope.headers) || envelope.headers.length > 128 || envelope.headers.some(pair => !Array.isArray(pair) || pair.length !== 2 || pair.some(value => typeof value !== "string" || /[\r\n\0]/u.test(value)))) throw new Error("Invalid upstream headers.");
    const original = JSON.parse(utf8.decode(await input.take(envelope.requestBytes)));
    return { path: envelope.path, request: original, recipe: envelope.metadata.recipe, metadata: envelope.metadata,
      status: envelope.status, headers: envelope.headers, body: input.remainder(), signal: request.signal };
  } catch (error) {
    await input.cancel(error);
    throw error;
  }
}

export async function startLocal(socket, { reasoningOrder = false, ipcToken, onShutdown } = {}) {
  const endpoint = parseIpcEndpoint(socket, { allowZeroPort: true });
  if (endpoint.kind === "tcp") {
    if (typeof ipcToken !== "string" || ipcToken.length < 32) {
      throw new Error("Loopback TCP local worker requires a 256-bit IPC token.");
    }
  } else {
    try {
      const existing = await lstat(endpoint.path);
      if (!existing.isSocket()) throw new Error("The local socket path is not a socket.");
      await unlink(endpoint.path);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  let stopping = false;
  const forge = createForgeWorker();
  const stop = async failed => {
    if (stopping) return;
    stopping = true;
    server.stop(true);
    await forge.close();
    onShutdown?.(failed === true);
  };
  const handle = async request => {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/health") return jsonResponse({ ok: true, decoder: "omp-response", version: 2 });
    if (request.method === "POST" && path === "/shutdown") {
      setTimeout(() => { void stop(false); }, 10).unref();
      return jsonResponse({ ok: true });
    }
    if (request.method === "POST" && path === "/forge") {
      if (stopping) return errorResponse("The local codec is stopping.", 503);
      let trace;
      try {
        const bytes = await request.arrayBuffer();
        if (bytes.byteLength > 16 * 1024 * 1024) return errorResponse("Forge request exceeds limit.", 413);
        let body;
        try { body = JSON.parse(utf8.decode(bytes)); }
        catch { return errorResponse("Invalid Forge JSON.", 400); }
        if (!body || typeof body !== "object" || Array.isArray(body)) return errorResponse("Invalid Forge request body.", 400);
        const callback = request.headers.get(PRIVATE_HEADERS.FORGE_SOCKET);
        const correlation = request.headers.get(PRIVATE_HEADERS.FORGE_ID);
        if (!callback || !correlation) return errorResponse("Missing Forge callback.", 400);
        let callbackEndpoint;
        try { callbackEndpoint = parseIpcEndpoint(callback); }
        catch { return errorResponse("Invalid Forge callback endpoint.", 400); }
        trace = createTrace("local-forge");
        let failure;
        // Never log the callback capability, payload, transport error text, or provider credentials.
        const diagnostic = createHash("sha256").update(correlation).digest("hex").slice(0, 16);
        const infer = (attempt, { attempt: number, signal }) => new Promise((resolve, reject) => {
          let settled = false;
          const fail = (kind, status) => {
            if (settled) return;
            settled = true;
            if (!signal?.aborted) console.error(`zproxy-omp forge callback id=${diagnostic} attempt=${number} code=${kind}${status === undefined ? "" : ` status=${status}`}`);
            reject(new Error("Inference callback failed."));
          };
          const transportTarget = callbackEndpoint.kind === "tcp"
            ? { host: callbackEndpoint.host, port: callbackEndpoint.port }
            : { socketPath: callbackEndpoint.path };
          const outbound = httpRequest({ ...transportTarget, path: "/" + correlation, method: "POST", headers: { "content-type": "application/json" }, signal }, response => {
            const chunks = []; let length = 0;
            response.on("data", chunk => {
              length += chunk.length;
              if (length > 16 * 1024 * 1024) { fail("response_limit"); outbound.destroy(); }
              else chunks.push(chunk);
            });
            response.on("error", () => fail("response_transport"));
            response.on("end", () => {
              if (settled) return;
              const data = Buffer.concat(chunks);
              if (response.statusCode < 200 || response.statusCode >= 300) {
                failure = { status: response.statusCode, body: data, contentType: response.headers["content-type"] || "application/json" };
                fail(data.length ? "http_status" : "http_status_empty", response.statusCode);
                return;
              }
              try { const decoded = JSON.parse(data.toString("utf8")); settled = true; resolve(decoded); }
              catch { fail(data.length ? "invalid_json" : "empty_json", response.statusCode); }
            });
          });
          outbound.on("error", () => fail("request_transport"));
          outbound.end(JSON.stringify(attempt));
        });
        let result;
        try {
          result = await forge.runForge({ request: body, infer, signal: request.signal,
            options: { maxRetries: 3, maxToolErrors: 2, reasoningReplay: "full", injectRespondTool: true, reasoningOutput: "reasoning_content" } });
        } catch (error) {
          if (failure) return new Response(failure.body, { status: failure.status, headers: { "content-type": failure.contentType } });
          throw error;
        }
        trace?.write("summary", { ...result.meta, traceFile: trace.path });
        if (body.stream) return new Response(result.response.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
        return jsonResponse(result.response);
      } catch (error) {
        return errorResponse(error instanceof Error ? error.message : "Forge failed.", 502);
      } finally { trace?.close(); }
    }
    if (request.method !== "POST" || path !== "/decode") return errorResponse("Unknown local decoder route.", 404);
    if (stopping) return errorResponse("The local OMP parser is stopping.", 503);
    let decode;
    try {
      decode = await readDecodeRequest(request);
      return await decodeUpstream({ ...decode, reasoningOrder });
    } catch (error) {
      await decode?.body.cancel(error).catch(() => {});
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
      const raw = typeof error?.detail === "string" && error.detail ? error.detail
        : error instanceof Error && error.message ? error.message : "";
      const detail = raw ? extractErrorText(raw, MAX_ERROR_DETAIL_CHARS) : undefined;
      const message = detail || "The response could not be decoded.";
      return errorResponse(message, status, detail);
    }
  };
  const maxBody = MAX_REQUEST + MAX_ENVELOPE + 128 * 1024 * 1024 + 4;
  const fetchWithAuth = async request => {
    if (ipcToken !== undefined && !verifyIpcToken(ipcToken, request.headers.get(IPC_TOKEN_HEADER))) {
      return ipcResponse(errorResponse("Forbidden.", 403));
    }
    return ipcResponse(await handle(request));
  };
  const server = endpoint.kind === "tcp"
    ? Bun.serve({ hostname: endpoint.host, port: endpoint.port, idleTimeout: 0, maxRequestBodySize: maxBody, fetch: fetchWithAuth })
    : Bun.serve({ unix: endpoint.path, idleTimeout: 0, maxRequestBodySize: maxBody, fetch: fetchWithAuth });
  if (endpoint.kind === "unix" && process.platform !== "win32") {
    await chmod(endpoint.path, 0o600);
  }
  const boundEndpoint = endpoint.kind === "tcp"
    ? `tcp://${endpoint.host}:${server.port}`
    : endpoint.path;
  return { endpoint: boundEndpoint, stop() { void stop(false); }, close: () => stop(false) };
}

if (import.meta.main) {
  const mainIpcToken = process.env[IPC_TOKEN_ENV];
  delete process.env[IPC_TOKEN_ENV];
  const rawParentPid = process.env.ZPROXY_PARENT_PID;
  delete process.env.ZPROXY_PARENT_PID;
  const parentPid = rawParentPid && /^\d+$/.test(rawParentPid) ? Number(rawParentPid) : 0;
  const watchParentStdin = process.env.ZPROXY_PARENT_STDIN === "1";
  delete process.env.ZPROXY_PARENT_STDIN;
  const args = process.argv.slice(2);
  if (args.length < 2 || args[0] !== "--socket" || args.some((value, index) => index > 1 && value !== "--reasoning-order")) {
    throw new Error("Usage: bun local.mjs --socket PATH [--reasoning-order]");
  }
  // Fail closed if a future OMP adapter bypasses the explicit one-response hook.
  globalThis.fetch = async () => { throw new Error("Network fetch is disabled in the local OMP worker."); };
  const server = await startLocal(args[1], {
    reasoningOrder: args.includes("--reasoning-order"),
    ipcToken: mainIpcToken,
    onShutdown: failed => process.exit(failed ? 1 : 0),
  });
  process.stdout.write(args[1].startsWith("tcp://") ? `READY ${server.endpoint}\n` : "READY\n");
  for (const name of ["SIGTERM", "SIGINT"]) process.on(name, () => { void server.close(); });
  if (watchParentStdin) {
    process.stdin.resume();
    process.stdin.unref?.();
    const onParentEof = () => { void server.close(); };
    process.stdin.once("end", onParentEof);
    process.stdin.once("close", onParentEof);
    process.stdin.once("error", onParentEof);
  }
  if (parentPid > 1) {
    const watchdog = setInterval(() => {
      try { process.kill(parentPid, 0); }
      catch (err) {
        if (err && err.code === "ESRCH") {
          clearInterval(watchdog);
          void server.close();
        }
      }
    }, 1500);
    watchdog.unref();
  }
}
