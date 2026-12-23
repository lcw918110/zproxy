#!/usr/bin/env python3
"""Check the native OMP bridge and bundled workers with an owned upstream fixture.

The smoke uses a private loopback HTTP fixture. No test account, host network,
or host trust store is read.
"""

import argparse
import concurrent.futures
import contextlib
import http.client
import http.cookies
import http.server
import json
import os
from pathlib import Path
import queue
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def free_ports():
    with contextlib.ExitStack() as stack:
        sockets = [stack.enter_context(socket.socket()) for _ in range(3)]
        for connection in sockets:
            connection.bind(("127.0.0.1", 0))
        return [connection.getsockname()[1] for connection in sockets]


def _posix_ps_table():
    table = {}
    alive = set()
    out = subprocess.check_output(["ps", "-axo", "pid=,ppid=,state="], text=True)
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[0].isdigit() and parts[1].isdigit():
            cpid, ppid, state = int(parts[0]), int(parts[1]), parts[2]
            if not state.startswith("Z"):
                alive.add(cpid)
                table.setdefault(ppid, set()).add(cpid)
    return table, alive


def is_pid_alive(pid):
    if Path("/proc").is_dir():
        if not Path(f"/proc/{pid}").exists():
            return False
        stat_path = Path(f"/proc/{pid}/stat")
        if stat_path.is_file():
            text = stat_path.read_text(errors="replace")
            close = text.rfind(")")
            if close > 0 and len(text) > close + 2 and text[close + 2] == "Z":
                return False
        return True
    _, alive = _posix_ps_table()
    return pid in alive


def descendants(pid):
    if Path("/proc").is_dir():
        result = set()
        pending = [pid]
        while pending:
            current = pending.pop()
            path = Path(f"/proc/{current}/task/{current}/children")
            if path.exists():
                children = {int(value) for value in path.read_text().split()}
                pending.extend(children - result)
                result.update(children)
        return result
    table, _ = _posix_ps_table()
    result = set()
    pending = [pid]
    while pending:
        current = pending.pop()
        children = table.get(current, set())
        pending.extend(children - result)
        result.update(children)
    return result


def run(binary, omp_dir, timeout):
    deadline = time.monotonic() + timeout
    password, provider_key, caller_key = (secrets.token_urlsafe(32) for _ in range(3))
    user_uuid = ""
    nickname = "OMP smoke 用户"
    release = threading.Event()
    finish_stream = threading.Event()
    dialect_release = threading.Event()
    origin_finished = threading.Event()
    failures = queue.Queue()
    raw_bytes = [0]
    raw_lock = threading.Lock()
    legacy_count = 1
    legacy_started = [0]
    forge_attempts = []
    forge_cancel_started = threading.Event()
    forge_cancelled = threading.Event()
    bypass_release = threading.Event()
    legacy_ready = threading.Event()
    expected_forge_usage = {
        "prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8,
        "prompt_tokens_details": {"cached_tokens": 2},
        "completion_tokens_details": {"reasoning_tokens": 1},
    }
    forge_usage = {
        "input_tokens": 5, "output_tokens": 3, "total_tokens": 8,
        "input_tokens_details": {"cached_tokens": 2},
        "output_tokens_details": {"reasoning_tokens": 1},
    }
    original = {"model": "fixture-alias", "messages": [{"role": "user", "content": "stream-smoke " + "context " * 8192}], "stream": True, "stream_options": {"include_usage": True}}
    request_bytes = json.dumps(original, separators=(",", ":")).encode()
    legacy_bytes = b'{"model":"fixture-alias","prompt":"legacy-smoke","stream":false}'
    dialect_parts = ['<invoke name="read"><parameter name="path">', '示例.txt', '</parameter></invoke>']
    dialect_history = [
        {"role": "system", "content": "<tools>fixture</tools>"},
        {"role": "assistant", "content": '<invoke name="read"><parameter name="path">old.txt</parameter></invoke>'},
        {"role": "user", "content": "<tool_response>fixture result & < >\n</tool_response>"},
    ]
    followup_bytes = b""

    def remaining(limit=10):
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("The OMP smoke test reached its deadline.")
        return min(left, limit)

    def frame(value):
        return b"data: " + json.dumps(value, separators=(",", ":")).encode() + b"\n\n"

    first = frame({"choices": [{"index": 0, "delta": {"reasoning_content": "first-thought"}, "finish_reason": None}]})
    visible = frame({"choices": [{"index": 0, "delta": {"content": "converted-visible"}, "finish_reason": None}]})
    terminal = frame({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8}}) + b"data: [DONE]\n\n"
    class Origin(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_):
            pass

        def received(self):
            self.connection.settimeout(remaining())
            result = bytearray()
            if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
                while True:
                    line = self.rfile.readline(8193)
                    require(line.endswith(b"\r\n") and len(line) <= 8192, "Invalid upstream chunk.")
                    size = int(line.split(b";", 1)[0], 16)
                    require(0 <= size <= 1048576 - len(result), "The upstream request is too large.")
                    if size == 0:
                        require(self.rfile.readline(8193) == b"\r\n", "Unexpected upstream trailers.")
                        break
                    data = self.rfile.read(size)
                    require(len(data) == size and self.rfile.read(2) == b"\r\n", "Truncated upstream request.")
                    result.extend(data)
            else:
                size = int(self.headers.get("Content-Length", "0"))
                require(0 < size <= 1048576, "Invalid upstream body size.")
                result.extend(self.rfile.read(size))
                require(len(result) == size, "Truncated upstream body.")
            return bytes(result)

        def body(self):
            return json.loads(self.received())

        def respond(self, status, value):
            data = json.dumps(value, separators=(",", ":")).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            self.wfile.flush()

        def chunk(self, data):
            self.wfile.write(f"{len(data):X}\r\n".encode() + data + b"\r\n")
            self.wfile.flush()
            with raw_lock:
                raw_bytes[0] += len(data)

        def do_POST(self):
            try:
                self.plain_post()
            except Exception as error:
                failures.put(str(error))
                self.close_connection = True

        def plain_post(self):
            require(self.path in ("/v1/chat/completions", "/v1/responses"), "The selected upstream route changed.")
            require(self.headers.get("Authorization") == "Bearer " + provider_key, "OMP did not use the server-only credential.")
            require(self.headers.get("Accept-Encoding") == "identity", "OMP did not select uncompressed raw response bytes.")
            for secret in (password, user_uuid, caller_key):
                require(secret not in str(self.headers), "A caller credential reached the upstream.")
            body = self.body()
            if body.get("model") == "dialect-model":
                require(self.path == "/v1/chat/completions" and body.get("stream") is True,
                        "The dialect did not request the ordinary upstream SSE interface.")
                require(body["messages"][:-1] == dialect_history, "The text history changed.")
                require("tools" not in body and "tool_choice" not in body,
                        "Native tool fields reached the text endpoint.")
                require(body.get("user") != "caller-selected-user" and len(body.get("user", "")) == 64,
                        "The dialect did not scope the upstream identity.")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.send_header("Set-Cookie", "provider=" + provider_key)
                self.end_headers()
                for index, content in enumerate(dialect_parts):
                    self.chunk(frame({"id": "chatcmpl-dialect", "object": "chat.completion.chunk",
                                      "model": "dialect-model", "choices": [{"index": 0,
                                      "delta": {"content": content}, "finish_reason": None}]}))
                    if index == 0 and body["messages"][-1]["content"] == "dialect-stream":
                        require(dialect_release.wait(remaining(20)), "Dialect text was buffered before EOF.")
                self.chunk(terminal)
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
                return
            require(body.get("model") == "model", "The remote model alias was not resolved.")
            require(body.get("stream") is True, "The remote OMP adapter did not request the raw stream.")
            contents = body.get("input") if self.path == "/v1/responses" else body.get("messages")
            legacy = "legacy-smoke" in json.dumps(contents)
            forge = "forge-smoke" in json.dumps(contents)
            scenario = json.dumps(contents)
            if "forge-bypass" in scenario:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                self.chunk(frame({"type": "response.created", "response": {"id": "resp_bypass", "status": "in_progress", "output": []}}))
                item = {"type": "message", "id": "msg_bypass", "role": "assistant", "status": "completed", "content": [{"type": "output_text", "text": "early-bypass", "annotations": []}]}
                self.chunk(frame({"type": "response.output_item.added", "output_index": 0, "item": {**item, "status": "in_progress", "content": []}}))
                self.chunk(frame({"type": "response.content_part.added", "output_index": 0, "content_index": 0, "part": {"type": "output_text", "text": "", "annotations": []}}))
                self.chunk(frame({"type": "response.output_text.delta", "output_index": 0, "content_index": 0, "delta": "early-bypass"}))
                require(bypass_release.wait(remaining(15)), "Bypass did not stream before upstream EOF.")
                self.chunk(frame({"type": "response.output_item.done", "output_index": 0, "item": item}))
                self.chunk(frame({"type": "response.completed", "response": {"id": "resp_bypass", "status": "completed", "output": [item]}}))
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
                return
            if any(name in scenario for name in ("forge-synthetic", "forge-owned", "forge-rescue")):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                if "forge-rescue" in scenario:
                    text = '```json\n{"name":"lookup","arguments":{}}\n```'
                    item = {"type": "message", "id": "msg_fixture", "role": "assistant", "status": "completed", "content": [{"type": "output_text", "text": text, "annotations": []}]}
                    self.chunk(frame({"type": "response.output_item.added", "output_index": 0, "item": {**item, "status": "in_progress", "content": []}}))
                    self.chunk(frame({"type": "response.content_part.added", "output_index": 0, "content_index": 0, "part": {"type": "output_text", "text": "", "annotations": []}}))
                    self.chunk(frame({"type": "response.output_text.delta", "output_index": 0, "content_index": 0, "delta": text}))
                else:
                    if "forge-synthetic" in scenario:
                        commentary = {"type": "message", "id": "msg_commentary", "role": "assistant", "status": "completed", "content": [{"type": "output_text", "text": "working", "annotations": []}]}
                        self.chunk(frame({"type": "response.output_item.added", "output_index": 0, "item": {**commentary, "status": "in_progress", "content": []}}))
                        self.chunk(frame({"type": "response.content_part.added", "output_index": 0, "content_index": 0, "part": {"type": "output_text", "text": "", "annotations": []}}))
                        self.chunk(frame({"type": "response.output_text.delta", "output_index": 0, "content_index": 0, "delta": "working"}))
                        self.chunk(frame({"type": "response.output_item.done", "output_index": 0, "item": commentary}))
                    item = {"type": "function_call", "id": "fc_fixture", "call_id": "call_fixture", "name": "mcp__omp__respond" if "forge-synthetic" in scenario else "respond", "arguments": '{"message":"hello"}' if "forge-synthetic" in scenario else '{}'}
                self.chunk(frame({"type": "response.output_item.done", "output_index": 0, "item": item}))
                usage = dict(forge_usage)
                if "cache-unreported" in scenario:
                    usage.pop("input_tokens_details")
                elif "cache-zero" in scenario:
                    usage["input_tokens_details"] = {"cached_tokens": 0}
                responses_terminal = {"id": "resp_fixture", "status": "completed", "output": [item]}
                if "usage-unreported" not in scenario:
                    responses_terminal["usage"] = usage
                self.chunk(frame({"type": "response.completed", "response": responses_terminal}))
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
                return
            if "forge-cancel" in scenario:
                forge_cancel_started.set()
                self.connection.settimeout(remaining(15))
                try:
                    if self.connection.recv(1) == b"":
                        forge_cancelled.set()
                except (ConnectionResetError, BrokenPipeError):
                    forge_cancelled.set()
                return
            if "forge-error" in json.dumps(contents):
                self.respond(502, {"error": {"message": "owned upstream failure"}})
                return
            if forge:
                with raw_lock:
                    forge_attempts.append(body)
                    attempt = len(forge_attempts)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                self.chunk(frame({"type": "response.created", "response": {"id": "resp_fixture", "status": "in_progress", "output": []}}))
                thought = "first-thought" if attempt % 2 else "final-thought"
                reason = {"type": "reasoning", "id": "rs_fixture", "summary": []}
                self.chunk(frame({"type": "response.output_item.added", "output_index": 1, "item": reason}))
                self.chunk(frame({"type": "response.reasoning_summary_part.added", "output_index": 1, "item_id": "rs_fixture", "summary_index": 0, "part": {"type": "summary_text", "text": ""}}))
                self.chunk(frame({"type": "response.reasoning_summary_text.delta", "output_index": 1, "item_id": "rs_fixture", "summary_index": 0, "delta": thought}))
                self.chunk(frame({"type": "response.output_item.done", "output_index": 1, "item": {**reason, "summary": [{"type": "summary_text", "text": thought}]}}))
                if attempt % 2:
                    item = {"type": "message", "id": "msg_fixture", "role": "assistant", "status": "completed", "content": [{"type": "output_text", "text": "narration", "annotations": []}]}
                    self.chunk(frame({"type": "response.output_item.added", "output_index": 0, "item": {**item, "status": "in_progress", "content": []}}))
                    self.chunk(frame({"type": "response.content_part.added", "output_index": 0, "content_index": 0, "part": {"type": "output_text", "text": "", "annotations": []}}))
                    self.chunk(frame({"type": "response.output_text.delta", "output_index": 0, "content_index": 0, "delta": "narration"}))
                else:
                    item = {"type": "function_call", "id": "fc_fixture", "call_id": "call_fixture", "name": "lookup", "arguments": "{}"}
                self.chunk(frame({"type": "response.output_item.done", "output_index": 0, "item": item}))
                self.chunk(frame({"type": "response.completed", "response": {"id": "resp_fixture", "status": "completed", "output": [item], "usage": forge_usage}}))
                self.chunk(b"data: [DONE]\n\n")
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Authorization", "Bearer " + provider_key)
            self.send_header("Set-Cookie", "provider=" + provider_key)
            self.send_header("X-Api-Key", provider_key)
            self.end_headers()
            if legacy:
                with raw_lock:
                    legacy_started[0] += 1
                    if legacy_started[0] == legacy_count:
                        legacy_ready.set()
                require(legacy_ready.wait(remaining(30)), "A provider or local codec concurrency cap blocked parallel requests.")
                self.chunk(frame({"choices": [{"index": 0, "delta": {"content": "legacy-result"}, "finish_reason": None}]}))
            else:
                self.chunk(first)
                require(release.wait(remaining(30)), "Parsed reasoning did not reach the caller before upstream EOF.")
                self.chunk(visible)
                require(finish_stream.wait(remaining(30)), "Parsed visible text did not reach the caller before upstream EOF.")
            self.chunk(terminal)
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
            if not legacy:
                origin_finished.set()

    origin = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Origin)
    origin.daemon_threads = True
    origin.request_queue_size = 64
    thread = threading.Thread(target=lambda: origin.serve_forever(poll_interval=0.05), daemon=True)
    thread.start()
    server_port, client_port, web_port = free_ports()
    processes, logs = [], []
    names = {"ZPROXY_OMP_SMOKE_ADMIN", "ZPROXY_OMP_SMOKE_UUID"}
    environment = {name: value for name, value in os.environ.items() if name not in names}
    phase = "preparing OMP fixtures"

    def stop(process, strict=False):
        children = descendants(process.pid)
        if process.poll() is None:
            process.send_signal(signal.SIGTERM)
        try:
            code = process.wait(timeout=remaining(12) if strict else 3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=3)
            if strict:
                raise RuntimeError("A native process did not stop after SIGTERM.")
        else:
            if strict:
                require(code == 0, f"A native process exited with status {code}.")
        wait_end = time.monotonic() + 2.0
        while time.monotonic() < wait_end and any(is_pid_alive(pid) for pid in children):
            time.sleep(0.05)
        if strict:
            require(all(not is_pid_alive(pid) for pid in children), "An OMP child process survived shutdown.")
        else:
            for pid in children:
                if is_pid_alive(pid):
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except OSError:
                        pass

    def wait_listen(process, port):
        while True:
            require(process.poll() is None, "A native process exited during startup.")
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=remaining(0.2)):
                    return
            except OSError:
                time.sleep(remaining(0.05))

    def web(method, path, body=None, cookie=None):
        headers = {"Origin": f"http://127.0.0.1:{web_port}"}
        if body is not None:
            body = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        if cookie:
            headers["Cookie"] = cookie
        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", web_port, timeout=remaining())) as connection:
            connection.request(method, path, body, headers)
            response = connection.getresponse()
            content = response.read(65537)
            require(len(content) <= 65536, "The management response is too large.")
            return response.status, dict(response.getheaders()), content

    def safe_headers(response):
        for name in ("Authorization", "Set-Cookie", "X-Api-Key", "X-Zproxy-Decode"):
            require(response.getheader(name) is None, "A private OMP header reached the caller.")
        require(provider_key not in str(response.getheaders()), "A provider credential reached the caller.")

    short_tmp = "/tmp" if sys.platform == "darwin" and Path("/tmp").is_dir() else None
    with tempfile.TemporaryDirectory(prefix="zproxy-omp-", dir=short_tmp) as temporary:
        directory = Path(temporary)
        config = directory / "remote.json"
        models = directory / "models.yml"
        models.write_text(json.dumps({"providers": {"fixture": {
            "baseUrl": f"http://127.0.0.1:{origin.server_port}/v1",
            "api": "openai-completions", "apiKey": provider_key,
            "models": [{"id": "model", "name": "Fixture", "reasoning": True, "input": ["text"], "contextWindow": 8192,
                        "maxTokens": 1024, "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}}]},
            "fixture-dialect": {"baseUrl": f"http://127.0.0.1:{origin.server_port}/v1",
                "api": "openai-completions", "apiKey": provider_key,
                "models": [{"id": "dialect-model", "name": "Dialect fixture", "reasoning": False,
                    "input": ["text"], "contextWindow": 8192, "maxTokens": 1024,
                    "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}}]},
            "muse-code": {"baseUrl": f"http://127.0.0.1:{origin.server_port}/v1", "api": "openai-responses",
                "apiKey": json.dumps({"oauthAccessToken": provider_key, "apiKey": provider_key}),
                "models": [{"id": "model", "name": "Muse fixture", "reasoning": True, "input": ["text"],
                    "contextWindow": 8192, "maxTokens": 1024, "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}}]}}}))
        provider, model_id = "fixture", "model"
        # Exercise the real Gemini Web worker IPC + agent.db OAuth path through
        # the NativeAOT tunnel using a tiny loopback Unix-socket worker fixture.
        gemini_psid = "smoke-gemini-psid-secret-0123456789"
        gemini_psidts = "smoke-gemini-psidts-secret-9876543210"
        gemini_parts = ['<invoke name="read"><parameter name="path">', '网页.txt', '</parameter></invoke>']
        fake_gw_binary = directory / "fake-zproxy-gemini-web.py"
        fake_gw_binary.write_text(f"""#!{sys.executable}
import argparse, http.server, json, os, signal, socketserver, sys, threading

parts = {gemini_parts!r}
expected_psid = {gemini_psid!r}
rotated_psidts = {gemini_psidts + '-rotated'!r}

class UnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *args): pass
    def do_POST(self):
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length else b"{{}}"
        body = json.loads(raw.decode("utf-8"))
        if self.path == "/cookies":
            out = json.dumps({{"cookies": [
                {{"name": "__Secure-1PSID", "value": expected_psid, "domain": ".google.com", "path": "/"}},
                {{"name": "__Secure-1PSIDTS", "value": rotated_psidts, "domain": ".google.com", "path": "/"}},
            ], "cookieVersion": 1}}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return
        if self.path == "/chat":
            cookies = body.get("account", {{}}).get("cookies", [])
            if not any(c.get("name") == "__Secure-1PSID" and c.get("value") == expected_psid for c in cookies):
                err = json.dumps({{"error": {{"type": "authentication_error", "message": "missing psid"}}}}).encode()
                self.send_response(401)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(err)))
                self.end_headers()
                self.wfile.write(err)
                return
            chunks = []
            for delta in parts:
                chunks.append("data: " + json.dumps({{
                    "id": "chatcmpl-gw-smoke", "object": "chat.completion.chunk", "created": 1,
                    "model": body.get("model", "gemini-4-neon"),
                    "choices": [{{"index": 0, "delta": {{"content": delta}}, "finish_reason": None}}],
                }}, ensure_ascii=False) + "\\n\\n")
            chunks.append("data: " + json.dumps({{
                "id": "chatcmpl-gw-smoke", "object": "chat.completion.chunk", "created": 1,
                "model": body.get("model", "gemini-4-neon"),
                "choices": [{{"index": 0, "delta": {{}}, "finish_reason": "stop"}}],
            }}) + "\\n\\n")
            chunks.append("data: " + json.dumps({{
                "id": "chatcmpl-gw-smoke", "object": "chat.completion.chunk", "created": 1,
                "model": body.get("model", "gemini-4-neon"),
                "choices": [], "usage": {{"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}},
            }}) + "\\n\\n")
            chunks.append("data: " + json.dumps({{
                "id": "chatcmpl-gw-smoke",
                "zproxy_session": {{"cid": "c_gw_smoke", "rid": "r_gw_smoke", "rcid": "rc_gw_smoke"}},
            }}) + "\\n\\n")
            chunks.append("data: [DONE]\\n\\n")
            payload = "".join(chunks).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

parser = argparse.ArgumentParser()
parser.add_argument("--socket", required=True)
args = parser.parse_args()
if os.path.exists(args.socket):
    os.unlink(args.socket)
srv = UnixHTTPServer(args.socket, Handler)
os.chmod(args.socket, 0o600)
def stop(*_):
    threading.Thread(target=srv.shutdown, daemon=True).start()
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
sys.stdout.write("READY\\n")
sys.stdout.flush()
try:
    srv.serve_forever()
finally:
    srv.server_close()
    if os.path.exists(args.socket):
        os.unlink(args.socket)
""")
        fake_gw_binary.chmod(0o700)
        # Seed a logged-in gemini-web OAuth account into auth.db via OMP AuthStorage.
        seed_script = (
            'import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage"; '
            'import { encodeGeminiWebCredential, GEMINI_WEB_PROVIDER } from "./gemini-web-auth.mjs"; '
            f'const s = await AuthStorage.create({json.dumps(str(directory / "auth.db"))}, {{}}); '
            'await s.credentials.upsertOAuth(GEMINI_WEB_PROVIDER, { type: "oauth", ...encodeGeminiWebCredential({ '
            f'cookies: [{{ name: "__Secure-1PSID", value: {json.dumps(gemini_psid)}, domain: ".google.com", path: "/" }}, '
            f'{{ name: "__Secure-1PSIDTS", value: {json.dumps(gemini_psidts)}, domain: ".google.com", path: "/" }}], '
            'email: "smoke@example.test", accountId: "smoke-gw", tier: "pro", contextWindow: 1048576, '
            'models: [{ id: "gemini-4-neon", displayName: "4 Neon", thinkingLevels: ["high"], contextWindow: 1048576 }] }) }); '
            's.close();'
        )
        subprocess.run([str(Path(omp_dir) / "bin/bun"), "-e", seed_script], cwd=str(omp_dir), check=True)
        real_gw_binary = Path(omp_dir) / "bin/zproxy-gemini-web"
        if sys.platform == "linux" and real_gw_binary.is_file():
            ver = subprocess.check_output([str(real_gw_binary), "--version"], text=True, timeout=10).strip()
            require(ver.startswith("zproxy-gemini-web "), f"Unexpected zproxy-gemini-web --version output: {ver}")
        # Exercise the real Gemini Remote worker IPC + agent.db OAuth path through the NativeAOT tunnel.
        gr_access = "smoke-gr-access-secret-0123456789"
        gr_refresh = "1//smoke-gr-refresh-secret-9876543210"
        gr_secret = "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5"
        gr_parts = ['<invoke name="read"><parameter name="path">', '远端.txt', '</parameter></invoke>']
        gr_anchor_marker = directory / "gr-session-anchor.txt"
        fake_gr_binary = directory / "fake-zproxy-gemini-remote.py"
        fake_gr_binary.write_text(f"""#!{sys.executable}
import argparse, http.server, json, os, signal, socketserver, sys, threading

parts = {gr_parts!r}
expected_access = {gr_access!r}
expected_refresh = {gr_refresh!r}
expected_secret = {gr_secret!r}
anchor_marker = {str(gr_anchor_marker)!r}
turn_seq = 0
turn_lock = threading.Lock()

class UnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *args): pass
    def do_POST(self):
        global turn_seq
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length else b"{{}}"
        body = json.loads(raw.decode("utf-8"))
        if self.path == "/tokens":
            out = json.dumps({{
                "handle": body.get("handle", ""),
                "accessToken": expected_access + "-refreshed",
                "refreshToken": expected_refresh,
                "expiryMs": 4102444800000,
                "tokenVersion": 1,
            }}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return
        if self.path == "/chat":
            acc = body.get("account", {{}})
            if acc.get("refreshToken") != expected_refresh or acc.get("clientSecret") != expected_secret:
                err = json.dumps({{"error": {{"type": "authentication_error", "message": "missing oauth creds"}}}}).encode()
                self.send_response(401)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(err)))
                self.end_headers()
                self.wfile.write(err)
                return
            with turn_lock:
                turn_seq += 1
                seq = turn_seq
            anchor = body.get("session_anchor")
            if isinstance(anchor, dict):
                with open(anchor_marker, "a", encoding="utf-8") as fh:
                    fh.write(json.dumps(anchor) + "\\n")
                cid = anchor.get("cid") or f"c_gr_smoke_{{seq}}"
            else:
                cid = f"c_gr_smoke_{{seq}}"
            turn_id = f"chatcmpl-gr-smoke-{{seq}}"
            reply_parts = ["远端会话", "锚点正常"] if "gr-anchor-turn" in (body.get("prompt") or "") else parts
            chunks = []
            for delta in reply_parts:
                chunks.append("data: " + json.dumps({{
                    "id": turn_id, "object": "chat.completion.chunk", "created": 1,
                    "model": body.get("model", "gemini-4-neon"),
                    "choices": [{{"index": 0, "delta": {{"content": delta}}, "finish_reason": None}}],
                }}, ensure_ascii=False) + "\\n\\n")
            chunks.append("data: " + json.dumps({{
                "id": turn_id, "object": "chat.completion.chunk", "created": 1,
                "model": body.get("model", "gemini-4-neon"),
                "choices": [{{"index": 0, "delta": {{}}, "finish_reason": "stop"}}],
            }}) + "\\n\\n")
            chunks.append("data: " + json.dumps({{
                "id": turn_id, "object": "chat.completion.chunk", "created": 1,
                "model": body.get("model", "gemini-4-neon"),
                "choices": [], "usage": {{"prompt_tokens": 11, "completion_tokens": 6, "total_tokens": 17}},
            }}) + "\\n\\n")
            chunks.append("data: " + json.dumps({{
                "id": turn_id,
                "zproxy_session": {{"cid": cid, "rid": f"r_gr_smoke_{{seq}}", "rcid": f"rc_gr_smoke_{{seq}}"}},
            }}) + "\\n\\n")
            chunks.append("data: [DONE]\\n\\n")
            payload = "".join(chunks).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

parser = argparse.ArgumentParser()
parser.add_argument("--socket", required=True)
args = parser.parse_args()
if os.path.exists(args.socket):
    os.unlink(args.socket)
srv = UnixHTTPServer(args.socket, Handler)
os.chmod(args.socket, 0o600)
def stop(*_):
    threading.Thread(target=srv.shutdown, daemon=True).start()
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
sys.stdout.write("READY\\n")
sys.stdout.flush()
try:
    srv.serve_forever()
finally:
    srv.server_close()
    if os.path.exists(args.socket):
        os.unlink(args.socket)
""")
        fake_gr_binary.chmod(0o700)
        seed_gr_script = (
            'import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage"; '
            'import { encodeGeminiRemoteCredential, GEMINI_REMOTE_PROVIDER } from "./gemini-remote-auth.mjs"; '
            f'const s = await AuthStorage.create({json.dumps(str(directory / "auth.db"))}, {{}}); '
            'await s.credentials.upsertOAuth(GEMINI_REMOTE_PROVIDER, { type: "oauth", ...encodeGeminiRemoteCredential({ '
            f'accessToken: {json.dumps(gr_access)}, refreshToken: {json.dumps(gr_refresh)}, '
            f'clientId: "123456789012-smoke.apps.googleusercontent.com", clientSecret: {json.dumps(gr_secret)}, '
            'deviceId: "SMOKE-GR-DEV-01", email: "smoke-gr@example.test", accountId: "smoke-gr", tier: "Ultra", contextWindow: 1048576, '
            'models: [{ id: "gemini-4-neon", displayName: "4 Neon", modeVariantId: "797f3d0293f288ad", modeCategory: 3, thinkingLevels: ["low", "medium", "high"], contextWindow: 1048576 }] }) }); '
            's.close();'
        )
        subprocess.run([str(Path(omp_dir) / "bin/bun"), "-e", seed_gr_script], cwd=str(omp_dir), check=True)
        real_gr_binary = Path(omp_dir) / "bin/zproxy-gemini-remote"
        if sys.platform == "linux" and real_gr_binary.is_file():
            ver = subprocess.check_output([str(real_gr_binary), "--version"], text=True, timeout=10).strip()
            require(ver.startswith("zproxy-gemini-remote "), f"Unexpected zproxy-gemini-remote --version output: {ver}")
        config.write_text(json.dumps({"version": 1, "authDatabase": str(directory / "auth.db"), "modelsFile": str(models),
                                     "modelCache": str(directory / "models.db"), "discovery": "offline",
                                     "aliases": {"fixture-alias": f"{provider}/{model_id}"},
                                     "textDialectProviders": ["fixture-dialect"],
                                     "geminiWeb": {"enabled": True, "binary": str(fake_gw_binary)},
                                     "geminiRemote": {"enabled": True, "binary": str(fake_gr_binary)}}))
        models.chmod(0o600)
        config.chmod(0o600)
        try:
            def start(role, arguments, env):
                log = directory / f"{role}.log"
                logs.append(log)
                with log.open("wb") as output:
                    process = subprocess.Popen([str(binary), role, "--omp", "--omp-dir", str(omp_dir), "--max-streams", "4", "--stream-window-bytes", "16384"] + arguments, env=env, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT)
                processes.append(process)
                return process

            phase = "starting the remote OMP worker"
            server = start("server", ["--listen", f"127.0.0.1:{server_port}", "--web-listen", f"127.0.0.1:{web_port}", "--omp-config", str(config), "--data-dir", str(directory / "data"), "--admin-password-env", "ZPROXY_OMP_SMOKE_ADMIN"], dict(environment, ZPROXY_OMP_SMOKE_ADMIN=password))
            wait_listen(server, server_port)
            wait_listen(server, web_port)
            status, headers, _ = web("POST", "/admin/login", {"password": password})
            require(status == 200, "The administrator could not unlock user management.")
            cookies = http.cookies.SimpleCookie()
            cookies.load(headers.get("Set-Cookie", ""))
            require("zproxy-admin" in cookies, "The administrator cookie is missing.")
            # The routing summary crosses the private socket with a bodyless read.
            # This is the only place that proves the F# head framing and the Bun
            # route agree; without the shims configuration the endpoint must say
            # so instead of answering a zero-filled snapshot.
            admin_cookie = "zproxy-admin=" + cookies["zproxy-admin"].value
            phase = "reading the public routing summary over the private socket"
            status, routing_headers, routing_body = web("GET", "/api/routing")
            require(status == 200, f"The routing summary returned {status}.")
            require(routing_headers.get("Content-Type", "").startswith("application/json"),
                    "The routing summary is not JSON.")
            routing = json.loads(routing_body)
            require(isinstance(routing.get("available"), bool),
                    "The routing summary does not state its availability.")
            require(set(routing) <= {"schemaVersion", "available", "reason", "detail", "generatedAt",
                                     "buildVersion", "snapshotId", "epochSince", "store", "period",
                                     "catalog", "metrics", "aggregate"},
                    f"The routing summary grew a key outside the documented shape: {sorted(routing)}")
            # The projection must never carry an account identity, a model name,
            # or a host. Assert on the raw text, not on a selected field.
            for forbidden in ("unitRef", "u_", "accountId", "@", "host", "pid"):
                require(forbidden not in routing_body.decode(),
                        f"The routing summary exposed {forbidden!r}.")
            phase = "serving the public routing page"
            status, page_headers, page_body = web("GET", "/routing")
            require(status == 200 and b'data-page="routing"' in page_body,
                    "The routing page did not load its own shell.")
            require("script-src 'self'" in page_headers.get("Content-Security-Policy", ""),
                    "The routing page lost its content security policy.")
            status, redirect_headers, _ = web("GET", "/admin/reports")
            require(status == 302 and redirect_headers.get("Location") == "/routing",
                    "The legacy /admin/reports route did not redirect to /routing.")

            status, _, data = web("POST", "/admin/api/users", {"nickname": nickname}, admin_cookie)
            require(status == 201, "The administrator could not create a user.")
            issued = json.loads(data)
            user_uuid, user_id = issued["uuid"], issued["user"]["id"]
            phase = "starting the local OMP decoder"
            client_env = dict(environment, ZPROXY_OMP_SMOKE_UUID=user_uuid,
                              ZPROXY_OMP_TRACE="1", ZPROXY_OMP_TRACE_DIR=str(directory / "trace"))
            require(provider_key not in client_env.values() and password not in client_env.values(), "The client has server credentials.")
            client = start("client", ["--listen", f"127.0.0.1:{client_port}", "--server", f"http://127.0.0.1:{server_port}", "--uuid-env", "ZPROXY_OMP_SMOKE_UUID"], client_env)
            wait_listen(client, client_port)
            require(descendants(client.pid) and descendants(server.pid), "An OMP worker did not start.")
            caller_headers = {"Authorization": "Bearer " + user_uuid, "Content-Type": "application/json", "X-Api-Key": caller_key, "Cookie": "caller=" + caller_key}
            with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(20))) as connection:
                phase = "receiving locally parsed reasoning before upstream EOF"
                chunks = (request_bytes[index:index + 4096] for index in range(0, len(request_bytes), 4096))
                connection.request("POST", "/v1/chat/completions", chunks, caller_headers, encode_chunked=True)
                response = connection.getresponse()
                if response.status != 200:
                    detail = response.read(4096).decode(errors="replace")
                    for secret in (password, provider_key, caller_key, user_uuid):
                        if secret:
                            detail = detail.replace(secret, "[redacted]")
                    raise RuntimeError(f"The streamed completion returned {response.status}: {detail}")
                safe_headers(response)
                received = bytearray()
                while b"first-thought" not in received:
                    line = response.readline(65537)
                    require(line and len(received) + len(line) <= 65536, "No bounded reasoning event arrived.")
                    received.extend(line)
                require(not origin_finished.is_set(), "The response was buffered until upstream EOF.")
                require(b'"role":"assistant"' in received and b'"model":"fixture-alias"' in received, "The local OpenAI encoder did not run.")
                phase = "decoding concurrent nonstream legacy completions"
                def legacy_probe():
                    with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(30))) as concurrent:
                        concurrent.request("POST", "/v1/completions", legacy_bytes, caller_headers)
                        probe = concurrent.getresponse()
                        if probe.status != 200:
                            detail = probe.read(4096).decode(errors="replace")
                            for secret in (password, provider_key, caller_key, user_uuid):
                                if secret:
                                    detail = detail.replace(secret, "[redacted]")
                            raise RuntimeError(f"The concurrent legacy completion failed: HTTP {probe.status}, {detail}")
                        safe_headers(probe)
                        value = json.loads(probe.read(65537))
                        require(value["object"] == "text_completion" and value["choices"][0]["text"] == "legacy-result", "The local legacy response conversion failed.")
                        require(value["usage"]["total_tokens"] == 8, "The local parser lost usage.")
                with concurrent.futures.ThreadPoolExecutor(max_workers=legacy_count) as pool:
                    jobs = [pool.submit(legacy_probe) for _ in range(legacy_count)]
                    for job in jobs:
                        job.result(timeout=remaining(35))
                release.set()
                phase = "receiving locally parsed visible text before upstream EOF"
                while b"converted-visible" not in received:
                    line = response.readline(65537)
                    require(line and len(received) + len(line) <= 65536, "No bounded visible event arrived.")
                    received.extend(line)
                require(not origin_finished.is_set(), "Visible text was buffered until upstream EOF.")
                finish_stream.set()
                phase = "finishing the decoded SSE response"
                received.extend(response.read(1048577))
                require(len(received) <= 1048576 and b"converted-visible" in received and b"data: [DONE]" in received, "The decoded response did not finish.")
                require(provider_key.encode() not in received, "A provider credential reached the response body.")
            require(origin_finished.wait(remaining()), "The upstream fixture did not finish.")
            require(failures.empty(), "The upstream fixture reported a failure.")
            total = 1 + legacy_count + bool(followup_bytes)
            phase = "checking the public nickname report and raw byte counts"
            while True:
                status, _, data = web("GET", "/api/reports")
                require(status == 200, "The public report required authentication.")
                rows = json.loads(data)["users"]
                require(len(rows) == 1 and rows[0]["nickname"] == nickname, "The nickname report changed.")
                row = rows[0]
                for secret in (user_uuid, user_id, password, provider_key, caller_key):
                    require(secret.encode() not in data, "A public report exposed private identity or credentials.")
                if row["requests"] == total and row["active"] == 0:
                    break
                time.sleep(remaining(0.02))
            require(row["succeeded"] == total and row["failed"] == 0, "The report did not record all completions.")
            original_size = len(request_bytes) + legacy_count * len(legacy_bytes) + len(followup_bytes)
            require(row["requestBytes"] == original_size, "The request byte count changed.")
            require(row["responseBytes"] == raw_bytes[0], "The report did not count the remote raw response bytes.")
            has_forge = ((omp_dir / "forge/site-packages/forge").is_dir()
                         or (omp_dir / "forge/venv/bin/python").is_file()
                         or (omp_dir / "forge/venv/Scripts/python.exe").is_file())
            require(has_forge, "Forge runtime missing; smoke test cannot accept a bundle without tools.")
            if has_forge:
                phase = "exercising Forge retry over the real tunnel"
                for streaming in (False, True):
                    body = json.dumps({"model": "muse-code/model", "messages": [{"role": "user", "content": "forge-smoke"}],
                                       "stream": streaming, "tools": [{"type": "function", "function": {"name": "lookup", "parameters": {"type": "object", "properties": {"model_config": {"type": ["string", "null"]}, "nested": {"anyOf": [{"type": "string"}, {"type": "null"}]}}}}}]}).encode()
                    with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(30))) as connection:
                        connection.request("POST", "/v1/chat/completions", body, caller_headers)
                        response = connection.getresponse()
                        output = response.read(1048577)
                        require(response.status == 200, f"Forge request failed: {response.status} {output[:500]!r}")
                        require(b'lookup' in output, "Forge lost the final tool call.")
                        require(b'reasoning_content' in output and b'final-thought' in output, "Forge lost the final reasoning.")
                        if streaming:
                            events = [json.loads(line[6:]) for line in output.decode().splitlines() if line.startswith("data: ") and line != "data: [DONE]"]
                            require(events[-1].get("usage") == expected_forge_usage, "Streaming Forge lost the complete upstream usage.")
                        else:
                            completed = json.loads(output)
                            require(completed.get("usage") == expected_forge_usage, f"Forge lost the complete upstream usage: {completed.get('usage')!r}")
                require(len(forge_attempts) == 4, f"Forge did not make exactly two attempts per request: {len(forge_attempts)}")
                require(all("first-thought" in json.dumps(forge_attempts[index].get("input")) for index in (1, 3)), "Forge did not replay the first attempt reasoning.")
                require(all("call respond with your final message to end the turn" in json.dumps(forge_attempts[index].get("input")) for index in (1, 3)), "Forge did not send the respond-aware retry nudge.")
                body = json.dumps({"model": "muse-code/model", "messages": [{"role": "user", "content": "forge-error"}],
                                   "tools": [{"type": "function", "function": {"name": "lookup", "parameters": {"type": "object", "properties": {}}}}]}).encode()
                with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(30))) as connection:
                    connection.request("POST", "/v1/chat/completions", body, caller_headers)
                    response = connection.getresponse()
                    output = response.read(65537)
                    require(response.status == 502 and b"owned upstream failure" in output, f"Forge lost the upstream error: {response.status} {output[:500]!r}")
                body = json.dumps({"model": "muse-code/model", "messages": [{"role": "user", "content": "forge-cancel"}],
                                   "tools": [{"type": "function", "function": {"name": "lookup", "parameters": {"type": "object", "properties": {}}}}]}).encode()
                connection = http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(30))
                connection.request("POST", "/v1/chat/completions", body, caller_headers)
                require(forge_cancel_started.wait(remaining(15)), "Forge attempt did not reach the upstream.")
                connection.sock.shutdown(socket.SHUT_RDWR)
                connection.close()
                require(forge_cancelled.wait(remaining(15)), "Caller disconnect did not cancel the tunneled Forge attempt.")
                for scenario, name, streaming in (("forge-synthetic", "lookup", False), ("forge-synthetic", "lookup", True), ("forge-owned", "respond", False), ("forge-rescue", "lookup", False)):
                    body = json.dumps({"model": "muse-code/model", "messages": [{"role": "user", "content": scenario}], "stream": streaming,
                                       "tools": [{"type": "function", "function": {"name": name, "parameters": {"type": "object", "properties": {}}}}]}).encode()
                    with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(30))) as connection:
                        connection.request("POST", "/v1/chat/completions", body, caller_headers)
                        response = connection.getresponse()
                        output = response.read(65537)
                        require(response.status == 200, f"{scenario} failed: {response.status} {output[:500]!r}")
                        if streaming:
                            events = [json.loads(line[6:]) for line in output.decode().splitlines() if line.startswith("data: ") and line != "data: [DONE]"]
                            choices = [event["choices"][0] for event in events if event.get("choices")]
                            require(events[-1].get("usage") == expected_forge_usage, f"{scenario} lost the complete upstream usage: {events[-1].get('usage')!r}")
                            require("".join(choice.get("delta", {}).get("content", "") or "" for choice in choices) == "hello", "Streaming synthetic respond lost its final message.")
                            require(any(choice.get("finish_reason") == "stop" for choice in choices) and all(not choice.get("delta", {}).get("tool_calls") for choice in choices), "Streaming synthetic respond did not terminate cleanly.")
                        else:
                            completed = json.loads(output)
                            require(completed.get("usage") == expected_forge_usage, f"{scenario} lost the complete upstream usage: {completed.get('usage')!r}")
                            choice = completed["choices"][0]
                            message = choice["message"]
                            if scenario == "forge-synthetic":
                                require(choice["finish_reason"] == "stop" and message.get("content") == "hello" and not message.get("tool_calls"), "Synthetic respond was not stripped.")
                            else:
                                require(message["tool_calls"][0]["function"]["name"] == name, f"{scenario} lost the tool call.")
                phase = "checking missing and zero cache usage through Forge"
                for variant in ("cache-unreported", "cache-zero", "usage-unreported"):
                    for streaming in (False, True):
                        body = json.dumps({"model": "muse-code/model", "messages": [{"role": "user", "content": "forge-synthetic " + variant}],
                                           "stream": streaming, "tools": [{"type": "function", "function": {"name": "lookup", "parameters": {"type": "object"}}}]}).encode()
                        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(30))) as connection:
                            connection.request("POST", "/v1/chat/completions", body, caller_headers)
                            response = connection.getresponse()
                            output = response.read(65537)
                            require(response.status == 200 and b'"hello"' in output, f"{variant} failed: {response.status} {output[:500]!r}")
                            if streaming:
                                events = [json.loads(line[6:]) for line in output.decode().splitlines() if line.startswith("data: {")]
                                usage = next((event["usage"] for event in events if event.get("usage") is not None), None)
                            else:
                                usage = json.loads(output).get("usage")
                            expected = dict(expected_forge_usage)
                            if variant == "cache-unreported":
                                expected.pop("prompt_tokens_details")
                            elif variant == "cache-zero":
                                expected["prompt_tokens_details"] = {"cached_tokens": 0}
                            else:
                                expected = None
                            require(usage == expected, f"{variant}: expected {expected!r}, got {usage!r}")
                phase = "checking Forge session traces"
                while True:
                    records = []
                    for path in (directory / "trace").glob("*/*-local-forge-*.jsonl"):
                        try:
                            records.extend(json.loads(line) for line in path.read_text().splitlines())
                        except (OSError, ValueError):
                            pass
                    if sum(row.get("attempts") == 2 and row.get("retries") == 1 for row in records) >= 2:
                        break
                    time.sleep(remaining(0.02))
                require(any(row.get("respondStripped") for row in records), "Forge trace omitted respond stripping.")
                require(any(row.get("rescued") for row in records), "Forge trace omitted rescue metadata.")
                phase = "checking non-tool and tool-choice bypass streaming"
                tool = {"type": "function", "function": {"name": "lookup", "parameters": {"type": "object", "properties": {}}}}
                for extra in ({}, {"tools": [tool], "tool_choice": "none"}):
                    bypass_release.clear()
                    body = json.dumps({"model": "muse-code/model", "messages": [{"role": "user", "content": "forge-bypass"}], "stream": True, **extra}).encode()
                    with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(20))) as connection:
                        connection.request("POST", "/v1/chat/completions", body, caller_headers)
                        response = connection.getresponse()
                        require(response.status == 200, "Bypass request failed.")
                        received = bytearray()
                        while b"early-bypass" not in received:
                            line = response.readline(65537)
                            require(line and len(received) + len(line) < 65536, "Bypass did not deliver an early event.")
                            received.extend(line)
                        bypass_release.set()
                        require(b"[DONE]" in response.read(65537), "Bypass response did not complete.")
            phase = "checking text dialect streaming and local buffered conversion"
            for stream in (True, False):
                body = json.dumps({"model": "fixture-dialect/dialect-model", "stream": stream,
                                   "messages": dialect_history + [{"role": "user", "content":
                                       "dialect-stream" if stream else "dialect-buffered"}],
                                   "tools": [], "tool_choice": "none", "user": "caller-selected-user"}).encode()
                with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(20))) as connection:
                    connection.request("POST", "/v1/chat/completions", body, caller_headers)
                    response = connection.getresponse()
                    require(response.status == 200, f"Dialect completion returned {response.status}.")
                    safe_headers(response)
                    if stream:
                        received = bytearray()
                        while b"<invoke" not in received:
                            line = response.readline(65537)
                            require(line and len(received) + len(line) < 65536, "No early XML delta.")
                            received.extend(line)
                        dialect_release.set()
                        received.extend(response.read(65537))
                        require(b"data: [DONE]" in received, "Dialect SSE did not finish.")
                        events = [json.loads(line[6:]) for line in received.splitlines()
                                  if line.startswith(b"data: {")]
                        text = "".join(choice.get("delta", {}).get("content", "")
                                       for event in events for choice in event.get("choices", []))
                    else:
                        value = json.loads(response.read(65537))
                        choice = value["choices"][0]
                        require("tool_calls" not in choice["message"], "The local codec took ownership of tools.")
                        require(choice["finish_reason"] == "stop", "Buffered dialect stop reason changed.")
                        text = choice["message"]["content"]
                    require(text == "".join(dialect_parts), "XML or Unicode changed across the tunnel.")
            require(failures.empty(), "The dialect fixture reported a failure.")
            phase = "checking Gemini Web streaming and local buffered conversion through the tunnel"
            for stream in (True, False):
                body = json.dumps({"model": "web-xml/gemini-4-neon", "stream": stream,
                                   "messages": dialect_history + [{"role": "user", "content":
                                       "gemini-web-stream" if stream else "gemini-web-buffered"}],
                                   "tools": [], "tool_choice": "none"}).encode()
                with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(20))) as connection:
                    connection.request("POST", "/v1/chat/completions", body, caller_headers)
                    response = connection.getresponse()
                    require(response.status == 200, f"Gemini Web completion returned {response.status}.")
                    safe_headers(response)
                    raw_reply = response.read(65537)
                    require(gemini_psid.encode() not in raw_reply and gemini_psidts.encode() not in raw_reply,
                            "A Gemini Web cookie leaked into the tunnel response.")
                    if stream:
                        require(b"data: [DONE]" in raw_reply, "Gemini Web SSE did not finish.")
                        events = [json.loads(line[6:]) for line in raw_reply.splitlines()
                                  if line.startswith(b"data: {")]
                        text = "".join(choice.get("delta", {}).get("content", "")
                                       for event in events for choice in event.get("choices", []))
                    else:
                        value = json.loads(raw_reply)
                        choice = value["choices"][0]
                        require("tool_calls" not in choice["message"], "Buffered Gemini Web took ownership of tools.")
                        require(choice["finish_reason"] == "stop", "Buffered Gemini Web stop reason changed.")
                        text = choice["message"]["content"]
                    require(text == "".join(gemini_parts), "Gemini Web XML or Unicode changed across the tunnel.")
            phase = "checking Gemini Web native OpenAI tools via zproxy-owned XML dialect"
            native_tools = [{"type": "function", "function": {"name": "read", "description": "Read a file",
                                                               "parameters": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}}}]
            for stream in (True, False):
                body = json.dumps({"model": "web-xml/gemini-4-neon", "stream": stream,
                                   "messages": [{"role": "user", "content": "read file"}],
                                   "tools": native_tools}).encode()
                with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(20))) as connection:
                    connection.request("POST", "/v1/chat/completions", body, caller_headers)
                    response = connection.getresponse()
                    require(response.status == 200, f"Gemini Web native-tool completion returned {response.status}.")
                    safe_headers(response)
                    raw_reply = response.read(65537)
                    require(gemini_psid.encode() not in raw_reply and gemini_psidts.encode() not in raw_reply,
                            "A Gemini Web cookie leaked into the native-tool tunnel response.")
                    if stream:
                        require(b"data: [DONE]" in raw_reply, "Gemini Web native-tool SSE did not finish.")
                        events = [json.loads(line[6:]) for line in raw_reply.splitlines()
                                  if line.startswith(b"data: {")]
                        calls = {}
                        finish = None
                        for event in events:
                            for choice in event.get("choices", []):
                                if choice.get("finish_reason"):
                                    finish = choice["finish_reason"]
                                for tc in choice.get("delta", {}).get("tool_calls", []):
                                    entry = calls.setdefault(tc["index"], {"name": "", "arguments": ""})
                                    fn = tc.get("function") or {}
                                    entry["name"] += fn.get("name", "")
                                    entry["arguments"] += fn.get("arguments", "")
                        require(finish == "tool_calls", f"Expected streaming finish_reason=tool_calls, got {finish!r}.")
                        require(len(calls) == 1 and calls[0]["name"] == "read" and json.loads(calls[0]["arguments"]) == {"path": "网页.txt"},
                                f"Unexpected streaming native tool_calls: {calls!r}.")
                    else:
                        value = json.loads(raw_reply)
                        choice = value["choices"][0]
                        require(choice["finish_reason"] == "tool_calls", f"Expected buffered finish_reason=tool_calls, got {choice['finish_reason']!r}.")
                        tcs = choice["message"].get("tool_calls") or []
                        require(len(tcs) == 1 and tcs[0]["function"]["name"] == "read" and json.loads(tcs[0]["function"]["arguments"]) == {"path": "网页.txt"},
                                f"Unexpected buffered native tool_calls: {tcs!r}.")
            phase = "checking Gemini Remote streaming, XML tool decoding, inline zproxy_session continuation, and secret isolation"
            for stream in (True, False):
                body = json.dumps({"model": "mac-xml/gemini-4-neon", "stream": stream,
                                   "messages": dialect_history + [{"role": "user", "content":
                                       "gemini-remote-stream" if stream else "gemini-remote-buffered"}],
                                   "tools": [], "tool_choice": "none"}).encode()
                with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(20))) as connection:
                    connection.request("POST", "/v1/chat/completions", body, caller_headers)
                    response = connection.getresponse()
                    require(response.status == 200, f"Gemini Remote completion returned {response.status}.")
                    safe_headers(response)
                    raw_reply = response.read(65537)
                    for secret_val in (gr_access, gr_refresh, gr_secret):
                        require(secret_val.encode() not in raw_reply,
                                "A Gemini Remote OAuth credential leaked into the tunnel response.")
                    if stream:
                        require(b"data: [DONE]" in raw_reply, "Gemini Remote SSE did not finish.")
                        events = [json.loads(line[6:]) for line in raw_reply.splitlines()
                                  if line.startswith(b"data: {")]
                        text = "".join(choice.get("delta", {}).get("content", "")
                                       for event in events for choice in event.get("choices", []))
                    else:
                        value = json.loads(raw_reply)
                        choice = value["choices"][0]
                        require("tool_calls" not in choice["message"], "Buffered Gemini Remote took ownership of tools.")
                        require(choice["finish_reason"] == "stop", "Buffered Gemini Remote stop reason changed.")
                        text = choice["message"]["content"]
                    require(text == "".join(gr_parts), "Gemini Remote XML or Unicode changed across the tunnel.")
            for stream in (True, False):
                body = json.dumps({"model": "mac-xml/gemini-4-neon", "stream": stream,
                                   "messages": [{"role": "user", "content": "read remote file"}],
                                   "tools": native_tools}).encode()
                with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(20))) as connection:
                    connection.request("POST", "/v1/chat/completions", body, caller_headers)
                    response = connection.getresponse()
                    require(response.status == 200, f"Gemini Remote native-tool completion returned {response.status}.")
                    safe_headers(response)
                    raw_reply = response.read(65537)
                    for secret_val in (gr_access, gr_refresh, gr_secret):
                        require(secret_val.encode() not in raw_reply,
                                "A Gemini Remote OAuth credential leaked into the native-tool tunnel response.")
                    if stream:
                        require(b"data: [DONE]" in raw_reply, "Gemini Remote native-tool SSE did not finish.")
                        events = [json.loads(line[6:]) for line in raw_reply.splitlines()
                                  if line.startswith(b"data: {")]
                        calls = {}
                        finish = None
                        for event in events:
                            for choice in event.get("choices", []):
                                if choice.get("finish_reason"):
                                    finish = choice["finish_reason"]
                                for tc in choice.get("delta", {}).get("tool_calls", []):
                                    entry = calls.setdefault(tc["index"], {"name": "", "arguments": ""})
                                    fn = tc.get("function") or {}
                                    entry["name"] += fn.get("name", "")
                                    entry["arguments"] += fn.get("arguments", "")
                        require(finish == "tool_calls", f"Expected streaming finish_reason=tool_calls, got {finish!r}.")
                        require(len(calls) == 1 and calls[0]["name"] == "read" and json.loads(calls[0]["arguments"]) == {"path": "远端.txt"},
                                f"Unexpected streaming Gemini Remote native tool_calls: {calls!r}.")
                    else:
                        value = json.loads(raw_reply)
                        choice = value["choices"][0]
                        require(choice["finish_reason"] == "tool_calls", f"Expected buffered finish_reason=tool_calls, got {choice['finish_reason']!r}.")
                        tcs = choice["message"].get("tool_calls") or []
                        require(len(tcs) == 1 and tcs[0]["function"]["name"] == "read" and json.loads(tcs[0]["function"]["arguments"]) == {"path": "远端.txt"},
                                f"Unexpected buffered Gemini Remote native tool_calls: {tcs!r}.")
            require(b"zproxy_session" not in raw_reply and b"c_gr_smoke" not in raw_reply,
                    "Private Gemini session anchor frame leaked across the tunnel.")
            # Verify multi-turn Prefix-Trie continuation forwards the inline zproxy_session anchor back to /chat.
            cont_turn1 = [{"role": "user", "content": "gr-anchor-turn-1"}]
            body1 = json.dumps({"model": "mac-xml/gemini-4-neon", "stream": False,
                                "messages": cont_turn1, "tools": [], "tool_choice": "none"}).encode()
            with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(20))) as connection:
                connection.request("POST", "/v1/chat/completions", body1, caller_headers)
                resp1 = connection.getresponse()
                require(resp1.status == 200, f"Gemini Remote turn-1 returned {resp1.status}.")
                reply1 = json.loads(resp1.read(65537))
            cont_turn2 = cont_turn1 + [
                {"role": "assistant", "content": reply1["choices"][0]["message"]["content"]},
                {"role": "user", "content": "gr-anchor-turn-2"},
            ]
            body2 = json.dumps({"model": "mac-xml/gemini-4-neon", "stream": False,
                                "messages": cont_turn2, "tools": [], "tool_choice": "none"}).encode()
            with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=remaining(20))) as connection:
                connection.request("POST", "/v1/chat/completions", body2, caller_headers)
                resp2 = connection.getresponse()
                require(resp2.status == 200, f"Gemini Remote turn-2 returned {resp2.status}.")
                raw2 = resp2.read(65537)
                require(b"zproxy_session" not in raw2 and b"c_gr_smoke" not in raw2,
                        "Private Gemini session anchor frame leaked on continuation turn.")
            require(gr_anchor_marker.is_file(), "Gemini Remote inline zproxy_session anchor was not reused on continuation.")
            anchors = [json.loads(line) for line in gr_anchor_marker.read_text(encoding="utf-8").splitlines() if line.strip()]
            require(any(str(a.get("cid", "")).startswith("c_gr_smoke_") and str(a.get("rid", "")).startswith("r_gr_smoke_") for a in anchors),
                    f"Unexpected Gemini Remote session_anchor records: {anchors!r}.")
            phase = "stopping native processes and their OMP workers"
            stop(client, True)
            stop(server, True)
            print("OMP smoke passed: real remote gateway, server-only credentials, local parsing before upstream EOF, "
                  "concurrent legacy conversion, usage, nickname reports, raw-byte accounting, and worker cleanup.")
        except Exception:
            print("Phase:", phase)
            print("Origin legacy requests started:", legacy_started[0], "of", legacy_count)
            while not failures.empty():
                print("Origin:", failures.get_nowait())
            for log in logs:
                content = log.read_text(errors="replace")[-8000:]
                for secret in (password, provider_key, caller_key, user_uuid, gr_access, gr_refresh, gr_secret):
                    if secret:
                        content = content.replace(secret, "[redacted]")
                print(log.name + ":\n" + content)
            raise
        finally:
            release.set()
            finish_stream.set()
            dialect_release.set()
            legacy_ready.set()
            for process in reversed(processes):
                stop(process)
            origin.shutdown()
            origin.server_close()
            thread.join(timeout=2)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--omp-dir", type=Path, default=Path(__file__).resolve().parents[1] / "plugins" / "omp")
    parser.add_argument("--timeout", type=float, default=120)
    args = parser.parse_args()
    binary, omp_dir = args.binary.resolve(), args.omp_dir.resolve()
    require(binary.is_file() and os.access(binary, os.X_OK), "--binary must be an executable file.")
    require((omp_dir / "local.mjs").is_file() and (omp_dir / "remote.mjs").is_file(), "--omp-dir must contain both workers.")
    require(10 <= args.timeout <= 600, "--timeout must be between 10 and 600 seconds.")
    run(binary, omp_dir, args.timeout)


if __name__ == "__main__":
    main()
