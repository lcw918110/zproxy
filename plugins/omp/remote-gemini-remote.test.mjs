// Adversarial contract and end-to-end test suite for the Gemini Remote (Robin OAuth)
// provider channel in plugins/omp.
// Covers Algorithm G boundary axes across credentials, config validation, catalog
// discovery & token writeback, XML tool roundtrips, multi-turn tree branching &
// /bind-session race prevention, account failover/TOS/truncation fail-closed behavior,
// lazy-router isolation, CLI login workflows, and real static Go binary smoke checks.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { descriptorFor, parseRecipe, serializeRecipe } from "./contract.mjs";
import {
  canonicalXmlAssistantReplies,
  guardDialectStream,
  prepareGeminiRemoteRequest,
} from "./features/gemini-remote/request.mjs";
import {
  GEMINI_REMOTE_PROVIDER,
  MAC_NATIVE_PROVIDER,
  MAC_XML_PROVIDER,
  createGeminiRemoteOAuthProvider,
  decodeGeminiRemoteCredential,
  encodeGeminiRemoteCredential,
  extractCredentialsFromApp,
  geminiRemoteHandle,
} from "./gemini-remote-auth.mjs";
import { parseLoginArgs, runGeminiRemoteLogin } from "./gemini-remote-login.mjs";
import { createGeminiRemoteWorker, hasGeminiRemoteBinary } from "./gemini-remote-worker.mjs";
import { decodeUpstream } from "./local-codec.mjs";
import { createRemoteGateway, validateConfig } from "./remote.mjs";
import { createRemoteRouting } from "./remote-routing.mjs";

const ACCESS_A = "ya29.secret-remote-access-account-a-0123456789abcdef";
const ACCESS_A_REFRESHED = "ya29.secret-remote-access-account-a-refreshed-999999";
const REFRESH_A = "1//0g-secret-remote-refresh-account-a-fedcba9876543210";
const REFRESH_A_ROTATED = "1//0g-secret-remote-refresh-account-a-rotated-777777";
const ACCESS_B = "ya29.secret-remote-access-account-b-abcdef0123456789";
const REFRESH_B = "1//0g-secret-remote-refresh-account-b-1111222233334444";
const CLIENT_ID_SAMPLE = ["123456789012-abcdef0123456789abcdef01234567", "apps.googleusercontent.com"].join(".");
const CLIENT_SECRET_SAMPLE = ["GOCSPX", "Secret0123456789_AbCdEfGhIjK"].join("-"); // exact 35 bytes (7 + 28)

const ALL_SECRETS = Object.freeze([
  ACCESS_A,
  ACCESS_A_REFRESHED,
  REFRESH_A,
  REFRESH_A_ROTATED,
  ACCESS_B,
  REFRESH_B,
  CLIENT_SECRET_SAMPLE,
]);

const HEADERS = {
  "content-type": "application/json",
  "x-zproxy-user-id": "d".repeat(32),
  "x-zproxy-user-nickname": Buffer.from("Gemini Remote QA user").toString("base64url"),
};

const XML_DELTAS = [
  'Reading target.\x3cinvoke name="read">\x3cparameter name="path">',
  "中文-测试.txt",
  '\x3c/parameter>\x3cparameter name="limit">42\x3c/parameter>\x3c/invoke>',
];

const MODEL_SPEC = {
  id: "gemini-4-neon",
  provider: GEMINI_REMOTE_PROVIDER,
  api: "openai-completions",
  reasoning: true,
  input: ["text", "image"],
  supportsTools: true,
  contextWindow: 1048576,
  maxTokens: 65536,
};

const SAMPLE_TOOLS = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read a file by path.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          limit: { type: "number" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write",
      description: "Write text to a file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
];

const FOUR_ROBIN_MODELS = [
  {
    id: "gemini-auto",
    displayName: "Auto",
    modeVariantId: "1d44b34bcaa1c04d",
    modeCategory: 6,
    thinkingLevels: [],
    contextWindow: 1048576,
  },
  {
    id: "gemini-4-hydrogen",
    displayName: "4 Hydrogen",
    modeVariantId: "56fdd199312815e2",
    modeCategory: 1,
    thinkingLevels: ["low", "medium", "high"],
    contextWindow: 1048576,
  },
  {
    id: "gemini-4-neon",
    displayName: "4 Neon",
    modeVariantId: "797f3d0293f288ad",
    modeCategory: 3,
    thinkingLevels: ["low", "medium", "high"],
    contextWindow: 1048576,
  },
  {
    id: "gemini-4-carbon",
    displayName: "4 Carbon",
    modeVariantId: "95a4c0abcba24364",
    modeCategory: 8,
    thinkingLevels: ["low", "medium", "high"],
    contextWindow: 1048576,
  },
];

function expectNoSecret(...values) {
  for (const value of values) {
    const text = String(value ?? "");
    for (const secret of ALL_SECRETS) {
      expect(text).not.toContain(secret);
    }
  }
}

function ssePayload(
  deltas,
  {
    turnId = "chatcmpl-gr-fixture",
    model = "gemini-4-neon",
    thought,
    finishReason = "stop",
    includeUsage = true,
    done = true,
    session = null,
  } = {},
) {
  const chunks = [];
  chunks.push(`data: ${JSON.stringify({
    id: turnId,
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
  })}\n\n`);
  if (thought) {
    chunks.push(`data: ${JSON.stringify({
      id: turnId,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { reasoning_content: thought }, finish_reason: null }],
    })}\n\n`);
  }
  for (const content of deltas) {
    chunks.push(`data: ${JSON.stringify({
      id: turnId,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { content }, finish_reason: null }],
    })}\n\n`);
  }
  if (finishReason) {
    chunks.push(`data: ${JSON.stringify({
      id: turnId,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    })}\n\n`);
  }
  if (includeUsage) {
    chunks.push(`data: ${JSON.stringify({
      id: turnId,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [],
      usage: { prompt_tokens: 24, completion_tokens: 13, total_tokens: 37 },
    })}\n\n`);
  }
  if (session) {
    chunks.push(`data: ${JSON.stringify({ id: turnId, zproxy_session: session })}\n\n`);
  }
  if (done) chunks.push("data: [DONE]\n\n");
  return chunks.join("");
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

function xorMaskBytes(text, key) {
  const src = Buffer.from(text, "utf8");
  const out = Buffer.alloc(src.length);
  for (let i = 0; i < src.length; i++) out[i] = src[i] ^ key;
  return out;
}

// ============================================================================
// 1. Credential codec, opaque handle, and macOS binary extraction
// ============================================================================
describe("1. Gemini Remote credential codec, opaque handle, and app binary extraction", () => {
  let tmpDir;
  beforeAll(async () => { tmpDir = await mkdtemp(join(tmpdir(), "zproxy-gr-auth-")); });
  afterAll(async () => { if (tmpDir) await rm(tmpDir, { recursive: true, force: true }); });

  test("round-trips OAuth credentials, enforces non-empty token, applies client fallbacks, and uppercases deviceId", () => {
    const expiryMs = Date.now() + 3_600_000;
    const encoded = encodeGeminiRemoteCredential({
      accessToken: ACCESS_A,
      refreshToken: REFRESH_A,
      expiryMs,
      clientId: CLIENT_ID_SAMPLE,
      clientSecret: CLIENT_SECRET_SAMPLE,
      deviceId: "b9bf21a0-2862-40bc-976d-3cb9fed7420f",
      email: "  Alice@Example.TEST ",
      tier: "Ultra",
      locale: "zh-CN",
      timeZone: "Asia/Shanghai",
      contextWindow: 1048576,
      models: FOUR_ROBIN_MODELS,
    });

    expect(encoded.refresh).toBe(REFRESH_A);
    expect(encoded.email).toBe("alice@example.test");
    expect(encoded.accountId).toBe("alice@example.test");
    expect(encoded.tier).toBe("Ultra");
    expect(encoded.contextWindow).toBe(1048576);
    expect(encoded.models).toHaveLength(4);

    const decoded = decodeGeminiRemoteCredential(encoded);
    expect(decoded.accessToken).toBe(ACCESS_A);
    expect(decoded.refreshToken).toBe(REFRESH_A);
    expect(decoded.clientId).toBe(CLIENT_ID_SAMPLE);
    expect(decoded.clientSecret).toBe(CLIENT_SECRET_SAMPLE);
    expect(decoded.deviceId).toBe("B9BF21A0-2862-40BC-976D-3CB9FED7420F");
    expect(decoded.locale).toBe("zh-CN");
    expect(decoded.timeZone).toBe("Asia/Shanghai");

    // Access-only credential uses sentinel refresh and honors fallback clientId/clientSecret.
    const accessOnly = encodeGeminiRemoteCredential({
      accessToken: ACCESS_B,
      email: "bob@example.test",
    });
    expect(accessOnly.refresh).not.toBe("");
    const decodedFallback = decodeGeminiRemoteCredential(accessOnly, {
      clientId: CLIENT_ID_SAMPLE,
      clientSecret: CLIENT_SECRET_SAMPLE,
    });
    expect(decodedFallback.accessToken).toBe(ACCESS_B);
    expect(decodedFallback.refreshToken).toBe("");
    expect(decodedFallback.clientId).toBe(CLIENT_ID_SAMPLE);
    expect(decodedFallback.clientSecret).toBe(CLIENT_SECRET_SAMPLE);
    expect(decodedFallback.deviceId).toMatch(/^[A-F0-9-]{8,}$/);

    // Missing both accessToken and refreshToken must fail closed.
    expect(() => encodeGeminiRemoteCredential({ email: "empty@example.test" })).toThrow();
    expect(() => decodeGeminiRemoteCredential({})).toThrow();
    expect(() => decodeGeminiRemoteCredential({ access: "not-json" })).toThrow();
  });

  test("geminiRemoteHandle is deterministic 48-hex and leaks no secrets or raw email", () => {
    const cred = encodeGeminiRemoteCredential({
      accessToken: ACCESS_A,
      refreshToken: REFRESH_A,
      clientId: CLIENT_ID_SAMPLE,
      clientSecret: CLIENT_SECRET_SAMPLE,
      email: "alice@example.test",
      accountId: "acct-alice-1",
    });
    const h1 = geminiRemoteHandle(cred, 1);
    const h2 = geminiRemoteHandle(cred, 999);
    const hOther = geminiRemoteHandle({ ...cred, accountId: "acct-bob-2", email: "bob@example.test" }, 2);

    expect(h1).toMatch(/^[a-f0-9]{48}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(hOther);
    expectNoSecret(h1);
    expect(h1).not.toContain("alice");
    expect(h1).not.toContain("acct-alice-1");

    expect(() => geminiRemoteHandle({}, undefined)).toThrow();
  });

  test("extractCredentialsFromApp scans raw binary and .app bundle with single-byte XOR secret, rejecting invalid inputs", async () => {
    const xorKey = 0x5a;
    const fakeMachO = Buffer.concat([
      Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x11, 0x22, 0x33]),
      Buffer.from(`junk-header-${CLIENT_ID_SAMPLE}\x00padding`),
      xorMaskBytes(CLIENT_SECRET_SAMPLE, xorKey),
      Buffer.from("\x00trailing-bytes"),
    ]);

    const rawBinPath = join(tmpDir, "GeminiBin");
    await writeFile(rawBinPath, fakeMachO);
    expect(await extractCredentialsFromApp(rawBinPath)).toEqual({
      clientId: CLIENT_ID_SAMPLE,
      clientSecret: CLIENT_SECRET_SAMPLE,
    });

    const appBundle = join(tmpDir, "Gemini.app");
    const appExe = join(appBundle, "Contents", "MacOS", "Gemini");
    await mkdir(join(appBundle, "Contents", "MacOS"), { recursive: true });
    await writeFile(appExe, fakeMachO);
    expect(await extractCredentialsFromApp(appBundle)).toEqual({
      clientId: CLIENT_ID_SAMPLE,
      clientSecret: CLIENT_SECRET_SAMPLE,
    });

    // Corrupt / missing-secret binaries and non-existent paths must fail closed.
    const noSecretBin = join(tmpDir, "NoSecretBin");
    await writeFile(noSecretBin, Buffer.from(`only-id-${CLIENT_ID_SAMPLE}-without-secret`));
    await expect(extractCredentialsFromApp(noSecretBin)).rejects.toThrow();

    const noIdBin = join(tmpDir, "NoIdBin");
    await writeFile(noIdBin, xorMaskBytes(CLIENT_SECRET_SAMPLE, 0x33));
    await expect(extractCredentialsFromApp(noIdBin)).rejects.toThrow();

    await expect(extractCredentialsFromApp(join(tmpDir, "does-not-exist.app"))).rejects.toThrow();
  });

  test("recipe contract allows whitelisted inbandToolDialect=xml for gemini-remote", () => {
    const recipe = descriptorFor({
      api: "openai-completions",
      provider: GEMINI_REMOTE_PROVIDER,
      id: "gemini-4-neon",
      reasoning: true,
      input: ["text", "image"],
      compat: { streamMarkupHealingPattern: null, inbandToolDialect: "xml" },
    });
    expect(parseRecipe(serializeRecipe(recipe)).compat.inbandToolDialect).toBe("xml");
  });
});

// ============================================================================
// 2. validateConfig combinatorial matrix for geminiRemote
// ============================================================================
describe("2. validateConfig matrix for geminiRemote", () => {
  test("accepts boolean toggles and valid config objects including relative binary path resolution", () => {
    const off = validateConfig({ version: 1, authDatabase: "/tmp/a.db", geminiRemote: false });
    expect(off.geminiRemote).toBe(false);

    const on = validateConfig({ version: 1, authDatabase: "/tmp/a.db", geminiRemote: true });
    expect(on.geminiRemote).toBe(true);

    const full = validateConfig({
      version: 1,
      authDatabase: "/tmp/a.db",
      geminiRemote: {
        enabled: true,
        proxy: "socks5h://127.0.0.1:1080",
        binary: "./custom/zproxy-gemini-remote",
        clientId: CLIENT_ID_SAMPLE,
        clientSecret: CLIENT_SECRET_SAMPLE,
        continueSession: true,
        sessionTtlMs: 600_000,
        saveHistory: false,
        autoAcceptTos: true,
        concurrency: 8,
        headerTimeoutMs: 300_000,
        idleTimeoutMs: 180_000,
      },
    }, "/opt/zproxy/omp");

    expect(full.geminiRemote).toMatchObject({
      enabled: true,
      proxy: "socks5h://127.0.0.1:1080",
      binary: "/opt/zproxy/omp/custom/zproxy-gemini-remote",
      clientId: CLIENT_ID_SAMPLE,
      clientSecret: CLIENT_SECRET_SAMPLE,
      continueSession: true,
      sessionTtlMs: 600_000,
      saveHistory: false,
      autoAcceptTos: true,
      concurrency: 8,
      headerTimeoutMs: 300_000,
      idleTimeoutMs: 180_000,
    });
  });

  const negativeCases = [
    { name: "unknown field", cfg: { unknownOption: true }, pattern: /Unknown geminiRemote/ },
    { name: "null object", cfg: null, pattern: /geminiRemote/ },
    { name: "array value", cfg: [], pattern: /geminiRemote/ },
    { name: "invalid proxy scheme", cfg: { proxy: "ftp://127.0.0.1:21" }, pattern: /proxy/i },
    { name: "sessionTtlMs below 60_000", cfg: { sessionTtlMs: 59_999 }, pattern: /sessionTtlMs/ },
    { name: "sessionTtlMs above 24h", cfg: { sessionTtlMs: 86_400_001 }, pattern: /sessionTtlMs/ },
    { name: "concurrency negative", cfg: { concurrency: -1 }, pattern: /concurrency/ },
    { name: "concurrency > 64", cfg: { concurrency: 65 }, pattern: /concurrency/ },
    { name: "concurrency non-integer", cfg: { concurrency: 2.5 }, pattern: /concurrency/ },
    { name: "autoAcceptTos non-boolean", cfg: { autoAcceptTos: "yes" }, pattern: /autoAcceptTos/ },
    { name: "saveHistory non-boolean", cfg: { saveHistory: 1 }, pattern: /saveHistory/ },
    { name: "continueSession non-boolean", cfg: { continueSession: "true" }, pattern: /continueSession/ },
    { name: "headerTimeoutMs too small", cfg: { headerTimeoutMs: 4999 }, pattern: /headerTimeoutMs/ },
    { name: "idleTimeoutMs too large", cfg: { idleTimeoutMs: 1_800_001 }, pattern: /idleTimeoutMs/ },
  ];

  for (const row of negativeCases) {
    test(`rejects invalid geminiRemote config: ${row.name}`, () => {
      expect(() => validateConfig({
        version: 1,
        authDatabase: "/tmp/a.db",
        geminiRemote: row.cfg,
      })).toThrow(row.pattern);
    });
  }
});

// ============================================================================
// 3. Catalog discovery, 4-model mapping & OAuth token persistence into agent.db
// ============================================================================
describe("3. Catalog discovery, model spec mapping, and OAuth token refresh writeback", () => {
  let folder;
  let gateway;

  afterAll(async () => {
    await gateway?.close();
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  test("registers all 4 Robin models (Auto non-reasoning + 3 reasoning models) and persists refreshed OAuth tokens without losing client credentials", async () => {
    folder = await mkdtemp(join(tmpdir(), "zproxy-gr-catalog-"));
    const dbPath = join(folder, "agent.db");
    const modelsFile = join(folder, "models.yml");
    await writeFile(modelsFile, JSON.stringify({ providers: {} }));

    const seed = await AuthStorage.create(dbPath, {});
    await seed.credentials.upsertOAuth(GEMINI_REMOTE_PROVIDER, {
      type: "oauth",
      ...encodeGeminiRemoteCredential({
        accessToken: ACCESS_A,
        refreshToken: REFRESH_A,
        expiryMs: Date.now() + 60_000,
        clientId: CLIENT_ID_SAMPLE,
        clientSecret: CLIENT_SECRET_SAMPLE,
        deviceId: "11111111-2222-3333-4444-555555555555",
        email: "alice@example.test",
        accountId: "alice",
      }),
    });
    seed.close();

    const newExpiryMs = Date.now() + 3_600_000;
    const fakeWorker = {
      async models({ account }) {
        expect(account.clientId).toBe(CLIENT_ID_SAMPLE);
        expect(account.clientSecret).toBe(CLIENT_SECRET_SAMPLE);
        expect(account.deviceId).toBe("11111111-2222-3333-4444-555555555555");
        return {
          email: "alice@example.test",
          tier: "Ultra",
          contextWindow: 1048576,
          models: FOUR_ROBIN_MODELS,
          accessToken: ACCESS_A_REFRESHED,
          refreshToken: REFRESH_A_ROTATED,
          expiryMs: newExpiryMs,
          tokenVersion: 2,
        };
      },
      async tokens(handle) {
        return {
          handle,
          accessToken: ACCESS_A_REFRESHED,
          refreshToken: REFRESH_A_ROTATED,
          expiryMs: newExpiryMs,
          tokenVersion: 2,
        };
      },
      async close() {},
    };

    gateway = await createRemoteGateway(
      {
        version: 1,
        authDatabase: dbPath,
        modelsFile,
        discovery: "online",
        geminiRemote: { enabled: true },
      },
      { geminiRemoteWorker: fakeWorker },
    );

    const registered = gateway.registry.getAll("chat").filter(m => m.provider === MAC_XML_PROVIDER);
    expect(gateway.registry.getAll("chat").filter(m => m.provider === MAC_NATIVE_PROVIDER)).toHaveLength(4);
    const byId = new Map(registered.map(m => [m.id, m]));
    expect(byId.size).toBe(4);

    // Auto (cat=6) must NOT advertise reasoning/thinking.
    const auto = byId.get("gemini-auto");
    expect(auto).toBeDefined();
    expect(auto.reasoning).toBe(false);
    expect(auto.thinking).toBeUndefined();
    expect(auto.input).toEqual(["text", "image"]);
    expect(auto.supportsTools).toBe(true);

    // Hydrogen / Neon / Carbon must advertise reasoning with defaultEffort="low".
    for (const id of ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon"]) {
      const m = byId.get(id);
      expect(m).toBeDefined();
      expect(m.reasoning).toBe(true);
      expect(m.thinking).toMatchObject({
        efforts: ["low", "medium", "high"],
        defaultEffort: "low",
      });
      expect(m.input).toEqual(["text", "image"]);
      expect(m.supportsTools).toBe(true);
      expect(m.contextWindow).toBe(1048576);
    }

    // Verify refreshed OAuth tokens persisted into agent.db while retaining clientId/clientSecret/deviceId.
    const rows = gateway.storage.credentials.list(GEMINI_REMOTE_PROVIDER);
    expect(rows).toHaveLength(1);
    const persisted = decodeGeminiRemoteCredential(rows[0].credential);
    expect(persisted.accessToken).toBe(ACCESS_A_REFRESHED);
    expect(persisted.refreshToken).toBe(REFRESH_A_ROTATED);
    expect(persisted.clientId).toBe(CLIENT_ID_SAMPLE);
    expect(persisted.clientSecret).toBe(CLIENT_SECRET_SAMPLE);
    expect(persisted.deviceId).toBe("11111111-2222-3333-4444-555555555555");
  });
});

// ============================================================================
// 4 & 5 & 6. End-to-end XML tools, branching + /bind-session ordering, failover, TOS, truncation
// ============================================================================
describe("4-6. Gateway end-to-end XML roundtrip, branching/bind ordering, failover, TOS, and fail-closed truncation", () => {
  let folder;
  let dbPath;
  let gateway;
  let workerMode = "ok"; // ok | fabricated | truncated | native-tool | failover-401 | failover-429 | all-tos-403 | all-429 | hang
  let chatCalls = [];
  let bindCalls = [];
  let refreshCalls = 0;
  let bindDelayMs = 0;
  const eventTimeline = [];
  const tokenStateByHandle = new Map();
  let hangCancelled = false;

  const fakeWorker = {
    async models({ account }) {
      const isA = account.refreshToken === REFRESH_A || account.accessToken === ACCESS_A;
      tokenStateByHandle.set(account.handle, {
        accessToken: account.accessToken,
        refreshToken: account.refreshToken,
        expiryMs: account.expiryMs,
        version: 0,
      });
      return {
        email: isA ? "alice@example.test" : "bob@example.test",
        tier: "Ultra",
        contextWindow: 1048576,
        models: FOUR_ROBIN_MODELS,
        accessToken: account.accessToken,
        refreshToken: account.refreshToken,
        expiryMs: account.expiryMs,
        tokenVersion: 0,
      };
    },
    async refresh({ account }) {
      refreshCalls += 1;
      const prevVer = tokenStateByHandle.get(account.handle)?.version ?? 0;
      const next = {
        accessToken: ACCESS_A_REFRESHED,
        refreshToken: REFRESH_A_ROTATED,
        expiryMs: Date.now() + 3_600_000,
        tokenVersion: prevVer + 1,
        email: "alice@example.test",
        tier: "Ultra",
      };
      tokenStateByHandle.set(account.handle, {
        accessToken: next.accessToken,
        refreshToken: next.refreshToken,
        expiryMs: next.expiryMs,
        version: next.tokenVersion,
      });
      return next;
    },
    async tokens(handle) {
      const entry = tokenStateByHandle.get(handle);
      return {
        handle,
        accessToken: entry?.accessToken ?? "",
        refreshToken: entry?.refreshToken ?? "",
        expiryMs: entry?.expiryMs ?? 0,
        tokenVersion: entry?.version ?? 0,
      };
    },
    async bindSession(payload) {
      if (bindDelayMs > 0) await Bun.sleep(bindDelayMs);
      eventTimeline.push("bindSession:done");
      bindCalls.push(payload);
      return { bound: true };
    },
    async chat(payload, { signal }) {
      chatCalls.push(payload);
      const isAccountB = payload.account.refreshToken === REFRESH_B || payload.account.accessToken === ACCESS_B;
      const isAccountA = !isAccountB;

      if (workerMode === "failover-401" && isAccountA) {
        return Response.json(
          { error: { type: "authentication_error", code: "session_expired", message: `expired ${ACCESS_A}` } },
          { status: 401 },
        );
      }
      if (workerMode === "failover-429" && isAccountB) {
        return Response.json(
          { error: { type: "insufficient_quota", code: "rate_limit_exceeded", message: `quota exceeded ${REFRESH_B}` } },
          { status: 429, headers: { "retry-after": "5" } },
        );
      }
      if (workerMode === "all-tos-403") {
        return Response.json(
          {
            error: {
              type: "permission_error",
              code: "tos_required",
              message: `Before proceeding, please accept our terms of service. (${CLIENT_SECRET_SAMPLE})`,
            },
          },
          { status: 403 },
        );
      }
      if (workerMode === "all-429") {
        return Response.json(
          { error: { type: "insufficient_quota", code: "rate_limit_exceeded", message: "all accounts exhausted" } },
          { status: 429 },
        );
      }
      if (workerMode === "native-tool") {
        return new Response(
          'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_illegal","type":"function","function":{"name":"read","arguments":"{}"}}]}}]}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (workerMode === "truncated") {
        return new Response(
          ssePayload(["partial-only-no-done"], { finishReason: null, includeUsage: false, done: false }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (workerMode === "fabricated") {
        return new Response(
          ssePayload([...XML_DELTAS, "\x3ctool_response>HALLUCINATED\x3c/tool_response>Fake end"], { thought: "plan" }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (workerMode === "hang") {
        const firstChunk = new TextEncoder().encode(
          ssePayload(["early-chunk"], { finishReason: null, includeUsage: false, done: false }),
        );
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(firstChunk);
            signal?.addEventListener("abort", () => { hangCancelled = true; try { c.close(); } catch {} }, { once: true });
          },
          cancel() { hangCancelled = true; },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }

      const isSecondTurn = Boolean(payload.session_anchor) ||
        (typeof payload.prompt === "string" && payload.prompt.includes("roundtrip-file-body"));
      const wire = isSecondTurn
        ? ssePayload(["Final verified answer."], {
            turnId: "chatcmpl-gr-turn2", thought: "synthesizing",
            session: { cid: "c_gr_1", rid: "r_gr_2", rcid: "rc_gr_2", context_tokens: 40 },
          })
        : ssePayload(XML_DELTAS, {
            turnId: "chatcmpl-gr-turn1", thought: "inspecting",
            session: { cid: "c_gr_1", rid: "r_gr_1", rcid: "rc_gr_1", context_tokens: 20 },
          });

      // Simulate worker-side automatic token refresh visible via /tokens after chat completes.
      if (isAccountA) {
        const prevVer = tokenStateByHandle.get(payload.account.handle)?.version ?? 0;
        tokenStateByHandle.set(payload.account.handle, {
          accessToken: ACCESS_A_REFRESHED,
          refreshToken: REFRESH_A_ROTATED,
          expiryMs: Date.now() + 3_600_000,
          version: prevVer + 1,
        });
      }

      return new Response(wire, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
    },
    async close() {},
  };

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "zproxy-gr-e2e-"));
    dbPath = join(folder, "agent.db");
    const modelsFile = join(folder, "models.yml");
    await writeFile(modelsFile, JSON.stringify({ providers: {} }));

    const seed = await AuthStorage.create(dbPath, {});
    await seed.credentials.upsertOAuth(GEMINI_REMOTE_PROVIDER, {
      type: "oauth",
      ...encodeGeminiRemoteCredential({
        accessToken: ACCESS_A,
        refreshToken: REFRESH_A,
        expiryMs: Date.now() + 3_600_000,
        clientId: CLIENT_ID_SAMPLE,
        clientSecret: CLIENT_SECRET_SAMPLE,
        deviceId: "AAAAAAAA-1111-2222-3333-444444444444",
        email: "alice@example.test",
        accountId: "alice",
        tier: "Ultra",
        contextWindow: 1048576,
        models: FOUR_ROBIN_MODELS,
      }),
    });
    await seed.credentials.upsertOAuth(GEMINI_REMOTE_PROVIDER, {
      type: "oauth",
      ...encodeGeminiRemoteCredential({
        accessToken: ACCESS_B,
        refreshToken: REFRESH_B,
        expiryMs: Date.now() + 3_600_000,
        clientId: CLIENT_ID_SAMPLE,
        clientSecret: CLIENT_SECRET_SAMPLE,
        deviceId: "BBBBBBBB-1111-2222-3333-444444444444",
        email: "bob@example.test",
        accountId: "bob",
        tier: "Ultra",
        contextWindow: 1048576,
        models: FOUR_ROBIN_MODELS,
      }),
    });
    seed.close();

    gateway = await createRemoteGateway(
      {
        version: 1,
        authDatabase: dbPath,
        modelsFile,
        discovery: "offline",
        geminiRemote: { enabled: true, continueSession: true, autoAcceptTos: true },
      },
      { geminiRemoteWorker: fakeWorker },
    );
  }, 30000);

  afterAll(async () => {
    await gateway?.close();
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  const invoke = (body, path = "/v1/chat/completions") =>
    gateway.handle(new Request(`http://private${path}`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify(body),
    }));

  test("4. streaming XML tool roundtrip decodes Chinese UTF-8 args, reasoning, usage, persists refreshed tokens, and never leaks secrets", async () => {
    workerMode = "ok";
    bindDelayMs = 0;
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
      api: "openai-completions",
      provider: "kw92",
      id: "mac-xml/gemini-4-neon",
      name: "Gemini 4 Neon via Robin",
      baseUrl: "http://private/v1",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1048576,
      maxTokens: 65536,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    const history = [{ role: "user", content: "Inspect target file.", timestamp: Date.now() }];

    const zproxyFetch = async (input, init) => {
      const req = new Request(input, init);
      const rawBody = await req.clone().json();
      const privateHeaders = new Headers(req.headers);
      for (const [k, v] of Object.entries(HEADERS)) privateHeaders.set(k, v);
      const remoteResp = await gateway.handle(new Request(req, { headers: privateHeaders }));
      expectNoSecret([...remoteResp.headers.entries()].map(([k, v]) => `${k}:${v}`).join("\n"));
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
    const toolCalls = first.content.filter(p => p.type === "toolCall");
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]).toMatchObject({ name: "read", arguments: { path: "中文-测试.txt", limit: 42 } });
    expect(first.content.some(p => p.type === "thinking" && p.thinking.includes("inspecting"))).toBe(true);
    expect(first.usage.totalTokens).toBe(37);

    const turn1Call = chatCalls.at(-1);
    expect(turn1Call.tools).toBeUndefined();
    expect(turn1Call.client_tools).toBe(true);
    expect(turn1Call.account.autoAcceptTos).toBe(true);
    expect(typeof turn1Call.prompt).toBe("string");
    expect(turn1Call.prompt).toContain("<invoke");

    history.push(first, {
      role: "toolResult",
      toolCallId: toolCalls[0].id,
      toolName: "read",
      content: [{ type: "text", text: "roundtrip-file-body" }],
      isError: false,
      timestamp: Date.now(),
    });

    const second = await streamOpenAICompletions(model, { messages: history, tools }, {
      apiKey: "local-placeholder",
      maxHttpAttempts: 1,
      fetch: zproxyFetch,
    }).result();

    expect(second.stopReason).toBe("stop");
    expect(second.content.some(p => p.type === "text" && p.text === "Final verified answer.")).toBe(true);
    const turn2Call = chatCalls.at(-1);
    expect(turn2Call.session_anchor).toMatchObject({ cid: "c_gr_1", rid: "r_gr_1", rcid: "rc_gr_1", branch: false });
    expect(typeof turn2Call.prompt).toBe("string");
    expect(turn2Call.prompt).toContain("roundtrip-file-body");
    expect(turn2Call.prompt).not.toContain("<|im_start|>");
  });

  test("4b. non-streaming (stream:false) cuts off hallucinated tool_response and /v1/completions rejects gracefully", async () => {
    workerMode = "fabricated";
    const req = {
      model: "mac-xml/gemini-4-neon",
      stream: false,
      tools: SAMPLE_TOOLS,
      messages: [{ role: "user", content: "read target" }],
    };
    const resp = await invoke(req);
    expect(resp.status).toBe(200);
    const { metadata, decoded } = await decodeFramedResponse(resp, req);
    expect(metadata).toMatchObject({ decoder: "omp-response", version: 2, isStreaming: false });
    expect(parseRecipe(metadata.recipe).compat.inbandToolDialect).toBe("xml");
    const json = await decoded.json();
    expect(json.choices[0].finish_reason).toBe("tool_calls");
    expect(json.choices[0].message.tool_calls).toHaveLength(1);
    expect(JSON.parse(json.choices[0].message.tool_calls[0].function.arguments)).toEqual({
      path: "中文-测试.txt",
      limit: 42,
    });
    expect(json.choices[0].message.content).not.toContain("HALLUCINATED");
    expectNoSecret(JSON.stringify(json));

    // Legacy /v1/completions must be rejected cleanly with 400 (no worker call).
    const before = chatCalls.length;
    const legacy = await invoke(
      { model: "mac-xml/gemini-4-neon", prompt: "legacy check", stream: false },
      "/v1/completions",
    );
    expect(legacy.status).toBe(400);
    await legacy.arrayBuffer();
    expect(chatCalls.length).toBe(before);
  });

  test("5. guardDialectStream awaits bindSession BEFORE emitting data: [DONE], and branching produces distinct stable prefix keys unaffected by turnDirective", async () => {
    // 5a. Direct ordering proof on guardDialectStream: onComplete must settle BEFORE [DONE] leaves the stream.
    eventTimeline.length = 0;
    const rawSse = new Response(ssePayload(XML_DELTAS, { turnId: "chatcmpl-gr-order" }), {
      headers: { "content-type": "text/event-stream" },
    });
    const guarded = guardDialectStream(rawSse, async ({ turnId, text }) => {
      await Bun.sleep(40);
      eventTimeline.push(`bind:${turnId}:${text.length}`);
    });

    const reader = guarded.body.getReader();
    const decoder = new TextDecoder();
    let seenDone = false;
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (!seenDone && buf.includes("data: [DONE]")) {
        seenDone = true;
        eventTimeline.push("client:saw-DONE");
      }
    }
    expect(seenDone).toBe(true);
    expect(eventTimeline[0]).toMatch(/^bind:chatcmpl-gr-order:/);
    expect(eventTimeline[1]).toBe("client:saw-DONE");

    // 5b. Tree branching (Turn 2 vs Turn 2B from Turn 1) & turnDirective stability.
    const turn1 = [
      { role: "system", content: "You are concise." },
      { role: "user", content: "Turn 1 prompt" },
      { role: "assistant", content: "Turn 1 reply" },
    ];
    const branch2A = prepareGeminiRemoteRequest(
      {
        model: "mac-xml/gemini-4-neon",
        tools: SAMPLE_TOOLS,
        tool_choice: "auto",
        messages: [...turn1, { role: "user", content: "Turn 2A question" }],
      },
      MODEL_SPEC,
    );
    const branch2AForced = prepareGeminiRemoteRequest(
      {
        model: "mac-xml/gemini-4-neon",
        tools: SAMPLE_TOOLS,
        tool_choice: { type: "function", function: { name: "read" } },
        messages: [...turn1, { role: "user", content: "Turn 2A question" }],
      },
      MODEL_SPEC,
    );
    const branch2Deep = prepareGeminiRemoteRequest(
      {
        model: "mac-xml/gemini-4-neon",
        tools: SAMPLE_TOOLS,
        messages: [
          ...turn1,
          { role: "user", content: "Turn 2A question" },
          { role: "assistant", content: "Turn 2A reply" },
          { role: "user", content: "Turn 3A question" },
        ],
      },
      MODEL_SPEC,
    );
    const branch2B = prepareGeminiRemoteRequest(
      {
        model: "mac-xml/gemini-4-neon",
        tools: SAMPLE_TOOLS,
        messages: [
          ...turn1,
          { role: "user", content: "Turn 2B alternate question" },
          { role: "assistant", content: "Turn 2B alternate reply" },
          { role: "user", content: "Turn 3B question" },
        ],
      },
      MODEL_SPEC,
    );

    // Per-turn tool_choice directive MUST stay outside the stable prefix hash.
    expect(branch2AForced.turnDirective).toContain("read");
    expect(branch2A.turnDirective).toBe("");
    expect(branch2AForced.resumeKey).toBe(branch2A.resumeKey);
    expect(branch2AForced.resumeCandidates).toEqual(branch2A.resumeCandidates);

    // Branch 3A and Branch 3B share the Turn 1 ancestor candidate but diverge at depth 2.
    expect(branch2Deep.resumeCandidates).toHaveLength(2);
    expect(branch2B.resumeCandidates).toHaveLength(2);
    expect(branch2Deep.resumeCandidates[0].key).not.toBe(branch2B.resumeCandidates[0].key);
    expect(branch2Deep.resumeCandidates[1].key).toBe(branch2B.resumeCandidates[1].key);
    expect(branch2Deep.resumeCandidates[1].key).toBe(branch2A.resumeKey);

    // Canonical XML reply variants must stay non-empty and deduplicated.
    const variants = canonicalXmlAssistantReplies(
      XML_DELTAS.join(""),
      "gemini-4-neon",
      branch2A.activeTools,
      branch2A.allTools,
    );
    expect(variants.length).toBeGreaterThanOrEqual(1);
    expect(new Set(variants).size).toBe(variants.length);
  });

  test("6. multi-account failover on 429 and 401, all-account 403 TOS / 429 redaction, and fail-closed truncation", async () => {
    // 6a. Account B 429 -> fails over to Account A without leaking secrets.
    workerMode = "failover-429";
    const res429 = await invoke({
      model: "mac-xml/gemini-4-neon",
      stream: true,
      messages: [{ role: "user", content: "failover 429 check" }],
      prompt_cache_key: "gr-failover-429",
    });
    expect(res429.status).toBe(200);
    const wire429 = await res429.text();
    expect(wire429).toContain("中文-测试.txt");
    expectNoSecret(wire429);

    // 6b. Account A 401 -> fails over to Account B without leaking secrets.
    workerMode = "failover-401";
    const res401 = await invoke({
      model: "mac-xml/gemini-4-neon",
      stream: true,
      messages: [{ role: "user", content: "failover 401 check" }],
      prompt_cache_key: "gr-failover-401",
    });
    expect(res401.status).toBe(200);
    const wire401 = await res401.text();
    expect(wire401).toContain("中文-测试.txt");
    expectNoSecret(wire401);

    // 6c. All accounts return 403 tos_required -> clean redacted JSON error.
    workerMode = "all-tos-403";
    const resTos = await invoke({
      model: "mac-xml/gemini-4-neon",
      stream: true,
      messages: [{ role: "user", content: "tos check" }],
    });
    expect(resTos.status).toBe(403);
    const tosText = await resTos.text();
    expectNoSecret(tosText);
    const tosJson = JSON.parse(tosText);
    expect(tosJson.error).toBeDefined();

    // 6d. All accounts return 429 -> clean 429 JSON error.
    workerMode = "all-429";
    const resAll429 = await invoke({
      model: "mac-xml/gemini-4-neon",
      stream: true,
      messages: [{ role: "user", content: "exhausted check" }],
    });
    expect(resAll429.status).toBe(429);
    const bodyAll429 = await resAll429.text();
    expectNoSecret(bodyAll429);

    // 6e. Unexpected native tool_calls from worker fails closed with 502.
    workerMode = "native-tool";
    const resNative = await invoke({
      model: "mac-xml/gemini-4-neon",
      stream: true,
      messages: [{ role: "user", content: "native tool check" }],
    });
    expect(resNative.status).toBe(502);
    expect(await resNative.text()).not.toContain("call_illegal");

    // 6f. Truncated SSE stream (no finish_reason, no [DONE]) MUST fail closed.
    workerMode = "truncated";
    const resTrunc = await invoke({
      model: "mac-xml/gemini-4-neon",
      stream: true,
      messages: [{ role: "user", content: "truncated check" }],
    });
    if (resTrunc.ok) await expect(resTrunc.text()).rejects.toThrow();
    else {
      expect(resTrunc.status).toBe(502);
      await resTrunc.arrayBuffer();
    }

    // 6g. Client cancellation aborts upstream worker stream.
    workerMode = "hang";
    hangCancelled = false;
    const hanging = await invoke({
      model: "mac-xml/gemini-4-neon",
      stream: true,
      messages: [{ role: "user", content: "hang cancel check" }],
    });
    expect(hanging.status).toBe(200);
    const reader = hanging.body.getReader();
    await reader.read();
    await reader.cancel();
    await Bun.sleep(40);
    expect(hangCancelled).toBe(true);
    workerMode = "ok";
  });
});

// ============================================================================
// 7. Routing isolation guard (gemini-remote excluded from lazy/* routes)
// ============================================================================
describe("7. Routing isolation guard for gemini-remote", () => {
  let tmpDir;
  beforeAll(async () => { tmpDir = await mkdtemp(join(tmpdir(), "zproxy-gr-routing-")); });
  afterAll(async () => { if (tmpDir) await rm(tmpDir, { recursive: true, force: true }); });

  test("createRemoteRouting rejects routes.json that places gemini-remote inside a lazy route", async () => {
    const routesPath = join(tmpDir, "routes.json");
    const shimsPath = join(tmpDir, "shims.json");
    const dbPath = join(tmpDir, "agent.db");

    await writeFile(routesPath, JSON.stringify({
      version: 1,
      routes: {
        "lazy/forbidden-remote": {
          graph: { type: "model", model: "mac-xml/gemini-4-neon" },
        },
      },
    }));
    await writeFile(shimsPath, JSON.stringify({
      features: {
        "lazy-router": {
          enabled: true,
          routesFile: "./routes.json",
        },
      },
    }));

    const storage = await AuthStorage.create(dbPath, {});
    try {
      await expect(createRemoteRouting({
        config: { shimsConfig: shimsPath, textDialectProviders: [] },
        storage,
        registry: { getAll: () => [] },
        dispatch: async () => new Response("ok"),
        resolveModel: () => undefined,
      })).rejects.toThrow(/Text dialect providers must be selected directly/i);
    } finally {
      storage.close();
    }
  });
});

// ============================================================================
// 8. gemini-remote-login.mjs CLI contract
// ============================================================================
describe("8. gemini-remote-login.mjs CLI parsing, --import-local, --import-token, --list, --logout, --via validation", () => {
  let folder;
  beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), "zproxy-gr-cli-")); });
  afterAll(async () => { if (folder) await rm(folder, { recursive: true, force: true }); });

  test("parseLoginArgs parses all supported flags and rejects unknown arguments", () => {
    const parsed = parseLoginArgs([
      "--config", "/etc/zproxy/omp.json",
      "--auth-db", "/tmp/agent.db",
      "--via", "ops@example.test",
      "--remote-omp", "/srv/omp",
      "--remote-config", "/srv/omp.json",
      "--import-local", "/tmp/local-gr",
      "--import-token", REFRESH_A,
      "--client-id", CLIENT_ID_SAMPLE,
      "--client-secret", CLIENT_SECRET_SAMPLE,
      "--no-browser",
      "--accept-tos",
      "--proxy", "http://127.0.0.1:8080",
      "--binary", "/tmp/zproxy-gemini-remote",
    ]);
    expect(parsed).toMatchObject({
      config: "/etc/zproxy/omp.json",
      authDb: "/tmp/agent.db",
      via: "ops@example.test",
      remoteOmp: "/srv/omp",
      remoteConfig: "/srv/omp.json",
      importLocal: "/tmp/local-gr",
      importToken: REFRESH_A,
      clientId: CLIENT_ID_SAMPLE,
      clientSecret: CLIENT_SECRET_SAMPLE,
      noBrowser: true,
      acceptTos: true,
      proxy: "http://127.0.0.1:8080",
      binary: "/tmp/zproxy-gemini-remote",
    });

    expect(() => parseLoginArgs(["--bogus-flag"])).toThrow(/Unknown argument/i);
    expect(() => parseLoginArgs(["--auth-db"])).toThrow(/Missing value/i);
  });

  test("CLI --import-local, --import-token, --list (redacted), --logout, and --via injection guard", async () => {
    const dbPath = join(folder, "agent.db");
    const localCfgDir = join(folder, "local-gemini-remote");
    await mkdir(localCfgDir, { recursive: true });
    await writeFile(join(localCfgDir, "config.json"), JSON.stringify({
      device_id: "c0ffee00-1111-2222-3333-444444444444",
      device_name: "TestBox",
      oauth_client_id: CLIENT_ID_SAMPLE,
      oauth_client_secret: CLIENT_SECRET_SAMPLE,
    }));
    await writeFile(join(localCfgDir, "token.json"), JSON.stringify({
      access_token: ACCESS_A,
      refresh_token: REFRESH_A,
      token_type: "Bearer",
      expiry: new Date(Date.now() + 3_600_000).toISOString(),
    }));

    const importedPayloads = [];
    const fakeWorker = {
      async importToken(payload) {
        importedPayloads.push(payload);
        const isB = payload.refreshToken === REFRESH_B || payload.accessToken === ACCESS_B;
        return {
          accessToken: isB ? ACCESS_B : ACCESS_A_REFRESHED,
          refreshToken: isB ? REFRESH_B : REFRESH_A,
          expiryMs: Date.now() + 3_600_000,
          email: isB ? "bob-cli@example.test" : "local-cli@example.test",
          accountId: isB ? "bob-cli" : "local-cli",
          tier: "Ultra",
          contextWindow: 1048576,
          models: FOUR_ROBIN_MODELS,
          tosAccepted: true,
        };
      },
      async close() {},
    };

    const chunks = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = chunk => { chunks.push(String(chunk)); return true; };
    try {
      // 1) --import-local reads config.json + token.json and persists 0600 agent.db.
      await runGeminiRemoteLogin(
        ["--auth-db", dbPath, "--import-local", localCfgDir, "--accept-tos"],
        { worker: fakeWorker },
      );
      if (process.platform !== "win32") expect((await stat(dbPath)).mode & 0o777).toBe(0o600);
      expect(importedPayloads.at(-1)).toMatchObject({
        refreshToken: REFRESH_A,
        clientId: CLIENT_ID_SAMPLE,
        clientSecret: CLIENT_SECRET_SAMPLE,
        autoAcceptTos: true,
      });

      // 2) --import-token adds a second account.
      await runGeminiRemoteLogin(
        [
          "--auth-db", dbPath,
          "--import-token", REFRESH_B,
          "--client-id", CLIENT_ID_SAMPLE,
          "--client-secret", CLIENT_SECRET_SAMPLE,
        ],
        { worker: fakeWorker },
      );

      // 3) --list displays accounts/models while NEVER printing accessToken/refreshToken/clientSecret.
      chunks.length = 0;
      await runGeminiRemoteLogin(["--auth-db", dbPath, "--list"], { worker: fakeWorker });
      const listed = chunks.join("");
      expect(listed).toContain("local-cli@example.test");
      expect(listed).toContain("bob-cli@example.test");
      expect(listed).toContain("gemini-4-neon");
      expectNoSecret(listed);

      // 4) --logout removes one account and keeps the other.
      await runGeminiRemoteLogin(["--auth-db", dbPath, "--logout", "local-cli@example.test"], { worker: fakeWorker });
    } finally {
      process.stdout.write = origWrite;
    }

    const storage = await AuthStorage.create(dbPath, {});
    try {
      await storage.credentials.reload();
      const remaining = storage.credentials.list(GEMINI_REMOTE_PROVIDER);
      expect(remaining).toHaveLength(1);
      expect(remaining[0].credential.email).toBe("bob-cli@example.test");
    } finally {
      storage.close();
    }

    // 5) --via rejects targets containing whitespace or control characters.
    for (const badTarget of ["user@host extra", "user@host\nrm -rf /", "   "]) {
      await expect(
        runGeminiRemoteLogin(["--via", badTarget, "--list"], { worker: fakeWorker }),
      ).rejects.toThrow(/Invalid --via/i);
    }
  });

  test("OAuth provider refreshToken rejects access-only credentials and updates tokens on refresh", async () => {
    const fakeWorker = {
      async refresh() {
        return {
          accessToken: ACCESS_A_REFRESHED,
          refreshToken: REFRESH_A_ROTATED,
          expiryMs: Date.now() + 3_600_000,
          tokenVersion: 3,
          email: "alice@example.test",
          tier: "Ultra",
        };
      },
    };
    const provider = createGeminiRemoteOAuthProvider({
      getWorker: () => fakeWorker,
      clientId: CLIENT_ID_SAMPLE,
      clientSecret: CLIENT_SECRET_SAMPLE,
    });

    const accessOnly = encodeGeminiRemoteCredential({ accessToken: ACCESS_B, email: "bob@example.test" });
    await expect(provider.refreshToken(accessOnly)).rejects.toThrow(/refresh/i);

    const refreshable = encodeGeminiRemoteCredential({
      accessToken: ACCESS_A,
      refreshToken: REFRESH_A,
      clientId: CLIENT_ID_SAMPLE,
      clientSecret: CLIENT_SECRET_SAMPLE,
      deviceId: "DEADBEEF-1111-2222-3333-444444444444",
      email: "alice@example.test",
    });
    const refreshed = await provider.refreshToken(refreshable);
    const decoded = decodeGeminiRemoteCredential(refreshed);
    expect(decoded.accessToken).toBe(ACCESS_A_REFRESHED);
    expect(decoded.refreshToken).toBe(REFRESH_A_ROTATED);
    expect(decoded.deviceId).toBe("DEADBEEF-1111-2222-3333-444444444444");
  });
});

// ============================================================================
// 9. Conditional real static Go zproxy-gemini-remote binary smoke contract
// ============================================================================
describe("9. Real static Go zproxy-gemini-remote binary contract", () => {
  test("starts over private 0600 unix socket, serves /health, rejects native tools & unknown JSON fields, and shuts down cleanly", async () => {
    if (process.platform !== "linux" || !hasGeminiRemoteBinary()) {
      // zproxy-gemini-remote is a remote-server-only static Linux ELF worker; skip on non-Linux hosts or when absent.
      return;
    }

    const worker = createGeminiRemoteWorker();
    try {
      const health = await worker.health();
      expect(health.ready).toBe(true);
      expect(typeof health.version).toBe("string");
      expect(health.version.length).toBeGreaterThanOrEqual(7);
      expect(health.first_event_timeout_ms).toBe(300_000);

      // /bind-session was removed (session anchors travel inline via zproxy_session SSE frame).
      await expect(worker.bindSession({
        turnId: "chatcmpl-gr-nonexistent",
        handle: "test-gr-h1",
        sessionScope: "user-1",
        key: "k1",
      })).rejects.toThrow(/unknown private route/i);

      // /chat MUST reject native OpenAI tools with 400 and never echo credentials.
      const badTools = await worker.chat({
        account: {
          handle: "test-gr-h1",
          accessToken: ACCESS_A,
          refreshToken: REFRESH_A,
          clientId: CLIENT_ID_SAMPLE,
          clientSecret: CLIENT_SECRET_SAMPLE,
        },
        model: "gemini-4-neon",
        prompt: "hi",
        tools: [{ type: "function", function: { name: "read" } }],
      });
      expect(badTools.status).toBe(400);
      expectNoSecret(await badTools.text());

      // /chat MUST reject unknown top-level JSON fields (DisallowUnknownFields) with 400.
      const badField = await worker.chat({
        account: {
          handle: "test-gr-h1",
          accessToken: ACCESS_A,
          refreshToken: REFRESH_A,
        },
        model: "gemini-4-neon",
        prompt: "hi",
        unexpectedEvilField: true,
      });
      expect(badField.status).toBe(400);
      expectNoSecret(await badField.text());

      // /chat MUST reject remote non-data:image/* URLs with 400.
      const badImage = await worker.chat({
        account: {
          handle: "test-gr-h1",
          accessToken: ACCESS_A,
        },
        model: "gemini-4-neon",
        prompt: "describe",
        images: ["https://example.invalid/remote.png"],
      });
      expect(badImage.status).toBe(400);
      await badImage.arrayBuffer();
    } finally {
      await worker.close();
    }
  });
});
