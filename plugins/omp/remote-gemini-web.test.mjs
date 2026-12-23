import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { descriptorFor, parseRecipe, serializeRecipe } from "./contract.mjs";
import {
  GEMINI_WEB_PROVIDER,
  createGeminiWebOAuthProvider,
  decodeGeminiWebCredential,
  encodeGeminiWebCredential,
  hasCompletedGeminiWebCookies,
  serializeGoogleBrowserCookies,
} from "./gemini-web-auth.mjs";
import { runGeminiWebLogin } from "./gemini-web-login.mjs";
import { createGeminiWebWorker, hasGeminiWebBinary } from "./gemini-web-worker.mjs";
import { decodeUpstream } from "./local-codec.mjs";
import { createRemoteGateway, validateConfig } from "./remote.mjs";

const PSID_A = "secret-psid-account-a-0123456789abcdef";
const PSIDTS_A = "secret-psidts-account-a-fedcba9876543210";
const PSIDTS_A_ROTATED = "secret-psidts-account-a-rotated-99999999";
const PSID_B = "secret-psid-account-b-abcdef0123456789";
const PSIDTS_B = "secret-psidts-account-b-1111222233334444";

const HEADERS = {
  "content-type": "application/json",
  "x-zproxy-user-id": "c".repeat(32),
  "x-zproxy-user-nickname": Buffer.from("Gemini Web test user").toString("base64url"),
};

const XML_DELTAS = [
  'Checking file.\x3cinvoke name="read">\x3cparameter name="path">',
  "中文.txt",
  '\x3c/parameter>\x3cparameter name="limit">42\x3c/parameter>\x3c/invoke>',
];

function ssePayload(deltas, { thought, finishReason = "stop", includeUsage = true, done = true, session = null } = {}) {
  const chunks = [];
  chunks.push(`data: ${JSON.stringify({
    id: "chatcmpl-gw-fixture", object: "chat.completion.chunk", created: 1, model: "gemini-4-neon",
    choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
  })}\n\n`);
  if (thought) {
    chunks.push(`data: ${JSON.stringify({
      id: "chatcmpl-gw-fixture", object: "chat.completion.chunk", created: 1, model: "gemini-4-neon",
      choices: [{ index: 0, delta: { reasoning_content: thought }, finish_reason: null }],
    })}\n\n`);
  }
  for (const content of deltas) {
    chunks.push(`data: ${JSON.stringify({
      id: "chatcmpl-gw-fixture", object: "chat.completion.chunk", created: 1, model: "gemini-4-neon",
      choices: [{ index: 0, delta: { content }, finish_reason: null }],
    })}\n\n`);
  }
  if (finishReason) {
    chunks.push(`data: ${JSON.stringify({
      id: "chatcmpl-gw-fixture", object: "chat.completion.chunk", created: 1, model: "gemini-4-neon",
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    })}\n\n`);
  }
  if (includeUsage) {
    chunks.push(`data: ${JSON.stringify({
      id: "chatcmpl-gw-fixture", object: "chat.completion.chunk", created: 1, model: "gemini-4-neon",
      choices: [], usage: { prompt_tokens: 18, completion_tokens: 9, total_tokens: 27 },
    })}\n\n`);
  }
  if (session) {
    chunks.push(`data: ${JSON.stringify({ id: "chatcmpl-gw-fixture", zproxy_session: session })}\n\n`);
  }
  if (done) chunks.push("data: [DONE]\n\n");
  return chunks.join("");
}

function expectNoSecret(...values) {
  for (const value of values) {
    const text = String(value ?? "");
    for (const secret of [PSID_A, PSIDTS_A, PSIDTS_A_ROTATED, PSID_B, PSIDTS_B]) {
      expect(text).not.toContain(secret);
    }
  }
}

async function decodeFramedResponse(response, request, path = "/v1/chat/completions") {
  expect(response.headers.get("x-zproxy-decode")).toBe("1");
  const bytes = new Uint8Array(await response.arrayBuffer());
  const size = new DataView(bytes.buffer).getUint32(0);
  const metadataText = new TextDecoder().decode(bytes.subarray(4, size + 4));
  expectNoSecret(metadataText);
  const metadata = JSON.parse(metadataText);
  return {
    metadata,
    decoded: await decodeUpstream({
      path,
      request,
      metadata,
      recipe: metadata.recipe,
      status: response.status,
      headers: [...response.headers],
      body: new Response(bytes.subarray(size + 4)).body,
    }),
  };
}

describe("Gemini Web browser cookie and recipe contract helpers", () => {
  test("detects completed Google + Gemini cookies and strips partitioned or foreign domains", () => {
    expect(hasCompletedGeminiWebCookies([
      { name: "__Secure-1PSID", value: PSID_A, domain: ".google.com" },
      { name: "SAPISID", value: "sap-1", domain: ".google.com" },
    ])).toBe(false);

    const browserCookies = [
      { name: "__Secure-1PSID", value: PSID_A, domain: ".google.com", path: "/", httpOnly: true, secure: true },
      { name: "__Secure-1PSIDTS", value: PSIDTS_A, domain: ".google.com", path: "/", httpOnly: true, secure: true },
      { name: "SAPISID", value: "sap-1", domain: ".google.com", path: "/", httpOnly: false, secure: true },
      { name: "OSID", value: "osid-1", domain: "gemini.google.com", path: "/", httpOnly: true, secure: true },
      { name: "PART", value: "skip", domain: ".google.com", partitionKey: { topLevelSite: "https://other.test" } },
      { name: "OTHER", value: "skip", domain: ".example.com" },
    ];
    expect(hasCompletedGeminiWebCookies(browserCookies)).toBe(true);
    const filtered = JSON.parse(serializeGoogleBrowserCookies(browserCookies));
    expect(filtered.map(c => c.name)).toEqual(["__Secure-1PSID", "__Secure-1PSIDTS", "SAPISID", "OSID"]);
  });

  test("recipe contract allows whitelisted inbandToolDialect=xml and rejects unknown dialects", () => {
    const recipe = descriptorFor({
      api: "openai-completions",
      provider: GEMINI_WEB_PROVIDER,
      id: "gemini-4-neon",
      reasoning: true,
      input: ["text", "image"],
      compat: { streamMarkupHealingPattern: null, inbandToolDialect: "xml" },
    });
    expect(parseRecipe(serializeRecipe(recipe)).compat.inbandToolDialect).toBe("xml");
    expect(() => parseRecipe(JSON.stringify({
      ...recipe,
      compat: { ...recipe.compat, inbandToolDialect: "custom-shell" },
    }))).toThrow(/inband tool dialect/i);
  });

  test("validateConfig accepts geminiWeb multi-turn session options and rejects invalid values", () => {
    const valid = validateConfig({
      version: 1,
      authDatabase: "/tmp/auth.db",
      geminiWeb: { enabled: true, continueSession: true, sessionTtlMs: 600_000, saveHistory: false },
    });
    expect(valid.geminiWeb).toMatchObject({
      enabled: true, continueSession: true, sessionTtlMs: 600_000, saveHistory: false,
    });
    const tuned = validateConfig({
      version: 1,
      authDatabase: "/tmp/auth.db",
      geminiWeb: { concurrency: 32, headerTimeoutMs: 900_000, idleTimeoutMs: 180_000 },
    });
    expect(tuned.geminiWeb).toMatchObject({ concurrency: 32, headerTimeoutMs: 900_000, idleTimeoutMs: 180_000 });
    const unlimited = validateConfig({
      version: 1,
      authDatabase: "/tmp/auth.db",
      geminiWeb: { concurrency: 0 },
    });
    expect(unlimited.geminiWeb.concurrency).toBe(0);
    for (const concurrency of [-1, 1.5]) {
      expect(() => validateConfig({
        version: 1, authDatabase: "/tmp/auth.db", geminiWeb: { concurrency },
      })).toThrow(/concurrency/);
    }
    expect(() => validateConfig({
      version: 1, authDatabase: "/tmp/auth.db", geminiWeb: { headerTimeoutMs: 999 },
    })).toThrow(/headerTimeoutMs/);
    expect(() => validateConfig({
      version: 1, authDatabase: "/tmp/auth.db", geminiWeb: { idleTimeoutMs: 1_800_001 },
    })).toThrow(/idleTimeoutMs/);
    expect(() => validateConfig({
      version: 1, authDatabase: "/tmp/auth.db", geminiWeb: { continueSession: "yes" },
    })).toThrow(/continueSession/);
    expect(() => validateConfig({
      version: 1, authDatabase: "/tmp/auth.db", geminiWeb: { sessionTtlMs: 1000 },
    })).toThrow(/sessionTtlMs/);
    expect(() => validateConfig({
      version: 1, authDatabase: "/tmp/auth.db", geminiWeb: { saveHistory: 1 },
    })).toThrow(/saveHistory/);
    expect(() => validateConfig({
      version: 1, authDatabase: "/tmp/auth.db", geminiWeb: { unknownKey: true },
    })).toThrow(/Unknown geminiWeb/);
  });
});

describe("Real static Go zproxy-gemini-web binary contract", () => {
  test("starts over private 0600 unix socket, reports upstream commit, validates /bind-session, rejects native tools, and shuts down cleanly", async () => {
    if (process.platform !== "linux") {
      // zproxy-gemini-web is a remote-server-only static Linux ELF worker; skip on non-Linux client hosts.
      return;
    }
    if (!hasGeminiWebBinary()) {
      throw new Error("Run python3 scripts/prepare-gemini-web.py before running this test.");
    }
    const worker = createGeminiWebWorker();
    try {
      const health = await worker.health();
      expect(health.ready).toBe(true);
      expect(typeof health.version).toBe("string");
      expect(health.version.length).toBeGreaterThanOrEqual(7);

      // /bind-session was removed; session cursors travel inline via zproxy_session SSE frame.
      await expect(worker.bindSession({
        turnId: "chatcmpl-gw-nonexistent",
        handle: "test-h1",
        sessionScope: "user-1",
        key: "k1",
      })).rejects.toThrow(/unknown private route/i);

      const badTools = await worker.chat({
        account: {
          handle: "test-h1",
          cookies: [{ name: "__Secure-1PSID", value: PSID_A, domain: ".google.com", path: "/" }],
        },
        model: "gemini-4-neon",
        prompt: "hi",
        tools: [{ type: "function", function: { name: "read" } }],
      });
      expect(badTools.status).toBe(400);
      expectNoSecret(await badTools.text());

      const badImage = await worker.chat({
        account: {
          handle: "test-h1",
          cookies: [{ name: "__Secure-1PSID", value: PSID_A, domain: ".google.com", path: "/" }],
        },
        model: "gemini-4-neon",
        prompt: "describe image",
        images: ["https://example.invalid/remote.png"],
      });
      expect(badImage.status).toBe(400);
      await badImage.arrayBuffer();
    } finally {
      await worker.close();
    }
  });
});

describe("Browser sign-in, headless fallback, and CLI login into agent.db", () => {
  let folder;
  beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), "zproxy-gw-login-")); });
  afterAll(async () => { if (folder) await rm(folder, { recursive: true, force: true }); });

  test("OAuth provider browser sign-in captures cookies, verifies via worker, and stores into AuthStorage", async () => {
    const importedCalls = [];
    const fakeWorker = {
      async importCookies(payload) {
        importedCalls.push(payload);
        if (payload.discover) return { accounts: [{ auth_user: 0, email: "alice@example.test" }] };
        return {
          email: "alice@example.test",
          accountId: "alice",
          tier: "pro",
          contextWindow: 1048576,
          cookies: [
            { name: "__Secure-1PSID", value: PSID_A, domain: ".google.com", path: "/" },
            { name: "__Secure-1PSIDTS", value: PSIDTS_A, domain: ".google.com", path: "/" },
          ],
          models: [{ id: "gemini-4-neon", displayName: "4 Neon", thinkingLevels: ["low", "high"], contextWindow: 1048576 }],
        };
      },
      async rotate() {
        return {
          ok: true,
          nextWaitMs: 600_000,
          email: "alice@example.test",
          tier: "pro",
          cookies: [
            { name: "__Secure-1PSID", value: PSID_A, domain: ".google.com", path: "/" },
            { name: "__Secure-1PSIDTS", value: PSIDTS_A_ROTATED, domain: ".google.com", path: "/" },
          ],
        };
      },
    };

    const oauth = createGeminiWebOAuthProvider({
      getWorker: () => fakeWorker,
      canOpenBrowser: () => true,
      captureBrowser: async () => JSON.stringify([
        { name: "__Secure-1PSID", value: PSID_A, domain: ".google.com" },
        { name: "SAPISID", value: "sap", domain: ".google.com" },
      ]),
    });

    const credential = await oauth.login({ onProgress: () => {}, onPrompt: async () => "" });
    expect(credential.email).toBe("alice@example.test");
    expect(credential.tier).toBe("pro");
    expect(decodeGeminiWebCredential(credential).cookies[0].value).toBe(PSID_A);
    expect(importedCalls.some(c => !c.discover)).toBe(true);

    const rotated = await oauth.refreshToken(credential);
    expect(decodeGeminiWebCredential(rotated).cookies[1].value).toBe(PSIDTS_A_ROTATED);
  });

  test("CLI login persists 0600 agent.db, --list never prints cookies, and --logout removes the account", async () => {
    const dbPath = join(folder, "agent.db");
    const cookiePath = join(folder, "state.json");
    await writeFile(cookiePath, JSON.stringify({
      cookies: [{ name: "__Secure-1PSID", value: PSID_A, domain: ".google.com" }],
    }));
    const fakeWorker = {
      async importCookies() {
        return {
          email: "cli-user@example.test",
          accountId: "cli-user",
          tier: "ultra",
          contextWindow: 1048576,
          cookies: [
            { name: "__Secure-1PSID", value: PSID_A, domain: ".google.com", path: "/" },
            { name: "__Secure-1PSIDTS", value: PSIDTS_A, domain: ".google.com", path: "/" },
          ],
          models: [{ id: "gemini-4-carbon", displayName: "4 Carbon", thinkingLevels: ["high"], contextWindow: 1048576 }],
        };
      },
      async close() {},
    };

    const chunks = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = chunk => { chunks.push(String(chunk)); return true; };
    try {
      await runGeminiWebLogin(["--auth-db", dbPath, "--cookie-file", cookiePath], { worker: fakeWorker });
      if (process.platform !== "win32") expect((await stat(dbPath)).mode & 0o777).toBe(0o600);
      await runGeminiWebLogin(["--auth-db", dbPath, "--list"], { worker: fakeWorker });
      const listed = chunks.join("");
      expect(listed).toContain("cli-user@example.test");
      expect(listed).toContain("gemini-4-carbon");
      expectNoSecret(listed);
      await runGeminiWebLogin(["--auth-db", dbPath, "--logout", "cli-user@example.test"], { worker: fakeWorker });
    } finally {
      process.stdout.write = origWrite;
    }

    const storage = await AuthStorage.create(dbPath, {});
    try {
      await storage.credentials.reload();
      expect(storage.credentials.list(GEMINI_WEB_PROVIDER)).toHaveLength(0);
    } finally {
      storage.close();
    }
  });
});

describe("Remote gateway + local OMP codec XML tool bridge end-to-end", () => {
  let folder;
  let dbPath;
  let gateway;
  let workerMode = "ok"; // ok | fabricated | truncated | native-tool | refresh-once | failover-429 | hang
  // | deadline | overflow | throwing-timeout | concurrent
  let chatCalls = [];
  let bindCalls = [];
  let rotateCalls = 0;
  const cookiesByHandle = new Map();
  let hangCancelled = false;
  let inFlight = 0;
  let peakInFlight = 0;
  const concurrencyGate = Promise.withResolvers();

  const fakeWorker = {
    async models({ account }) {
      const isA = account.cookies.some(c => c.value === PSID_A);
      cookiesByHandle.set(account.handle, { cookies: account.cookies, version: 0 });
      return {
        email: isA ? "alice@example.test" : "bob@example.test",
        tier: "pro",
        contextWindow: 1048576,
        models: [
          { id: "gemini-4-neon", displayName: "4 Neon", thinkingLevels: ["low", "medium", "high"], contextWindow: 1048576 },
          { id: "gemini-4-hydrogen", displayName: "4 Hydrogen", thinkingLevels: ["low", "high"], contextWindow: 1048576 },
        ],
        cookies: account.cookies,
        cookieVersion: 0,
      };
    },
    async rotate({ account }) {
      rotateCalls += 1;
      const psid = account.cookies.find(c => c.name === "__Secure-1PSID")?.value ?? PSID_A;
      const rotated = [
        { name: "__Secure-1PSID", value: psid, domain: ".google.com", path: "/" },
        { name: "__Secure-1PSIDTS", value: PSIDTS_A_ROTATED, domain: ".google.com", path: "/" },
      ];
      const nextVer = (cookiesByHandle.get(account.handle)?.version ?? 0) + 1;
      cookiesByHandle.set(account.handle, { cookies: rotated, version: nextVer });
      return {
        ok: true,
        nextWaitMs: 600_000,
        email: psid === PSID_A ? "alice@example.test" : "bob@example.test",
        tier: "pro",
        cookies: rotated,
        cookieVersion: nextVer,
      };
    },
    async cookies(handle) {
      const entry = cookiesByHandle.get(handle);
      return { cookies: entry?.cookies ?? [], cookieVersion: entry?.version ?? 0 };
    },
    async bindSession(payload) {
      bindCalls.push(payload);
      return { bound: true };
    },
    async chat(payload, { signal }) {
      chatCalls.push(payload);
      const psid = payload.account.cookies.find(c => c.name === "__Secure-1PSID")?.value;
      if (workerMode === "refresh-once") {
        const hasRotated = payload.account.cookies.some(c => c.value === PSIDTS_A_ROTATED);
        if (!hasRotated) {
          return Response.json({ error: { type: "authentication_error", message: "session expired" } }, { status: 401 });
        }
      }
      if (workerMode === "failover-429") {
        const isFirstAttemptAccount = psid === chatCalls.at(-1)?.account?.cookies?.find(c => c.name === "__Secure-1PSID")?.value
          && psid === PSID_B;
        if (isFirstAttemptAccount) {
          return Response.json({ error: { type: "insufficient_quota", message: "account B rate limit exceeded" } }, {
            status: 429, headers: { "retry-after": "3" },
          });
        }
      }
      if (workerMode === "native-tool") {
        return new Response(
          'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_bad","type":"function","function":{"name":"read","arguments":"{}"}}]}}]}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (workerMode === "truncated") {
        return new Response(ssePayload(["partial-only"], { finishReason: null, includeUsage: false, done: false }), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (workerMode === "fabricated") {
        return new Response(ssePayload([...XML_DELTAS, "\x3ctool_response>HALLUCINATED_OUTPUT\x3c/tool_response>Fake final"], { thought: "plan" }), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (workerMode === "hang") {
        const firstChunk = new TextEncoder().encode(ssePayload(["early"], { finishReason: null, includeUsage: false, done: false }));
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(firstChunk);
            signal?.addEventListener("abort", () => { hangCancelled = true; try { c.close(); } catch {} }, { once: true });
          },
          cancel() { hangCancelled = true; },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      if (workerMode === "deadline") {
        // The worker waited for Google past the Web deadline, then answered 504.
        return Response.json({
          error: { type: "upstream_error", code: "upstream_timeout", message: "官网的回答 10m0s 没有新内容" },
        }, { status: 504 });
      }
      if (workerMode === "overflow") {
        return Response.json({
          error: {
            type: "invalid_request_error",
            code: "context_length_exceeded",
            message: "The prompt exceeds the model's context window.",
          },
        }, { status: 400 });
      }
      if (workerMode === "throwing-timeout") {
        throw new Error("The Gemini Web turn timed out.");
      }
      if (workerMode === "concurrent") {
        // Hold every turn until the test releases them, so the worker-side
        // concurrency cap is observed rather than hidden by fast replies.
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await concurrencyGate.promise;
        inFlight -= 1;
      }
      const isSecondTurn = Boolean(payload.session_anchor) ||
        (typeof payload.prompt === "string" && payload.prompt.includes("roundtrip-result"));
      const wire = isSecondTurn
        ? ssePayload(["final answer"], {
            thought: "done",
            session: { cid: "c_gw_1", rid: "r_gw_2", rcid: "rc_gw_2", token: "tok2", model_mode: 1, turns: 2, saved: false, context_tokens: 30 },
          })
        : ssePayload(XML_DELTAS, {
            thought: "plan",
            session: { cid: "c_gw_1", rid: "r_gw_1", rcid: "rc_gw_1", token: "tok1", model_mode: 1, turns: 1, saved: false, context_tokens: 15 },
          });
      const prevVer = cookiesByHandle.get(payload.account.handle)?.version ?? 0;
      const rotated = [
        { name: "__Secure-1PSID", value: psid, domain: ".google.com", path: "/" },
        { name: "__Secure-1PSIDTS", value: psid === PSID_A ? PSIDTS_A_ROTATED : PSIDTS_B, domain: ".google.com", path: "/" },
      ];
      cookiesByHandle.set(payload.account.handle, { cookies: rotated, version: prevVer + 1 });
      return new Response(wire, { headers: { "content-type": "text/event-stream" } });
    },
    async close() {},
  };

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "zproxy-gw-remote-"));
    dbPath = join(folder, "agent.db");
    const modelsFile = join(folder, "models.yml");
    await writeFile(modelsFile, JSON.stringify({ providers: {} }));

    const seed = await AuthStorage.create(dbPath, {});
    await seed.credentials.upsertOAuth(GEMINI_WEB_PROVIDER, {
      type: "oauth",
      ...encodeGeminiWebCredential({
        cookies: [
          { name: "__Secure-1PSID", value: PSID_A, domain: ".google.com", path: "/" },
          { name: "__Secure-1PSIDTS", value: PSIDTS_A, domain: ".google.com", path: "/" },
        ],
        email: "alice@example.test",
        accountId: "alice",
        tier: "pro",
        contextWindow: 1048576,
        models: [
          { id: "gemini-4-neon", displayName: "4 Neon", thinkingLevels: ["low", "high"], contextWindow: 1048576 },
        ],
      }),
    });
    await seed.credentials.upsertOAuth(GEMINI_WEB_PROVIDER, {
      type: "oauth",
      ...encodeGeminiWebCredential({
        cookies: [
          { name: "__Secure-1PSID", value: PSID_B, domain: ".google.com", path: "/" },
          { name: "__Secure-1PSIDTS", value: PSIDTS_B, domain: ".google.com", path: "/" },
        ],
        email: "bob@example.test",
        accountId: "bob",
        tier: "pro",
        contextWindow: 1048576,
        models: [
          { id: "gemini-4-neon", displayName: "4 Neon", thinkingLevels: ["low", "high"], contextWindow: 1048576 },
        ],
      }),
    });
    seed.close();

    gateway = await createRemoteGateway(
      { version: 1, authDatabase: dbPath, modelsFile, discovery: "offline", geminiWeb: true },
      { geminiWebWorker: fakeWorker },
    );
  }, 30000);

  afterAll(async () => {
    await gateway?.close();
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  const invoke = (body, path = "/v1/chat/completions") =>
    gateway.handle(new Request(`http://private${path}`, { method: "POST", headers: HEADERS, body: JSON.stringify(body) }));

  test("user-side OMP sends native OpenAI tools while zproxy encodes/decodes XML and binds multi-turn session keys across a streaming roundtrip", async () => {
    workerMode = "ok";
    const beforeBind = bindCalls.length;
    const tools = [{
      name: "read",
      description: "Read a fixture file.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, limit: { type: "number" } },
        required: ["path"],
      },
    }];
    const model = buildModel({
      api: "openai-completions", provider: "kw92", id: "web-xml/gemini-4-neon",
      name: "Gemini 4 Neon via zproxy", baseUrl: "http://private/v1", reasoning: true,
      input: ["text", "image"], contextWindow: 1048576, maxTokens: 65536,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    const history = [{ role: "user", content: "Inspect fixture.", timestamp: Date.now() }];

    // Simulate zproxy client (local-codec.mjs) + zproxy server (remote-gemini-web.mjs).
    const zproxyFetch = async (input, init) => {
      const req = new Request(input, init);
      const rawBody = await req.clone().json();
      const privateHeaders = new Headers(req.headers);
      for (const [k, v] of Object.entries(HEADERS)) privateHeaders.set(k, v);
      const remoteResp = await gateway.handle(new Request(req, { headers: privateHeaders }));
      if (remoteResp.headers.get("x-zproxy-decode") !== "1") return remoteResp;
      const { metadata, decoded } = await decodeFramedResponse(remoteResp, rawBody);
      expect(metadata.isStreaming).toBe(true);
      expect(parseRecipe(metadata.recipe).compat.inbandToolDialect).toBe("xml");
      return decoded;
    };

    const first = await streamOpenAICompletions(model, { messages: history, tools }, {
      apiKey: "local-placeholder",
      maxHttpAttempts: 1,
      fetch: zproxyFetch,
    }).result();

    expect(first.stopReason).toBe("toolUse");
    const calls = first.content.filter(p => p.type === "toolCall");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ name: "read", arguments: { path: "中文.txt", limit: 42 } });
    // Worker received pure XML prompt + zero native tools + continue_session + client_tools.
    const workerTurn1 = chatCalls.at(-1);
    expect(workerTurn1.tools).toBeUndefined();
    expect(workerTurn1.client_tools).toBe(true);
    // The per-account concurrency cap reaches the worker (0 = unlimited).
    expect(workerTurn1.account.concurrency).toBe(0);
    expect(typeof workerTurn1.prompt).toBe("string");
    expect(workerTurn1.prompt).toContain("\x3ctools>");
    expect(workerTurn1.prompt).toContain("\x3cinvoke");

    history.push(first, {
      role: "toolResult", toolCallId: calls[0].id, toolName: "read",
      content: [{ type: "text", text: "roundtrip-result" }], isError: false, timestamp: Date.now(),
    });
    const second = await streamOpenAICompletions(model, { messages: history, tools }, {
      apiKey: "local-placeholder",
      maxHttpAttempts: 1,
      fetch: zproxyFetch,
    }).result();

    expect(second.stopReason).toBe("stop");
    expect(second.content.some(p => p.type === "text" && p.text === "final answer")).toBe(true);
    const workerTurn2 = chatCalls.at(-1);
    expect(workerTurn2.session_anchor).toMatchObject({ cid: "c_gw_1", rid: "r_gw_1", rcid: "rc_gw_1", token: "tok1" });
    expect(typeof workerTurn2.prompt).toBe("string");
    expect(workerTurn2.prompt).toContain("\x3ctool_response>");
    expect(workerTurn2.prompt).toContain("roundtrip-result");
  });

  test("continueSession: false disables session continuation and bindSession", async () => {
    workerMode = "ok";
    const offDir = await mkdtemp(join(tmpdir(), "zproxy-gw-nocont-"));
    const offDb = join(offDir, "agent.db");
    const offModels = join(offDir, "models.yml");
    await writeFile(offModels, JSON.stringify({ providers: {} }));
    const offSeed = await AuthStorage.create(offDb, {});
    await offSeed.credentials.upsertOAuth(GEMINI_WEB_PROVIDER, {
      type: "oauth",
      ...encodeGeminiWebCredential({
        cookies: [
          { name: "__Secure-1PSID", value: PSID_A, domain: ".google.com", path: "/" },
          { name: "__Secure-1PSIDTS", value: PSIDTS_A, domain: ".google.com", path: "/" },
        ],
        email: "off@example.test",
        accountId: "off-user",
        tier: "pro",
        contextWindow: 1048576,
        models: [{ id: "gemini-4-neon", displayName: "4 Neon", thinkingLevels: ["high"], contextWindow: 1048576 }],
      }),
    });
    offSeed.close();
    const offGw = await createRemoteGateway(
      {
        version: 1, authDatabase: offDb, modelsFile: offModels, discovery: "offline",
        geminiWeb: { enabled: true, continueSession: false },
      },
      { geminiWebWorker: fakeWorker },
    );
    try {
      const beforeBind = bindCalls.length;
      const req = {
        model: "web-xml/gemini-4-neon",
        stream: false,
        tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
        messages: [
          { role: "user", content: "turn 1" },
          { role: "assistant", content: "hi" },
          { role: "user", content: "turn 2" },
        ],
      };
      const resp = await offGw.handle(new Request("http://private/v1/chat/completions", {
        method: "POST", headers: HEADERS, body: JSON.stringify(req),
      }));
      expect(resp.status).toBe(200);
      await resp.arrayBuffer();
      const sent = chatCalls.at(-1);
      expect(sent.session_anchor).toBeUndefined();
      expect(bindCalls.length).toBe(beforeBind);
    } finally {
      await offGw.close();
      await rm(offDir, { recursive: true, force: true });
    }
  });

  test("buffered native tools decode into OpenAI message.tool_calls and cut off fabricated tool_response", async () => {
    const tools = [{
      type: "function",
      function: {
        name: "read",
        description: "Read file",
        parameters: { type: "object", properties: { path: { type: "string" }, limit: { type: "number" } }, required: ["path"] },
      },
    }];

    workerMode = "fabricated";
    const request = {
      model: "web-xml/gemini-4-neon",
      stream: false,
      tools,
      messages: [{ role: "user", content: "read it" }],
    };
    const response = await invoke(request);
    expect(response.status).toBe(200);
    const { metadata, decoded } = await decodeFramedResponse(response, request);
    expect(metadata).toMatchObject({ decoder: "omp-response", version: 2, isStreaming: false });
    expect(parseRecipe(metadata.recipe).compat.inbandToolDialect).toBe("xml");
    expect(decoded.status).toBe(200);
    const answer = await decoded.json();
    expect(answer.choices[0].finish_reason).toBe("tool_calls");
    expect(answer.choices[0].message.tool_calls).toHaveLength(1);
    expect(answer.choices[0].message.tool_calls[0].function.name).toBe("read");
    expect(JSON.parse(answer.choices[0].message.tool_calls[0].function.arguments)).toEqual({ path: "中文.txt", limit: 42 });
    expect(answer.choices[0].message.content).not.toContain("HALLUCINATED_OUTPUT");
    expect(answer.choices[0].message.content).not.toContain("\x3cinvoke");

    // Plain request with tool_choice: "none" stays pure text without XML tool decoding.
    workerMode = "ok";
    const plainReq = {
      model: "web-xml/gemini-4-neon",
      stream: false,
      tools,
      tool_choice: "none",
      messages: [{ role: "user", content: "plain check" }],
    };
    const plainResp = await invoke(plainReq);
    expect(plainResp.status).toBe(200);
    const { metadata: plainMeta, decoded: plainDecoded } = await decodeFramedResponse(plainResp, plainReq);
    expect(parseRecipe(plainMeta.recipe).compat.inbandToolDialect).toBeUndefined();
    const plainJson = await plainDecoded.json();
    expect(plainJson.choices[0].message.content).toBe(XML_DELTAS.join(""));
    expect(plainJson.choices[0].message).not.toHaveProperty("tool_calls");
    expect(plainJson.choices[0].finish_reason).toBe("stop");
  });

  test("rejects remote images, legacy functions/completions, unexpected native worker tools, and truncated streams", async () => {
    const before = chatCalls.length;
    const remoteImg = await invoke({
      model: "web-xml/gemini-4-neon", stream: true,
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.invalid/pic.png" } }] }],
    });
    expect(remoteImg.status).toBe(400);
    await remoteImg.arrayBuffer();

    const legacyFn = await invoke({
      model: "web-xml/gemini-4-neon", stream: true,
      messages: [{ role: "user", content: "hi" }],
      functions: [{ name: "read", parameters: { type: "object" } }],
    });
    expect(legacyFn.status).toBe(400);
    await legacyFn.arrayBuffer();

    const legacy = await invoke({ model: "web-xml/gemini-4-neon", prompt: "hi", stream: false }, "/v1/completions");
    expect(legacy.status).toBe(400);
    await legacy.arrayBuffer();
    expect(chatCalls.length).toBe(before);

    workerMode = "native-tool";
    const badEvent = await invoke({ model: "web-xml/gemini-4-neon", stream: true, messages: [{ role: "user", content: "hi" }] });
    expect(badEvent.status).toBe(502);
    expect(await badEvent.text()).not.toContain("call_bad");

    workerMode = "truncated";
    const truncated = await invoke({ model: "web-xml/gemini-4-neon", stream: true, messages: [{ role: "user", content: "hi" }] });
    if (truncated.ok) await expect(truncated.text()).rejects.toThrow();
    else { expect(truncated.status).toBe(502); await truncated.arrayBuffer(); }
  });

  test("429 on one account fails over to the second account, 401 refreshes via rotate, and cancellation aborts worker", async () => {
    workerMode = "failover-429";
    const before = chatCalls.length;
    const res = await invoke({
      model: "web-xml/gemini-4-neon", stream: true,
      messages: [{ role: "user", content: "failover check" }],
      prompt_cache_key: "failover-session",
    });
    expect(res.status).toBe(200);
    const wire = await res.text();
    expect(wire).toContain("中文.txt");
    expectNoSecret(wire);
    const failoverAttempts = chatCalls.slice(before);
    expect(failoverAttempts.some(call => call.account.cookies.some(c => c.value === PSID_A))).toBe(true);

    // Seed a fresh single-account gateway to force an exact 401 -> refreshToken -> rotate -> 200 proof.
    const singleDir = await mkdtemp(join(tmpdir(), "zproxy-gw-refresh-"));
    const singleDb = join(singleDir, "agent.db");
    const singleModels = join(singleDir, "models.yml");
    await writeFile(singleModels, JSON.stringify({ providers: {} }));
    const singleSeed = await AuthStorage.create(singleDb, {});
    await singleSeed.credentials.upsertOAuth(GEMINI_WEB_PROVIDER, {
      type: "oauth",
      ...encodeGeminiWebCredential({
        cookies: [
          { name: "__Secure-1PSID", value: PSID_A, domain: ".google.com", path: "/" },
          { name: "__Secure-1PSIDTS", value: PSIDTS_A, domain: ".google.com", path: "/" },
        ],
        email: "refresh-only@example.test",
        accountId: "refresh-only",
        tier: "pro",
        contextWindow: 1048576,
        models: [{ id: "gemini-4-neon", displayName: "4 Neon", thinkingLevels: ["high"], contextWindow: 1048576 }],
      }),
    });
    singleSeed.close();
    const singleGw = await createRemoteGateway(
      { version: 1, authDatabase: singleDb, modelsFile: singleModels, discovery: "offline", geminiWeb: true },
      { geminiWebWorker: fakeWorker },
    );
    try {
      workerMode = "refresh-once";
      const beforeRot = rotateCalls;
      const beforeChat = chatCalls.length;
      const refreshed = await singleGw.handle(new Request("http://private/v1/chat/completions", {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({
          model: "web-xml/gemini-4-neon", stream: true,
          messages: [{ role: "user", content: "refresh check" }],
          prompt_cache_key: "refresh-session",
        }),
      }));
      expect(refreshed.status).toBe(200);
      expect(await refreshed.text()).toContain("中文.txt");
      expect(rotateCalls).toBe(beforeRot + 1);
      expect(chatCalls.length).toBe(beforeChat + 2);
      const saved = singleGw.storage.credentials.list(GEMINI_WEB_PROVIDER)[0].credential;
      expect(decodeGeminiWebCredential(saved).cookies.find(c => c.name === "__Secure-1PSIDTS")?.value).toBe(PSIDTS_A_ROTATED);
    } finally {
      await singleGw.close();
      await rm(singleDir, { recursive: true, force: true });
    }

    workerMode = "hang";
    hangCancelled = false;
    const hanging = await invoke({ model: "web-xml/gemini-4-neon", stream: true, messages: [{ role: "user", content: "hang" }] });
    expect(hanging.status).toBe(200);
    const reader = hanging.body.getReader();
    await reader.read();
    await reader.cancel();
    await Bun.sleep(40);
    expect(hangCancelled).toBe(true);
  });

  test("a Web deadline answers 504 upstream_timeout, never a generic 502", async () => {
    for (const mode of ["deadline", "throwing-timeout"]) {
      workerMode = mode;
      const body = { model: "web-xml/gemini-4-neon", stream: true, messages: [{ role: "user", content: "slow" }] };
      const response = await invoke(body);
      expect(response.status).toBe(504);
      const payload = await response.json();
      expect(payload.error.type).toBe("upstream_timeout");
    }
  });

  test("a context-window rejection answers 400 invalid_request_error instead of 502", async () => {
    workerMode = "overflow";
    const response = await invoke({
      model: "web-xml/gemini-4-neon", stream: false, messages: [{ role: "user", content: "long" }],
    });
    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload.error.type).toBe("invalid_request_error");
    expect(payload.error.message).toContain("context window");
  });

  test("concurrent turns reach the worker in parallel up to the configured cap", async () => {
    workerMode = "concurrent";
    inFlight = 0;
    peakInFlight = 0;
    const turns = Array.from({ length: 4 }, (_, index) => invoke({
      model: "web-xml/gemini-4-neon",
      stream: false,
      messages: [{ role: "user", content: `parallel-${index}` }],
      prompt_cache_key: `parallel-${index}`,
    }));
    // Give every request a chance to reach the worker before releasing them.
    await Bun.sleep(50);
    concurrencyGate.resolve();
    const responses = await Promise.all(turns);
    for (const response of responses) {
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }
    // Serialized turns would peak at 1; the cap admits all four at once.
    expect(peakInFlight).toBe(4);
    workerMode = "ok";
  });
});
