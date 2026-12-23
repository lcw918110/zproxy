// Shared lifecycle host for private 0700/0600 Unix-socket or capability-gated
// loopback-TCP worker subprocesses and backpressure-aware streaming HTTP/1.1 calls.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { request as httpRequest } from "node:http";
import { existsSync, rmSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { PRIVATE_HEADERS, SAFE_RESPONSE_HEADERS } from "./headers.mjs";
import { readBoundedBytes } from "./streams.mjs";

const MAX_HANDSHAKE_BYTES = 1024;
const DEFAULT_MAX_WORKER_JSON = 16 * 1024 * 1024;
const WINDOWS_SYSTEM_ENV_KEYS = Object.freeze([
  "SystemRoot",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
]);

export const IPC_TOKEN_ENV = "ZPROXY_IPC_TOKEN";
export const IPC_TOKEN_HEADER = PRIVATE_HEADERS.IPC_TOKEN;

/** Keep POSIX Unix socket paths well below macOS's 104-byte sun_path limit. */
export function shortTempRoot() {
  const base = tmpdir();
  if (process.platform !== "win32" && base.length > 48 && existsSync("/tmp")) {
    return "/tmp";
  }
  return base;
}

/** Parse either a filesystem Unix socket path or `tcp://127.0.0.1:<port>`. */
export function parseIpcEndpoint(spec, { allowZeroPort = false } = {}) {
  if (typeof spec !== "string" || spec.trim() === "") {
    throw new Error("Invalid IPC endpoint.");
  }
  if (spec.startsWith("tcp://")) {
    const match = /^tcp:\/\/127\.0\.0\.1:(\d{1,5})$/u.exec(spec.trim());
    if (!match) throw new Error("Loopback TCP IPC endpoints must use tcp://127.0.0.1:<port>.");
    const port = Number(match[1]);
    const minPort = allowZeroPort ? 0 : 1;
    if (!Number.isInteger(port) || port < minPort || port > 65535) {
      throw new Error("Invalid loopback TCP IPC port.");
    }
    return { kind: "tcp", host: "127.0.0.1", port };
  }
  return { kind: "unix", path: resolvePath(spec) };
}

/** Constant-time verification for 256-bit+ IPC capability tokens. */
export function verifyIpcToken(expected, actual) {
  if (typeof expected !== "string" || expected.length < 32 || typeof actual !== "string") {
    return false;
  }
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  if (expectedBuf.length !== actualBuf.length) return false;
  return timingSafeEqual(expectedBuf, actualBuf);
}

function forceKillChild(child) {
  if (!child) return;
  try {
    if (process.platform === "win32") child.kill();
    else child.kill("SIGKILL");
  } catch {}
}

/** Read a bounded JSON response from a private worker socket and map non-2xx errors. */
export async function readWorkerJson(response, { label = "worker", limit = DEFAULT_MAX_WORKER_JSON } = {}) {
  if (!response.body) throw new Error(`The ${label} returned no response body.`);
  const bytes = await readBoundedBytes(response.body, limit, {
    errorMessage: `The ${label} reply exceeded its byte limit.`,
  });
  const text = new TextDecoder("utf-8").decode(bytes);
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const errObj = parsed?.error;
    const message = typeof errObj?.message === "string" && errObj.message
      ? errObj.message
      : `${label} request failed (HTTP ${response.status}).`;
    throw Object.assign(new Error(message), {
      status: response.status,
      code: errObj?.code,
      errorType: errObj?.type,
      retryAfter: response.headers.get("retry-after") ?? undefined,
    });
  }
  if (parsed === undefined) throw new Error(`The ${label} returned invalid JSON.`);
  return parsed;
}

/** Stream one HTTP/1.1 request/response over a private Unix socket or loopback TCP endpoint with backpressure. */
export function unixHttpRequest(socketPath, path, { method = "POST", body, headers = {}, ipcToken, signal } = {}) {
  return new Promise((resolve, reject) => {
    let endpoint;
    try {
      endpoint = parseIpcEndpoint(socketPath);
    } catch (error) {
      reject(error);
      return;
    }
    const source = body?.getReader ? body.getReader() : undefined;
    const rawBody = source ? undefined : body;
    let incoming;
    let output;
    let settled = false;
    let closed = false;
    let inputReleased = false;
    let pendingWrite;

    const releaseInput = () => {
      if (inputReleased) return;
      inputReleased = true;
      void source?.cancel().catch(() => {});
      try { source?.releaseLock(); } catch {}
    };

    const reqHeaders = { connection: "close", ...headers };
    if (ipcToken) {
      reqHeaders[IPC_TOKEN_HEADER] = ipcToken;
    }
    if (rawBody !== undefined && reqHeaders["content-length"] === undefined) {
      reqHeaders["content-length"] = String(Buffer.byteLength(rawBody));
    }

    const transportTarget = endpoint.kind === "tcp"
      ? { host: endpoint.host, port: endpoint.port }
      : { socketPath: endpoint.path };
    const request = httpRequest({ ...transportTarget, path, method, agent: false, headers: reqHeaders });

    const cleanup = () => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", onAbort);
      pendingWrite?.();
      releaseInput();
      incoming?.destroy();
      request.destroy();
    };

    const onAbort = () => {
      request.destroy(signal.reason instanceof Error ? signal.reason : new Error("The worker request was cancelled."));
    };

    const fail = (error) => {
      if (closed) return;
      if (!settled) {
        settled = true;
        reject(error);
      } else {
        output?.error(error);
      }
      cleanup();
    };

    request.once("error", fail);
    request.once("response", (response) => {
      if (closed) {
        response.destroy();
        return;
      }
      incoming = response;
      response.once("error", fail);
      const iterator = response[Symbol.asyncIterator]();
      const responseHeaders = new Headers();
      for (const key of SAFE_RESPONSE_HEADERS) {
        const value = response.headers[key];
        if (typeof value === "string") responseHeaders.set(key, value);
      }
      settled = true;
      resolve(new Response(new ReadableStream({
        start(target) { output = target; },
        async pull(target) {
          try {
            const item = await iterator.next();
            if (closed) return;
            if (item.done) {
              target.close();
              cleanup();
            } else {
              target.enqueue(new Uint8Array(item.value));
            }
          } catch (error) {
            if (!closed) {
              target.error(error);
              cleanup();
            }
          }
        },
        cancel() { cleanup(); },
      }, { highWaterMark: 0 }), { status: response.statusCode, headers: responseHeaders }));
    });

    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }

    request.flushHeaders();
    if (rawBody !== undefined) {
      request.end(rawBody);
      return;
    }
    if (!source) {
      request.end();
      return;
    }
    void (async () => {
      try {
        while (!closed) {
          const next = await source.read();
          if (next.done || closed) break;
          if (!request.write(next.value)) {
            await new Promise((done) => {
              const finish = () => {
                request.off("drain", finish);
                pendingWrite = undefined;
                done();
              };
              pendingWrite = finish;
              request.once("drain", finish);
              if (closed) finish();
            });
          }
        }
        if (!closed) request.end();
      } catch (error) {
        request.destroy(error);
      } finally {
        releaseInput();
      }
    })();
  });
}

/**
 * Own one lazily started subprocess communicating over a private 0700/0600 Unix socket
 * (POSIX) or capability-authenticated ephemeral loopback TCP port (Windows).
 * Registers no global exit handler until `start()` is invoked.
 */
export function createPrivateSocketProcess({
  prefix = "zp-",
  socketName = "worker.sock",
  buildCommand,
  envAllowlist = [],
  startupTimeoutMs = 30000,
  shutdownTimeoutMs = 3000,
  transport = process.platform === "win32" ? "tcp" : "unix",
  onStderr,
  onExit,
  name = "worker",
} = {}) {
  if (transport !== "unix" && transport !== "tcp") {
    throw new Error(`Unsupported worker transport: ${transport}`);
  }
  let starting;
  let closing;
  let child;
  let folder;
  let socket;
  let ipcToken;
  let stopping = false;
  let stoppedChild;
  let exitHookRegistered = false;
  const drains = [];

  const onProcessExit = () => {
    forceKillChild(child);
    if (folder) {
      try { rmSync(folder, { recursive: true, force: true }); } catch {}
    }
  };

  const attachExitHook = () => {
    if (exitHookRegistered) return;
    exitHookRegistered = true;
    process.once("exit", onProcessExit);
  };

  const detachExitHook = () => {
    if (!exitHookRegistered) return;
    exitHookRegistered = false;
    process.removeListener("exit", onProcessExit);
  };

  const drainStream = async (stream) => {
    try {
      for await (const _ of stream) {}
    } catch {}
  };

  const relayStderr = async (stream) => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stream) {
        if (typeof onStderr === "function") {
          onStderr(chunk);
        } else {
          const text = decoder.decode(chunk, { stream: true });
          if (text) process.stderr.write(text);
        }
      }
    } catch {}
  };

  const stopChild = () => {
    if (!child) return Promise.resolve();
    return stoppedChild ??= (async () => {
      try { child.stdin?.end?.(); } catch {}
      if (child.exitCode !== null) return;
      if (process.platform === "win32") {
        forceKillChild(child);
        await child.exited;
        return;
      }
      const timer = setTimeout(() => {
        forceKillChild(child);
      }, shutdownTimeoutMs);
      try {
        try { child.kill("SIGTERM"); } catch {}
        await child.exited;
      } finally {
        clearTimeout(timer);
      }
    })();
  };

  const removeFolder = async () => {
    if (!folder) return;
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }).catch(() => {});
  };

  const start = () => starting ??= (async () => {
    try {
      if (stopping) throw new Error(`The ${name} process is closed.`);
      folder = await mkdtemp(join(shortTempRoot(), prefix));
      if (process.platform !== "win32") {
        await chmod(folder, 0o700);
      }
      if (stopping) throw new Error(`The ${name} process is closed.`);
      const keys = process.platform === "win32"
        ? [...new Set([...envAllowlist, ...WINDOWS_SYSTEM_ENV_KEYS])]
        : envAllowlist;
      const env = Object.fromEntries(
        keys
          .filter((key) => process.env[key] !== undefined)
          .map((key) => [key, process.env[key]]),
      );
      env.TMPDIR = folder;
      if (process.platform === "win32") {
        env.TEMP = folder;
        env.TMP = folder;
      }
      const requestedEndpoint = transport === "tcp" ? "tcp://127.0.0.1:0" : join(folder, socketName);
      if (transport === "tcp") {
        ipcToken = randomBytes(32).toString("hex");
        env[IPC_TOKEN_ENV] = ipcToken;
      } else {
        socket = requestedEndpoint;
      }
      env.ZPROXY_PARENT_STDIN = "1";
      const command = buildCommand({ socketPath: requestedEndpoint, folder, env, transport });
      attachExitHook();
      child = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env, windowsHide: true });
      drains.push(relayStderr(child.stderr));
      void child.exited.then(() => {
        if (!stopping) onExit?.();
      });

      const reader = child.stdout.getReader();
      const deadline = setTimeout(() => {
        forceKillChild(child);
      }, startupTimeoutMs);
      const decoder = new TextDecoder();
      let line = "";
      try {
        while (!line.includes("\n")) {
          const item = await reader.read();
          if (item.done) throw new Error(`The ${name} process exited before becoming ready.`);
          line += decoder.decode(item.value, { stream: true });
          if (line.length > MAX_HANDSHAKE_BYTES) {
            throw new Error(`Invalid ${name} startup handshake.`);
          }
        }
        const firstLine = line.slice(0, line.indexOf("\n")).trim();
        if (transport === "tcp") {
          if (!firstLine.startsWith("READY ")) {
            throw new Error(`The ${name} process did not become ready.`);
          }
          const parsed = parseIpcEndpoint(firstLine.slice("READY ".length).trim());
          if (parsed.kind !== "tcp") {
            throw new Error(`The ${name} process reported an invalid TCP endpoint.`);
          }
          socket = `tcp://${parsed.host}:${parsed.port}`;
        } else if (firstLine !== "READY") {
          throw new Error(`The ${name} process did not become ready.`);
        }
      } finally {
        clearTimeout(deadline);
        try { reader.releaseLock(); } catch {}
      }
      if (stopping) throw new Error(`The ${name} process is closed.`);
      drains.push(drainStream(child.stdout));
      return socket;
    } catch (error) {
      stopping = true;
      detachExitHook();
      await stopChild();
      await Promise.allSettled(drains);
      await removeFolder();
      throw error;
    }
  })();

  return {
    get started() { return starting !== undefined; },
    get running() { return !stopping && Boolean(child) && child.exitCode === null; },
    get socketPath() { return socket; },
    get ipcToken() { return ipcToken; },
    start,
    close() {
      if (closing) return closing;
      stopping = true;
      return closing = (async () => {
        try {
          detachExitHook();
          await stopChild();
          if (starting) await starting.catch(() => {});
          await Promise.allSettled(drains);
        } finally {
          ipcToken = undefined;
          await removeFolder();
        }
      })();
    },
  };
}
