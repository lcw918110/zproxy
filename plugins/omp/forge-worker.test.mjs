import { test, expect } from "bun:test";
import { createForgeWorker, selectBootstrapPythonPrefix } from "./forge-worker.mjs";
import { shortTempRoot } from "./lib/worker-process.mjs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

const tool = name => ({ type: "function", function: { name, parameters: { type: "object", properties: {} } } });
const request = (tools = [tool("lookup")], stream = false) => ({ model: "test", messages: [{ role: "user", content: "hi" }], tools, stream });
const call = (name, args = "{}", reasoning) => ({ choices: [{ message: { role: "assistant", reasoning_content: reasoning, tool_calls: [{ type: "function", id: "call_1", function: { name, arguments: args } }] } }] });
const text = content => ({ choices: [{ message: { role: "assistant", content } }] });

test("preserves union schemas and developer messages across retries", async () => {
  const worker = createForgeWorker();
  try {
    const tools = [
      { type: "function", function: { name: "lookup", parameters: { type: "object", properties: {
        model_config: { type: ["string", "null"] }, nested: { anyOf: [{ type: "array", items: { oneOf: [{ type: "string" }, { type: "null" }] } }, { type: "null" }] },
      } } } },
      { type: "function", function: { name: "other", parameters: null } },
      { type: "custom", name: "custom" },
    ];
    const messages = [{ role: "developer", content: [{ type: "text", text: "rules" }] },
      { role: "assistant", content: null, tool_calls: [{ id: "old", type: "function", function: { name: "lookup", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "old", content: "ok" }, { role: "user", content: "hi" }];
    const bodies = [];
    const result = await worker.runForge({ request: { model: "muse-code/muse-spark-1.3-contributor", messages, tools,
      reasoning_effort: "high", max_completion_tokens: 100, stream_options: { include_usage: true }, extra: true },
      infer: async body => { bodies.push(body); return bodies.length === 1 ? text("bare") : call("lookup"); } });
    expect(bodies[0].messages).toEqual(messages);
    expect(bodies[1].messages[0].role).toBe("system");
    expect(bodies[1].tools.slice(0, tools.length)).toEqual(tools);
    expect(bodies[1].reasoning_effort).toBe("high");
    expect(result.response.choices[0].message.tool_calls[0].function.name).toBe("lookup");
  } finally { await worker.close(); }
});

test("corrects invalid calls and replays reasoning without exposing it", async () => {
  const worker = createForgeWorker();
  try {
    const bodies = [];
    const result = await worker.runForge({ request: request(), infer: async body => {
      bodies.push(body);
      return bodies.length === 1 ? call("missing", "{}", "secret thought") : call("lookup", "{}", "final thought");
    } });
    expect(result.meta.validationErrors).toEqual(["unknown_tool"]);
    expect(bodies[1].messages.some(m => m.role === "tool")).toBe(true);
    expect(JSON.stringify(bodies[1].messages)).toContain("secret thought");
    expect(result.response.choices[0].message.reasoning_content).toBe("final thought");
    expect(result.response.choices[0].message.content).toBeNull();
  } finally { await worker.close(); }
});

test("respond injection, collision, stream reasoning and text nudge", async () => {
  const worker = createForgeWorker();
  try {
    const bodies = [];
    const result = await worker.runForge({ request: request(), infer: async body => { bodies.push(body); return bodies.length === 1 ? text("bare") : call("respond", '{"message":"hello"}', "thinking"); } });
    expect(bodies[1].messages.at(-1).content).toContain("call respond with your final message to end the turn");
    expect(bodies[0].tools.find(t => t.function.name === "respond").function.description).toContain("end the turn");
    expect(result.response.choices[0].message.content).toBe("hello");
    expect(result.response.choices[0].message.reasoning_content).toBe("thinking");
    expect(result.meta.respondStripped).toBe(true);
    const ownBodies = [];
    const own = await worker.runForge({ request: request([tool("respond")], true), infer: async body => { ownBodies.push(body); return ownBodies.length === 1 ? text("bare") : call("respond", "{}", "private"); } });
    expect(ownBodies[1].messages.at(-1).content).toBe("Your previous response was not a valid tool call. You must respond with a tool call, not free text. Please try again with a valid tool call.");
    expect(own.meta.respondStripped).toBe(false);
    expect(own.response[0].choices[0].delta.reasoning_content).toBe("private");
    expect(own.response[1].choices[0].delta.tool_calls[0].function.name).toBe("respond");
  } finally { await worker.close(); }
});

test("preserves complete upstream usage for text and tool calls in JSON and SSE", async () => {
  const usage = {
    prompt_tokens: 11, completion_tokens: 7, total_tokens: 18,
    prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 2 },
    completion_tokens_details: { reasoning_tokens: 4 },
    cost: { input: 0.01, output: 0.02, total: 0.03 },
    provider_extension: { kept: true },
  };
  const worker = createForgeWorker();
  try {
    for (const textMode of [true, false]) {
      for (const stream of [false, true]) {
        const result = await worker.runForge({ request: request(undefined, stream), infer: async () => ({
          ...(textMode ? call("respond", '{"message":"hello"}') : call("lookup")), usage,
        }) });
        if (stream) {
          expect(result.response.at(-1).usage).toEqual(usage);
          expect(result.response.slice(0, -1).every(event => !("usage" in event))).toBe(true);
        } else {
          expect(result.response.usage).toEqual(usage);
          if (textMode) expect(result.response.choices[0].message.content).toBe("hello");
          else expect(result.response.choices[0].message.tool_calls[0].function.name).toBe("lookup");
        }
      }
    }
  } finally { await worker.close(); }
});

test("omits usage when the upstream does not report it", async () => {
  const worker = createForgeWorker();
  try {
    for (const stream of [false, true]) {
      const result = await worker.runForge({ request: request(undefined, stream), infer: async () => call("lookup") });
      if (stream) expect(result.response.every(event => !("usage" in event))).toBe(true);
      else expect("usage" in result.response).toBe(false);
    }
  } finally { await worker.close(); }
});

test("concurrent requests and cancellation remain isolated", async () => {
  const worker = createForgeWorker();
  try {
    const controller = new AbortController();
    let started;
    const entered = new Promise(resolve => { started = resolve; });
    const cancelled = worker.runForge({ request: request(), signal: controller.signal, infer: async () => { started(); return await new Promise(() => {}); } });
    await entered;
    const result = await worker.runForge({ request: request(), infer: async () => call("lookup") });
    controller.abort();
    await expect(cancelled).rejects.toBeDefined();
    expect(result.response.choices[0].message.tool_calls[0].function.name).toBe("lookup");
  } finally { await worker.close(); }
});

test("rescues encoded tool calls from text", async () => {
  const worker = createForgeWorker();
  try {
    for (const payload of ['```json\n{"name":"lookup","arguments":{}}\n```', '[TOOL_CALLS] [{"name":"lookup","arguments":{}}]', '<tool_call>{"name":"lookup","arguments":{}}</tool_call>']) {
      const result = await worker.runForge({ request: request(), infer: async () => text(payload) });
      expect(result.meta.rescued).toBe(true);
      expect(result.response.choices[0].message.tool_calls[0].function.name).toBe("lookup");
    }
  } finally { await worker.close(); }
});

test("unknown calls exhaust three retries and return fallback", async () => {
  const worker = createForgeWorker();
  try {
    const result = await worker.runForge({ request: request(), infer: async () => call("missing") });
    expect(result.meta.exhausted).toBe(true);
    expect(result.meta.attempts).toBe(4);
    expect(result.meta.validationErrors).toEqual(["unknown_tool", "unknown_tool", "unknown_tool", "unknown_tool"]);
  } finally { await worker.close(); }
});

test("socket directory is private and removed on close", async () => {
  const tempRoot = shortTempRoot();
  const before = new Set(await readdir(tempRoot));
  const worker = createForgeWorker();
  let folder;
  try {
    await worker.runForge({ request: request(), infer: async () => call("lookup") });
    const created = (await readdir(tempRoot)).filter(name => name.startsWith("zpf-") && !before.has(name));
    expect(created.length).toBe(1);
    folder = join(tempRoot, created[0]);
    if (process.platform !== "win32") {
      expect((await stat(folder)).mode & 0o777).toBe(0o700);
      expect((await stat(join(folder, "forge.sock"))).mode & 0o777).toBe(0o600);
    }
  } finally { await worker.close(); }
  await expect(stat(folder)).rejects.toBeDefined();
});

test("rejects oversized IPC requests without breaking the worker", async () => {
  const worker = createForgeWorker();
  try {
    await expect(worker.runForge({ request: { ...request(), padding: "x".repeat(16 * 1024 * 1024) }, infer: async () => call("lookup") })).rejects.toThrow("exceeds limit");
    const result = await worker.runForge({ request: request(), infer: async () => call("lookup") });
    expect(result.response.choices[0].message.tool_calls[0].function.name).toBe("lookup");
  } finally { await worker.close(); }
});

test("malformed arguments exhaust the tool error budget", async () => {
  const worker = createForgeWorker();
  try {
    const result = await worker.runForge({ request: request(), infer: async () => call("lookup", "{") });
    expect(result.meta.exhausted).toBe(true);
    expect(result.meta.validationErrors).toEqual(["tool_arg_validation", "tool_arg_validation", "tool_arg_validation"]);
  } finally { await worker.close(); }
});

test("allows more than 32 concurrent in-flight requests", async () => {
  const worker = createForgeWorker();
  try {
    const count = 40;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let inFlight = 0;
    let allEntered;
    const ready = new Promise(resolve => { allEntered = resolve; });
    const promises = Array.from({ length: count }, () =>
      worker.runForge({
        request: request(),
        infer: async () => {
          if (++inFlight === count) allEntered();
          await gate;
          return call("lookup");
        },
      })
    );
    await ready;
    release();
    const results = await Promise.all(promises);
    expect(results).toHaveLength(count);
    for (const result of results) {
      expect(result.response.choices[0].message.tool_calls[0].function.name).toBe("lookup");
    }
  } finally { await worker.close(); }
});

test("runs multi-turn Forge inference over capability-authenticated loopback TCP", async () => {
  const worker = createForgeWorker({ transport: "tcp" });
  try {
    const bodies = [];
    const result = await worker.runForge({
      request: request(),
      infer: async body => {
        bodies.push(body);
        return bodies.length === 1 ? text("bare text first") : call("lookup", "{}", "tcp thought");
      },
    });
    expect(bodies.length).toBe(2);
    expect(result.response.choices[0].message.tool_calls[0].function.name).toBe("lookup");
    expect(result.response.choices[0].message.reasoning_content).toBe("tcp thought");
  } finally {
    await worker.close();
  }
});

test("selectBootstrapPythonPrefix resolves Python >= 3.12 across macOS launchd, Windows stubs, and overrides", () => {
  // 1. Explicit ZPROXY_PYTHON wins unconditionally.
  expect(selectBootstrapPythonPrefix({
    env: { ZPROXY_PYTHON: "/custom/python3.13" },
    platform: "darwin",
    exists: () => false,
    which: () => null,
    probe: () => false,
  })).toEqual(["/custom/python3.13"]);

  // 2. macOS launchd minimal PATH where /usr/bin/python3 is 3.9.6 and /opt/homebrew/bin/python3 is 3.15.
  expect(selectBootstrapPythonPrefix({
    env: { PATH: "/usr/bin:/bin" },
    platform: "darwin",
    bundledPython: "/bundle/forge/python/bin/python3",
    venvPython: "/bundle/forge/venv/bin/python",
    exists: (p) => p === "/opt/homebrew/bin/python3",
    which: (name) => (name === "python3" ? "/usr/bin/python3" : null),
    probe: (prefix) => prefix[0] === "/opt/homebrew/bin/python3",
  })).toEqual(["/opt/homebrew/bin/python3"]);

  // 3. Windows skips 0-byte WindowsApps Store stub and old Python 3.10 in favor of py.exe -3.13.
  const stub = "C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe";
  const oldPy = "C:\\Python310\\python.exe";
  const pyLauncher = "C:\\Windows\\py.exe";
  expect(selectBootstrapPythonPrefix({
    env: { SystemRoot: "C:\\Windows" },
    platform: "win32",
    bundledPython: null,
    venvPython: null,
    exists: (p) => p === pyLauncher,
    stat: (p) => ({ size: p === stub ? 0 : 4096 }),
    which: (name) => (name === "python" ? stub : name === "python3" ? oldPy : null),
    probe: (prefix) => prefix[0] === pyLauncher && (prefix[1] === "-3.13" || prefix[1] === "-3"),
  })).toEqual([pyLauncher, "-3.13"]);
});
