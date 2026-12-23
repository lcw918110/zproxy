import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AsyncLocalStorage } from "node:async_hooks";

export const traceContext = new AsyncLocalStorage();
const sweeps = new Map();
const DAY = 24 * 60 * 60 * 1000;

async function sweep(root, now) {
  try {
    for (const dir of await readdir(root, { withFileTypes: true })) {
      if (!dir.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(dir.name)) continue;
      const folder = join(root, dir.name);
      try {
        for (const entry of await readdir(folder, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
          const path = join(folder, entry.name);
          try { if ((await lstat(path)).mtimeMs < now - DAY) await unlink(path); } catch {}
        }
        if (dir.name !== new Date(now).toISOString().slice(0, 10)) await rmdir(folder).catch(() => {});
      } catch {}
    }
  } catch {}
}

function scheduleSweep(root, now) {
  if (now - (sweeps.get(root) ?? 0) < 15 * 60 * 1000) return;
  sweeps.set(root, now);
  void sweep(root, now);
}

// A slow or broken disk must never exert backpressure on a completion.
export function createTrace(role, requestId) {
  if (process.env.ZPROXY_OMP_TRACE !== "1") return null;
  requestId ??= randomUUID().replaceAll("-", "");
  const now = new Date();
  const home = process.env.HOME || process.env.USERPROFILE || tmpdir();
  const root = process.env.ZPROXY_OMP_TRACE_DIR || (role === "local"
    ? join(tmpdir(), "zproxy-omp-trace")
    : join(process.env.PI_CODING_AGENT_DIR || join(home, ".omp"), "trace"));
  scheduleSweep(root, now.getTime());
  const dir = join(root, now.toISOString().slice(0, 10));
  const safeId = String(requestId).replace(/[^a-zA-Z0-9_-]/g, "_");
  const path = join(dir, `${now.toISOString().replaceAll(":", "-")}-${role}-${safeId}.jsonl`);
  let pending = 0, failed = false, handle, droppedCount = 0;
  let queue = (async () => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      await chmod(dir, 0o700);
    }
    handle = await open(path, "wx", 0o600);
    return handle;
  })();
  queue.catch(() => { failed = true; });
  return {
    path, requestId, startedAt: now.getTime(),
    get droppedCount() { return droppedCount; },
    write(type, fields = {}) {
      if (failed) { droppedCount++; return; }
      try {
        const line = JSON.stringify({ type, timestamp: new Date().toISOString(), ...fields, ...(type === "summary" ? { droppedCount } : {}) }) + "\n";
        const bytes = Buffer.byteLength(line);
        if (pending + bytes > 16 * 1024 * 1024 && type !== "summary") { droppedCount++; return; }
        pending += bytes;
        queue = queue.then(async file => { await file.writeFile(line); pending -= bytes; return file; });
        queue.catch(() => { failed = true; });
      } catch { failed = true; droppedCount++; }
    },
    close() { queue.then(file => file.close()).catch(() => { void handle?.close().catch(() => {}); }); },
  };
}

export function traceUrl(value) {
  let url;
  try { url = new URL(value instanceof Request ? value.url : String(value)); }
  catch { return undefined; }
  url.username = ""; url.password = "";
  for (const key of [...url.searchParams.keys()]) if (/(?:token|key|auth|secret|credential)/i.test(key)) url.searchParams.delete(key);
  return url.href;
}

export function traceHeaders(headers) {
  const excluded = new Set(["authorization", "cookie", "set-cookie", "x-api-key", "proxy-authorization", "x-zproxy-user-id", "x-omp-install-id"]);
  return Object.fromEntries([...new Headers(headers)].filter(([name]) => !excluded.has(name.toLowerCase()) && !/(?:token|api[-_]key|auth)/i.test(name)));
}

export function traceStream(source, trace, type) {
  if (!trace || !source) return source;
  const decoder = new TextDecoder();
  let pending = "", overflow = false;
  return source.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      const text = decoder.decode(chunk, { stream: true });
      trace.write(type, { chunk: text });
      if (type === "upstream_raw_chunk") {
        for (const line of text.split(/(?<=\n)/)) {
          if (overflow) { if (/^\r?\n$/.test(line)) overflow = false; continue; }
          pending += line;
          if (pending.length > 1024 * 1024) { pending = ""; overflow = true; continue; }
          if (!/\r?\n\r?\n$/.test(pending)) continue;
          const data = pending.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
          pending = "";
          try {
            const event = JSON.parse(data);
            const error = event?.response?.error ?? event?.response?.status_details?.error ?? event?.error;
            if (error) { trace.upstreamError = error; trace.write("upstream_error", { error }); }
          } catch {}
        }
      }
      controller.enqueue(chunk);
    },
    flush() { const chunk = decoder.decode(); if (chunk) trace.write(type, { chunk }); },
  }));
}
