// Own a credential-free Python Forge library process and its private socket.
import { connect } from "node:net";
import { existsSync, statSync } from "node:fs";
import { win32 as pathWin32 } from "node:path";
import { fileURLToPath } from "node:url";
import { createPrivateSocketProcess, parseIpcEndpoint } from "./lib/worker-process.mjs";

const LIMIT = 16 * 1024 * 1024;
const pythonPath = fileURLToPath(
  new URL(
    process.platform === "win32" ? "./forge/venv/Scripts/python.exe" : "./forge/venv/bin/python",
    import.meta.url,
  ),
);
const bundledPythonPath = fileURLToPath(
  new URL(
    process.platform === "win32" ? "./forge/python/python.exe" : "./forge/python/bin/python3",
    import.meta.url,
  ),
);
const bridgePath = fileURLToPath(new URL("./forge-bridge/worker.py", import.meta.url));
const bundleSite = fileURLToPath(new URL("./forge/site-packages/forge", import.meta.url));
const bootstrapPath = fileURLToPath(new URL("./forge-bridge/bootstrap.py", import.meta.url));
const FORGE_ENV_ALLOWLIST = [
  "PATH",
  "LANG",
  "LC_ALL",
  "TZ",
  "LD_LIBRARY_PATH",
  "DYLD_LIBRARY_PATH",
  "DYLD_FALLBACK_LIBRARY_PATH",
  "ZPROXY_PYTHON",
];

const MACOS_FALLBACK_PYTHONS = Object.freeze([
  "/opt/homebrew/bin/python3",
  "/usr/local/bin/python3",
  "/Library/Frameworks/Python.framework/Versions/Current/bin/python3",
  "/opt/local/bin/python3",
  "/opt/anaconda3/bin/python3",
]);

const VERSIONED_PYTHON_NAMES = Object.freeze([
  "python3.15",
  "python3.14",
  "python3.13",
  "python3.12",
]);

export function isWindowsStoreStub(candidate, statFn = statSync) {
  if (!candidate) return true;
  if (/[/\\]Microsoft[/\\]WindowsApps[/\\]/iu.test(candidate)) {
    try {
      return statFn(candidate).size === 0;
    } catch {
      return true;
    }
  }
  return false;
}

function defaultProbePython312(prefix) {
  try {
    const result = Bun.spawnSync(
      [...prefix, "-I", "-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)"],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 4000 },
    );
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

export function selectBootstrapPythonPrefix({
  env = process.env,
  platform = process.platform,
  which = (name) => Bun.which(name),
  exists = existsSync,
  stat = statSync,
  probe = defaultProbePython312,
  bundledPython = bundledPythonPath,
  venvPython = pythonPath,
} = {}) {
  if (env.ZPROXY_PYTHON) return [env.ZPROXY_PYTHON];
  if (bundledPython && exists(bundledPython) && probe([bundledPython])) {
    return [bundledPython];
  }
  if (venvPython && exists(venvPython) && probe([venvPython])) {
    return [venvPython];
  }

  if (platform === "win32") {
    const seen = new Set();
    const candidates = [];
    const addSingle = (candidate) => {
      if (!candidate || seen.has(candidate) || isWindowsStoreStub(candidate, stat)) return;
      seen.add(candidate);
      candidates.push([candidate]);
    };
    for (const name of ["python", "python3", ...VERSIONED_PYTHON_NAMES]) {
      addSingle(which(name));
    }
    const launcher = which("py")
      || (env.SystemRoot && exists(pathWin32.join(env.SystemRoot, "py.exe")) ? pathWin32.join(env.SystemRoot, "py.exe") : null);
    if (launcher) {
      for (const flag of ["-3.15", "-3.14", "-3.13", "-3.12", "-3"]) {
        candidates.push([launcher, flag]);
      }
    }
    for (const prefix of candidates) {
      if (probe(prefix)) return prefix;
    }
    return launcher ? [launcher, "-3"] : ["python"];
  }

  const seen = new Set();
  const candidates = [];
  const addCandidate = (candidate) => {
    if (!candidate || seen.has(candidate)) return;
    seen.add(candidate);
    candidates.push(candidate);
  };
  addCandidate(which("python3"));
  for (const name of VERSIONED_PYTHON_NAMES) {
    addCandidate(which(name));
  }
  if (platform === "darwin") {
    for (const fallback of MACOS_FALLBACK_PYTHONS) {
      if (exists(fallback)) addCandidate(fallback);
    }
  }
  for (const candidate of candidates) {
    if (probe([candidate])) return [candidate];
  }
  return ["python3"];
}

let cachedBootstrapPython;
function resolveBootstrapPythonPrefix() {
  if (process.env.ZPROXY_PYTHON) return [process.env.ZPROXY_PYTHON];
  cachedBootstrapPython ??= selectBootstrapPythonPrefix();
  return cachedBootstrapPython;
}

export function createForgeWorker({
  python = pythonPath,
  bridge = bridgePath,
  transport = process.platform === "win32" ? "tcp" : "unix",
  onExit,
} = {}) {
  let starting;
  let closing;
  let socket;
  let stopping = false;
  let nextId = 0;
  const pending = new Map();

  const failAll = (error) => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };

  const proc = createPrivateSocketProcess({
    prefix: "zpf-",
    socketName: "forge.sock",
    name: "Forge worker",
    transport,
    envAllowlist: FORGE_ENV_ALLOWLIST,
    buildCommand: ({ socketPath }) => {
      if (python === pythonPath && bridge === bridgePath && existsSync(bundleSite)) {
        return [...resolveBootstrapPythonPrefix(), "-I", "-B", bootstrapPath, "--socket", socketPath];
      }
      if (python === pythonPath && !existsSync(pythonPath)) {
        throw new Error("Forge runtime is missing: reinstall an OMP bundle with bundled Forge dependencies.");
      }
      return [python, bridge, "--socket", socketPath];
    },
    onExit: () => {
      if (!stopping) {
        failAll(new Error("Forge worker exited."));
        socket?.destroy();
        onExit?.();
      }
    },
  });

  const send = (message) => {
    const line = JSON.stringify(message) + "\n";
    if (Buffer.byteLength(line) > LIMIT) throw new Error("Forge IPC message exceeds limit.");
    if (!socket || socket.destroyed) throw new Error("Forge worker is not connected.");
    socket.write(line);
  };

  const start = () => starting ??= (async () => {
    try {
      if (stopping) throw new Error("Forge worker is closed.");
      const address = await proc.start();
      if (stopping) throw new Error("Forge worker is closed.");
      const endpoint = parseIpcEndpoint(address);
      socket = endpoint.kind === "tcp"
        ? connect({ host: endpoint.host, port: endpoint.port })
        : connect({ path: endpoint.path });
      await new Promise((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
      if (endpoint.kind === "tcp") {
        send({ type: "auth", token: proc.ipcToken });
      }
      let buffer = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (true) {
          const index = buffer.indexOf(10);
          if (index < 0) break;
          if (index + 1 > LIMIT) {
            socket.destroy(new Error("Forge IPC message exceeds limit."));
            return;
          }
          let message;
          try {
            message = JSON.parse(buffer.subarray(0, index).toString("utf8"));
          } catch {
            socket.destroy(new Error("Invalid Forge IPC message."));
            return;
          }
          buffer = buffer.subarray(index + 1);
          const entry = pending.get(message.id);
          if (!entry) continue;
          if (message.type === "infer") {
            void (async () => {
              try {
                entry.onAttempt?.(message.attempt, message.body);
                const response = await entry.infer(message.body, { attempt: message.attempt, signal: entry.signal });
                if (pending.has(message.id)) {
                  send({ type: "infer_result", id: message.id, attempt: message.attempt, response });
                }
              } catch {
                if (pending.has(message.id)) {
                  try {
                    send({ type: "infer_result", id: message.id, attempt: message.attempt, error: "Inference callback failed." });
                  } catch (failure) {
                    entry.reject(failure);
                    pending.delete(message.id);
                  }
                }
              }
            })();
          } else if (message.type === "result" || message.type === "error") {
            pending.delete(message.id);
            if (message.type === "error") entry.reject(new Error(message.error));
            else entry.resolve({ response: message.response, meta: message.meta });
          }
        }
        if (buffer.length > LIMIT) socket.destroy(new Error("Forge IPC message exceeds limit."));
      });
      socket.on("error", (error) => failAll(error));
      socket.on("close", () => failAll(new Error("Forge worker connection closed.")));
      return address;
    } catch (error) {
      stopping = true;
      socket?.destroy();
      await proc.close();
      throw error;
    }
  })();

  return {
    get started() { return starting !== undefined; },
    async runForge({ request, options = {}, infer, signal, onAttempt }) {
      if (signal?.aborted) throw signal.reason ?? new Error("Forge request cancelled.");
      await start();
      if (stopping) throw new Error("Forge worker is closed.");
      if (signal?.aborted) throw signal.reason ?? new Error("Forge request cancelled.");
      const id = String(++nextId);
      return new Promise((resolve, reject) => {
        const finish = (fn) => (value) => {
          signal?.removeEventListener("abort", abort);
          fn(value);
        };
        const abort = () => {
          pending.delete(id);
          try { send({ type: "cancel", id }); } catch {}
          finish(reject)(signal.reason ?? new Error("Forge request cancelled."));
        };
        pending.set(id, { resolve: finish(resolve), reject: finish(reject), infer, signal, onAttempt });
        signal?.addEventListener("abort", abort, { once: true });
        try { send({ type: "run", id, request, options }); }
        catch (error) { pending.delete(id); finish(reject)(error); }
      });
    },
    close() {
      if (closing) return closing;
      stopping = true;
      return closing = (async () => {
        failAll(new Error("Forge worker is closed."));
        socket?.destroy();
        await proc.close();
        if (starting) await starting.catch(() => {});
      })();
    },
  };
}

let defaultWorker;
export const runForge = (args) => (defaultWorker ??= createForgeWorker()).runForge(args);
export const closeForge = () => (defaultWorker ? defaultWorker.close() : Promise.resolve());
