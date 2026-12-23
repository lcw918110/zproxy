import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createConnection } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { descriptorFor, normalizeOpenAIRequest, parseRecipe, serializeRecipe, shortToolId, supportsRawApi } from "./contract.mjs";
import { decodeUpstream } from "./local-codec.mjs";
import { readDecodeRequest, startLocal } from "./local.mjs";
import { parseIpcEndpoint, shortTempRoot } from "./lib/worker-process.mjs";

async function withLocalRig(prefix, fn, { forceTcp = process.platform === "win32" } = {}) {
  const directory = await mkdtemp(join(shortTempRoot(), prefix));
  const ipcToken = forceTcp ? "c".repeat(64) : undefined;
  const spec = forceTcp ? "tcp://127.0.0.1:0" : join(directory, "local.sock");
  const server = await startLocal(spec, ipcToken ? { ipcToken } : {});
  const parsed = parseIpcEndpoint(server.endpoint);
  const upstreams = [];
  try {
    const localFetch = (path, init = {}) => {
      if (parsed.kind === "tcp") {
        const headers = new Headers(init.headers ?? {});
        if (!headers.has("x-zproxy-ipc-token")) headers.set("x-zproxy-ipc-token", ipcToken);
        return fetch(`http://${parsed.host}:${parsed.port}${path}`, { ...init, headers });
      }
      return fetch(`http://localhost${path}`, { ...init, unix: parsed.path });
    };
    const listenCallback = async (httpServer) => {
      upstreams.push(httpServer);
      if (forceTcp) {
        await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
        return `tcp://127.0.0.1:${httpServer.address().port}`;
      }
      const callbackPath = join(directory, `cb-${upstreams.length}.sock`);
      await new Promise((resolve) => httpServer.listen(callbackPath, resolve));
      return callbackPath;
    };
    const openRawSocket = () => (
      parsed.kind === "tcp"
        ? createConnection({ host: parsed.host, port: parsed.port })
        : createConnection({ path: parsed.path })
    );
    const rawAuthHeader = ipcToken ? `X-Zproxy-Ipc-Token: ${ipcToken}\r\n` : "";
    return await fn({ server, parsed, ipcToken, localFetch, listenCallback, openRawSocket, rawAuthHeader });
  } finally {
    await server.close();
    for (const up of upstreams) {
      await new Promise((resolve) => up.close(() => resolve()));
    }
    await rm(directory, { recursive: true, force: true });
  }
}

const encoder = new TextEncoder();
const chatRequest = { model: "requested-alias", messages: [{ role: "user", content: "Hello" }] };
const sse = events => events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("");
const recipe = (api, compat = {}) => serializeRecipe({ api, provider: "fixture", id: "fixture-model", reasoning: true, input: ["text"], compat });
const raw = (api, wire, request = chatRequest, extra = {}) => decodeUpstream({
  path: "/v1/chat/completions", request, recipe: recipe(api, api === "openai-completions" ? { streamMarkupHealingPattern: null } : {}),
  body: new Response(wire).body, headers: [["content-type", "text/event-stream"]], ...extra,
});

const chatEvents = [
  { choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } },
  "[DONE]",
];
const messageItem = { type: "message", id: "msg_fixture", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello", annotations: [] }] };
const responseEvents = [
  { type: "response.created", response: { id: "resp_fixture" } },
  { type: "response.output_item.added", output_index: 0, item: { ...messageItem, status: "in_progress", content: [] } },
  { type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Hello" },
  { type: "response.output_item.done", output_index: 0, item: messageItem },
  { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [messageItem], usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } },
];
const anthropicEvents = [
  { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: "fixture-model", content: [], usage: { input_tokens: 5, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
  { type: "message_stop" },
];
const googleChunk = { candidates: [{ content: { role: "model", parts: [{ text: "Hello" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 } };

describe("the credential-free local OMP adapter", () => {
  for (const [api, wire] of [
    ["openai-completions", sse(chatEvents)],
    ["openai-responses", sse(responseEvents)],
    ["anthropic-messages", anthropicEvents.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")],
    ["google-generative-ai", sse([googleChunk])],
    ["google-gemini-cli", sse([{ response: googleChunk }])],
  ]) {
    test(`uses the official ${api} parser for nonstream output`, async () => {
      const response = await raw(api, wire);
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.model).toBe("requested-alias");
      expect(body.choices[0].message.content).toBe("Hello");
      expect(body.usage.prompt_tokens).toBe(5);
      expect(body.usage.completion_tokens).toBe(3);
      expect(response.headers.has("content-length")).toBe(false);
    });
  }

  test("preserves late reasoning, tool arguments, restored IDs, usage, and terminal SSE", async () => {
    const originalId = "call_with_a_long_shared_prefix_".repeat(4);
    const request = { ...chatRequest, stream: true, stream_options: { include_usage: true }, tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }], messages: [
      ...chatRequest.messages,
      { role: "assistant", content: null, tool_calls: [{ id: originalId, type: "function", function: { name: "lookup", arguments: "{}" } }] },
      { role: "tool", tool_call_id: originalId, content: "ok" },
    ] };
    const wire = sse([
      { choices: [{ index: 0, delta: { content: "Visible" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { reasoning_content: "Late thought" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: shortToolId(originalId), type: "function", function: { name: "lookup", arguments: '{"city":' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }, "[DONE]",
    ]);
    const response = await raw("openai-completions", wire, request, { reasoningOrder: true });
    const text = await response.text();
    expect(text.indexOf("Late thought")).toBeLessThan(text.indexOf("Visible"));
    expect(text).toContain(originalId);
    expect(text).not.toContain(shortToolId(originalId));
    const frames = text.split("\n\n").filter(frame => frame.startsWith("data: {")).map(frame => JSON.parse(frame.slice(6)));
    const argumentsText = frames.flatMap(frame => frame.choices ?? []).flatMap(choice => choice.delta?.tool_calls ?? []).map(call => call.function?.arguments ?? "").join("");
    expect(JSON.parse(argumentsText)).toEqual({ city: "Paris" });
    expect(frames.find(frame => frame.usage?.total_tokens === 8)).toBeDefined();
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
  });

  test("retains Google thought signatures on tool calls", async () => {
    const chunk = { candidates: [{ content: { role: "model", parts: [{ text: "Think", thought: true }, { functionCall: { id: "call_1", name: "lookup", args: { city: "Paris" } }, thoughtSignature: "signature-fixture" }] }, finishReason: "STOP" }], usageMetadata: googleChunk.usageMetadata };
    const response = await raw("google-generative-ai", sse([chunk]));
    const body = await response.json();
    expect(body.choices[0].message.reasoning_content).toBe("Think");
    expect(body.choices[0].message.tool_calls[0].extra_content.google.thought_signature).toBe("signature-fixture");
    expect(body.choices[0].finish_reason).toBe("tool_calls");
  });

  test("uses explicit local stream order when reasoning buffering is disabled", async () => {
    const response = await raw("openai-completions", sse([
      { choices: [{ index: 0, delta: { content: "Visible first" } }] },
      { choices: [{ index: 0, delta: { reasoning_content: "Thought second" }, finish_reason: "stop" }] }, "[DONE]",
    ]), { ...chatRequest, stream: true }, { reasoningOrder: false });
    const text = await response.text();
    expect(text.indexOf("Visible first")).toBeLessThan(text.indexOf("Thought second"));
  });

  test("maps legacy completions for both response modes", async () => {
    for (const stream of [false, true]) {
      const response = await raw("openai-completions", sse(chatEvents), { model: "legacy-alias", prompt: "Hello", stream }, { path: "/v1/completions" });
      if (stream) {
        const text = await response.text();
        expect(text).toContain('"object":"text_completion"');
        expect(text).toContain('"text":"Hello"');
        expect(text).not.toContain('"delta"');
      } else {
        const body = await response.json();
        expect(body.object).toBe("text_completion");
        expect(body.choices[0].text).toBe("Hello");
      }
    }
  });

  test("propagates upstream errors and rejects truncated streams", async () => {
    for (const wire of [sse([{ error: { message: "Fixture rejected", type: "invalid_request_error" } }]), sse([{ choices: [{ index: 0, delta: { content: "Truncated" } }] }])]) {
      const response = await raw("openai-completions", wire);
      expect(response.status).toBe(502);
      expect((await response.json()).error.type).toBe("upstream_error");
    }
  });

  test("enforces the source byte limit", async () => {
    const response = await raw("openai-completions", sse(chatEvents), chatRequest, { maxResponseBytes: 16 });
    expect(response.status).toBe(502);
    expect((await response.json()).error.message).toContain("byte limit");
  });

  test("enforces the reasoning buffer limit as a stream error", async () => {
    const response = await raw("openai-completions", sse(chatEvents), { ...chatRequest, stream: true }, { reasoningOrder: true, maxVisibleBytes: 4 });
    expect(await response.text()).toContain("reasoning-order buffer exceeds");
  });

  test("charges every retained copy of one large streamed delta", async () => {
    // A reasoning-order hold keeps a delta in three places at once: the event
    // itself, the parser's growing `partial`, and (for tool arguments) the
    // parsed arguments object. A flat per-event charge counted only the first,
    // so one large frame slipped under a limit its real retention exceeds.
    const text = "t".repeat(100_000);
    const blob = "a".repeat(30_000);
    const tools = [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }];
    const cases = [
      [sse([{ choices: [{ index: 0, delta: { content: text } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }, "[DONE]"]), 150 * 1024],
      [sse([
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_big", type: "function", function: { name: "lookup", arguments: "{\"blob\":\"" } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: blob } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"}" } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }, "[DONE]",
      ]), 70 * 1024],
    ];
    for (const [wire, maxVisibleBytes] of cases) {
      const response = await raw("openai-completions", wire, { ...chatRequest, stream: true, tools }, { reasoningOrder: true, maxVisibleBytes });
      expect(await response.text()).toContain("reasoning-order buffer exceeds");
    }
  });

  test("bounds tool metadata retained while reasoning is ordered", async () => {
    const wire = sse([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "x".repeat(80_000), type: "function", function: { name: "lookup", arguments: "{}" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }, "[DONE]",
    ]);
    const request = { ...chatRequest, stream: true, tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }] };
    const response = await raw("openai-completions", wire, request, { reasoningOrder: true, maxVisibleBytes: 64 * 1024 });
    expect(await response.text()).toContain("reasoning-order buffer exceeds");
  });

  test("delivers a large tool state intact when the limit allows it", async () => {
    const blob = "b".repeat(40_000);
    const request = { ...chatRequest, stream: true, stream_options: { include_usage: true }, tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }] };
    const wire = sse([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_large", type: "function", function: { name: "lookup", arguments: "{\"blob\":\"" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: blob } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"}" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }, "[DONE]",
    ]);
    const response = await raw("openai-completions", wire, request, { reasoningOrder: true, maxVisibleBytes: 4 * 1024 * 1024 });
    const text = await response.text();
    const frames = text.split("\n\n").filter(frame => frame.startsWith("data: {")).map(frame => JSON.parse(frame.slice(6)));
    const argumentsText = frames.flatMap(frame => frame.choices ?? []).flatMap(choice => choice.delta?.tool_calls ?? []).map(call => call.function?.arguments ?? "").join("");
    expect(JSON.parse(argumentsText).blob.length).toBe(40_000);
    expect(frames.find(frame => frame.usage?.total_tokens === 8)).toBeDefined();
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
  });
  test("cancels the raw source when the response reader leaves", async () => {
    const cancelled = Promise.withResolvers();
    const source = new ReadableStream({ cancel() { cancelled.resolve(true); } });
    const response = await raw("openai-completions", "", { ...chatRequest, stream: true }, { body: source });
    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"role":"assistant"');
    await reader.cancel("fixture left");
    expect(await cancelled.promise).toBe(true);
  });

  test("an input abort cancels the source and closes the output with an error", async () => {
    const controller = new AbortController();
    let cancelled = false;
    const source = new ReadableStream({ cancel() { cancelled = true; } });
    const response = await raw("openai-completions", "", { ...chatRequest, stream: true }, { body: source, signal: controller.signal });
    const reader = response.body.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('"role":"assistant"');
      controller.abort(new Error("Fixture input cancelled."));
      let text = "";
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        text += new TextDecoder().decode(next.value);
      }
      expect(text).toContain('"error"');
      expect(cancelled).toBe(true);
    } finally { await reader.cancel(); }
  }, 1000);

  test("a signal aborted before decoding still cancels the raw source", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Fixture input already cancelled."));
    let cancelled = false;
    const source = new ReadableStream({ cancel() { cancelled = true; } });
    const response = await raw("openai-completions", "", { ...chatRequest, stream: true }, { body: source, signal: controller.signal });
    expect(await response.text()).toContain('"error"');
    expect(cancelled).toBe(true);
  }, 1000);

  test("a provider terminal before source EOF completes rather than aborting the response", async () => {
    let input;
    let cancelled = false;
    const source = new ReadableStream({ start(controller) { input = controller; }, cancel() { cancelled = true; } });
    const response = await raw("openai-completions", "", { ...chatRequest, stream: true }, { body: source });
    const pending = response.text();
    input.enqueue(encoder.encode(sse(chatEvents)));
    const text = await pending;
    expect(text).toContain("Hello");
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).toContain("data: [DONE]");
    expect(text).not.toContain('"error"');
    expect(cancelled).toBe(true);
  });

  test("an internal parser limit sends an error and closes a live stream", async () => {
    const response = await raw("openai-completions", sse(chatEvents), { ...chatRequest, stream: true }, { maxResponseBytes: 16 });
    const text = await response.text();
    expect(text).toContain('"error"');
    expect(text).toContain("byte limit");
  });

  test("never uses global fetch, including attempted continuation", async () => {
    const before = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => { calls++; throw new Error("Unexpected network fetch."); };
    try {
      const response = await raw("google-gemini-cli", sse([{ response: { candidates: [{ content: { role: "model", parts: [{ text: "First segment" }] }, finishReason: "CONTINUATION", continuationToken: "fixture-token" }] } }]));
      expect(response.status).toBe(502);
      expect(calls).toBe(0);
    } finally { globalThis.fetch = before; }
  });
});

describe("the narrow parser contract", () => {
  test("drops account data rather than transporting a model object", () => {
    const descriptor = descriptorFor({ api: "openai-codex-responses", provider: "fixture", id: "fixture", reasoning: true, input: ["text"], contextWindow: 8192, maxTokens: 1024, apiKey: "secret", baseUrl: "https://private.invalid", headers: { authorization: "secret" }, compat: { extraBody: { token: "secret" }, toolNamePrefix: "safe_" } });
    expect(descriptor.api).toBe("openai-responses");
    expect(JSON.stringify(descriptor)).not.toContain("secret");
    expect(JSON.stringify(descriptor)).not.toContain("private.invalid");
    expect(descriptor.compat.toolNamePrefix).toBe("safe_");
    expect(supportsRawApi("cursor-agent")).toBe(false);
    expect(supportsRawApi("bedrock-converse-stream")).toBe(false);
  });

  test("rejects unknown fields, URLs, controls, and invalid parser settings", () => {
    const good = JSON.parse(recipe("openai-completions"));
    for (const changed of [{ ...good, baseUrl: "https://private.invalid" }, { ...good, provider: "bad\nprovider" }, { ...good, compat: { headers: {} } }, { ...good, compat: { toolNamePrefix: "x".repeat(65) } }, { ...good, input: ["text", "text"] }, { ...good, maxTokens: -1 }]) {
      expect(() => parseRecipe(JSON.stringify(changed))).toThrow();
    }
    expect(() => parseRecipe(JSON.stringify({ ...good, id: "bad\u0085model" }))).toThrow();
    expect(() => parseRecipe(recipe("openai-completions").replace('"compat":{}', '"compat":{"escapeBuiltinToolNames":true,"escapeBuiltinToolNames":false}'))).toThrow("Duplicate");
  });

  test("rejects oversized recipes", () => {
    expect(() => parseRecipe(recipe("openai-completions") + " ".repeat(8193))).toThrow();
  });

  test("normalizes only optional nulls and tool identifier slots", () => {
    const body = { ...chatRequest, tools: null, metadata: null, messages: [{ role: "assistant", content: null, tool_calls: [{ id: "long-id", type: "function", function: { name: "f", arguments: '{"tool_call_id":"opaque"}' } }] }, { role: "tool", tool_call_id: "long-id", content: "ok" }] };
    const normalized = normalizeOpenAIRequest("/v1/chat/completions", body);
    expect(normalized.tools).toBeUndefined();
    expect(normalized.metadata).toBeUndefined();
    expect(normalized.messages[0].content).toBeNull();
    expect(normalized.messages[0].tool_calls[0].function.arguments).toBe('{"tool_call_id":"opaque"}');
    expect(normalized.messages[0].tool_calls[0].id).toBe(normalized.messages[1].tool_call_id);
    expect(body.messages[0].tool_calls[0].id).toBe("long-id");
    expect(() => normalizeOpenAIRequest("/v1/completions", { model: "a", prompt: ["a", "b"] })).toThrow();
    expect(() => normalizeOpenAIRequest("/v1/completions", { model: "a", prompt: "a", echo: true })).toThrow();
  });

  test("rejects an oversized IPC envelope before allocating its body", async () => {
    const size = new Uint8Array(4);
    new DataView(size.buffer).setUint32(0, 65537);
    await expect(readDecodeRequest(new Request("http://localhost/decode", { method: "POST", body: size }))).rejects.toThrow("envelope size");
  });
});

test("Forge route rejects invalid envelopes without exposing input", async () => {
  await withLocalRig("zpl-inv-", async ({ localFetch }) => {
    for (const body of ["null", "[]", '{"secret":"secret-value"']) {
      const response = await localFetch("/forge", { method: "POST", body });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("secret-value");
    }
    const missing = await localFetch("/forge", { method: "POST", body: "{}" });
    expect(missing.status).toBe(400);
    expect((await missing.json()).error.message).toBe("Missing Forge callback.");
  });
});

test("Forge route retries through a private socket and preserves upstream errors", async () => {
  await withLocalRig("zpl-loc-", async ({ localFetch, listenCallback }) => {
    let attempts = 0, fault;
    const usage = attempt => ({
      prompt_tokens: 10 + attempt, completion_tokens: 7, total_tokens: 17 + attempt,
      prompt_tokens_details: { cached_tokens: 5 }, completion_tokens_details: { reasoning_tokens: 4 },
      cost: { input: 0.01, output: 0.02, total: 0.03 }, provider_extension: { attempt },
    });
    const upstream = createHttpServer((req, res) => {
      const chunks = [];
      req.on("data", chunk => chunks.push(chunk));
      req.on("end", () => {
        expect(req.url).toBe("/fixture");
        JSON.parse(Buffer.concat(chunks).toString());
        if (fault) {
          res.writeHead(fault.status, { "content-type": "application/json" });
          res.end(fault.body);
          return;
        }
        attempts++;
        const message = attempts === 1 ? { role: "assistant", content: "bare narration" }
          : { role: "assistant", reasoning_content: "final thought", tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message }], usage: usage(attempts) }));
      });
    });
    const callback = await listenCallback(upstream);
    const body = { model: "muse-code/model", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }] };
    const send = () => localFetch("/forge", { method: "POST", headers: { "x-zproxy-forge-socket": callback, "x-zproxy-forge-id": "fixture" }, body: JSON.stringify(body) });
    const result = await send();
    expect(result.status).toBe(200);
    const completed = await result.json();
    expect(completed.choices[0].message.tool_calls[0].function.name).toBe("lookup");
    expect(completed.usage).toEqual(usage(2));
    expect(attempts).toBe(2);
    fault = { status: 502, body: '{"error":{"message":"fixture failure"}}' };
    const rejected = await send();
    expect(rejected.status).toBe(502);
    expect((await rejected.json()).error.message).toBe("fixture failure");
    fault = { status: 503, body: "" };
    const empty = await send();
    expect(empty.status).toBe(503);
    expect(await empty.text()).toBe("");
    fault = { status: 200, body: "not-json-private-fixture" };
    const invalid = await send();
    expect(invalid.status).toBe(502);
    expect((await invalid.json()).error.message).toBe("Invalid Forge request.");
    expect(attempts).toBe(2);
  });
});

test("Forge route preserves reported usage and omits missing usage for text and tools", async () => {
  await withLocalRig("zpl-usg-", async ({ localFetch, listenCallback }) => {
    const usage = {
      prompt_tokens: 11, completion_tokens: 7, total_tokens: 18,
      prompt_tokens_details: { cached_tokens: 5 }, completion_tokens_details: { reasoning_tokens: 4 },
      cost: { input: 0.01, output: 0.02, total: 0.03 }, provider_extension: { kept: true },
    };
    let textMode = false, reportUsage = true;
    const upstream = createHttpServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const message = textMode
          ? { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "respond", arguments: '{"message":"hello"}' } }] }
          : { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message }], usage: reportUsage ? usage : undefined }));
      });
    });
    const callback = await listenCallback(upstream);
    for (const reported of [true, false]) {
      reportUsage = reported;
      for (const text of [true, false]) {
        textMode = text;
        for (const stream of [false, true]) {
          const body = { model: "muse-code/model", messages: [{ role: "user", content: "hi" }], stream,
            tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }] };
          const response = await localFetch("/forge", { method: "POST",
            headers: { "x-zproxy-forge-socket": callback, "x-zproxy-forge-id": "fixture" }, body: JSON.stringify(body) });
          expect(response.status).toBe(200);
          if (stream) {
            expect(response.headers.get("content-type")).toContain("text/event-stream");
            const wire = await response.text();
            expect(wire.endsWith("data: [DONE]\n\n")).toBe(true);
            const events = wire.trim().split("\n\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
            if (reported) expect(events.at(-1).usage).toEqual(usage);
            else expect(events.every(event => !("usage" in event))).toBe(true);
            expect(events.at(-1).choices[0]).toEqual({ index: 0, delta: {}, finish_reason: text ? "stop" : "tool_calls" });
            expect(events.slice(0, -1).every(event => !("usage" in event))).toBe(true);
            if (text) expect(events[0].choices[0].delta.content).toBe("hello");
            else expect(events[0].choices[0].delta.tool_calls[0].function.name).toBe("lookup");
          } else {
            const completed = await response.json();
            if (reported) expect(completed.usage).toEqual(usage);
            else expect("usage" in completed).toBe(false);
            if (text) expect(completed.choices[0].message.content).toBe("hello");
            else expect(completed.choices[0].message.tool_calls[0].function.name).toBe("lookup");
          }
        }
      }
    }
  });
});

test("Forge route abort cancels the private inference request", async () => {
  await withLocalRig("zpl-ab-", async ({ localFetch, listenCallback }) => {
    const entered = Promise.withResolvers(), disconnected = Promise.withResolvers();
    const upstream = createHttpServer((req, res) => {
      req.resume();
      req.on("end", () => entered.resolve());
      res.on("close", () => disconnected.resolve());
    });
    const callback = await listenCallback(upstream);
    const controller = new AbortController();
    const pending = localFetch("/forge", { method: "POST", signal: controller.signal,
      headers: { "x-zproxy-forge-socket": callback, "x-zproxy-forge-id": "fixture" },
      body: JSON.stringify({ model: "muse-code/model", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }] }) });
    await entered.promise;
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    await Promise.race([disconnected.promise, Bun.sleep(2000).then(() => { throw new Error("Attempt not cancelled"); })]);
  });
});

test("private HTTP IPC sends response bytes before request EOF", async () => {
  await withLocalRig("zpl-raw-", async ({ server, openRawSocket, rawAuthHeader }) => {
    const original = encoder.encode(JSON.stringify({ ...chatRequest, stream: true }));
    const envelope = encoder.encode(JSON.stringify({ version: 1, path: "/v1/chat/completions", requestBytes: original.length, metadata: { decoder: "omp-response", version: 2, recipe: recipe("openai-completions", { streamMarkupHealingPattern: null }) }, status: 200, headers: [["content-type", "text/event-stream"]] }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(envelope.length);
    const socket = openRawSocket();
    const arrived = Promise.withResolvers();
    const completed = Promise.withResolvers();
    let response = "";
    let sentTail = false;
    const writeChunk = bytes => { socket.write(bytes.length.toString(16) + "\r\n"); socket.write(bytes); socket.write("\r\n"); };
    const timer = setTimeout(() => { arrived.reject(new Error("No early IPC response.")); completed.reject(new Error("No complete IPC response.")); }, 5000);
    completed.promise.catch(() => {});
    socket.on("error", error => { arrived.reject(error); completed.reject(error); });
    socket.on("data", chunk => {
      response += chunk.toString();
      if (response.includes('"content":"Hello"')) arrived.resolve(true);
      if (sentTail && response.includes("data: [DONE]") && /\r\n0\r\n\r\n$/.test(response)) completed.resolve(true);
    });
    try {
      await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
      socket.write(`POST /decode HTTP/1.1\r\nHost: localhost\r\n${rawAuthHeader}Content-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n`);
      writeChunk(Buffer.concat([length, envelope, original, Buffer.from(sse(chatEvents.slice(0, 1)))]));
      expect(await arrived.promise).toBe(true);
      expect(response).toContain("Transfer-Encoding: chunked");
      sentTail = true;
      writeChunk(Buffer.from(sse(chatEvents.slice(1))));
      socket.write("0\r\n\r\n");
      expect(await completed.promise).toBe(true);
      expect(response).toContain("Hello");
    } finally {
      clearTimeout(timer);
      socket.destroy();
      server.stop(true);
    }
  });
});

test("local /decode streams a fifth Muse response without waiting for the first four", async () => {
  await withLocalRig("zpl-con-", async ({ localFetch }) => {
    const request = { ...chatRequest, model: "muse-code/fixture", stream: true };
    const original = encoder.encode(JSON.stringify(request));
    const envelope = encoder.encode(JSON.stringify({
      version: 1, path: "/v1/chat/completions", requestBytes: original.length,
      metadata: { decoder: "omp-response", version: 2, recipe: recipe("openai-responses") },
      status: 200, headers: [["content-type", "text/event-stream"]],
    }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(envelope.length);
    const prefix = Buffer.concat([length, envelope, original]);
    const wire = encoder.encode(sse(responseEvents));
    const send = signal => {
      let input;
      const body = new ReadableStream({ start(controller) { input = controller; controller.enqueue(prefix); } });
      return localFetch("/decode", { method: "POST", body, signal })
        .then(response => ({ response, end() { input.enqueue(wire); input.close(); } }));
    };
    const deadline = AbortSignal.timeout(2500);
    const firstFour = await Promise.all(Array.from({ length: 4 }, () => send(deadline)));
    expect(firstFour.every(item => item.response.status === 200)).toBe(true);

    // Keep all four response bodies and their upstream streams open.
    const fifth = await send(deadline);
    expect(fifth.response.status).toBe(200);
    fifth.end();
    expect(await fifth.response.text()).toContain("Hello");

    await firstFour[0].response.body.cancel();
    for (const item of firstFour.slice(1)) item.end();
    for (const item of firstFour.slice(1)) {
      expect(await item.response.text()).toContain("Hello");
    }
  });
});

test("local /request and /decode preserve real status and redacted error bodies", async () => {
  const { extractErrorText, redactErrorText } = await import("./error-redact.mjs");
  expect(redactErrorText("Bearer sk-live-secret123456 user@example.com projects/my-proj project_number=987654"))
    .toBe("Bearer *** *** projects/*** project_number=***");
  // Ordinary identifiers that merely start with a short prefix stay readable.
  expect(redactErrorText("skipValidationError skill_execution_failed ak47_config"))
    .toBe("skipValidationError skill_execution_failed ak47_config");
  // Project ids, Google API keys, and a multi-pair cookie value are all redacted.
  expect(redactErrorText("projectId=abc123 x-goog-api-key=AIzaSyxyz1234567 cookie: sid=one; session=two"))
    .toBe("projectId=*** x-goog-api-key=*** cookie: ***");
  expect(extractErrorText(JSON.stringify({ error: { message: "outer", detail: JSON.stringify({ error: { message: "inner for a@b.com" } }) } })))
    .toBe("inner for ***");

  await withLocalRig("zpl-err-", async ({ localFetch }) => {
    // Errors without an HTTP status default to 502 rather than 400.
    const badRes = await localFetch("/decode", {
      method: "POST", body: new Uint8Array([0, 0, 0, 0]),
    });
    expect(badRes.status).toBe(502);
    const badBody = await badRes.json();
    expect(badBody.error.message).toContain("envelope size");
  });
});

test("authenticated loopback TCP local worker enforces capability token and forwards callback token", async () => {
  await withLocalRig("zpl-tcp-", async ({ parsed, ipcToken, localFetch, listenCallback }) => {
    expect(parsed.kind).toBe("tcp");
    const unauth = await fetch(`http://${parsed.host}:${parsed.port}/forge`, { method: "POST", body: "{}" });
    expect(unauth.status).toBe(403);
    const wrong = await fetch(`http://${parsed.host}:${parsed.port}/forge`, {
      method: "POST",
      headers: { "x-zproxy-ipc-token": "d".repeat(64) },
      body: "{}",
    });
    expect(wrong.status).toBe(403);

    const badCallback = await localFetch("/forge", {
      method: "POST",
      headers: {
        "x-zproxy-ipc-token": ipcToken,
        "x-zproxy-forge-socket": "tcp://0.0.0.0:1234",
        "x-zproxy-forge-id": "e".repeat(32),
      },
      body: JSON.stringify({ model: "muse-code/model", messages: [{ role: "user", content: "hi" }], tools: [] }),
    });
    expect(badCallback.status).toBe(400);

    const correlationCapability = "e".repeat(32);
    let receivedCallbackUrl = null;
    const upstream = createHttpServer((req, res) => {
      receivedCallbackUrl = req.url;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] } }],
        }));
      });
    });
    const callbackEndpoint = await listenCallback(upstream);
    const response = await localFetch("/forge", {
      method: "POST",
      headers: {
        "x-zproxy-ipc-token": ipcToken,
        "x-zproxy-forge-socket": callbackEndpoint,
        "x-zproxy-forge-id": correlationCapability,
      },
      body: JSON.stringify({
        model: "muse-code/model",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }],
      }),
    });
    expect(response.status).toBe(200);
    expect(receivedCallbackUrl).toBe("/" + correlationCapability);
    const payload = await response.json();
    expect(payload.choices[0].message.tool_calls[0].function.name).toBe("lookup");
  }, { forceTcp: true });
});

describe("muse-code / openai-responses unified OMP IR pipeline", () => {
  const museRecipe = serializeRecipe({
    api: "openai-responses",
    provider: "muse-code",
    id: "muse-ember-1.0",
    reasoning: true,
    input: ["text"],
    compat: { toolNamePrefix: "mcp__omp__" },
  });
  const museRequest = (stream = true) => ({
    model: "muse-code/muse-ember-1.0",
    stream,
    messages: [{ role: "user", content: "Close the goal" }],
    tools: [
      {
        type: "function",
        function: {
          name: "goal",
          parameters: {
            type: "object",
            properties: { op: { type: "string", enum: ["create", "get", "complete", "pause", "resume", "drop"] } },
            required: ["op"],
          },
        },
      },
      { type: "function", function: { name: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
    ],
  });

  const collectChatSse = async (response) => {
    expect(response.status).toBe(200);
    const text = await response.text();
    const calls = new Map();
    let finishReason = null;
    for (const block of text.split(/\r?\n\r?\n/)) {
      const dataLine = block.split(/\r?\n/).find(l => l.startsWith("data:"));
      if (!dataLine) continue;
      const payload = dataLine.slice(5).trimStart();
      if (payload === "[DONE]") continue;
      const chunk = JSON.parse(payload);
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      for (const tc of choice.delta?.tool_calls ?? []) {
        const current = calls.get(tc.index) ?? { index: tc.index, id: "", name: "", arguments: "" };
        if (tc.id) current.id += tc.id;
        if (tc.function?.name) current.name += tc.function.name;
        if (typeof tc.function?.arguments === "string") current.arguments += tc.function.arguments;
        calls.set(tc.index, current);
      }
    }
    return {
      finishReason,
      toolCalls: [...calls.values()].sort((a, b) => a.index - b.index),
    };
  };

  const decodeMuse = (events, stream = true, extra = {}) => decodeUpstream({
    path: "/v1/chat/completions",
    request: museRequest(stream),
    recipe: museRecipe,
    body: new Response(sse(events)).body,
    headers: [["content-type", "text/event-stream"]],
    ...extra,
  });


  test("distinguishes unreported Responses cache usage from an explicit zero", async () => {
    const terminal = responseEvents.at(-1);
    const totals = { input_tokens: 512, output_tokens: 3, total_tokens: 515 };
    for (const [usage, cached] of [
      [undefined, undefined],
      [totals, undefined],
      [{ ...totals, input_tokens_details: { cached_tokens: null } }, undefined],
      [{ ...totals, input_tokens_details: { cached_tokens: 0 } }, 0],
      [{ ...totals, input_tokens_details: { cached_tokens: 128 } }, 128],
      [{ ...totals, prompt_cache_hit_tokens: 128 }, 128],
    ]) {
      for (const stream of [false, true]) {
        const request = { ...museRequest(stream), stream_options: { include_usage: true } };
        const events = [...responseEvents.slice(0, -1), { ...terminal, response: { ...terminal.response, usage } }];
        const response = await decodeMuse(events, stream, { request });
        const reported = stream
          ? (await response.text()).split("\n").filter(line => line.startsWith("data: {"))
              .map(line => JSON.parse(line.slice(6))).find(event => event.usage)?.usage
          : (await response.json()).usage;
        if (usage === undefined) expect(reported).toBeUndefined();
        else {
          expect(reported.prompt_tokens).toBe(512);
          expect(reported.completion_tokens).toBe(3);
          if (cached === undefined) expect(reported).not.toHaveProperty("prompt_tokens_details");
          else expect(reported.prompt_tokens_details.cached_tokens).toBe(cached);
        }
      }
    }
  });
  test("recovers terminal Responses calls without duplicating streamed calls", async () => {
    const first = { type: "function_call", id: "fc_a", call_id: "call_a", name: "mcp__omp__goal", arguments: '{"op":"get"}' };
    const second = { type: "function_call", id: "fc_b", call_id: "call_b", name: "mcp__omp__read", arguments: '{"path":"file"}' };
    const terminal = output => ({ type: "response.completed", response: { id: "resp_terminal", status: "completed", output } });
    const cases = [
      { events: [...responseEvents.slice(0, -1), terminal([messageItem, first])], expected: [first] },
      { events: [{ type: "response.output_item.added", output_index: 0, item: { ...first, arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: 0, item_id: first.id, delta: first.arguments },
        { type: "response.output_item.done", output_index: 0, item: first }, terminal([first, second])], expected: [first, second] },
      { events: [{ type: "response.output_item.added", output_index: 0, item: { ...first, arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: 0, item_id: first.id, delta: '{"op":' }, terminal([first])], expected: [first] },
      { events: [{ type: "response.output_item.done", output_index: 0, item: first }, terminal([second])], expected: [first, second] },
      { events: [{ type: "response.output_item.done", output_index: 0, item: first }, terminal([{ ...second, id: first.id }])], expected: [first, { ...second, id: first.id }] },
      { events: [{ type: "response.output_item.done", output_index: 0, item: first }, terminal([{ ...second, call_id: first.call_id }])], expected: [first, { ...second, call_id: first.call_id }] },
      { events: [{ type: "response.output_item.done", output_index: 0, item: first }, terminal([{ ...second, id: undefined }])], expected: [first, { ...second, id: undefined }] },
      { events: [{ type: "response.output_item.added", output_index: 4, item: { ...first, arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: 4, item_id: first.id, delta: '{"op":' }, terminal([first])], expected: [first] },
      { events: [{ type: "response.output_item.done", output_index: 0, item: first }, terminal([{ ...first, id: undefined }])], expected: [first] },
      { events: [terminal([{ ...first, arguments: "" }])], expected: [{ ...first, arguments: "{}" }] },
      { events: [{ type: "response.incomplete", response: { id: "resp_terminal", status: "incomplete", output: [first] } }], expected: [first], finish: "length" },
    ];
    for (const { events, expected, finish = "tool_calls" } of cases) {
      const response = await decodeMuse(events);
      const text = await response.text();
      expect(text).toContain("data: [DONE]");
      const result = await collectChatSse(new Response(text));
      expect(result.finishReason).toBe(finish);
      const calls = result.toolCalls.map(call => ({ id: call.id, name: call.name, arguments: JSON.parse(call.arguments) }));
      expect(calls.map(({ name, arguments: args }) => ({ name, arguments: args }))).toEqual(
        expected.map(call => ({ name: call.name.replace("mcp__omp__", ""), arguments: JSON.parse(call.arguments) })),
      );
      for (let i = 0; i < expected.length; i++) {
        if (expected[i].id) expect(calls[i].id).toBe(`${expected[i].call_id}|${expected[i].id}`);
        else expect(calls[i].id.startsWith(`${expected[i].call_id}|`)).toBe(true);
      }
    }
    const text = await (await decodeMuse(responseEvents)).text();
    expect(text).toContain("data: [DONE]");
    expect((await collectChatSse(new Response(text))).finishReason).toBe("stop");
  });

  test("recovers custom and computer calls from terminal output", async () => {
    const custom = { type: "custom_tool_call", id: "custom_1", call_id: "call_custom", name: "apply_patch", input: "patch body" };
    const computer = { type: "computer_call", id: "computer_1", call_id: "call_computer", action: { type: "click", x: 1, y: 2 }, pending_safety_checks: [] };
    const terminal = (output, incomplete = false) => ({ type: incomplete ? "response.incomplete" : "response.completed", response: { status: incomplete ? "incomplete" : "completed", output } });
    const done = (item, output_index) => ({ type: "response.output_item.done", output_index, item });
    const added = (item, output_index) => ({ type: "response.output_item.added", output_index, item: item.type === "custom_tool_call" ? { ...item, input: "" } : item });
    const cases = [
      [terminal([custom, computer])],
      [added(custom, 0), added(computer, 1), terminal([custom, computer])],
      [added(custom, 0), { type: "response.custom_tool_call_input.delta", output_index: 0, item_id: custom.id, delta: "patch " }, { type: "response.custom_tool_call_input.delta", output_index: 0, item_id: custom.id, delta: "body" }, terminal([custom])],
      [done(custom, 0), terminal([custom, computer])],
      [done(computer, 0), terminal([computer, custom], true)],
      [done(custom, 0), terminal([custom, { ...custom, call_id: "other_call" }])],
      [done(computer, 0), terminal([computer, { ...computer, id: "other_item" }])],
    ];
    for (const events of cases) {
      for (const stream of [false, true]) {
        const response = await decodeMuse(events, stream);
        const calls = stream ? (await collectChatSse(response)).toolCalls.map(c => ({ id: c.id, name: c.name, args: JSON.parse(c.arguments) }))
          : (await response.json()).choices[0].message.tool_calls.map(c => ({ id: c.id, name: c.function.name, args: JSON.parse(c.function.arguments) }));
        const output = events.at(-1).response.output;
        expect(calls.map(c => c.id)).toEqual(output.map(c => `${c.call_id}|${c.id}`));
        expect(calls.map(c => c.name)).toEqual(output.map(c => c.type === "computer_call" ? "computer" : "apply_patch"));
        expect(calls.map(c => c.args)).toEqual(output.map(c => c.type === "computer_call" ? {} : { input: "patch body" }));
      }
    }
  });

  test("trace summary preserves response.failed error details", async () => {
    const prior = process.env.ZPROXY_OMP_TRACE, write = process.stderr.write, lines = [];
    process.env.ZPROXY_OMP_TRACE = "1";
    process.stderr.write = chunk => { lines.push(String(chunk)); return true; };
    const upstreamError = { code: "fixture_code", type: "fixture_type", message: "unredacted error body" };
    try {
      const response = await decodeMuse([{ type: "response.failed", response: { status: "failed", error: upstreamError } }], false);
      await response.text();
    } finally { process.stderr.write = write; if (prior === undefined) delete process.env.ZPROXY_OMP_TRACE; else process.env.ZPROXY_OMP_TRACE = prior; }
    const summary = JSON.parse(lines.find(line => line.startsWith("zproxy-omp trace ")).slice("zproxy-omp trace ".length));
    expect(summary.upstreamError).toEqual(upstreamError);
  });

  test("trace captures terminal computer recovery and accurate counts", async () => {
    const prior = process.env.ZPROXY_OMP_TRACE;
    const write = process.stderr.write;
    const lines = [];
    process.env.ZPROXY_OMP_TRACE = "1";
    process.stderr.write = chunk => { lines.push(String(chunk)); return true; };
    try {
      const computer = { type: "computer_call", id: "computer_trace", call_id: "call_trace", action: { type: "click", x: 1, y: 2 }, pending_safety_checks: [] };
      const result = await collectChatSse(await decodeMuse([{ type: "response.completed", response: { status: "completed", output: [computer] } }], true));
      expect(result.finishReason).toBe("tool_calls");
    } finally { process.stderr.write = write; if (prior === undefined) delete process.env.ZPROXY_OMP_TRACE; else process.env.ZPROXY_OMP_TRACE = prior; }
    const summary = JSON.parse(lines.find(line => line.startsWith("zproxy-omp trace ")).slice("zproxy-omp trace ".length));
    expect(summary.upstreamToolCalls).toHaveLength(1);
    expect(summary.irToolCount).toBe(1);
    expect(summary.irStopReason).toBe("toolUse");
    let records;
    for (let i = 0; i < 100; i++) {
      try { records = (await readFile(summary.traceFile, "utf8")).trim().split("\n").map(JSON.parse); if (records.some(row => row.type === "summary")) break; } catch {}
      await Bun.sleep(10);
    }
    expect(records.some(row => row.type === "normalized_sse_event" && row.event.item?.type === "computer_call")).toBe(true);
    expect(records.some(row => row.type === "ir_event" && row.stage === "output")).toBe(true);
    expect(records.some(row => row.type === "downstream_chunk")).toBe(true);
  });

  test("does not apply SSE terminal recovery to non-SSE bodies", async () => {
    const payload = JSON.stringify({ type: "response.completed", response: { status: "completed", output: [{ type: "custom_tool_call", id: "c", call_id: "call", name: "apply_patch", input: "body" }] } });
    const response = await decodeMuse([], false, { body: new Response(payload).body, headers: [["content-type", "application/json"]] });
    expect(response.status).toBe(502);
    expect((await response.json()).error).toBeDefined();
  });

  test("preserves standard Responses tool call IDs without hashing while shortening oversized IDs", () => {
    const responsesId = "call_01a2305e23d777439e95987284d6642a|fc_01a2305e23d777439e95987284d6642a";
    const hugeId = "call_with_a_long_shared_prefix_".repeat(4);
    const normalized = normalizeOpenAIRequest("/v1/chat/completions", {
      model: "muse-code/muse-ember-1.0",
      messages: [
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: responsesId, type: "function", function: { name: "goal", arguments: '{"op":"get"}' } },
            { id: hugeId, type: "function", function: { name: "read", arguments: '{"path":"a"}' } },
          ],
        },
        { role: "tool", tool_call_id: responsesId, content: "active" },
        { role: "tool", tool_call_id: hugeId, content: "ok" },
      ],
    });
    expect(normalized.messages[0].tool_calls[0].id).toBe(responsesId);
    expect(normalized.messages[1].tool_call_id).toBe(responsesId);
    expect(normalized.messages[0].tool_calls[1].id).toBe(shortToolId(hugeId));
    expect(normalized.messages[2].tool_call_id).toBe(shortToolId(hugeId));
  });

  test("decodes live-shaped Meta Responses SSE with reasoning, text, _goal tool call, and subscription_usage", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_meta", status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } },
      { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } },
      { type: "response.output_item.added", output_index: 1, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } },
      { type: "response.content_part.added", output_index: 1, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "Closing your goal now." },
      { type: "response.output_item.done", output_index: 1, item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Closing your goal now.", annotations: [] }] } },
      { type: "response.output_item.added", output_index: 2, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "mcp__omp__goal", arguments: "" } },
      { type: "response.function_call_arguments.delta", output_index: 2, item_id: "fc_1", delta: '{"op":"complete"}' },
      { type: "response.function_call_arguments.done", output_index: 2, item_id: "fc_1", name: "mcp__omp__goal", arguments: '{"op":"complete"}' },
      { type: "response.output_item.done", output_index: 2, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "mcp__omp__goal", arguments: '{"op":"complete"}' } },
      { type: "response.completed", response: { id: "resp_meta", status: "completed", usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } },
      { type: "response.subscription_usage" },
      "[DONE]",
    ];
    const result = await collectChatSse(await decodeMuse(events, true));
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].name).toBe("goal");
    expect(result.toolCalls[0].id).toBe("call_1|fc_1");
    expect(JSON.parse(result.toolCalls[0].arguments)).toEqual({ op: "complete" });
  });

  test("preserves tool call when output_item.added is omitted via OMP wrapLeakedThinkingStream and IR guard", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_1" } },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "mcp__omp__goal", arguments: '{"op":"complete"}' },
      },
      { type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 10, output_tokens: 5 } } },
    ];
    const result = await collectChatSse(await decodeMuse(events, true));
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].name).toBe("goal");
    expect(JSON.parse(result.toolCalls[0].arguments)).toEqual({ op: "complete" });
  });

  test("preserves arguments when output_item.done is omitted before response.completed via IR guard", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_5" } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "fc_5", call_id: "call_5", name: "mcp__omp__goal", arguments: "" },
      },
      { type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_5", arguments: '{"op":"complete"}' },
      { type: "response.completed", response: { id: "resp_5", status: "completed" } },
    ];
    const result = await collectChatSse(await decodeMuse(events, true));
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].name).toBe("goal");
    expect(JSON.parse(result.toolCalls[0].arguments)).toEqual({ op: "complete" });
  });

  test("does not crash on null tool arguments in streaming or non-streaming mode", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_7" } },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "function_call", id: "fc_7", call_id: "call_7", name: "mcp__omp__read", arguments: "null" },
      },
      { type: "response.completed", response: { id: "resp_7", status: "completed" } },
    ];
    const streamed = await collectChatSse(await decodeMuse(events, true));
    expect(streamed.finishReason).toBe("tool_calls");
    expect(streamed.toolCalls).toHaveLength(1);
    expect(JSON.parse(streamed.toolCalls[0].arguments)).toEqual({});

    const nonStream = await (await decodeMuse(events, false)).json();
    expect(nonStream.choices[0].message.tool_calls).toHaveLength(1);
    expect(JSON.parse(nonStream.choices[0].message.tool_calls[0].function.arguments)).toEqual({});
  });

  test("preserves length stopReason when incomplete response has truncated JSON arguments", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_8" } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "fc_8", call_id: "call_8", name: "mcp__omp__read", arguments: "" },
      },
      { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_8", delta: '{"path":"trunc' },
      {
        type: "response.incomplete",
        response: { id: "resp_8", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
      },
    ];
    const result = await collectChatSse(await decodeMuse(events, true));
    expect(result.finishReason).toBe("length");
  });

  test("an unwritable trace directory does not affect a completion", async () => {
    const prior = process.env.ZPROXY_OMP_TRACE, priorDir = process.env.ZPROXY_OMP_TRACE_DIR;
    const blockerDir = await mkdtemp(join(shortTempRoot(), "zpx-trace-blk-"));
    const blocker = join(blockerDir, "not-a-dir-blocker");
    await Bun.write(blocker, "file");
    process.env.ZPROXY_OMP_TRACE = "1";
    process.env.ZPROXY_OMP_TRACE_DIR = join(blocker, "not-a-directory");
    try {
      const response = await raw("openai-completions", sse(chatEvents));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Hello");
    } finally {
      if (prior === undefined) delete process.env.ZPROXY_OMP_TRACE; else process.env.ZPROXY_OMP_TRACE = prior;
      if (priorDir === undefined) delete process.env.ZPROXY_OMP_TRACE_DIR; else process.env.ZPROXY_OMP_TRACE_DIR = priorDir;
      await rm(blockerDir, { recursive: true, force: true });
    }
  });

  test("ZPROXY_OMP_TRACE=1 records full upstream and downstream frames", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_trace_1", status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", phase: "commentary", role: "assistant", status: "in_progress", content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "SECRET_PROMPT_TEXT" },
      { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", phase: "commentary", role: "assistant", status: "completed", content: [{ type: "output_text", text: "SECRET_PROMPT_TEXT", annotations: [] }] } },
      { type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "fc_t1", call_id: "call_t1", name: "mcp__omp__goal", arguments: "" } },
      { type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_t1", delta: '{"op":"complete"}' },
      { type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "fc_t1", call_id: "call_t1", name: "mcp__omp__goal", arguments: '{"op":"complete"}' } },
      { type: "response.completed", response: { id: "resp_trace_1", status: "completed", output: [{ type: "function_call", id: "fc_t1", call_id: "call_t1", name: "mcp__omp__goal", arguments: '{"op":"complete"}' }] } },
    ];
    const lines = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    const prev = process.env.ZPROXY_OMP_TRACE;
    process.env.ZPROXY_OMP_TRACE = "1";
    process.stderr.write = (chunk, ...rest) => {
      lines.push(String(chunk));
      return true;
    };
    try {
      const result = await collectChatSse(await decodeMuse(events, true, { metadata: { requestId: "reqtrace123" } }));
      expect(result.finishReason).toBe("tool_calls");
    } finally {
      process.stderr.write = origWrite;
      if (prev === undefined) delete process.env.ZPROXY_OMP_TRACE;
      else process.env.ZPROXY_OMP_TRACE = prev;
    }
    const traceLine = lines.find(l => l.startsWith("zproxy-omp trace "));
    expect(traceLine).toBeDefined();
    expect(traceLine).not.toContain("SECRET_PROMPT_TEXT");
    const parsed = JSON.parse(traceLine.slice("zproxy-omp trace ".length));
    expect(parsed.requestId).toBe("reqtrace123");
    expect(parsed.chatId).toMatch(/^chatcmpl-/);
    expect(parsed.upstreamResponseId).toBe("resp_trace_1");
    expect(parsed.upstreamPhases).toEqual(["commentary"]);
    expect(parsed.upstreamToolCalls).toEqual([{ id: "fc_t1", callId: "call_t1", name: "mcp__omp__goal", deltaBytes: 17, argsLen: 17, validJson: true }]);
    expect(parsed.downstreamFinishReason).toBe("tool_calls");
    expect(parsed.downstreamToolCalls).toEqual([{ index: 0, id: "call_t1|fc_t1", name: "goal", argsLen: 17, validJson: true }]);
    expect(parsed.sawDone).toBe(true);
    expect(parsed.irToolCount).toBe(1);
    expect(parsed.irStopReason).toBe("toolUse");
    let records;
    for (let i = 0; i < 100; i++) {
      try {
        records = (await readFile(parsed.traceFile, "utf8")).trim().split("\n").map(JSON.parse);
        if (records.some(row => row.type === "summary")) break;
      } catch {}
      await Bun.sleep(10);
    }
    expect(records.some(row => row.type === "upstream_raw_chunk" && row.chunk.includes("SECRET_PROMPT_TEXT"))).toBe(true);
    expect(records.some(row => row.type === "ir_event")).toBe(true);
    expect(records.some(row => row.type === "downstream_chunk")).toBe(true);
  });

  test("prevents tool calls from interleaving with streamed or done-tail text on Responses streams", async () => {
    const parseSseFrames = async (response) => {
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
      return text
        .split(/\r?\n\r?\n/)
        .filter(block => block.startsWith("data: {"))
        .map(block => JSON.parse(block.slice(6)));
    };
    const cases = [
      {
        name: "interleaved output_text.delta after function_call",
        expectedText: "Model选型判断：本次不直接写代码，先查 Kanban 队列。",
        events: [
          { type: "response.created", response: { id: "resp_il_1", status: "in_progress", output: [] } },
          { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } },
          { type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
          { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Model选型判断：本次不直" },
          { type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "mcp__omp__goal", arguments: "" } },
          { type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_1", delta: '{"op":"get"}' },
          { type: "response.function_call_arguments.done", output_index: 1, item_id: "fc_1", name: "mcp__omp__goal", arguments: '{"op":"get"}' },
          { type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "mcp__omp__goal", arguments: '{"op":"get"}' } },
          { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "接写代码，先查 Kanban 队列。" },
          { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Model选型判断：本次不直接写代码，先查 Kanban 队列。", annotations: [] }] } },
          { type: "response.completed", response: { id: "resp_il_1", status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
        ],
      },
      {
        name: "un-streamed tail in output_item.done after function_call",
        expectedText: "Verified done — consuming report and replying to user.",
        events: [
          { type: "response.created", response: { id: "resp_il_2", status: "in_progress", output: [] } },
          { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_2", role: "assistant", status: "in_progress", content: [] } },
          { type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
          { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Verified done — consuming report and" },
          { type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "fc_2", call_id: "call_2", name: "mcp__omp__goal", arguments: "" } },
          { type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_2", delta: '{"op":"get"}' },
          { type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "fc_2", call_id: "call_2", name: "mcp__omp__goal", arguments: '{"op":"get"}' } },
          { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Verified done — consuming report and replying to user.", annotations: [] }] } },
          { type: "response.completed", response: { id: "resp_il_2", status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
        ],
      },
    ];
    for (const tc of cases) {
      for (const reasoningOrder of [false, true]) {
        const frames = await parseSseFrames(await decodeMuse(tc.events, true, { reasoningOrder }));
        let content = "";
        let lastContentFrame = -1;
        let firstToolFrame = Infinity;
        let finishReason = null;
        let toolArgs = "";
        let toolName = "";
        for (let i = 0; i < frames.length; i++) {
          const choice = frames[i].choices?.[0];
          if (!choice) continue;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          if (typeof choice.delta?.content === "string") {
            content += choice.delta.content;
            lastContentFrame = i;
          }
          for (const call of choice.delta?.tool_calls ?? []) {
            if (i < firstToolFrame) firstToolFrame = i;
            if (call.function?.name) toolName += call.function.name;
            if (typeof call.function?.arguments === "string") toolArgs += call.function.arguments;
          }
        }
        expect(content).toBe(tc.expectedText);
        expect(lastContentFrame).toBeGreaterThanOrEqual(0);
        expect(firstToolFrame).toBeGreaterThan(lastContentFrame);
        expect(toolName).toBe("goal");
        expect(JSON.parse(toolArgs)).toEqual({ op: "get" });
        expect(finishReason).toBe("tool_calls");
      }
    }
  });

  test("groups interleaved parallel tool calls contiguously after thinking and text", async () => {
    const tools = [
      { type: "function", function: { name: "first_tool", parameters: { type: "object", properties: {} } } },
      { type: "function", function: { name: "second_tool", parameters: { type: "object", properties: {} } } },
    ];
    const wire = sse([
      { choices: [{ index: 0, delta: { content: "PartA-" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "first_tool", arguments: '{"a":' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { reasoning_content: "Think1-" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "second_tool", arguments: '{"b":' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "PartB" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { reasoning_content: "Think2" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: "2}" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 } },
      "[DONE]",
    ]);
    for (const reasoningOrder of [false, true]) {
      const response = await raw("openai-completions", wire, { ...chatRequest, stream: true, tools }, { reasoningOrder });
      const text = await response.text();
      const frames = text.split("\n\n").filter(frame => frame.startsWith("data: {")).map(frame => JSON.parse(frame.slice(6)));
      let lastReasoning = -1;
      let firstContent = Infinity;
      let lastContent = -1;
      const toolFrames = new Map();
      const toolArgs = new Map();
      let combinedReasoning = "";
      let combinedContent = "";
      for (let i = 0; i < frames.length; i++) {
        const delta = frames[i].choices?.[0]?.delta;
        if (!delta) continue;
        if (typeof delta.reasoning_content === "string") {
          combinedReasoning += delta.reasoning_content;
          lastReasoning = i;
        }
        if (typeof delta.content === "string") {
          combinedContent += delta.content;
          if (i < firstContent) firstContent = i;
          lastContent = i;
        }
        for (const call of delta.tool_calls ?? []) {
          const indices = toolFrames.get(call.index) ?? [];
          indices.push(i);
          toolFrames.set(call.index, indices);
          toolArgs.set(call.index, (toolArgs.get(call.index) ?? "") + (call.function?.arguments ?? ""));
        }
      }
      expect(combinedReasoning).toBe("Think1-Think2");
      expect(combinedContent).toBe("PartA-PartB");
      const firstTool0 = Math.min(...toolFrames.get(0));
      const lastTool0 = Math.max(...toolFrames.get(0));
      const firstTool1 = Math.min(...toolFrames.get(1));
      expect(firstTool0).toBeGreaterThan(lastContent);
      expect(firstTool0).toBeGreaterThan(lastReasoning);
      expect(firstTool1).toBeGreaterThan(lastTool0);
      if (reasoningOrder) expect(firstContent).toBeGreaterThan(lastReasoning);
      expect(JSON.parse(toolArgs.get(0))).toEqual({ a: 1 });
      expect(JSON.parse(toolArgs.get(1))).toEqual({ b: 2 });
    }
  });

  test("enforces the tool-order buffer limit when reasoningOrder is disabled", async () => {
    const blob = "z".repeat(40_000);
    const tools = [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }];
    const streamedWire = sse([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_big", type: "function", function: { name: "lookup", arguments: '{"blob":"' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: blob } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }, "[DONE]",
    ]);
    const streamedRes = await raw("openai-completions", streamedWire, { ...chatRequest, stream: true, tools }, { reasoningOrder: false, maxVisibleBytes: 70 * 1024 });
    expect(await streamedRes.text()).toContain("tool-order buffer exceeds");

    const doneOnlyEvents = [
      { type: "response.created", response: { id: "resp_big" } },
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_big", call_id: "call_big", name: "mcp__omp__read", arguments: JSON.stringify({ path: blob }) } },
      { type: "response.completed", response: { id: "resp_big", status: "completed" } },
    ];
    const doneOnlyRes = await decodeMuse(doneOnlyEvents, true, { reasoningOrder: false, maxVisibleBytes: 20 * 1024 });
    expect(await doneOnlyRes.text()).toContain("tool-order buffer exceeds");
  });
});
