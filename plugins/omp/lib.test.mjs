// Adversarial unit & contract tests for the 9 zero-reverse-dependency primitives in plugins/omp/lib/.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";

import {
  PRIVATE_HEADERS,
  PRIVATE_RESPONSE_HEADERS,
  SAFE_RESPONSE_HEADERS,
  dropPrivateHeaders,
  isDecodeResponse,
  isPassthroughResponse,
  pickSafeHeaders,
  preserveResponseUrl,
  sanitizeModelAlias,
} from "./lib/headers.mjs";
import {
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_MAX_EVENT_BYTES,
  createSseScanner,
  isEventStream,
  parseSseFrame,
  rebuildResponse,
  serializeSseFrame,
  streamingHeaders,
  transformSseStream,
} from "./lib/sse.mjs";
import {
  abortable,
  readBoundedBytes,
  readBoundedJson,
  readBoundedText,
  replayPrefixedStream,
  stopAbortError,
  streamBytes,
  timeoutRead,
  wrapManagedStream,
} from "./lib/streams.mjs";
import {
  MAX_DECODE_METADATA_BYTES,
  createFramedStream,
  createPrefixReader,
  encodeLengthPrefixedJson,
  packDecodeResponse,
  readLengthPrefixedJson,
  unpackDecodeResponse,
} from "./lib/decode-frame.mjs";
import {
  ERROR_SNIPPET_BYTES,
  INVALID_PROMPT_SAFETY_NOTE,
  MAX_ERROR_DETAIL_CHARS,
  OVERFLOW_TEXT,
  TIMEOUT_TEXT,
  classifyThrownError,
  errorSnippet,
  extractErrorText,
  inspectJson200Error,
  isInvalidPromptErrorText,
  isInvalidPromptValue,
  openaiErrorResponse,
  quotaWording,
  redactErrorText,
} from "./lib/errors.mjs";
import {
  IMAGE_DETAILS,
  INLINE_IMAGE_RE,
  MAX_INLINE_IMAGE_BYTES,
  validateInlineImageUrl,
} from "./lib/media.mjs";
import {
  createByteUsageTap,
  createUsageTap,
  mergeUsage,
  tokenAccounting,
  usageFromJsonTail,
} from "./lib/usage.mjs";
import {
  createPrivateSocketProcess,
  parseIpcEndpoint,
  readWorkerJson,
  shortTempRoot,
  unixHttpRequest,
  verifyIpcToken,
} from "./lib/worker-process.mjs";
import {
  buildXmlDialectContext,
  canonicalizeXmlAssistantMessage,
  createCanonicalAssistantMap,
  normalizeInbandToolEvents,
  normalizeInbandToolStream,
  resolveXmlToolChoice,
} from "./lib/xml-dialect.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesOf(text) {
  return encoder.encode(text);
}

function concatBytes(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function chunkedStream(chunks, { onCancel, errorAfterIndex } = {}) {
  let index = 0;
  let cancelled = false;
  let cancelReason;
  const stream = new ReadableStream({
    pull(controller) {
      if (errorAfterIndex !== undefined && index === errorAfterIndex) {
        controller.error(new Error("upstream chunk boom"));
        return;
      }
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      const next = chunks[index++];
      controller.enqueue(typeof next === "string" ? bytesOf(next) : next);
    },
    cancel(reason) {
      cancelled = true;
      cancelReason = reason;
      onCancel?.(reason);
    },
  });
  return {
    stream,
    get cancelled() { return cancelled; },
    get cancelReason() { return cancelReason; },
    get pulled() { return index; },
  };
}

function splitBytes(bytes, sizes) {
  const parts = [];
  let offset = 0;
  let idx = 0;
  while (offset < bytes.byteLength) {
    const size = sizes[idx % sizes.length];
    idx++;
    parts.push(bytes.subarray(offset, Math.min(bytes.byteLength, offset + size)));
    offset += size;
  }
  return parts;
}

async function readAllBytes(stream) {
  const chunks = [];
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks);
}

// ---------------------------------------------------------------------------
// 1. lib/headers.mjs
// ---------------------------------------------------------------------------
describe("lib/headers.mjs", () => {
  test("exports frozen canonical header allowlists and private header constants", () => {
    expect(SAFE_RESPONSE_HEADERS).toEqual(["content-type", "cache-control", "retry-after"]);
    expect(Object.isFrozen(SAFE_RESPONSE_HEADERS)).toBe(true);
    expect(PRIVATE_RESPONSE_HEADERS).toContain("x-zproxy-refusal");
    expect(Object.isFrozen(PRIVATE_RESPONSE_HEADERS)).toBe(true);
    expect(Object.isFrozen(PRIVATE_HEADERS)).toBe(true);
    expect(PRIVATE_HEADERS.DECODE).toBe("x-zproxy-decode");
    expect(PRIVATE_HEADERS.PASSTHROUGH).toBe("x-zproxy-passthrough");
    expect(PRIVATE_HEADERS.REFUSAL).toBe("x-zproxy-refusal");
    expect(PRIVATE_HEADERS.PRIVATE_METADATA).toBe("x-zproxy-private-metadata");
    expect(PRIVATE_HEADERS.PRIVATE_PROBE).toBe("x-zproxy-private-probe");
    expect(PRIVATE_HEADERS.USER_ID).toBe("x-zproxy-user-id");
    expect(PRIVATE_HEADERS.USER_NICKNAME).toBe("x-zproxy-user-nickname");
    expect(PRIVATE_HEADERS.FORGE_SOCKET).toBe("x-zproxy-forge-socket");
    expect(PRIVATE_HEADERS.FORGE_ID).toBe("x-zproxy-forge-id");
  });

  test("pickSafeHeaders passes through upstream/router response headers by denylist and strips secrets/private headers", () => {
    const source = new Headers({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      "Retry-After": "42",
      "X-Request-Id": "req-abc-123",
      "Anthropic-Ratelimit-Requests-Remaining": "99",
      "Stencil-Limit-5h-Used": "12",
      "X-Lazy-Router-Unit": "stencil/deepseek",
      Authorization: "Bearer super-secret-token",
      "Set-Cookie": "sid=topsecret; HttpOnly",
      "X-Api-Key": "sk-secret-key",
      "X-Provider-Account": "acct-secret",
      "X-Decoder": "untrusted",
      "X-Zproxy-Refusal": "account_banned",
      "X-Zproxy-Private-Metadata": "eyJmb28iOiJiYXIifQ",
      "X-Zproxy-Decode": "1",
    });

    const safeOnly = pickSafeHeaders(source);
    expect(safeOnly.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(safeOnly.get("cache-control")).toBe("no-cache");
    expect(safeOnly.get("retry-after")).toBe("42");
    expect(safeOnly.get("x-request-id")).toBe("req-abc-123");
    expect(safeOnly.get("anthropic-ratelimit-requests-remaining")).toBe("99");
    expect(safeOnly.get("stencil-limit-5h-used")).toBe("12");
    expect(safeOnly.get("x-lazy-router-unit")).toBe("stencil/deepseek");
    for (const forbidden of [
      "authorization",
      "set-cookie",
      "x-api-key",
      "x-provider-account",
      "x-decoder",
      "x-zproxy-refusal",
      "x-zproxy-private-metadata",
      "x-zproxy-decode",
    ]) {
      expect(safeOnly.has(forbidden)).toBe(false);
    }
    // Must not mutate source headers.
    expect(source.get("authorization")).toBe("Bearer super-secret-token");

    // Explicit extra header forwarding/setting must still strip every secret.
    const withExtra = pickSafeHeaders(source, { "x-zproxy-decode": "1" });
    expect(withExtra.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(withExtra.get("x-request-id")).toBe("req-abc-123");
    expect(withExtra.get("x-zproxy-decode")).toBe("1");
    for (const forbidden of ["authorization", "set-cookie", "x-api-key", "x-provider-account", "x-decoder", "x-zproxy-refusal"]) {
      expect(withExtra.has(forbidden)).toBe(false);
    }
  });

  test("sanitizeModelAlias enforces UTF-8 byte cap (<=128) and C0/C1 control rejection", () => {
    const cases = [
      ["plain ascii", "lazy/pro-v2", "lazy/pro-v2"],
      ["exact 128 ascii bytes", "a".repeat(128), "a".repeat(128)],
      ["129 ascii bytes rejected", "a".repeat(129), ""],
      ["42 3-byte CJK chars (126 bytes)", "界".repeat(42), "界".repeat(42)],
      ["42 CJK + 2 ascii (128 bytes)", "界".repeat(42) + "ab", "界".repeat(42) + "ab"],
      ["42 CJK + 3 ascii (129 bytes)", "界".repeat(42) + "abc", ""],
      ["43 3-byte CJK chars (129 bytes, defeats .length shortcut)", "界".repeat(43), ""],
      ["32 4-byte emoji (128 bytes)", "🚀".repeat(32), "🚀".repeat(32)],
      ["33 4-byte emoji (132 bytes)", "🚀".repeat(33), ""],
      ["NUL control char", "model\u0000x", ""],
      ["CR control char", "model\rx", ""],
      ["LF control char", "model\nx", ""],
      ["US 0x1F control char", "model\u001fx", ""],
      ["DEL 0x7F control char", "model\u007fx", ""],
      ["C1 NEL 0x85 control char", "model\u0085x", ""],
      ["C1 0x9F control char", "model\u009fx", ""],
      ["empty string", "", ""],
      ["null", null, ""],
      ["undefined", undefined, ""],
      ["number", 123, ""],
      ["object", { id: "x" }, ""],
    ];
    for (const [label, input, expected] of cases) {
      expect(sanitizeModelAlias(input), label).toBe(expected);
    }
  });

  test("isDecodeResponse, isPassthroughResponse, dropPrivateHeaders, and preserveResponseUrl enforce exact semantics", async () => {
    expect(isDecodeResponse(new Response("ok", { headers: { "X-Zproxy-Decode": "1" } }))).toBe(true);
    expect(isDecodeResponse(new Response("ok", { headers: { "x-zproxy-decode": "0" } }))).toBe(false);
    expect(isDecodeResponse(new Response("ok"))).toBe(false);
    expect(isDecodeResponse(null)).toBe(false);

    expect(isPassthroughResponse(new Response("ok", { headers: { "X-Zproxy-Passthrough": "1" } }))).toBe(true);
    expect(isPassthroughResponse(new Response("ok", { headers: { "x-zproxy-passthrough": "true" } }))).toBe(false);
    expect(isPassthroughResponse(undefined)).toBe(false);

    // Zero-copy identity return when no private response headers exist.
    const clean = new Response("clean-body", { status: 201, headers: { "content-type": "text/plain" } });
    expect(dropPrivateHeaders(clean)).toBe(clean);

    // Strips x-zproxy-refusal while preserving status, safe headers, and body.
    const tagged = new Response("refused-body", {
      status: 202,
      statusText: "Accepted",
      headers: { "content-type": "application/json", "x-zproxy-refusal": "tos", "x-zproxy-decode": "1" },
    });
    const stripped = dropPrivateHeaders(tagged);
    expect(stripped).not.toBe(tagged);
    expect(stripped.status).toBe(202);
    expect(stripped.headers.has("x-zproxy-refusal")).toBe(false);
    expect(stripped.headers.get("content-type")).toBe("application/json");
    expect(stripped.headers.get("x-zproxy-decode")).toBe("1");
    expect(await stripped.text()).toBe("refused-body");

    // preserveResponseUrl mutates Response.url safely and tolerates frozen objects / empty URLs.
    const rebuilt = new Response("ok");
    expect(preserveResponseUrl(rebuilt, "https://api.example.test/v1/chat/completions")).toBe(rebuilt);
    expect(rebuilt.url).toBe("https://api.example.test/v1/chat/completions");
    expect(preserveResponseUrl(rebuilt, "")).toBe(rebuilt);
    expect(rebuilt.url).toBe("https://api.example.test/v1/chat/completions");
    const frozen = Object.freeze(new Response("frozen"));
    expect(() => preserveResponseUrl(frozen, "https://api.example.test/frozen")).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 2. lib/sse.mjs
// ---------------------------------------------------------------------------
describe("lib/sse.mjs", () => {
  test("exports bounded defaults, isEventStream, and streamingHeaders invariants", () => {
    expect(DEFAULT_MAX_EVENT_BYTES).toBe(1024 * 1024);
    expect(DEFAULT_MAX_BUFFER_BYTES).toBe(16 * 1024 * 1024);

    expect(isEventStream(new Response("data: ok\n\n", { headers: { "content-type": "TEXT/EVENT-STREAM; charset=utf-8" } }))).toBe(true);
    expect(isEventStream(new Response(null, { headers: { "content-type": "text/event-stream" } }))).toBe(false);
    expect(isEventStream(new Response("{}", { headers: { "content-type": "application/json" } }))).toBe(false);
    expect(isEventStream(null)).toBe(false);

    const h1 = streamingHeaders(new Headers({ "content-length": "99", "content-encoding": "gzip" }));
    expect(h1.has("content-length")).toBe(false);
    expect(h1.has("content-encoding")).toBe(false);
    expect(h1.get("x-accel-buffering")).toBe("no");
    expect(h1.get("cache-control")).toBe("no-cache, no-transform");

    const h2 = streamingHeaders(new Headers({ "cache-control": "private" }));
    expect(h2.get("cache-control")).toBe("private, no-transform");
    const h3 = streamingHeaders(new Headers({ "cache-control": "no-store, no-transform" }));
    expect(h3.get("cache-control")).toBe("no-store, no-transform");
  });

  test("parseSseFrame and serializeSseFrame handle [DONE] variants, comments, multi-line data, and JSON memoization", () => {
    const cases = [
      ["data:[DONE] without space", "data:[DONE]", { isDone: true, commentOnly: false, data: "[DONE]" }],
      ["data: [DONE] with space", "data: [DONE]", { isDone: true, commentOnly: false, data: "[DONE]" }],
      ["comment-only block", ": heartbeat\n: second", { isDone: false, commentOnly: true, data: "" }],
      ["multi-line data preserves extra leading space", "event: msg\nid: 7\ndata:  lead\ndata: line2", {
        isDone: false, commentOnly: false, event: "msg", id: "7", data: " lead\nline2",
      }],
      ["CRLF block", 'event: delta\r\ndata: {"a":1}', { isDone: false, commentOnly: false, event: "delta", data: '{"a":1}' }],
    ];
    for (const [label, raw, expected] of cases) {
      const parsed = parseSseFrame(raw);
      expect(parsed.isDone, label).toBe(expected.isDone);
      expect(parsed.commentOnly, label).toBe(expected.commentOnly);
      expect(parsed.data, label).toBe(expected.data);
      if (expected.event !== undefined) expect(parsed.event, label).toBe(expected.event);
      if (expected.id !== undefined) expect(parsed.id, label).toBe(expected.id);
    }

    const jsonFrame = parseSseFrame('data: {"ok":true}');
    const first = jsonFrame.json();
    expect(first).toEqual({ ok: true });
    expect(jsonFrame.json()).toBe(first);
    expect(parseSseFrame("data: {broken").json()).toBeUndefined();

    expect(serializeSseFrame({ event: "e", id: "1", data: "a\nb" })).toBe("event: e\nid: 1\ndata: a\ndata: b\n\n");
    expect(serializeSseFrame({ data: { x: 1 } })).toBe('data: {"x":1}\n\n');
    expect(serializeSseFrame({ lines: ["event: raw", "data: 1"], data: "ignored" })).toBe("event: raw\ndata: 1\n\n");
  });

  test("createSseScanner handles cross-chunk CRLF splits, split UTF-8 bytes, and strict RangeError byte caps", () => {
    const scanner = createSseScanner({ maxEventBytes: 64 });
    // Split \r\n\r\n right after the first \r, and split a 3-byte CJK character across chunks.
    const cjk = bytesOf("data: 界");
    expect(scanner.push("data: first\r")).toEqual([]);
    expect(scanner.pendingBytes).toBe(Buffer.byteLength("data: first") + 1);
    expect(scanner.push("\n\r\n")).toEqual(["data: first"]);
    expect(scanner.push(cjk.subarray(0, 7))).toEqual([]);
    expect(scanner.push(cjk.subarray(7))).toEqual([]);
    expect(scanner.push("\r")).toEqual([]);
    expect(scanner.push("\n\r\n")).toEqual(["data: 界"]);
    expect(scanner.flush()).toEqual([]);

    // Exact boundary passes; +1 byte throws RangeError immediately.
    const exact = createSseScanner({ maxEventBytes: 10 });
    expect(exact.push("0123456789\n\n")).toEqual(["0123456789"]);
    expect(() => exact.push("01234567890")).toThrow(RangeError);
  });

  test("transformSseStream rewrites/drops frames and rebuildResponse enforces null body on 204/205/304 + preserves url", async () => {
    const source = chunkedStream([
      ": comment\n\n",
      'data: {"n":1}\r',
      "\n\r\ndata:[DONE]\n\n",
    ]).stream;
    const out = transformSseStream(source, {
      onFrame(frame, emit) {
        if (frame.commentOnly) return;
        if (frame.isDone) emit("data: [DONE]\n\n");
        else emit(serializeSseFrame({ data: { n: frame.json().n + 10 } }));
      },
      onFlush(emit) {
        emit(": flushed\n\n");
      },
    });
    expect(decoder.decode(await readAllBytes(out))).toBe('data: {"n":11}\n\ndata: [DONE]\n\n: flushed\n\n');

    const base = new Response("body", {
      status: 200,
      headers: { "content-length": "4", "content-encoding": "zstd", "x-keep": "yes" },
    });
    preserveResponseUrl(base, "https://upstream.example/v1/responses");
    const rebuilt200 = rebuildResponse(base, "new-body");
    expect(rebuilt200.url).toBe("https://upstream.example/v1/responses");
    expect(rebuilt200.headers.has("content-length")).toBe(false);
    expect(rebuilt200.headers.has("content-encoding")).toBe(false);
    expect(rebuilt200.headers.get("x-keep")).toBe("yes");
    expect(await rebuilt200.text()).toBe("new-body");

    for (const status of [204, 205, 304]) {
      const noBody = rebuildResponse(base, "must-be-dropped", { status });
      expect(noBody.status).toBe(status);
      expect(noBody.body).toBeNull();
      expect(noBody.url).toBe("https://upstream.example/v1/responses");
    }
  });
});

// ---------------------------------------------------------------------------
// 3. lib/streams.mjs
// ---------------------------------------------------------------------------
describe("lib/streams.mjs", () => {
  test("stopAbortError, abortable, timeoutRead, and streamBytes enforce abort and stall guarantees", async () => {
    const err = stopAbortError();
    expect(err.name).toBe("AbortError");

    const ac1 = new AbortController();
    ac1.abort(new Error("pre-aborted"));
    await expect(abortable(ac1.signal)).rejects.toThrow("pre-aborted");

    const ac2 = new AbortController();
    const pendingAbort = abortable(ac2.signal);
    queueMicrotask(() => ac2.abort(new Error("mid-flight-abort")));
    await expect(pendingAbort).rejects.toThrow("mid-flight-abort");

    // timeoutRead rejects on stall timeout and on signal abort without leaking.
    const stalled = new ReadableStream({ start() {} });
    const reader = stalled.getReader();
    try {
      await expect(timeoutRead(reader, 25, new AbortController().signal)).rejects.toThrow();
      const ac3 = new AbortController();
      setTimeout(() => ac3.abort(new Error("cancelled-read")), 15);
      await expect(timeoutRead(reader, 5_000, ac3.signal)).rejects.toThrow("cancelled-read");
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    expect(decoder.decode(await readAllBytes(streamBytes(bytesOf("abc"))))).toBe("abc");
    expect((await readAllBytes(streamBytes(new Uint8Array(0)))).byteLength).toBe(0);
  });

  test("readBoundedBytes, readBoundedJson, and readBoundedText enforce exact limits and cancel underlying reader on overflow", async () => {
    // Exact limit succeeds.
    const exactPayload = bytesOf('{"k":"1234"}'); // 12 bytes
    const sExact = chunkedStream([exactPayload.subarray(0, 5), exactPayload.subarray(5)]);
    expect(await readBoundedBytes(sExact.stream, exactPayload.byteLength)).toEqual(exactPayload);

    // limit + 1 rejects AND cancels source stream.
    const sOver = chunkedStream([bytesOf("12345"), bytesOf("67890"), bytesOf("X")]);
    await expect(readBoundedBytes(sOver.stream, 10)).rejects.toThrow();
    expect(sOver.cancelled).toBe(true);

    // Aborted signal cancels underlying reader cleanly.
    const abortAc = new AbortController();
    const hangSrc = new ReadableStream({
      start() {},
      cancel() { hangCancelled = true; },
    });
    let hangCancelled = false;
    setTimeout(() => abortAc.abort(new Error("abort-bounded")), 15);
    await expect(readBoundedBytes(hangSrc, 1024, { signal: abortAc.signal })).rejects.toThrow("abort-bounded");
    expect(hangCancelled).toBe(true);

    // readBoundedJson exact limit vs +1 byte overflow.
    const jsonOk = chunkedStream([exactPayload]);
    expect(await readBoundedJson(new Response(jsonOk.stream), exactPayload.byteLength)).toEqual({ k: "1234" });

    const jsonOver = chunkedStream([exactPayload]);
    await expect(readBoundedJson(new Response(jsonOver.stream), exactPayload.byteLength - 1)).rejects.toThrow();
    expect(jsonOver.cancelled).toBe(true);

    // readBoundedText with truncate: true keeps exact byte limit, cancels reader, and never throws.
    const truncSrc = chunkedStream([bytesOf("abcdef"), bytesOf("ghijkl"), bytesOf("mnopqr")]);
    const truncated = await readBoundedText(new Response(truncSrc.stream), 10, { truncate: true });
    expect(truncated).toBe("abcdefghij");
    expect(truncSrc.cancelled).toBe(true);

    // readBoundedText with truncate: false rejects on +1 byte and cancels reader.
    const strictSrc = chunkedStream([bytesOf("abcdef"), bytesOf("ghijk")]);
    await expect(readBoundedText(new Response(strictSrc.stream), 10, { truncate: false })).rejects.toThrow();
    expect(strictSrc.cancelled).toBe(true);
  });

  test("replayPrefixedStream replays prefix then continues remainder, respects done=true, and propagates cancel", async () => {
    const src = chunkedStream([bytesOf("p1"), bytesOf("p2"), bytesOf("rest1"), bytesOf("rest2")]);
    const reader = src.stream.getReader();
    const first = (await reader.read()).value;
    const second = (await reader.read()).value;
    const replayed = replayPrefixedStream([first, second], reader, false);
    expect(decoder.decode(await readAllBytes(replayed))).toBe("p1p2rest1rest2");

    // When done=true, must never pull from reader again.
    let pulledAfterDone = false;
    const fakeReader = {
      read() { pulledAfterDone = true; return Promise.resolve({ done: true, value: undefined }); },
      cancel() { return Promise.resolve(); },
      releaseLock() {},
    };
    const doneStream = replayPrefixedStream([bytesOf("only-prefix")], fakeReader, true);
    expect(decoder.decode(await readAllBytes(doneStream))).toBe("only-prefix");
    expect(pulledAfterDone).toBe(false);

    // Cancel propagates to underlying reader.
    const cancelSrc = chunkedStream([bytesOf("tail1"), bytesOf("tail2")]);
    const cancelReader = cancelSrc.stream.getReader();
    const cancelStream = replayPrefixedStream([bytesOf("head")], cancelReader, false);
    const outReader = cancelStream.getReader();
    const headChunk = await outReader.read();
    expect(decoder.decode(headChunk.value)).toBe("head");
    await outReader.cancel("downstream-stop");
    expect(cancelSrc.cancelled).toBe(true);
  });

  test("wrapManagedStream invokes onFinish exactly once across EOF, error, and downstream cancel paths", async () => {
    // 1. Clean EOF path.
    let eofFinishes = 0;
    const seen = [];
    const eofSrc = chunkedStream([bytesOf("hel"), bytesOf("lo")]);
    const managedEof = wrapManagedStream(eofSrc.stream, {
      onChunk(chunk) { seen.push(decoder.decode(chunk)); },
      onFinish() { eofFinishes++; },
    });
    expect(decoder.decode(await readAllBytes(managedEof))).toBe("hello");
    expect(seen).toEqual(["hel", "lo"]);
    expect(eofFinishes).toBe(1);

    // 2. Mid-stream upstream error path (even if consumer subsequently cancels).
    let errFinishes = 0;
    const errSrc = chunkedStream([bytesOf("part1"), bytesOf("never")], { errorAfterIndex: 1 });
    const managedErr = wrapManagedStream(errSrc.stream, {
      onFinish() { errFinishes++; },
      errorMessage: "managed boom",
    });
    const errReader = managedErr.getReader();
    expect(decoder.decode((await errReader.read()).value)).toBe("part1");
    await expect(errReader.read()).rejects.toThrow("managed boom");
    await errReader.cancel().catch(() => {});
    expect(errFinishes).toBe(1);

    // 2b. Optional preserveErrorMessage surfaces explicit stream guard errors.
    const preservedSrc = chunkedStream([bytesOf("ok"), bytesOf("never")], { errorAfterIndex: 1 });
    const managedPreserved = wrapManagedStream(preservedSrc.stream, {
      errorMessage: "fallback boom",
      preserveErrorMessage: true,
    });
    const preservedReader = managedPreserved.getReader();
    expect(decoder.decode((await preservedReader.read()).value)).toBe("ok");
    await expect(preservedReader.read()).rejects.toThrow("upstream chunk boom");

    // 3. Downstream cancel path.
    let cancelFinishes = 0;
    const cancelSrc = chunkedStream([bytesOf("a"), bytesOf("b"), bytesOf("c")]);
    const managedCancel = wrapManagedStream(cancelSrc.stream, {
      onFinish() { cancelFinishes++; },
    });
    const cancelReader = managedCancel.getReader();
    expect(decoder.decode((await cancelReader.read()).value)).toBe("a");
    await cancelReader.cancel("stop");
    await cancelReader.cancel("stop-again").catch(() => {});
    expect(cancelSrc.cancelled).toBe(true);
    expect(cancelFinishes).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 4. lib/decode-frame.mjs
// ---------------------------------------------------------------------------
describe("lib/decode-frame.mjs", () => {
  test("encodeLengthPrefixedJson, createPrefixReader, and readLengthPrefixedJson survive 1B/3B fragmentation", async () => {
    expect(MAX_DECODE_METADATA_BYTES).toBe(16384);
    const meta = { decoder: "omp-response", version: 2, modelAlias: "中文/route", recipe: "{}" };
    const encoded = encodeLengthPrefixedJson(meta);
    const tail = bytesOf('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n');
    const combined = concatBytes([encoded, tail]);

    // Fragment across 1-byte and 3-byte pieces to cut right through the 4-byte uint32 length header.
    const fragmented = chunkedStream(splitBytes(combined, [1, 3, 1, 2, 5]));
    const prefixReader = createPrefixReader(fragmented.stream);
    const decoded = await readLengthPrefixedJson(prefixReader);
    expect(decoded).toEqual(meta);
    expect(await readAllBytes(prefixReader.remainder())).toEqual(tail);

    // Over-limit encoding rejected.
    expect(() => encodeLengthPrefixedJson({ pad: "x".repeat(20) }, 16)).toThrow();
  });

  test("rejects 0-length, >limit, truncated, or invalid-decoder frames and cancels live underlying stream", async () => {
    // Live-stream rejection cases: source stays open after emitting the bad prefix so
    // any implementation that forgets reader.cancel() fails loudly.
    const liveBadFrames = [
      ["zero length prefix", new Uint8Array([0, 0, 0, 0, 123, 125])],
      ["over limit (16385)", (() => {
        const b = new Uint8Array(8);
        new DataView(b.buffer).setUint32(0, MAX_DECODE_METADATA_BYTES + 1);
        return b;
      })()],
      ["unknown decoder", encodeLengthPrefixedJson({ decoder: "wrong", version: 2 })],
      ["wrong version", encodeLengthPrefixedJson({ decoder: "omp-response", version: 1 })],
    ];

    for (const [label, frameBytes] of liveBadFrames) {
      let emitted = false;
      let cancelled = false;
      const liveStream = new ReadableStream({
        pull(controller) {
          if (!emitted) {
            emitted = true;
            controller.enqueue(frameBytes);
          }
          // Remain open to keep the stream live until cancelled by unpackDecodeResponse.
        },
        cancel() { cancelled = true; },
      });
      const response = new Response(liveStream, {
        status: 200,
        headers: { "x-zproxy-decode": "1", "content-type": "text/event-stream" },
      });
      await expect(unpackDecodeResponse(response), label).rejects.toThrow();
      expect(cancelled, `${label}: must cancel underlying stream`).toBe(true);
    }

    // Truncated EOF cases: stream closes before completing header/payload.
    const eofBadFrames = [
      ["truncated 3-byte header", new Uint8Array([0, 0, 0])],
      ["truncated payload", new Uint8Array([0, 0, 0, 10, 123, 125])],
    ];
    for (const [label, frameBytes] of eofBadFrames) {
      const response = new Response(chunkedStream([frameBytes]).stream, {
        status: 200,
        headers: { "x-zproxy-decode": "1", "content-type": "text/event-stream" },
      });
      await expect(unpackDecodeResponse(response), label).rejects.toThrow();
    }

    // Corrupt private metadata on packDecodeResponse must reject and cancel the live body.
    let packCancelled = false;
    const corruptPackResp = new Response(new ReadableStream({
      start() {},
      cancel() { packCancelled = true; },
    }), {
      status: 200,
      headers: { "x-zproxy-decode": "1", [PRIVATE_HEADERS.PRIVATE_METADATA]: "bm90LWpzb24" },
    });
    await expect(packDecodeResponse(corruptPackResp, "lazy/pro")).rejects.toThrow();
    expect(packCancelled).toBe(true);
  });

  test("unpackDecodeResponse <-> packDecodeResponse round-trips verbatim and sanitizes long/control aliases", async () => {
    // Non-decode response passes through zero-copy.
    const passthrough = new Response("plain", { headers: { "content-type": "text/plain" } });
    expect(await unpackDecodeResponse(passthrough)).toBe(passthrough);
    expect(await packDecodeResponse(passthrough, "lazy/pro")).toBe(passthrough);

    const baseMeta = {
      decoder: "omp-response",
      version: 2,
      modelAlias: "internal-model",
      requestId: "req-1",
      attempt: 1,
      isStreaming: true,
      recipe: '{"api":"openai-completions"}',
    };
    const sseBody = bytesOf('data: {"ok":1}\n\ndata: [DONE]\n\n');

    const aliasCases = [
      ["valid ascii alias", "lazy/fast", "lazy/fast"],
      ["valid 126B CJK alias", "界".repeat(42), "界".repeat(42)],
      ["129B CJK alias cleared to empty", "界".repeat(43), ""],
      ["control-char alias cleared to empty", "lazy/\npro", ""],
    ];

    for (const [label, publicModel, expectedAlias] of aliasCases) {
      const wire = concatBytes([encodeLengthPrefixedJson(baseMeta), sseBody]);
      const original = new Response(chunkedStream(splitBytes(wire, [1, 2, 7])).stream, {
        status: 200,
        headers: { "x-zproxy-decode": "1", "content-type": "text/event-stream", "content-length": String(wire.byteLength) },
      });
      const unpacked = await unpackDecodeResponse(original);
      expect(unpacked.headers.has(PRIVATE_HEADERS.PRIVATE_METADATA), label).toBe(true);

      const packed = await packDecodeResponse(unpacked, publicModel);
      expect(packed.headers.has(PRIVATE_HEADERS.PRIVATE_METADATA), label).toBe(false);
      expect(packed.headers.has("content-length"), label).toBe(false);

      const repackedReader = createPrefixReader(packed.body);
      const repackedMeta = await readLengthPrefixedJson(repackedReader);
      expect(repackedMeta.modelAlias, label).toBe(expectedAlias);
      expect(repackedMeta.recipe, label).toBe(baseMeta.recipe);
      expect(await readAllBytes(repackedReader.remainder()), label).toEqual(sseBody);
    }

    // createFramedStream: onChunk observes only raw body bytes (not metadata prefix), onFinish runs once on EOF and cancel.
    let finishCount = 0;
    const tapped = [];
    const raw = chunkedStream([bytesOf("chunkA"), bytesOf("chunkB")]);
    const framed = createFramedStream(baseMeta, raw.stream, {
      onChunk(chunk) { tapped.push(decoder.decode(chunk)); },
      onFinish() { finishCount++; },
    });
    const framedReader = createPrefixReader(framed);
    expect(await readLengthPrefixedJson(framedReader)).toEqual(baseMeta);
    expect(decoder.decode(await readAllBytes(framedReader.remainder()))).toBe("chunkAchunkB");
    expect(tapped).toEqual(["chunkA", "chunkB"]);
    expect(finishCount).toBe(1);

    let cancelFinishes = 0;
    const cancelRaw = chunkedStream([bytesOf("one"), bytesOf("two")]);
    const framedCancel = createFramedStream(baseMeta, cancelRaw.stream, {
      onFinish() { cancelFinishes++; },
    });
    const r = framedCancel.getReader();
    await r.read(); // reads prefix
    await r.cancel("abort-framed");
    expect(cancelRaw.cancelled).toBe(true);
    expect(cancelFinishes).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 5. lib/errors.mjs
// ---------------------------------------------------------------------------
describe("lib/errors.mjs", () => {
  test("redactErrorText & extractErrorText strip secrets across 3 nested JSON layers without false positives", () => {
    expect(MAX_ERROR_DETAIL_CHARS).toBe(2000);
    expect(ERROR_SNIPPET_BYTES).toBe(8192);
    expect(typeof INVALID_PROMPT_SAFETY_NOTE).toBe("string");
    expect(INVALID_PROMPT_SAFETY_NOTE.length).toBeGreaterThan(0);
    expect(TIMEOUT_TEXT).toBeInstanceOf(RegExp);
    expect(OVERFLOW_TEXT).toBeInstanceOf(RegExp);

    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const skKey = "sk-live-AbCdEf1234567890";
    const googleKey = "AIzaSyAbCdEfGhIjKlMnOpQrStUv";
    const refresh = "1//0gAbCdEfGhIjKlMnOpQrStUvWxYz12345";
    const email = "ops.admin+prod@example.org";
    const project = "projects/secret-proj-42";
    const highEntropy = "AbCdEfGh1234567890_ZyXwVuTsRqPoNmLkJiHgFeDcBa";
    const cookieLine = "Cookie: __Secure-1PSID=cookieSecretA; __Secure-1PSIDTS=cookieSecretB";

    const rawText = [
      `Authorization: Bearer ${jwt}`,
      `key=${skKey}`,
      `goog=${googleKey}`,
      `ref=${refresh}`,
      cookieLine,
      `user=${email}`,
      `path=${project}/models/x`,
      `tok=${highEntropy}`,
    ].join("\n");

    const redacted = redactErrorText(rawText);
    for (const secret of [jwt, skKey, googleKey, refresh, "cookieSecretA", "cookieSecretB", email, "secret-proj-42", highEntropy]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain("projects/***");

    // Anti-false-positive guard: repetitive padding, plain word slugs, and non-delimited identifiers survive.
    const padding = "x".repeat(60);
    const slug = "this-is-a-very-long-plain-english-word-slug-identifier";
    expect(redactErrorText(`skipValidationError ${padding} ${slug}`)).toBe(`skipValidationError ${padding} ${slug}`);
    expect(redactErrorText("abc", 0)).toBe("");

    // 3-layer nested JSON unwrapping + redaction.
    const inner = JSON.stringify({ message: `denied for ${email} with ${skKey}` });
    const mid = JSON.stringify({ error: { detail: inner } });
    const outer = JSON.stringify({ error: { message: mid } });
    const extracted = extractErrorText(outer);
    expect(extracted).toContain("denied for ***");
    expect(extracted).not.toContain(email);
    expect(extracted).not.toContain(skKey);
  });

  test("quotaWording, isInvalidPrompt*, errorSnippet, inspectJson200Error, openaiErrorResponse, and classifyThrownError", async () => {
    for (const phrase of [
      "insufficient_quota",
      "You are out of credits",
      "Coding Plan 额度已用完，请等待周期时间刷新",
      "错误码 116",
      "Vibe coding budget exhausted",
      "monthly usage limit exceeded",
    ]) {
      expect(quotaWording(phrase), phrase).toBe(true);
    }
    expect(quotaWording("internal server error 500")).toBe(false);
    expect(quotaWording(null)).toBe(false);

    expect(isInvalidPromptValue({ response: { error: { code: "invalid_prompt" } } })).toBe(true);
    expect(isInvalidPromptErrorText('{"error":{"message":"Your prompt was flagged as potentially violating our usage policy"}}')).toBe(true);
    expect(isInvalidPromptErrorText('{"error":{"code":"rate_limit"}}')).toBe(false);

    // errorSnippet reads a bounded clone and leaves original response body intact.
    const originalResp = new Response("0123456789ABCDEF");
    expect(await errorSnippet(originalResp, 6)).toBe("012345");
    expect(await originalResp.text()).toBe("0123456789ABCDEF");

    // inspectJson200Error combinatorial table:
    // 1) 200 JSON quota (Chinese + embedded secret): detail must be redacted.
    const cnQuota = await inspectJson200Error(
      new Response(JSON.stringify({ error: { type: "upstream_error", message: "额度不足 for alice@corp.io" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    expect(cnQuota).toBeTruthy();
    expect(cnQuota.quota === true || cnQuota.kind === "quota").toBe(true);
    expect(cnQuota.status ?? cnQuota.response?.status).toBe(429);
    expect(cnQuota.detail).toContain("***");
    expect(cnQuota.detail).not.toContain("alice@corp.io");

    // 2) 200 JSON with custom classifyError hook
    const customQuota = await inspectJson200Error(
      new Response(JSON.stringify({ error: { message: "vendor_limit_999" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      { classifyError: (raw) => (raw.includes("vendor_limit_999") ? "quota" : undefined) },
    );
    expect(customQuota).toBeTruthy();
    expect(customQuota.quota === true || customQuota.kind === "quota").toBe(true);

    // 3) 200 JSON with embedded 402 code
    const code402 = await inspectJson200Error(
      new Response(JSON.stringify({ error: { code: 402, message: "payment required" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    expect(code402).toBeTruthy();
    expect(code402.quota === true || code402.kind === "quota").toBe(true);
    expect([402, 429]).toContain(code402.status ?? code402.response?.status);

    // 4) 200 JSON invalid_prompt: ignored when checkInvalidPrompt=false, caught when true.
    const invalidPromptJson = JSON.stringify({ error: { code: "invalid_prompt", message: "policy block" } });
    const ignoredInvalid = await inspectJson200Error(
      new Response(invalidPromptJson, { status: 200, headers: { "content-type": "application/json" } }),
      { checkInvalidPrompt: false },
    );
    expect(ignoredInvalid).toBeFalsy();

    const caughtInvalid = await inspectJson200Error(
      new Response(invalidPromptJson, { status: 200, headers: { "content-type": "application/json" } }),
      { checkInvalidPrompt: true },
    );
    expect(caughtInvalid).toBeTruthy();
    expect(caughtInvalid.invalidPrompt === true || caughtInvalid.kind === "invalid_prompt").toBe(true);
    expect(caughtInvalid.status ?? caughtInvalid.response?.status).toBe(400);

    // 5) Normal 200 completion mentioning quota wording inside content (NO error key) must NOT false-trigger,
    //    AND must leave the original response body readable (cloned inspection invariant).
    const benignPayload = { choices: [{ message: { role: "assistant", content: "insufficient_quota 额度已用完" } }] };
    const benignResp = new Response(JSON.stringify(benignPayload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    expect(await inspectJson200Error(benignResp)).toBeFalsy();
    expect(await benignResp.json()).toEqual(benignPayload);

    // 6) Non-200, non-JSON 200, or malformed JSON returns falsy.
    expect(await inspectJson200Error(new Response(JSON.stringify({ error: { message: "insufficient_quota" } }), { status: 500, headers: { "content-type": "application/json" } }))).toBeFalsy();
    expect(await inspectJson200Error(new Response("insufficient_quota", { status: 200, headers: { "content-type": "text/plain" } }))).toBeFalsy();
    expect(await inspectJson200Error(new Response("{not-json", { status: 200, headers: { "content-type": "application/json" } }))).toBeFalsy();

    // openaiErrorResponse retry-after boundary (<=128 kept, 129 dropped).
    const okRetry = openaiErrorResponse(429, "slow down", {
      detail: "quota hit",
      retryAfter: "9".repeat(128),
      extraHeaders: { "x-should-retry": "false" },
    });
    expect(okRetry.status).toBe(429);
    expect(okRetry.headers.get("retry-after")).toBe("9".repeat(128));
    expect(okRetry.headers.get("x-should-retry")).toBe("false");
    expect(await okRetry.json()).toEqual({ error: { type: "insufficient_quota", message: "slow down", detail: "quota hit" } });

    const overRetry = openaiErrorResponse(503, "busy", { retryAfter: "9".repeat(129) });
    expect(overRetry.headers.has("retry-after")).toBe(false);

    // classifyThrownError classifies timeout, overflow, and fallback with secret redaction.
    const timeoutVerdict = classifyThrownError(new Error("request timed out for bob@example.com"), {
      status: 502,
      type: "upstream_error",
      message: "fallback",
    });
    expect(timeoutVerdict.status).toBe(504);
    expect(timeoutVerdict.type).toBe("upstream_timeout");
    expect(timeoutVerdict.message).not.toContain("bob@example.com");

    const overflowVerdict = classifyThrownError(new Error("context_length_exceeded: prompt is too long"), {
      status: 502,
      type: "upstream_error",
      message: "fallback",
    });
    expect(overflowVerdict.status).toBe(400);
    expect(overflowVerdict.type).toBe("invalid_request_error");

    const fallbackVerdict = classifyThrownError(new Error("socket reset by peer"), {
      status: 502,
      type: "upstream_error",
      message: "fallback",
    });
    expect(fallbackVerdict.status).toBe(502);
    expect(fallbackVerdict.type).toBe("upstream_error");
  });
});

// ---------------------------------------------------------------------------
// 6. lib/media.mjs
// ---------------------------------------------------------------------------
describe("lib/media.mjs", () => {
  test("validateInlineImageUrl accepts valid bounded data:image/* and rejects svg, remote URLs, malformed base64, bad detail, and +1B overflow", () => {
    expect(MAX_INLINE_IMAGE_BYTES).toBe(4 * 1024 * 1024);
    expect(INLINE_IMAGE_RE).toBeInstanceOf(RegExp);
    expect([...IMAGE_DETAILS].sort()).toEqual(["auto", "high", "low"]);

    const bytes16 = Buffer.alloc(16, 0x41).toString("base64");
    const bytes17 = Buffer.alloc(17, 0x41).toString("base64");

    for (const mime of ["png", "jpeg", "webp", "gif"]) {
      for (const detail of [undefined, null, "auto", "low", "high"]) {
        expect(() => validateInlineImageUrl(`data:image/${mime};base64,${bytes16}`, detail, { maxBytes: 16 })).not.toThrow();
      }
    }

    const rejected = [
      ["svg MIME rejected", `data:image/svg+xml;base64,${bytes16}`, "auto", { maxBytes: 16 }],
      ["http URL rejected", "https://example.com/pic.png", "auto", { maxBytes: 16 }],
      ["non-multiple-of-4 base64 rejected", "data:image/png;base64,abc", "auto", { maxBytes: 16 }],
      ["invalid base64 chars rejected", "data:image/png;base64,@@@@", "auto", { maxBytes: 16 }],
      ["invalid detail rejected", `data:image/png;base64,${bytes16}`, "ultra", { maxBytes: 16 }],
      ["non-string url rejected", 42, "auto", { maxBytes: 16 }],
      ["decoded bytes = maxBytes + 1 rejected", `data:image/png;base64,${bytes17}`, "auto", { maxBytes: 16 }],
    ];
    for (const [label, url, detail, opts] of rejected) {
      expect(() => validateInlineImageUrl(url, detail, opts), label).toThrow();
    }

    // Custom error messages are honored.
    expect(() => validateInlineImageUrl(`data:image/png;base64,${bytes17}`, "auto", {
      maxBytes: 16,
      invalidMessage: "custom invalid image",
    })).toThrow("custom invalid image");
    expect(() => validateInlineImageUrl(`data:image/png;base64,${"A".repeat(400)}`, "auto", {
      maxBytes: 16,
      boundMessage: "custom bound error",
    })).toThrow("custom bound error");
  });
});

// ---------------------------------------------------------------------------
// 7. lib/usage.mjs
// ---------------------------------------------------------------------------
describe("lib/usage.mjs", () => {
  test("tokenAccounting, mergeUsage, and usageFromJsonTail normalize OpenAI, Anthropic, and Google payloads accurately", () => {
    expect(tokenAccounting({
      usage: { prompt_tokens: 100, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 30 } },
    })).toEqual({ uncachedInput: 70, cachedInput: 30, output: 40 });

    // Anthropic: input_tokens is already uncached; cache_creation adds to uncachedInput, cache_read is NOT subtracted.
    expect(tokenAccounting({
      usage: { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 },
    })).toEqual({ uncachedInput: 110, cachedInput: 40, output: 25 });

    // Google usageMetadata.
    expect(tokenAccounting({
      usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 50, cachedContentTokenCount: 80 },
    })).toEqual({ uncachedInput: 120, cachedInput: 80, output: 50 });

    // Ignores decoy usage nested inside choices/messages.
    expect(tokenAccounting({
      choices: [{ message: { usage: { prompt_tokens: 999, completion_tokens: 999 } } }],
    })).toBeUndefined();

    expect(mergeUsage({ uncachedInput: 50, output: 10 }, { uncachedInput: 20, output: 40, cachedInput: 5 })).toEqual({
      uncachedInput: 50,
      output: 40,
      cachedInput: 5,
    });

    const partialTail = '..."text":"truncated-prefix"},"usage":{"prompt_tokens":120,"completion_tokens":30,"prompt_tokens_details":{"cached_tokens":20}}}';
    expect(usageFromJsonTail(partialTail)).toEqual({ uncachedInput: 100, cachedInput: 20, output: 30 });
  });

  test("createUsageTap reports monotonic SSE max once on EOF, skips on cancel, and extracts usage from >64KiB JSON tail", async () => {
    // 1. SSE monotonic max + single callback + requestId + exact byte passthrough.
    const sseText = [
      'data: {"choices":[{"delta":{"content":"hi"}}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":15,"prompt_tokens_details":{"cached_tokens":10}}}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":30,"completion_tokens":5}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const reports = [];
    const tapped = createUsageTap(
      new Response(chunkedStream(splitBytes(bytesOf(sseText), [7, 13, 5])).stream, {
        headers: { "content-type": "text/event-stream" },
      }),
      { requestId: "req-sse-1", onUsage(u, id) { reports.push({ u, id }); } },
    );
    expect(await tapped.text()).toBe(sseText);
    expect(reports).toEqual([{ id: "req-sse-1", u: { uncachedInput: 40, cachedInput: 10, output: 15 } }]);

    // 2. Cancelled SSE stream MUST NOT report usage.
    let cancelReported = 0;
    const cancelResp = createUsageTap(
      new Response(chunkedStream([
        'data: {"usage":{"prompt_tokens":50,"completion_tokens":10}}\n\n',
        'data: {"choices":[{"delta":{"content":"more"}}]}\n\n',
      ]).stream, { headers: { "content-type": "text/event-stream" } }),
      { onUsage() { cancelReported++; } },
    );
    const r = cancelResp.body.getReader();
    await r.read();
    await r.cancel("aborted-by-client");
    expect(cancelReported).toBe(0);

    // 3. Oversized SSE event stops scanner gracefully without corrupting forwarded bytes.
    const hugeEvent = `data: {"text":"${"a".repeat(200)}"}\n\n` + 'data: {"choices":[]}\n\n';
    const resilient = createUsageTap(
      new Response(hugeEvent, { headers: { "content-type": "text/event-stream" } }),
      { maxEventBytes: 64, onUsage() {} },
    );
    expect(await resilient.text()).toBe(hugeEvent);

    // 4. Non-streaming JSON > 64 KiB extracts trailing usage without losing bytes.
    const bigPayload = JSON.stringify({
      id: "cmpl-big",
      choices: [{ message: { role: "assistant", content: "z".repeat(96 * 1024) } }],
      usage: { prompt_tokens: 500, completion_tokens: 80, prompt_tokens_details: { cached_tokens: 100 } },
    });
    let bigUsage;
    const bigTapped = createUsageTap(
      new Response(bigPayload, { headers: { "content-type": "application/json" } }),
      { onUsage(u) { bigUsage = u; } },
    );
    expect(await bigTapped.text()).toBe(bigPayload);
    expect(bigUsage).toEqual({ uncachedInput: 400, cachedInput: 100, output: 80 });
  });

  test("createByteUsageTap preserves exact provider accounting divergences (OpenAI vs Anthropic vs Google thoughts)", () => {
    const runTap = (api, ssePayload) => {
      const seen = [];
      const tap = createByteUsageTap((u) => seen.push(u), api);
      for (const piece of splitBytes(bytesOf(ssePayload), [3, 5, 2])) tap.push(piece);
      tap.finish();
      return seen;
    };

    // OpenAI subtracts cached_tokens from prompt_tokens and clamps cached_tokens <= prompt_tokens.
    const [openaiUsage] = runTap(
      "openai-completions",
      'data: {"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":30}}}\n\n',
    );
    expect(openaiUsage).toMatchObject({ input: 70, output: 20, cacheRead: 30, cacheWrite: 0, totalTokens: 120 });

    const [openaiClamped] = runTap(
      "openai-completions",
      'data: {"usage":{"prompt_tokens":50,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":80}}}\n\n',
    );
    expect(openaiClamped).toMatchObject({ input: 0, output: 10, cacheRead: 50, totalTokens: 60 });

    // Anthropic MUST NOT subtract cache_read_input_tokens from input_tokens!
    const [anthropicUsage] = runTap(
      "anthropic-messages",
      'event: message_delta\ndata: {"message":{"usage":{"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":60,"cache_creation_input_tokens":15}}}\n\n',
    );
    expect(anthropicUsage).toMatchObject({ input: 100, output: 20, cacheRead: 60, cacheWrite: 15, totalTokens: 195 });

    // Google adds thoughtsTokenCount into output!
    const [googleUsage] = runTap(
      "google-generative-ai",
      'data: {"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":30,"thoughtsTokenCount":45,"cachedContentTokenCount":20}}\n\n',
    );
    expect(googleUsage).toMatchObject({ input: 80, output: 75, cacheRead: 20, cacheWrite: 0, totalTokens: 175 });

    // Zero usage never invokes callback.
    expect(runTap("openai-completions", 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 8. lib/worker-process.mjs
// ---------------------------------------------------------------------------
describe("lib/worker-process.mjs", () => {
  const activeWorkers = [];

  afterEach(async () => {
    while (activeWorkers.length > 0) {
      const worker = activeWorkers.pop();
      await worker.close().catch(() => {});
    }
  });

  test("createPrivateSocketProcess + unixHttpRequest isolate env, enforce transport auth/permissions, stream/abort, and clean up across UDS and loopback TCP", async () => {
    const prevSecret = process.env.ZPROXY_SECRET_TEST_LEAK;
    const prevAllowed = process.env.ZPROXY_ALLOW_TEST_VAR;
    process.env.ZPROXY_SECRET_TEST_LEAK = "top-secret-must-not-leak";
    process.env.ZPROXY_ALLOW_TEST_VAR = "allowed-value-123";

    const workerScript = `
      import { timingSafeEqual } from "node:crypto";
      const socket = process.argv[1];
      const expectedToken = process.env.ZPROXY_IPC_TOKEN || "";
      delete process.env.ZPROXY_IPC_TOKEN;
      const isTcp = socket.startsWith("tcp://");
      const checkAuth = (req) => {
        if (!isTcp) return true;
        const actual = req.headers.get("x-zproxy-ipc-token") || "";
        if (!expectedToken || actual.length !== expectedToken.length) return false;
        return timingSafeEqual(Buffer.from(expectedToken), Buffer.from(actual));
      };
      const handler = async (req) => {
        if (!checkAuth(req)) return new Response("forbidden", { status: 403 });
        const url = new URL(req.url);
        if (url.pathname === "/env") {
          return new Response(JSON.stringify({
            leak: process.env.ZPROXY_SECRET_TEST_LEAK ?? null,
            tokenDeleted: process.env.ZPROXY_IPC_TOKEN ?? null,
            allowed: process.env.ZPROXY_ALLOW_TEST_VAR ?? null,
            tmpdir: process.env.TMPDIR ?? null,
          }), {
            status: 200,
            headers: {
              "content-type": "application/json",
              "cache-control": "no-store",
              "retry-after": "7",
              "authorization": "Bearer leaked-from-worker",
              "set-cookie": "sid=leaked",
              "x-internal-only": "drop-me",
            },
          });
        }
        if (url.pathname === "/echo") {
          const text = await req.text();
          return new Response(text, { status: 200, headers: { "content-type": "text/plain" } });
        }
        if (url.pathname === "/stream") {
          let timer;
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("first-chunk\\n"));
              timer = setInterval(() => {
                try { controller.enqueue(new TextEncoder().encode("tick\\n")); } catch {}
              }, 200);
            },
            cancel() { clearInterval(timer); },
          }), { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        if (url.pathname === "/crash") {
          setTimeout(() => process.exit(2), 10);
          return new Response("bye", { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };
      const server = isTcp
        ? Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler })
        : Bun.serve({ unix: socket, fetch: handler });
      process.stderr.write("worker-stderr-boot\\n");
      process.stdout.write(isTcp ? \`READY tcp://127.0.0.1:\${server.port}\\n\` : "READY\\n");
      process.on("SIGTERM", () => { server.stop(true); process.exit(0); });
    `;

    const transports = process.platform === "win32" ? ["tcp"] : ["unix", "tcp"];
    try {
      expect(verifyIpcToken("a".repeat(64), "a".repeat(64))).toBe(true);
      expect(verifyIpcToken("a".repeat(64), "b".repeat(64))).toBe(false);
      expect(verifyIpcToken("short", "short")).toBe(false);
      expect(parseIpcEndpoint("tcp://127.0.0.1:4321")).toEqual({ kind: "tcp", host: "127.0.0.1", port: 4321 });

      for (const transport of transports) {
        const stderrChunks = [];
        const proc = createPrivateSocketProcess({
          prefix: `zpt-${transport}-`,
          socketName: "unit.sock",
          transport,
          buildCommand: ({ socketPath }) => [process.execPath, "-e", workerScript, socketPath],
          envAllowlist: ["PATH", "ZPROXY_ALLOW_TEST_VAR"],
          onStderr(chunk) { stderrChunks.push(typeof chunk === "string" ? chunk : decoder.decode(chunk)); },
          name: `test-worker-${transport}`,
        });
        activeWorkers.push(proc);

        expect(proc.started).toBe(false);
        expect(proc.running).toBe(false);

        const endpoint = await proc.start();
        expect(proc.started).toBe(true);
        expect(proc.running).toBe(true);
        expect(await proc.start()).toBe(endpoint);
        const ipcToken = proc.ipcToken;

        if (transport === "tcp") {
          expect(endpoint).toMatch(/^tcp:\/\/127\.0\.0\.1:\d+$/);
          expect(typeof ipcToken).toBe("string");
          expect(ipcToken.length).toBe(64);
          const unauthResp = await unixHttpRequest(endpoint, "/env", { method: "GET" });
          expect(unauthResp.status).toBe(403);
        } else {
          expect(ipcToken).toBeUndefined();
        }

        const envResp = await unixHttpRequest(endpoint, "/env", { method: "GET", ipcToken });
        expect(envResp.status).toBe(200);
        expect(envResp.headers.get("content-type")).toBe("application/json");
        expect(envResp.headers.get("cache-control")).toBe("no-store");
        expect(envResp.headers.get("retry-after")).toBe("7");
        expect(envResp.headers.has("authorization")).toBe(false);
        expect(envResp.headers.has("set-cookie")).toBe(false);
        expect(envResp.headers.has("x-internal-only")).toBe(false);
        const envJson = await envResp.json();
        const folder = envJson.tmpdir;
        expect(typeof folder).toBe("string");
        expect(existsSync(folder)).toBe(true);
        if (transport === "unix" && process.platform !== "win32") {
          expect(folder).toBe(dirname(endpoint));
          expect(statSync(folder).mode & 0o777).toBe(0o700);
        }
        expect(envJson).toEqual({
          leak: null,
          tokenDeleted: null,
          allowed: "allowed-value-123",
          tmpdir: folder,
        });

        const bodyStream = chunkedStream([bytesOf("hello "), bytesOf("世界")]).stream;
        const echoResp = await unixHttpRequest(endpoint, "/echo", {
          method: "POST",
          body: bodyStream,
          headers: { "content-type": "text/plain" },
          ipcToken,
        });
        expect(echoResp.status).toBe(200);
        expect(await echoResp.text()).toBe("hello 世界");

        const ac = new AbortController();
        const streamResp = await unixHttpRequest(endpoint, "/stream", { method: "GET", ipcToken, signal: ac.signal });
        const streamReader = streamResp.body.getReader();
        const firstChunk = await streamReader.read();
        expect(decoder.decode(firstChunk.value)).toBe("first-chunk\n");
        ac.abort(new Error("abort-ipc-stream"));
        await expect(streamReader.read()).rejects.toThrow();

        await proc.close();
        expect(proc.running).toBe(false);
        expect(existsSync(folder)).toBe(false);
        await proc.close();
        expect(stderrChunks.join("")).toContain("worker-stderr-boot");

        let exited = 0;
        const crashDone = Promise.withResolvers();
        const crashProc = createPrivateSocketProcess({
          prefix: `zpt-crash-${transport}-`,
          socketName: "crash.sock",
          transport,
          buildCommand: ({ socketPath }) => [process.execPath, "-e", workerScript, socketPath],
          envAllowlist: ["PATH"],
          onExit() { exited++; crashDone.resolve(); },
          name: `crash-worker-${transport}`,
        });
        activeWorkers.push(crashProc);
        const crashEndpoint = await crashProc.start();
        const crashEnv = await (await unixHttpRequest(crashEndpoint, "/env", { method: "GET", ipcToken: crashProc.ipcToken })).json();
        const crashDir = crashEnv.tmpdir;
        await unixHttpRequest(crashEndpoint, "/crash", { method: "GET", ipcToken: crashProc.ipcToken });
        await crashDone.promise;
        expect(exited).toBe(1);
        expect(crashProc.running).toBe(false);
        await crashProc.close();
        expect(existsSync(crashDir)).toBe(false);
      }
    } finally {
      if (prevSecret === undefined) delete process.env.ZPROXY_SECRET_TEST_LEAK;
      else process.env.ZPROXY_SECRET_TEST_LEAK = prevSecret;
      if (prevAllowed === undefined) delete process.env.ZPROXY_ALLOW_TEST_VAR;
      else process.env.ZPROXY_ALLOW_TEST_VAR = prevAllowed;
    }
  });

  test("createPrivateSocketProcess rejects and removes its temp directory on premature exit, invalid handshake, or startup timeout", async () => {
    const failureCases = [
      ["premature exit", "zpt-fail-exit-", "process.exit(1);", 5_000],
      ["invalid handshake line", "zpt-fail-bad-", 'process.stdout.write("NOPE\\n"); setInterval(() => {}, 1000);', 5_000],
      ["startup timeout", "zpt-fail-tmo-", "setInterval(() => {}, 1000);", 200],
    ];

    for (const [label, prefix, code, startupTimeoutMs] of failureCases) {
      const beforeDirs = new Set(readdirSync(shortTempRoot()).filter((n) => n.startsWith(prefix)));
      const proc = createPrivateSocketProcess({
        prefix,
        socketName: "fail.sock",
        buildCommand: () => [process.execPath, "-e", code],
        envAllowlist: ["PATH"],
        startupTimeoutMs,
        shutdownTimeoutMs: 500,
        name: label,
      });
      activeWorkers.push(proc);
      await expect(proc.start(), label).rejects.toThrow();
      const afterDirs = readdirSync(shortTempRoot()).filter((n) => n.startsWith(prefix) && !beforeDirs.has(n));
      expect(afterDirs, `${label}: leaked temp directory`).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// 9. lib/xml-dialect.mjs
// ---------------------------------------------------------------------------
describe("lib/xml-dialect.mjs", () => {
  const sampleTools = [
    { name: "read", description: "Read file", parameters: { type: "object", properties: {} } },
    { name: "write", description: "Write file", parameters: { type: "object", properties: {} } },
  ];

  test("resolveXmlToolChoice enforces unknown-tool rejection, none clearing, and required/named directives", () => {
    const autoRes = resolveXmlToolChoice(sampleTools, "auto");
    expect(autoRes.activeTools).toEqual(sampleTools);
    expect(autoRes.turnDirective).toBe("");

    const noneRes = resolveXmlToolChoice(sampleTools, "none");
    expect(noneRes.allTools).toEqual(sampleTools);
    expect(noneRes.activeTools).toEqual([]);
    expect(noneRes.turnDirective).toBe("");

    const reqRes = resolveXmlToolChoice(sampleTools, "required");
    expect(reqRes.activeTools).toEqual(sampleTools);
    expect(reqRes.turnDirective).toContain("MUST call at least one");

    const namedRes = resolveXmlToolChoice(sampleTools, { type: "function", function: { name: "write" } });
    expect(namedRes.turnDirective).toContain('"write"');

    expect(() => resolveXmlToolChoice(sampleTools, { name: "missing_tool" })).toThrow(/not listed in tools/);
    expect(() => resolveXmlToolChoice([], { name: "read" })).toThrow(/not listed in tools/);
  });

  test("buildXmlDialectContext keeps turnDirective out of systemPrompt and disables decode on toolChoice=none", () => {
    const baseSystem = ["base-system"];
    const baseMessages = [{ role: "user", content: "hi" }];
    let renderedCount = 0;
    const codec = {
      renderInbandToolPrompt(tools, dialect) {
        renderedCount++;
        return `TOOLS(${dialect}):${tools.map((t) => t.name).join(",")}`;
      },
      encodeInbandToolHistory(messages, dialect, allTools) {
        return messages.map((m) => ({ ...m, _encoded: `${dialect}:${allTools.length}` }));
      },
    };

    const reqBuilt = buildXmlDialectContext(
      { systemPrompt: baseSystem, messages: baseMessages, tools: sampleTools },
      "required",
      codec,
    );
    expect(reqBuilt.useXmlDecode).toBe(true);
    expect(reqBuilt.turnDirective).toContain("MUST call");
    expect(reqBuilt.systemPrompt).toEqual(["base-system", "TOOLS(xml):read,write"]);
    // Turn directive MUST NOT pollute systemPrompt, and input array MUST NOT be mutated.
    expect(reqBuilt.systemPrompt.join("\n")).not.toContain("MUST call");
    expect(baseSystem).toEqual(["base-system"]);
    expect(reqBuilt.messages[0]._encoded).toBe("xml:2");

    renderedCount = 0;
    const noneBuilt = buildXmlDialectContext(
      { systemPrompt: baseSystem, messages: baseMessages, tools: sampleTools },
      "none",
      codec,
    );
    expect(noneBuilt.useXmlDecode).toBe(false);
    expect(noneBuilt.activeTools).toEqual([]);
    expect(noneBuilt.systemPrompt).toEqual(["base-system"]);
    expect(renderedCount).toBe(0);
    // History still encodes against allTools even when activeTools is empty.
    expect(noneBuilt.messages[0]._encoded).toBe("xml:2");
  });

  test("canonicalizeXmlAssistantMessage merges text segments, respects requireToolCall, and fails closed to null", () => {
    const codec = {
      parseInbandToolMessage(msg) {
        if (msg.content === "BOOM") throw new Error("parse fail");
        if (msg.content === "PLAIN") return { role: "assistant", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] };
        return {
          role: "assistant",
          content: [
            { type: "text", text: "part1-" },
            { type: "text", text: "part2" },
            { type: "toolCall", id: "c1", name: "read", arguments: {} },
          ],
        };
      },
      encodeInbandToolHistory(messages) { return messages; },
    };

    const canonical = canonicalizeXmlAssistantMessage({ role: "assistant", content: "RAW" }, sampleTools, sampleTools, codec);
    expect(canonical.content).toEqual([
      { type: "text", text: "part1-part2" },
      { type: "toolCall", id: "c1", name: "read", arguments: {} },
    ]);

    expect(canonicalizeXmlAssistantMessage(
      { role: "assistant", content: "PLAIN" },
      sampleTools,
      sampleTools,
      { ...codec, requireToolCall: true },
    )).toBeNull();
    expect(canonicalizeXmlAssistantMessage({ role: "user", content: "RAW" }, sampleTools, sampleTools, codec)).toBeNull();
    expect(canonicalizeXmlAssistantMessage({ role: "assistant", content: "BOOM" }, sampleTools, sampleTools, codec)).toBeNull();
  });

  test("createCanonicalAssistantMap enforces both maxEntries LRU eviction and maxBytes cap with zero-copy miss", () => {
    const lru = createCanonicalAssistantMap({ maxEntries: 2, maxBytes: 1024 });
    const rawA = { role: "assistant", content: "raw-A" };
    const rawB = { role: "assistant", content: "raw-B" };
    const rawC = { role: "assistant", content: "raw-C" };
    expect(lru.remember("dA", rawA)).toBe(true);
    expect(lru.remember("dB", rawB)).toBe(true);
    // Touch A so B becomes least recently used.
    expect(lru.remember("dA", rawA)).toBe(true);
    expect(lru.remember("dC", rawC)).toBe(true);
    expect(lru.size()).toBe(2);

    const digest = ([m]) => m.digest;
    const msgs = [
      { role: "user", digest: "dA", content: "user-untouched" },
      { role: "assistant", digest: "dA", content: "canon-A" },
      { role: "assistant", digest: "dB", content: "canon-B" },
      { role: "assistant", digest: "dC", content: "canon-C" },
    ];
    const rehydrated = lru.rehydrateMessages(msgs, digest);
    expect(rehydrated[0]).toBe(msgs[0]); // Never rewrites user messages!
    expect(rehydrated[1]).toBe(rawA);    // A survived LRU refresh.
    expect(rehydrated[2]).toBe(msgs[2]); // B was evicted.
    expect(rehydrated[3]).toBe(rawC);

    // Zero-hit returns exact input array reference.
    const missMsgs = [{ role: "assistant", digest: "dUnknown", content: "x" }];
    expect(lru.rehydrateMessages(missMsgs, digest)).toBe(missMsgs);

    // Byte cap eviction and single-entry rejection (> maxBytes) without evicting existing entries.
    const byteMap = createCanonicalAssistantMap({ maxEntries: 10, maxBytes: 20 });
    expect(byteMap.remember("k1", { role: "assistant", content: "a".repeat(12) })).toBe(true);
    // Oversized UTF-8 entry (7 * 3 = 21 bytes > 20) rejected without disturbing k1.
    expect(byteMap.remember("kTooBig", { role: "assistant", content: "界".repeat(7) })).toBe(false);
    expect(byteMap.size()).toBe(1);
    // Adding 12-byte k2 pushes total to 24 > 20 -> evicts k1.
    expect(byteMap.remember("k2", { role: "assistant", content: "b".repeat(12) })).toBe(true);
    expect(byteMap.size()).toBe(1);
    byteMap.clear();
    expect(byteMap.size()).toBe(0);
    // After clear(), byte accounting resets so a 20-byte entry fits again.
    expect(byteMap.remember("kFull", { role: "assistant", content: "c".repeat(20) })).toBe(true);
  });

  test("normalizeInbandToolEvents replaces raw XML parameter deltas with canonical JSON before toolcall_end", async () => {
    const partial = { role: "assistant", content: [] };
    const input = [
      { type: "start", partial },
      { type: "toolcall_start", contentIndex: 0, partial },
      { type: "toolcall_delta", contentIndex: 0, delta: "AGENTS.md", partial },
      { type: "toolcall_delta", contentIndex: 0, delta: ":raw", partial },
      {
        type: "toolcall_end",
        contentIndex: 0,
        toolCall: { type: "toolCall", id: "c1", name: "read", arguments: { path: "AGENTS.md:raw", limit: 20 } },
        partial,
      },
      // Missing toolcall_start + null arguments must synthesize start and "{}" delta.
      {
        type: "toolcall_end",
        contentIndex: 1,
        toolCall: { type: "toolCall", id: "c2", name: "pwd", arguments: null },
        partial,
      },
      // Custom freeform tool uses raw `arguments.input`, while __raw-only preserves raw string.
      { type: "toolcall_start", contentIndex: 2, partial },
      {
        type: "toolcall_end",
        contentIndex: 2,
        toolCall: { type: "toolCall", id: "c3", name: "edit", customWireName: "apply_patch", arguments: { input: "PATCH" } },
        partial,
      },
      { type: "toolcall_start", contentIndex: 3, partial },
      {
        type: "toolcall_end",
        contentIndex: 3,
        toolCall: { type: "toolCall", id: "c4", name: "raw_fn", arguments: { __raw: '{"k":1}' } },
        partial,
      },
      { type: "done", reason: "toolUse", message: partial },
    ];

    const out = [];
    for await (const ev of normalizeInbandToolEvents(input)) out.push(ev);

    const deltas = out.filter((ev) => ev.type === "toolcall_delta");
    expect(deltas.map((ev) => [ev.contentIndex, ev.delta])).toEqual([
      [0, '{"path":"AGENTS.md:raw","limit":20}'],
      [1, "{}"],
      [2, "PATCH"],
      [3, '{"k":1}'],
    ]);
    // Missing start for index 1 was synthesized right before its delta and end.
    const typesFor1 = out.filter((ev) => ev.contentIndex === 1).map((ev) => ev.type);
    expect(typesFor1).toEqual(["toolcall_start", "toolcall_delta", "toolcall_end"]);
  });

  test("normalizeInbandToolStream preserves EventStream class, localWork forwarding, result(), and fail/end propagation", async () => {
    class FakeEventStream {
      queue = [];
      waiters = [];
      done = false;
      failed = false;
      error;
      delegates = [];
      #res = Promise.withResolvers();
      constructor() {
        this.#res.promise.catch(() => {});
      }
      forwardLocalWorkFrom(source) {
        this.delegates.push(source);
      }
      push(ev) {
        if (this.done) return;
        if (ev.type === "done") {
          this.done = true;
          this.#res.resolve(ev.message);
        } else if (ev.type === "error") {
          this.done = true;
          this.#res.resolve(ev.error);
        }
        const w = this.waiters.shift();
        if (w) w.resolve({ value: ev, done: false });
        else this.queue.push(ev);
      }
      end(result) {
        this.done = true;
        if (result !== undefined) this.#res.resolve(result);
        else this.#res.reject(new Error("ended without result"));
        while (this.waiters.length) this.waiters.shift().resolve({ value: undefined, done: true });
      }
      fail(err) {
        this.done = true;
        this.failed = true;
        this.error = err;
        this.#res.reject(err);
        while (this.waiters.length) this.waiters.shift().reject(err);
      }
      result() {
        return this.#res.promise;
      }
      async *[Symbol.asyncIterator]() {
        while (true) {
          if (this.queue.length) yield this.queue.shift();
          else if (this.failed) throw this.error;
          else if (this.done) return;
          else {
            const next = await new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
            if (next.done) return;
            yield next.value;
          }
        }
      }
    }

    // 1. Normal EventStream: subclass preserved, raw delta replaced with JSON, result() resolves, localWork detached.
    const src = new FakeEventStream();
    const wrapped = normalizeInbandToolStream(src);
    expect(wrapped).toBeInstanceOf(FakeEventStream);
    expect(wrapped.delegates[0]).toBe(src);
    const finalMsg = { role: "assistant", content: [{ type: "toolCall", id: "id1", name: "bash", arguments: { command: "ls" } }] };
    src.push({ type: "toolcall_start", contentIndex: 0, partial: finalMsg });
    src.push({ type: "toolcall_delta", contentIndex: 0, delta: "ls", partial: finalMsg });
    src.push({ type: "toolcall_end", contentIndex: 0, toolCall: finalMsg.content[0], partial: finalMsg });
    src.push({ type: "done", reason: "toolUse", message: finalMsg });

    const seen = [];
    for await (const ev of wrapped) seen.push(ev);
    expect(seen.filter((e) => e.type === "toolcall_delta").map((e) => e.delta)).toEqual(['{"command":"ls"}']);
    expect(await wrapped.result()).toBe(finalMsg);
    expect(wrapped.delegates.at(-1)).toBeUndefined();

    // 2. Failure propagation rejects both iteration and result().
    const failing = new FakeEventStream();
    const wrappedFail = normalizeInbandToolStream(failing);
    failing.fail(new Error("transport boom"));
    await expect(wrappedFail.result()).rejects.toThrow("transport boom");

    // 3. end(result) without a done event settles wrapped.result() cleanly.
    const endedWithResult = new FakeEventStream();
    const wrappedEnded = normalizeInbandToolStream(endedWithResult);
    endedWithResult.end(finalMsg);
    expect(await wrappedEnded.result()).toBe(finalMsg);

    // 4. Plain async iterable fallback + non-iterable passthrough.
    const plain = {
      async *[Symbol.asyncIterator]() {
        yield { type: "toolcall_start", contentIndex: 0, partial: finalMsg };
        yield { type: "toolcall_delta", contentIndex: 0, delta: "raw", partial: finalMsg };
        yield { type: "toolcall_end", contentIndex: 0, toolCall: finalMsg.content[0], partial: finalMsg };
      },
      result: async () => finalMsg,
    };
    const wrappedPlain = normalizeInbandToolStream(plain);
    const plainEvents = [];
    for await (const ev of wrappedPlain) plainEvents.push(ev);
    expect(plainEvents.filter((e) => e.type === "toolcall_delta").map((e) => e.delta)).toEqual(['{"command":"ls"}']);
    expect(await wrappedPlain.result()).toBe(finalMsg);
    expect(normalizeInbandToolStream("non-stream")).toBe("non-stream");
  });
});
