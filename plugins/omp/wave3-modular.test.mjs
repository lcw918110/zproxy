// Adversarial contract tests for Wave 3 modularization:
// - remote-config.mjs (validation, UTF-8 byte limits, base-dir resolution, immutability)
// - provider-adapters.mjs (declarative provider policies, Mistral Vibe, Muse/Meta caps, retries)
// - features/cline-pin.mjs & features/gemini-web/{config,request}.mjs (prefix stability & invariants)
// - local/{ir-pipeline,legacy-completions,decode-trace}.mjs (IR guards, ordering, framing limits)
// - remote.mjs CLI startup failure redaction regression (real subprocess)

import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, posix, resolve } from "node:path";
import { CONFIG_KEYS, plain, validateConfig } from "./remote-config.mjs";
import { validateConfig as remoteValidateConfig } from "./remote.mjs";
import {
  MAX_INVALID_PROMPT_RETRIES,
  appendInvalidPromptSafetyNote,
  applyProviderRequestPolicy,
  isOpenAIPromptRetryModel,
  normalizeCatalogModel,
  normalizeTurnOptions,
  stripOverflowOutputCap,
} from "./provider-adapters.mjs";
import {
  appendInvalidPromptSafetyNote as handoffAppendSafetyNote,
  isOpenAIPromptRetryModel as handoffIsOpenAIPromptRetryModel,
} from "./remote-handoff.mjs";
import { INVALID_PROMPT_SAFETY_NOTE } from "./lib/errors.mjs";
import { createClinePin } from "./features/cline-pin.mjs";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_SESSION_TTL_MS,
  DEFAULT_WEB_CONCURRENCY,
  DEFAULT_WEB_TIMEOUT_MS,
  SOURCE_ID,
  accountPayload,
  normalizeGeminiWebConfig,
  toModelSpec,
} from "./features/gemini-web/config.mjs";
import {
  canonicalXmlAssistantReply,
  guardDialectStream,
  hashWorkerHistory,
  prepareGeminiWebRequest,
} from "./features/gemini-web/request.mjs";
import { prepareGeminiWebRequest as remotePrepareGeminiWebRequest } from "./remote-gemini-web.mjs";
import {
  guardIrEvents,
  orderedEvents,
  preserveStreamingUsagePresence,
  preserveUsagePresence,
  restoreIds,
} from "./local/ir-pipeline.mjs";
import { legacyResponse, legacyStream } from "./local/legacy-completions.mjs";
import { legacyResponse as codecLegacyResponse, legacyStream as codecLegacyStream } from "./local-codec.mjs";
import { tapSse, validJsonObject } from "./local/decode-trace.mjs";

const OMP_DIR = fileURLToPath(new URL(".", import.meta.url));
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const CLOSE_PARAM_TAG = "</" + "parameter>";

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

async function* fromArray(items) {
  for (const item of items) yield item;
}

async function collectAsync(iterable) {
  const out = [];
  for await (const item of iterable) out.push(item);
  return out;
}

function streamFromChunks(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

async function readStreamBytes(stream) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/* -------------------------------------------------------------------------- */
/* 1. remote-config.mjs                                                       */
/* -------------------------------------------------------------------------- */

describe("remote-config.mjs", () => {
  test("exports CONFIG_KEYS allowlist and remote.mjs re-exports validateConfig", () => {
    expect(CONFIG_KEYS).toBeInstanceOf(Set);
    for (const key of [
      "version",
      "authDatabase",
      "modelsFile",
      "modelCache",
      "aliases",
      "providerOrder",
      "disabledProviders",
      "discovery",
      "refreshMs",
      "headerTimeoutMs",
      "idleTimeoutMs",
      "maxRequestBytes",
      "accountPolicies",
      "defaultReservePct",
      "shimsConfig",
      "passthroughProviders",
      "textDialectProviders",
      "geminiWeb",
    ]) {
      expect(CONFIG_KEYS.has(key)).toBe(true);
    }
    expect(CONFIG_KEYS.has("antigravity2api")).toBe(false);
    expect(remoteValidateConfig).toBe(validateConfig);
  });

  test("plain enforces non-empty, control-char rejection, and exact UTF-8 byte limits", () => {
    // 2 CJK chars = 6 UTF-8 bytes (JS .length is 2), catches naive .length checks.
    expect(plain("汉字", 6, "alias")).toBe("汉字");
    expect(plain("界界a", 7, "alias")).toBe("界界a");
    expect(plain("🚀", 4, "alias")).toBe("🚀");
    expect(plain("ok", 2, "alias")).toBe("ok");

    const invalidCases = [
      ["empty string", "", 16],
      ["null value", null, 16],
      ["number value", 42, 16],
      ["CR control char", "bad\rname", 32],
      ["LF control char", "bad\nname", 32],
      ["NUL control char", "bad\0name", 32],
      ["TAB control char", "bad\tname", 32],
      ["US 0x1f control char", "bad\x1fname", 32],
      ["DEL 0x7f control char", "bad\x7fname", 32],
      ["ASCII off-by-one", "abc", 2],
      ["UTF-8 multibyte off-by-one (6B > 5B)", "汉字", 5],
      ["UTF-8 mixed off-by-one (7B > 6B)", "界界a", 6],
      ["UTF-8 4-byte emoji off-by-one (4B > 3B)", "🚀", 3],
    ];
    for (const [, value, max] of invalidCases) {
      expect(() => plain(value, max, "target")).toThrow("Invalid target.");
    }
  });

  test("validateConfig resolves relative paths, defaults modelsFile/modelCache, and preserves geminiWeb shapes", () => {
    const base = "/srv/zproxy/env";
    const minimal = deepFreeze({ version: 1, authDatabase: "state/agent.db" });
    const resolved = validateConfig(minimal, base);

    expect(resolved.authDatabase).toBe(posix.resolve(base, "state/agent.db"));
    expect(resolved.modelsFile).toBe(posix.resolve(base, "state/models.yml"));
    expect(resolved.modelCache).toBe(posix.resolve(base, "state/models.db"));

    const nativeBase = join(tmpdir(), "zproxy-env");
    const nativeResolved = validateConfig(minimal, nativeBase);
    expect(nativeResolved.authDatabase).toBe(resolve(nativeBase, "state/agent.db"));
    expect(nativeResolved.modelsFile).toBe(resolve(nativeBase, "state/models.yml"));
    expect(nativeResolved.modelCache).toBe(resolve(nativeBase, "state/models.db"));
    expect(resolved.discovery).toBe("online-if-uncached");
    expect(resolved.aliases).toEqual({});
    expect(resolved.passthroughProviders).toEqual([]);
    expect(resolved.textDialectProviders).toEqual([]);
    expect(resolved.geminiWeb).toBeUndefined();

    // Exact boundary values and geminiWeb shape variants: false | true | object
    const gwFalse = validateConfig(deepFreeze({ version: 1, authDatabase: "a.db", geminiWeb: false }), base);
    expect(gwFalse.geminiWeb).toBe(false);

    const gwTrue = validateConfig(deepFreeze({ version: 1, authDatabase: "a.db", geminiWeb: true }), base);
    expect(gwTrue.geminiWeb).toBe(true);

    const gwObj = validateConfig(
      deepFreeze({
        version: 1,
        authDatabase: "a.db",
        shimsConfig: "cfg/shims.json",
        maxRequestBytes: 1024,
        defaultReservePct: 0,
        aliases: { ["汉".repeat(42)]: "openai/gpt-4o" }, // 126 UTF-8 bytes
        geminiWeb: {
          enabled: true,
          proxy: "",
          binary: "bin/gw-worker",
          continueSession: false,
          sessionTtlMs: 60_000,
          saveHistory: true,
          concurrency: 0,
          headerTimeoutMs: 1000,
          idleTimeoutMs: 1_800_000,
        },
      }),
      base,
    );
    expect(gwObj.shimsConfig).toBe(posix.resolve(base, "cfg/shims.json"));
    expect(gwObj.maxRequestBytes).toBe(1024);
    expect(gwObj.defaultReservePct).toBe(0);
    expect(gwObj.geminiWeb.binary).toBe(posix.resolve(base, "bin/gw-worker"));
    expect(gwObj.geminiWeb.concurrency).toBe(0);
    expect(gwObj.geminiWeb.saveHistory).toBe(true);
    expect(gwObj.geminiWeb.continueSession).toBe(false);
  });

  test("validateConfig rejects invalid versions, unknown keys, out-of-range limits, and malformed geminiWeb", () => {
    const validBase = { version: 1, authDatabase: "/var/lib/zproxy/agent.db" };
    const invalidTable = [
      ["null root", null, /version/i],
      ["array root", [], /version/i],
      ["version 2", { ...validBase, version: 2 }, /version/i],
      ["missing authDatabase", { version: 1 }, /authDatabase/i],
      ["unknown top-level key", { ...validBase, extraField: 1 }, /Unknown OMP configuration field: extraField/],
      ["retired antigravity2api key", { ...validBase, antigravity2api: false }, /Unknown OMP configuration field: antigravity2api/],
      ["unknown geminiWeb key", { ...validBase, geminiWeb: { enabled: true, bogus: 1 } }, /Unknown geminiWeb configuration field: bogus/],
      ["invalid discovery mode", { ...validBase, discovery: "cached-only" }, /Invalid discovery mode/],
      ["maxRequestBytes below min (1023)", { ...validBase, maxRequestBytes: 1023 }, /Invalid maxRequestBytes/],
      ["maxRequestBytes above max", { ...validBase, maxRequestBytes: 67108865 }, /Invalid maxRequestBytes/],
      ["non-integer maxRequestBytes", { ...validBase, maxRequestBytes: 2048.5 }, /Invalid maxRequestBytes/],
      ["refreshMs below min", { ...validBase, refreshMs: 999 }, /Invalid refreshMs/],
      ["headerTimeoutMs below min", { ...validBase, headerTimeoutMs: 99 }, /Invalid headerTimeoutMs/],
      ["alias exceeding 128 UTF-8 bytes", { ...validBase, aliases: { ["汉".repeat(43)]: "openai/gpt-4o" } }, /Invalid model alias/],
      ["negative geminiWeb.concurrency", { ...validBase, geminiWeb: { concurrency: -1 } }, /Invalid geminiWeb\.concurrency/],
      ["non-integer geminiWeb.concurrency", { ...validBase, geminiWeb: { concurrency: 1.5 } }, /Invalid geminiWeb\.concurrency/],
      ["geminiWeb.sessionTtlMs below 60000", { ...validBase, geminiWeb: { sessionTtlMs: 59999 } }, /Invalid geminiWeb\.sessionTtlMs/],
      ["geminiWeb.headerTimeoutMs below 1000", { ...validBase, geminiWeb: { headerTimeoutMs: 999 } }, /Invalid geminiWeb\.headerTimeoutMs/],
      ["geminiWeb.proxy control char", { ...validBase, geminiWeb: { proxy: "http://127.0.0.1\n:8080" } }, /Invalid geminiWeb\.proxy/],
      ["geminiWeb as array", { ...validBase, geminiWeb: [] }, /Invalid geminiWeb/],
      ["control char in passthroughProviders", { ...validBase, passthroughProviders: ["bad\nprovider"] }, /Invalid passthroughProviders/],
      ["defaultReservePct > 100", { ...validBase, defaultReservePct: 100.1 }, /Invalid defaultReservePct/],
      ["defaultReservePct NaN", { ...validBase, defaultReservePct: Number.NaN }, /Invalid defaultReservePct/],
    ];
    for (const [, raw, pattern] of invalidTable) {
      expect(() => validateConfig(raw, "/tmp")).toThrow(pattern);
      expect(() => remoteValidateConfig(raw, "/tmp")).toThrow(pattern);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 2. provider-adapters.mjs                                                   */
/* -------------------------------------------------------------------------- */

describe("provider-adapters.mjs", () => {
  test("MAX_INVALID_PROMPT_RETRIES, re-exports, and isOpenAIPromptRetryModel cover exact API allowlist", () => {
    expect(MAX_INVALID_PROMPT_RETRIES).toBe(2);
    expect(handoffIsOpenAIPromptRetryModel).toBe(isOpenAIPromptRetryModel);
    expect(handoffAppendSafetyNote).toBe(appendInvalidPromptSafetyNote);

    for (const api of [
      "openai-codex-responses",
      "openai-responses",
      "azure-openai-responses",
      "openai-completions",
    ]) {
      expect(isOpenAIPromptRetryModel({ api })).toBe(true);
    }
    for (const model of [
      { api: "anthropic-messages" },
      { api: "google-generative-ai" },
      { api: "google-gemini-cli" },
      {},
      null,
      undefined,
    ]) {
      expect(isOpenAIPromptRetryModel(model)).toBe(false);
    }
  });

  test("normalizeCatalogModel rewrites muse-code default/underscore prefix without mutating input or other providers", () => {
    const museNoCompat = deepFreeze({ provider: "muse-code", id: "m1" });
    const normalized1 = normalizeCatalogModel(museNoCompat);
    expect(normalized1).not.toBe(museNoCompat);
    expect(normalized1.compat.toolNamePrefix).toBe("mcp__omp__");

    const museUnderscore = deepFreeze({ provider: "muse-code", id: "m2", compat: { toolNamePrefix: "_", keep: true } });
    const normalized2 = normalizeCatalogModel(museUnderscore);
    expect(normalized2.compat).toEqual({ toolNamePrefix: "mcp__omp__", keep: true });

    const museCustom = deepFreeze({ provider: "muse-code", id: "m3", compat: { toolNamePrefix: "custom__" } });
    expect(normalizeCatalogModel(museCustom)).toBe(museCustom);

    const other = deepFreeze({ provider: "openai", id: "gpt-4o", compat: { toolNamePrefix: "_" } });
    expect(normalizeCatalogModel(other)).toBe(other);
    expect(normalizeCatalogModel(null)).toBeNull();
  });

  test("applyProviderRequestPolicy shapes only official Mistral endpoints and chains existing hooks/headers", async () => {
    // Official endpoint with trailing slashes + pre-existing async onPayload + no headers object yet
    const chainedEvents = [];
    const options1 = {
      onPayload: async (payload) => {
        chainedEvents.push("prev");
        return { ...payload, tagged: true };
      },
    };
    applyProviderRequestPolicy({
      model: { provider: "mistral", api: "openai-completions", baseUrl: "https://api.mistral.ai/v1///" },
      options: options1,
      parsed: { options: {} },
    });
    const out1 = await options1.onPayload({
      stream_options: { include_usage: true },
      tools: [{ type: "function", function: { name: "read" } }],
    });
    expect(chainedEvents).toEqual(["prev"]);
    expect(out1.tagged).toBe(true);
    expect("stream_options" in out1).toBe(false);
    expect(out1.metadata).toEqual({ call_source: "vibe_code", call_type: "main_call" });
    expect(out1.parallel_tool_calls).toBe(true);
    expect(options1.headers["user-agent"]).toBe("mistral-client-python/Mistral-Vibe/3.1.3");

    // Previous onPayload returning undefined falls back to original payload cleanly
    const optionsVoidPrev = { onPayload: async () => undefined };
    applyProviderRequestPolicy({
      model: { provider: "mistral", api: "openai-completions", baseUrl: "https://api.mistral.ai/v1" },
      options: optionsVoidPrev,
      parsed: { options: {} },
    });
    const outVoid = await optionsVoidPrev.onPayload({ stream_options: { include_usage: true }, model: "devstral" });
    expect(outVoid.model).toBe("devstral");
    expect("stream_options" in outVoid).toBe(false);

    // Preserves caller metadata, explicit parallel_tool_calls: false, and existing User-Agent (case-insensitive)
    const callerMeta = { call_source: "custom_caller" };
    const options2 = { headers: { "User-Agent": "custom-ua/1.0" } };
    applyProviderRequestPolicy({
      model: { provider: "mistral", api: "openai-completions", baseUrl: "https://api.mistral.ai/v1" },
      options: options2,
      parsed: { options: { metadata: callerMeta } },
    });
    const out2 = await options2.onPayload({
      stream_options: { include_usage: true },
      tools: [{ type: "function", function: { name: "read" } }],
      parallel_tool_calls: false,
    });
    expect(out2.metadata).toEqual(callerMeta);
    expect(out2.parallel_tool_calls).toBe(false);
    expect(options2.headers["user-agent"]).toBe("custom-ua/1.0");

    // Respects model-level User-Agent and omits parallel_tool_calls when no tools exist
    const options3 = { headers: {} };
    applyProviderRequestPolicy({
      model: {
        provider: "mistral",
        api: "openai-completions",
        baseUrl: "https://api.mistral.ai/v1/",
        headers: { "User-Agent": "model-ua/2.0" },
      },
      options: options3,
      parsed: { options: {} },
    });
    const out3 = await options3.onPayload({ stream_options: { include_usage: true } });
    expect("parallel_tool_calls" in out3).toBe(false);
    expect("user-agent" in options3.headers).toBe(false);

    // Non-matching endpoints/APIs/providers must remain completely untouched
    const nonMatching = [
      { provider: "mistral", api: "openai-completions", baseUrl: "https://mirror.example.com/v1" },
      { provider: "mistral", api: "openai-completions", baseUrl: "https://api.mistral.ai/v1/extra" },
      { provider: "mistral", api: "openai-responses", baseUrl: "https://api.mistral.ai/v1" },
      { provider: "openai", api: "openai-completions", baseUrl: "https://api.mistral.ai/v1" },
    ];
    for (const model of nonMatching) {
      const opts = { headers: {} };
      applyProviderRequestPolicy({ model, options: opts, parsed: { options: {} } });
      expect(opts.onPayload).toBeUndefined();
      expect(opts.headers).toEqual({});
    }
  });

  test("normalizeTurnOptions clamps/deletes maxTokens strictly for muse-code and meta", () => {
    const cases = [
      // [provider, inputMaxTokens, expectedPresent, expectedValue]
      ["muse-code", 0, true, 16],
      ["muse-code", 8, true, 16],
      ["muse-code", 15, true, 16],
      ["muse-code", 16, true, 16],
      ["muse-code", 512, true, 512],
      ["muse-code", 1023, true, 1023],
      ["muse-code", 1024, false, undefined],
      ["muse-code", 4096, false, undefined],
      ["meta", 8, true, 16],
      ["meta", 512, true, 512],
      ["meta", 1024, false, undefined],
      ["openai", 8, true, 8],
      ["openai", 2048, true, 2048],
      ["anthropic", 4, true, 4],
      ["anthropic", 8192, true, 8192],
    ];
    for (const [provider, maxTokens, expectedPresent, expectedValue] of cases) {
      const turn = { model: { provider }, options: { maxTokens } };
      normalizeTurnOptions(turn);
      expect("maxTokens" in turn.options).toBe(expectedPresent);
      expect(turn.options.maxTokens).toBe(expectedValue);
    }
    const untouched = { model: { provider: "muse-code" }, options: {} };
    normalizeTurnOptions(untouched);
    expect(untouched.options).toEqual({});
  });

  test("stripOverflowOutputCap strips output token caps only when overflow and cap error both match", () => {
    const body = JSON.stringify({
      model: "gpt-5",
      messages: [{ role: "user", content: "hi" }],
      max_output_tokens: 4096,
      max_completion_tokens: 2048,
      max_tokens: 1024,
    });
    const stripped = stripOverflowOutputCap(
      body,
      "context_length_exceeded: input plus max_output_tokens exceeds the model's context window",
    );
    expect(stripped).toBeDefined();
    expect(JSON.parse(stripped)).toEqual({
      model: "gpt-5",
      messages: [{ role: "user", content: "hi" }],
    });

    // Must return undefined for incomplete signal combinations or bodies without caps
    expect(stripOverflowOutputCap(body, "context_length_exceeded: prompt too long")).toBeUndefined();
    expect(stripOverflowOutputCap(body, "max_output_tokens must be positive")).toBeUndefined();
    expect(
      stripOverflowOutputCap(
        JSON.stringify({ model: "gpt-5", messages: [] }),
        "exceeds the model's context window with max_tokens",
      ),
    ).toBeUndefined();
    expect(stripOverflowOutputCap("{not-json", "context_length_exceeded max_tokens")).toBeUndefined();
    expect(stripOverflowOutputCap(null, "context_length_exceeded max_tokens")).toBeUndefined();
  });

  test("appendInvalidPromptSafetyNote handles plain/gzip/zstd/sliced-view across input/messages and is idempotent", async () => {
    const decodeBody = async (body, encoding) => {
      if (!encoding || encoding === "identity") return typeof body === "string" ? body : decoder.decode(body);
      if (encoding === "gzip") return decoder.decode(Bun.gunzipSync(body));
      if (encoding === "zstd") return decoder.decode(await Bun.zstdDecompress(body));
      throw new Error(`unexpected encoding ${encoding}`);
    };
    const encodeBody = async (jsonText, encoding) => {
      if (!encoding || encoding === "identity") return jsonText;
      if (encoding === "gzip") return Bun.gzipSync(encoder.encode(jsonText));
      if (encoding === "zstd") return await Bun.zstdCompress(jsonText, { level: 3 });
      throw new Error(`unexpected encoding ${encoding}`);
    };

    const matrix = [
      ["plain messages", "identity", { model: "gpt-4o", messages: [{ role: "user", content: "hello" }] }],
      ["gzip input array", "gzip", { model: "gpt-5", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }],
      ["zstd input string", "zstd", { model: "gpt-5", input: "raw string prompt" }],
    ];

    for (const [, encoding, payload] of matrix) {
      const initialHeaders = new Headers({ "content-type": "application/json", "content-length": "999" });
      if (encoding !== "identity") initialHeaders.set("content-encoding", encoding);
      const rawBody = await encodeBody(JSON.stringify(payload), encoding);

      const first = await appendInvalidPromptSafetyNote({ body: rawBody, headers: initialHeaders }, initialHeaders);
      expect(first).toBeDefined();
      expect(first.headers.has("content-length")).toBe(false);
      const firstDecoded = JSON.parse(await decodeBody(first.body, encoding));
      expect(firstDecoded).toEqual(JSON.parse(first.traceBody));

      if (Array.isArray(firstDecoded.messages)) {
        expect(firstDecoded.messages).toHaveLength(2);
        expect(firstDecoded.messages.at(-1)).toEqual({ role: "user", content: INVALID_PROMPT_SAFETY_NOTE });
      } else {
        expect(firstDecoded.input).toHaveLength(2);
        expect(firstDecoded.input.at(-1).content[0].text).toBe(INVALID_PROMPT_SAFETY_NOTE);
      }

      // Idempotency: a second call must not duplicate the safety note.
      const second = await appendInvalidPromptSafetyNote({ body: first.body, headers: first.headers }, first.headers);
      expect(second).toBeDefined();
      const secondDecoded = JSON.parse(await decodeBody(second.body, encoding));
      expect(secondDecoded).toEqual(firstDecoded);
    }

    // Uint8Array view with non-zero byteOffset must be sliced accurately (catches raw .buffer bugs)
    const inner = encoder.encode(JSON.stringify({ messages: [{ role: "user", content: "sliced" }] }));
    const padded = new Uint8Array(inner.byteLength + 10);
    padded.fill(0x58); // 'X'
    padded.set(inner, 4);
    const view = padded.subarray(4, 4 + inner.byteLength);
    const slicedResult = await appendInvalidPromptSafetyNote({ body: view }, new Headers());
    expect(slicedResult).toBeDefined();
    expect(JSON.parse(slicedResult.traceBody).messages).toHaveLength(2);

    // Input string equal to safety note converts without duplicating
    const alreadySafe = await appendInvalidPromptSafetyNote(
      { body: JSON.stringify({ input: INVALID_PROMPT_SAFETY_NOTE }) },
      new Headers(),
    );
    expect(JSON.parse(alreadySafe.traceBody).input).toHaveLength(1);

    // Unsupported encoding and payloads lacking input/messages return undefined
    expect(
      await appendInvalidPromptSafetyNote(
        { body: JSON.stringify({ messages: [] }) },
        new Headers({ "content-encoding": "br" }),
      ),
    ).toBeUndefined();
    expect(await appendInvalidPromptSafetyNote({ body: JSON.stringify({ model: "x" }) }, new Headers())).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* 3. features/cline-pin.mjs & features/gemini-web/{config,request}.mjs       */
/* -------------------------------------------------------------------------- */

describe("features/cline-pin.mjs & features/gemini-web/*", () => {
  test("createClinePin matches exact host+path and preserves caller provider.only", () => {
    const pin = createClinePin({
      enabled: true,
      baseURL: "https://api.cline.bot/v1",
      upstream: "openrouter",
      modelChannels: { "claude-sonnet": ["anthropic", "bedrock"] },
      models: "",
    });

    expect(pin.isTarget("https://api.cline.bot/v1/chat/completions")).toBe(true);
    for (const badUrl of [
      "http://api.cline.bot/v1/chat/completions",
      "https://evil-api.cline.bot/v1/chat/completions",
      "https://api.cline.bot.evil.com/v1/chat/completions",
      "https://api.cline.bot/v1/responses",
      "https://api.cline.bot/v2/chat/completions",
    ]) {
      expect(pin.isTarget(badUrl)).toBe(false);
    }

    // Rewrites both direct & gateway pins using stripped model key
    const rewritten = JSON.parse(
      pin.rewrite(JSON.stringify({ model: "cline-pass/claude-sonnet", messages: [] })),
    );
    expect(rewritten.provider.only).toEqual(["anthropic", "bedrock"]);
    expect(rewritten.providerOptions.gateway.only).toEqual(["anthropic", "bedrock"]);

    // Falls back to default upstream for unmapped model
    const fallback = JSON.parse(pin.rewrite(JSON.stringify({ model: "other-model", messages: [] })));
    expect(fallback.provider.only).toEqual(["openrouter"]);
    expect(fallback.providerOptions.gateway.only).toEqual(["openrouter"]);

    // Preserves caller-supplied provider.only and gateway.only without overwriting
    const callerPinned = JSON.parse(
      pin.rewrite(JSON.stringify({ model: "claude-sonnet", provider: { only: ["caller-own"] }, messages: [] })),
    );
    expect(callerPinned.provider.only).toEqual(["caller-own"]);
    expect(callerPinned.providerOptions).toBeUndefined();

    const gatewayPinned = JSON.parse(
      pin.rewrite(
        JSON.stringify({ model: "claude-sonnet", providerOptions: { gateway: { only: ["gw-own"] } }, messages: [] }),
      ),
    );
    expect(gatewayPinned.providerOptions.gateway.only).toEqual(["gw-own"]);
    expect(gatewayPinned.provider).toBeUndefined();

    // Local HTTP baseURL works when explicitly configured with http:// + modelFilter enforcement
    const localPin = createClinePin({
      enabled: true,
      baseURL: "http://127.0.0.1:19001/v1/",
      upstream: "fixture",
      modelChannels: {},
      models: "allowed-model",
    });
    expect(localPin.isTarget("http://127.0.0.1:19001/v1/chat/completions")).toBe(true);
    const unfiltered = JSON.stringify({ model: "other-model" });
    expect(localPin.rewrite(unfiltered)).toBe(unfiltered);
    expect(JSON.parse(localPin.rewrite(JSON.stringify({ model: "allowed-model" }))).provider.only).toEqual(["fixture"]);
    expect(localPin.rewrite("{not-json")).toBe("{not-json");

    // Disabled policy and malformed baseURL never match targets
    const disabledPin = createClinePin({
      enabled: false,
      baseURL: "https://api.cline.bot/v1",
      upstream: "openrouter",
      modelChannels: {},
      models: "",
    });
    expect(disabledPin.isTarget("https://api.cline.bot/v1/chat/completions")).toBe(false);
    const malformedPin = createClinePin({ enabled: true, baseURL: "not-a-url", upstream: "openrouter" });
    expect(malformedPin.isTarget("https://api.cline.bot/v1/chat/completions")).toBe(false);
  });

  test("gemini-web/config.mjs normalizes modes, builds accountPayload, and shapes toModelSpec", () => {
    expect(SOURCE_ID).toBe("zproxy-gemini-web");
    expect(DEFAULT_WEB_TIMEOUT_MS).toBe(600_000);
    expect(DEFAULT_WEB_CONCURRENCY).toBe(0);
    expect(DEFAULT_CONTEXT_WINDOW).toBe(32768);
    expect(DEFAULT_MAX_OUTPUT_TOKENS).toBe(65536);
    expect(DEFAULT_SESSION_TTL_MS).toBe(30 * 60_000);

    const autoCfg = normalizeGeminiWebConfig(undefined);
    expect(autoCfg.mode).toBe("auto");
    expect(autoCfg.concurrency).toBe(0);
    expect(autoCfg.continueSession).toBe(true);
    expect(autoCfg.saveHistory).toBe(false);

    expect(normalizeGeminiWebConfig(false).mode).toBe("off");
    expect(normalizeGeminiWebConfig(true).mode).toBe("on");
    expect(normalizeGeminiWebConfig({ enabled: false }).mode).toBe("off");

    const customCfg = normalizeGeminiWebConfig({
      enabled: true,
      proxy: "http://127.0.0.1:7890",
      continueSession: false,
      sessionTtlMs: 180_000,
      saveHistory: true,
      concurrency: 0,
      headerTimeoutMs: 45_000,
      idleTimeoutMs: 30_000,
    });
    expect(customCfg).toMatchObject({
      mode: "on",
      proxy: "http://127.0.0.1:7890",
      continueSession: false,
      sessionTtlMs: 180_000,
      saveHistory: true,
      concurrency: 0,
      headerTimeoutMs: 45_000,
      idleTimeoutMs: 30_000,
    });

    // Out-of-bounds values fall back to safe defaults
    const clampedCfg = normalizeGeminiWebConfig({ enabled: true, sessionTtlMs: 5000, concurrency: -5 });
    expect(clampedCfg.sessionTtlMs).toBe(DEFAULT_SESSION_TTL_MS);
    expect(clampedCfg.concurrency).toBe(DEFAULT_WEB_CONCURRENCY);

    // accountPayload omits saveHistory when false, includes when true
    const payloadOff = accountPayload(autoCfg, "acct-1", { cookies: ["a=1"], authUser: 0 });
    expect(payloadOff).toEqual({ handle: "acct-1", cookies: ["a=1"], authUser: 0, proxy: "", concurrency: 0 });
    expect("saveHistory" in payloadOff).toBe(false);

    const payloadOn = accountPayload(customCfg, "acct-2", { cookies: ["b=2"] });
    expect(payloadOn.saveHistory).toBe(true);
    expect(payloadOn.proxy).toBe("http://127.0.0.1:7890");

    // toModelSpec: thinkingLevels + accountAccess combinations
    const withThinking = toModelSpec(
      { id: "gemini-pro", displayName: "Gemini Pro", contextWindow: 128000, thinkingLevels: ["low", "medium", "high"] },
      { "user-a": { available: true } },
    );
    expect(withThinking.reasoning).toBe(true);
    expect(withThinking.thinking).toEqual({ efforts: ["low", "medium", "high"], defaultEffort: "low" });
    expect(withThinking.contextWindow).toBe(128000);
    expect(withThinking.accountAccess).toEqual({ "user-a": { available: true } });

    const firstEffortFallback = toModelSpec({ id: "gemini-fast", thinkingLevels: ["minimal", "high"] }, {});
    expect(firstEffortFallback.thinking).toEqual({ efforts: ["minimal", "high"], defaultEffort: "minimal" });
    expect("accountAccess" in firstEffortFallback).toBe(false);

    const plainModel = toModelSpec({ id: "gemini-basic", contextWindow: 0 });
    expect(plainModel.reasoning).toBe(false);
    expect("thinking" in plainModel).toBe(false);
    expect(plainModel.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
    expect("accountAccess" in plainModel).toBe(false);
  });

  test("prepareGeminiWebRequest keeps messages and resumeKey invariant across tool_choice changes", async () => {
    expect(remotePrepareGeminiWebRequest).toBe(prepareGeminiWebRequest);

    const model = { id: "gemini-pro", provider: "gemini-web", input: ["text", "image"] };
    const tools = [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      },
      {
        type: "function",
        function: {
          name: "write_file",
          description: "Write a file",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      },
    ];
    const messages = [
      { role: "system", content: "You are concise." },
      { role: "user", content: "Read alpha.txt" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"alpha.txt"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "alpha contents" },
      { role: "assistant", content: "Done reading." },
      { role: "user", content: "Now inspect beta.txt" },
    ];

    const autoReq = prepareGeminiWebRequest({ model: "gemini-web/gemini-pro", messages, tools, tool_choice: "auto" }, model);
    const requiredReq = prepareGeminiWebRequest(
      { model: "gemini-web/gemini-pro", messages, tools, tool_choice: "required" },
      model,
    );
    const namedReq = prepareGeminiWebRequest(
      {
        model: "gemini-web/gemini-pro",
        messages,
        tools,
        tool_choice: { type: "function", function: { name: "read_file" } },
      },
      model,
    );

    // Core cache/continuation invariant: changing tool_choice must NOT mutate messages or resumeKey!
    expect(autoReq.useXmlDecode).toBe(true);
    expect(requiredReq.useXmlDecode).toBe(true);
    expect(namedReq.useXmlDecode).toBe(true);
    expect(requiredReq.messages).toEqual(autoReq.messages);
    expect(namedReq.messages).toEqual(autoReq.messages);
    expect(requiredReq.resumeKey).toBe(autoReq.resumeKey);
    expect(namedReq.resumeKey).toBe(autoReq.resumeKey);
    expect(requiredReq.resumeCandidates).toEqual(autoReq.resumeCandidates);
    expect(namedReq.resumeCandidates).toEqual(autoReq.resumeCandidates);
    expect(autoReq.resumeKey).not.toBe("");
    expect(autoReq.resumeCandidates.length).toBeGreaterThanOrEqual(2);
    expect(autoReq.resumeKey).toBe(autoReq.resumeCandidates[0].key);

    // Per-turn directive carries the constraint cleanly outside the stable prefix
    expect(autoReq.turnDirective).toBe("");
    expect(requiredReq.turnDirective).toContain("MUST");
    expect(namedReq.turnDirective).toContain("read_file");

    // tool_choice: "none" disables XML decoding and clears activeTools
    const noneReq = prepareGeminiWebRequest({ model: "gemini-web/gemini-pro", messages, tools, tool_choice: "none" }, model);
    expect(noneReq.useXmlDecode).toBe(false);
    expect(noneReq.activeTools).toEqual([]);
    expect(noneReq.turnDirective).toBe("");

    // Rejection matrix: unknown tool, legacy functions, non-text response_format, n != 1, disallowed image
    const badRequests = [
      [{ model: "gemini-web/gemini-pro", messages, tools, tool_choice: { type: "function", function: { name: "ghost" } } }, /ghost/],
      [{ model: "gemini-web/gemini-pro", messages, n: 2 }, /one completion/i],
      [{ model: "gemini-web/gemini-pro", messages, response_format: { type: "json_object" } }, /text response format/i],
      [{ model: "gemini-web/gemini-pro", messages, functions: [{ name: "f" }] }, /Legacy functions/i],
      [{ model: "gemini-web/gemini-pro", messages, function_call: "auto" }, /Legacy function_call/i],
      [
        {
          model: "gemini-web/gemini-pro",
          messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
        },
        /Invalid inline image/i,
      ],
    ];
    for (const [badBody, pattern] of badRequests) {
      expect(() => prepareGeminiWebRequest(badBody, model)).toThrow(pattern);
    }

    // hashWorkerHistory normalizes developer -> system and changes on content edit
    const hDev = hashWorkerHistory([{ role: "developer", content: "rules" }, { role: "user", content: "hi" }]);
    const hSys = hashWorkerHistory([{ role: "system", content: "rules" }, { role: "user", content: "hi" }]);
    const hDiff = hashWorkerHistory([{ role: "system", content: "other" }, { role: "user", content: "hi" }]);
    expect(hDev).toBe(hSys);
    expect(hDiff).not.toBe(hSys);

    // canonicalXmlAssistantReply & guardDialectStream contracts
    const xmlReply =
      'Checking\n<invoke name="read_file"><parameter name="path">alpha.txt' + CLOSE_PARAM_TAG + "</invoke>";
    const canonical = canonicalXmlAssistantReply(xmlReply, "gemini-pro", autoReq.activeTools, autoReq.allTools);
    expect(canonical).toContain("read_file");
    expect(canonical).toContain("alpha.txt");

    const captured = [];
    const guarded = guardDialectStream(
      new Response(
        streamFromChunks([
          'data: {"id":"chatcmpl-gw-1","choices":[{"index":0,"delta":{"content":"hel"},"finish_reason":null}]}\n\n',
          'data: {"id":"chatcmpl-gw-1","choices":[{"index":0,"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]),
        { headers: { "content-type": "text/event-stream" } },
      ),
      (info) => captured.push(info),
    );
    await guarded.text();
    expect(captured).toEqual([{ turnId: "chatcmpl-gw-1", text: "hello" }]);
  });
});

/* -------------------------------------------------------------------------- */
/* 4. local/{ir-pipeline,legacy-completions,decode-trace}.mjs                 */
/* -------------------------------------------------------------------------- */

describe("local/ir-pipeline.mjs, legacy-completions.mjs, and decode-trace.mjs", () => {
  test("guardIrEvents fixes null tool arguments, repairs orphan deltas/ends, and skips synthesis on length truncation", async () => {
    const nullTool = { type: "toolCall", id: "c1", name: "lookup", arguments: null };
    const missingTool = { type: "toolCall", id: "c2", name: "search", arguments: undefined };
    const partial = { role: "assistant", content: [nullTool, missingTool] };
    const finalMsg = {
      role: "assistant",
      stopReason: "toolUse",
      content: [nullTool, missingTool],
      usage: { input: 10, output: 5 },
    };

    const usages = [];
    const output = await collectAsync(
      guardIrEvents(
        fromArray([
          // Orphan delta for index 0 (no prior start)
          { type: "toolcall_delta", contentIndex: 0, delta: "{}", partial },
          // Done has index 0 (started, not ended) AND index 1 (neither started nor ended)
          { type: "done", reason: "toolUse", message: finalMsg },
        ]),
        null,
        (u) => usages.push(u),
      ),
    );

    expect(output.map((e) => [e.type, e.contentIndex ?? null])).toEqual([
      ["toolcall_start", 0],
      ["toolcall_delta", 0],
      ["toolcall_end", 0],
      ["toolcall_start", 1],
      ["toolcall_end", 1],
      ["done", null],
    ]);
    expect(output[2].toolCall.arguments).toEqual({});
    expect(output[4].toolCall.arguments).toEqual({});
    expect(output[5].message.content[0].arguments).toEqual({});
    expect(output[5].message.content[1].arguments).toEqual({});
    expect(usages).toEqual([{ input: 10, output: 5 }]);

    // Orphan toolcall_end gets synthesized start
    const orphanEnd = await collectAsync(
      guardIrEvents(fromArray([{ type: "toolcall_end", contentIndex: 0, toolCall: nullTool, partial }])),
    );
    expect(orphanEnd.map((e) => e.type)).toEqual(["toolcall_start", "toolcall_end"]);
    expect(orphanEnd[1].toolCall.arguments).toEqual({});

    // Truncated done (stopReason === "length" or reason === "length") MUST NOT synthesize missing tool calls
    for (const doneEvent of [
      { type: "done", reason: "length", message: { role: "assistant", stopReason: "toolUse", content: [missingTool] } },
      { type: "done", reason: "toolUse", message: { role: "assistant", stopReason: "length", content: [missingTool] } },
    ]) {
      const truncated = await collectAsync(guardIrEvents(fromArray([doneEvent])));
      expect(truncated.map((e) => e.type)).toEqual(["done"]);
      expect(truncated[0].message.content[0].arguments).toEqual({});
    }
  });

  test("orderedEvents groups tool calls, holds text under reasoning-order, enforces byte limits, and restores composite IDs", async () => {
    const mapping = new Map([["s1", "original_very_long_tool_call_id_1"]]);
    const tool1 = { type: "toolCall", id: "s1|fc_99", name: "a", arguments: {} };
    const tool2 = { type: "toolCall", id: "s1", name: "b", arguments: {} };
    const partial = { role: "assistant", content: [tool1, tool2] };

    const interleaved = () =>
      fromArray([
        { type: "text_delta", delta: "A" },
        { type: "toolcall_start", contentIndex: 1, partial },
        { type: "thinking_delta", delta: "T1" },
        { type: "toolcall_delta", contentIndex: 1, delta: '{"x":1}', partial },
        { type: "toolcall_start", contentIndex: 0, partial },
        { type: "text_delta", delta: "B" },
        { type: "toolcall_end", contentIndex: 1, toolCall: tool2, partial },
        { type: "toolcall_end", contentIndex: 0, toolCall: tool1, partial },
        { type: "done", reason: "toolUse", message: { role: "assistant", content: [tool1, tool2] } },
      ]);

    // Reasoning-order OFF: text/thinking stream immediately, tools grouped in first-seen index order (1 then 0) before done
    const offOut = await collectAsync(orderedEvents(interleaved(), mapping, false, 1024 * 1024));
    expect(offOut.map((e) => (e.contentIndex !== undefined ? `${e.type}:${e.contentIndex}` : `${e.type}:${e.delta ?? ""}`))).toEqual([
      "text_delta:A",
      "thinking_delta:T1",
      "text_delta:B",
      "toolcall_start:1",
      "toolcall_delta:1",
      "toolcall_end:1",
      "toolcall_start:0",
      "toolcall_end:0",
      "done:",
    ]);

    // Composite and plain tool IDs restored cleanly
    const end0 = offOut.find((e) => e.type === "toolcall_end" && e.contentIndex === 0);
    const end1 = offOut.find((e) => e.type === "toolcall_end" && e.contentIndex === 1);
    expect(end0.toolCall.id).toBe("original_very_long_tool_call_id_1|fc_99");
    expect(end1.toolCall.id).toBe("original_very_long_tool_call_id_1");

    // Reasoning-order ON: thinking emits first, then held text, then grouped tools, then done
    const onOut = await collectAsync(orderedEvents(interleaved(), mapping, true, 1024 * 1024));
    expect(onOut.map((e) => (e.contentIndex !== undefined ? `${e.type}:${e.contentIndex}` : `${e.type}:${e.delta ?? ""}`))).toEqual([
      "thinking_delta:T1",
      "text_delta:A",
      "text_delta:B",
      "toolcall_start:1",
      "toolcall_delta:1",
      "toolcall_end:1",
      "toolcall_start:0",
      "toolcall_end:0",
      "done:",
    ]);

    // Direct restoreIds helper on non-streaming message
    const msg = { content: [{ type: "toolCall", id: "s1|tail" }, { type: "toolCall", id: "unmapped" }] };
    restoreIds(msg, mapping);
    expect(msg.content[0].id).toBe("original_very_long_tool_call_id_1|tail");
    expect(msg.content[1].id).toBe("unmapped");

    // Byte limit errors distinguish reasoning-order vs tool-order modes, including delta-less toolcall_end arguments
    await expect(
      collectAsync(orderedEvents(fromArray([{ type: "text_delta", delta: "x".repeat(400) }]), new Map(), true, 600)),
    ).rejects.toThrow("The reasoning-order buffer exceeds its byte limit.");

    await expect(
      collectAsync(
        orderedEvents(fromArray([{ type: "toolcall_delta", contentIndex: 0, delta: "x".repeat(400) }]), new Map(), false, 600),
      ),
    ).rejects.toThrow("The tool-order buffer exceeds its byte limit.");

    await expect(
      collectAsync(
        orderedEvents(
          fromArray([
            {
              type: "toolcall_end",
              contentIndex: 0,
              toolCall: { type: "toolCall", id: "x", name: "big", arguments: { blob: "y".repeat(2048) } },
            },
          ]),
          new Map(),
          false,
          1024,
        ),
      ),
    ).rejects.toThrow("The tool-order buffer exceeds its byte limit.");
  });

  test("preserveUsagePresence and preserveStreamingUsagePresence restore missing-field semantics", async () => {
    const noUpstream = { usage: { prompt_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } } };
    preserveUsagePresence(noUpstream, undefined);
    expect("usage" in noUpstream).toBe(false);

    const noCache = { usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } } };
    preserveUsagePresence(noCache, { input_tokens: 10 });
    expect(noCache.usage).toEqual({ prompt_tokens: 10 });

    const withCache = { usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 4 } } };
    preserveUsagePresence(withCache, { input_tokens_details: { cached_tokens: 4 } });
    expect(withCache.usage.prompt_tokens_details).toEqual({ cached_tokens: 4 });

    // Streaming usage frame is dropped when upstream reported no usage
    const streamedNoUsage = decoder.decode(
      await readStreamBytes(
        preserveStreamingUsagePresence(
          streamFromChunks([
            'data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":0,"completion_tokens":0}}\n\n',
            "data: [DONE]\n\n",
          ]),
          () => undefined,
        ),
      ),
    );
    expect(streamedNoUsage).toContain('"content":"ok"');
    expect(streamedNoUsage).not.toContain('"usage"');
    expect(streamedNoUsage).toContain("data: [DONE]");
  });

  test("legacyResponse and legacyStream convert chat payloads, match facade exports, and reject >16 MiB single frames", async () => {
    expect(codecLegacyResponse).toBe(legacyResponse);
    expect(codecLegacyStream).toBe(legacyStream);

    const converted = legacyResponse({
      id: "chatcmpl-123",
      created: 1700000000,
      model: "demo",
      choices: [
        { index: 0, message: { role: "assistant", content: "hi", reasoning_content: "plan" }, finish_reason: "stop" },
        { index: 1, message: { role: "assistant", content: null }, finish_reason: "length" },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
    expect(converted).toEqual({
      id: "cmpl-123",
      object: "text_completion",
      created: 1700000000,
      model: "demo",
      choices: [
        { index: 0, text: "hi", finish_reason: "stop", logprobs: null, reasoning_content: "plan" },
        { index: 1, text: "", finish_reason: "length", logprobs: null },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
    expect("reasoning_content" in converted.choices[1]).toBe(false);

    // Fragmented streaming frames convert cleanly and preserve [DONE]
    const sse = streamFromChunks([
      'data: {"id":"chatcmpl-9","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"hel","reasoning_content":"th"},"finish_reason":null}]}\n',
      '\ndata: {"id":"chatcmpl-9","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    ]);
    const text = decoder.decode(await readStreamBytes(legacyStream(sse)));
    expect(text).toContain('"id":"cmpl-9"');
    expect(text).toContain('"object":"text_completion"');
    expect(text).toContain('"text":"hel"');
    expect(text).toContain('"reasoning_content":"th"');
    expect(text).toContain('"logprobs":null');
    expect(text).toContain("data: [DONE]");

    // Single frame exceeding 16 MiB must reject with exact contract message
    const oneMb = new Uint8Array(1024 * 1024).fill(0x61); // 'a'
    const oversized = streamFromChunks([
      encoder.encode('data: {"text":"'),
      ...Array.from({ length: 17 }, () => oneMb),
    ]);
    await expect(readStreamBytes(legacyStream(oversized))).rejects.toThrow(
      "The completion frame exceeds its byte limit.",
    );
  });

  test("validJsonObject and tapSse degrade silently on >1 MiB SSE events without corrupting bytes", async () => {
    expect(validJsonObject('{"ok":true}')).toBe(true);
    for (const bad of ["[]", "null", '"str"', "123", "", "{broken", null, undefined]) {
      expect(validJsonObject(bad)).toBe(false);
    }

    const before = 'data: {"step":1}\n\n';
    const giant = `data: {"blob":"${"z".repeat(1024 * 1024 + 4096)}"}\n\n`;
    const after = 'data: {"step":2}\n\n';
    const inputBytes = encoder.encode(before + giant + after);

    // Split across odd chunk boundaries to stress incremental scanning
    const chunks = [];
    for (let offset = 0; offset < inputBytes.byteLength; offset += 65537) {
      chunks.push(inputBytes.subarray(offset, offset + 65537));
    }

    const observed = [];
    const outputBytes = await readStreamBytes(tapSse(streamFromChunks(chunks), (data) => observed.push(data)));

    // Critical invariant: tapSse must NEVER mutate, drop, or error the underlying byte stream.
    expect(outputBytes.byteLength).toBe(inputBytes.byteLength);
    expect(Buffer.compare(Buffer.from(outputBytes), Buffer.from(inputBytes))).toBe(0);
    // Normal events around the giant frame are captured; giant >1 MiB event is skipped
    expect(observed).toContain('{"step":1}');
    expect(observed).toContain('{"step":2}');
    expect(observed.some((entry) => entry.length > 1024 * 1024)).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* 5. remote.mjs CLI startup failure redaction regression                     */
/* -------------------------------------------------------------------------- */

describe("remote.mjs CLI startup failure regression", () => {
  test("startup failure exits 1 with clean redacted message and zero ReferenceError", async () => {
    const fakeSecret = "sk-testsecret1234567890abcdef";
    const missingConfig = join(tmpdir(), `does-not-exist-zproxy-${fakeSecret}.json`);
    const missingSocket = join(tmpdir(), "zproxy-nonexistent-dir", "s.sock");
    const proc = Bun.spawn(
      [process.execPath, "remote.mjs", "--socket", missingSocket, "--config", missingConfig],
      { cwd: OMP_DIR, stdout: "pipe", stderr: "pipe" },
    );
    const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain("The OMP server could not start");
    expect(stderr).not.toContain("ReferenceError");
    expect(stderr).not.toContain("is not defined");
    expect(stderr).not.toContain(fakeSecret);
  });

  test("bad CLI arguments exit 1 without ReferenceError", async () => {
    const proc = Bun.spawn([process.execPath, "remote.mjs", "--socket", "relative.sock"], {
      cwd: OMP_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain("The OMP server could not start");
    expect(stderr).not.toContain("ReferenceError");
  });
});
