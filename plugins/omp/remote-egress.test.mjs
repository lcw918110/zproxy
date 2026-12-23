import { afterEach, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createEgressFetch,
  EGRESS_ERROR_HEADER,
  EGRESS_URL_HEADER,
  installGlobalEgressFetch,
  shouldBypassEgress,
} from "./remote-egress.mjs";

const servers = [];
const sockets = [];

function nextSocket() {
  const path = join(tmpdir(), `zpx-egress-js-${Date.now()}-${Math.random().toString(16).slice(2)}.sock`);
  sockets.push(path);
  return path;
}

afterEach(() => {
  while (servers.length > 0) {
    try { servers.pop().stop(true); } catch {}
  }
  while (sockets.length > 0) {
    try { unlinkSync(sockets.pop()); } catch {}
  }
});

describe("remote-egress", () => {
  const posixTest = test.skipIf(process.platform === "win32");

  test("shouldBypassEgress bypasses loopback and non-http(s) URLs only", () => {
    expect(shouldBypassEgress("http://127.0.0.1:8080/v1")).toBe(true);
    expect(shouldBypassEgress("http://localhost:3000/health")).toBe(true);
    expect(shouldBypassEgress("http://[::1]:8080/v1")).toBe(true);
    expect(shouldBypassEgress("http://sub.localhost/test")).toBe(true);
    expect(shouldBypassEgress("file:///tmp/a")).toBe(true);
    expect(shouldBypassEgress("data:text/plain,hi")).toBe(true);
    expect(shouldBypassEgress("not a url")).toBe(true);

    expect(shouldBypassEgress("https://cloud.stencil.so/v1/chat/completions")).toBe(false);
    expect(shouldBypassEgress("https://api.openai.com/v1/responses")).toBe(false);
    expect(shouldBypassEgress("http://example.com/test")).toBe(false);
  });

  posixTest("routes external requests via Unix socket with zero-buffered SSE streaming", async () => {
    const sock = nextSocket();
    let seenTarget = "";
    let seenAuth = "";
    let seenConnection = "";
    let releaseSecond;
    const secondReady = new Promise((resolve) => { releaseSecond = resolve; });

    const server = Bun.serve({
      unix: sock,
      async fetch(req) {
        seenTarget = req.headers.get(EGRESS_URL_HEADER) ?? "";
        seenAuth = req.headers.get("authorization") ?? "";
        seenConnection = req.headers.get("connection") ?? "";
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("data: one\n\n"));
            await secondReady;
            controller.enqueue(new TextEncoder().encode("data: two\n\n"));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    servers.push(server);

    const egressFetch = createEgressFetch(sock);
    const res = await egressFetch("https://cloud.stencil.so/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        connection: "close",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "deepseek" }),
    });

    expect(res.status).toBe(200);
    expect(seenTarget).toBe("https://cloud.stencil.so/v1/chat/completions");
    expect(seenAuth).toBe("Bearer secret");
    expect(seenConnection.toLowerCase()).not.toContain("close");

    const reader = res.body.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("data: one\n\n");

    releaseSecond();
    const second = await reader.read();
    expect(new TextDecoder().decode(second.value)).toBe("data: two\n\n");
    const done = await reader.read();
    expect(done.done).toBe(true);
  });

  posixTest("throws TypeError on relay transport error header", async () => {
    const sock = nextSocket();
    const server = Bun.serve({
      unix: sock,
      fetch() {
        return new Response("upstream down", {
          status: 502,
          headers: { [EGRESS_ERROR_HEADER]: "connection refused" },
        });
      },
    });
    servers.push(server);

    const egressFetch = createEgressFetch(sock);
    await expect(egressFetch("https://cloud.stencil.so/v1/chat/completions")).rejects.toThrow("connection refused");
  });

  posixTest("follows redirects through egress and strips Authorization cross-origin", async () => {
    const sock = nextSocket();
    const seen = [];
    const server = Bun.serve({
      unix: sock,
      fetch(req) {
        const target = req.headers.get(EGRESS_URL_HEADER);
        seen.push({
          target,
          method: req.method,
          auth: req.headers.get("authorization"),
        });
        if (target === "https://origin-a.example/start") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://origin-b.example/final" },
          });
        }
        return new Response("arrived", { status: 200 });
      },
    });
    servers.push(server);

    const egressFetch = createEgressFetch(sock);
    const res = await egressFetch("https://origin-a.example/start", {
      method: "POST",
      headers: { authorization: "Bearer top-secret" },
      body: "{}",
    });
    expect(await res.text()).toBe("arrived");
    expect(seen).toEqual([
      { target: "https://origin-a.example/start", method: "POST", auth: "Bearer top-secret" },
      { target: "https://origin-b.example/final", method: "GET", auth: null },
    ]);
  });

  test("bypasses loopback and explicit unix socket calls, and installGlobalEgressFetch restores cleanly", async () => {
    const calls = [];
    const stubNative = async (input, init) => {
      calls.push({ input, init });
      return new Response("direct");
    };
    const egressFetch = createEgressFetch("/tmp/unused.sock", { nativeFetch: stubNative });
    await egressFetch("http://127.0.0.1:9999/local");
    await egressFetch("http://local/api", { unix: "/tmp/gemini-web.sock" });
    expect(calls.length).toBe(2);
    expect(calls[0].input).toBe("http://127.0.0.1:9999/local");
    expect(calls[1].init.unix).toBe("/tmp/gemini-web.sock");

    const orig = globalThis.fetch;
    const installed = installGlobalEgressFetch("/tmp/unused.sock");
    expect(globalThis.fetch).toBe(installed.egressFetch);
    installed.restore();
    expect(globalThis.fetch).toBe(orig);
  });
});
