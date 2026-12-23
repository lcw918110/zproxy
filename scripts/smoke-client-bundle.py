#!/usr/bin/env python3
"""Extract a portable client bundle (.tar.gz or .zip) and verify hermetic NativeAOT + OMP + Forge execution."""

import argparse
import contextlib
import http.client
import http.cookies
import http.server
import json
import os
from pathlib import Path
import queue
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import zipfile

from bundle_support import OMP_TARGETS, ROOT, detect_host_target, run, sha256


def require(condition: bool, message: str) -> None:
    if not condition:
        raise RuntimeError(message)


def choose_ports(count: int) -> list[int]:
    with contextlib.ExitStack() as stack:
        sockets = [stack.enter_context(socket.socket()) for _ in range(count)]
        for connection in sockets:
            connection.bind(("127.0.0.1", 0))
        return [connection.getsockname()[1] for connection in sockets]


def verify_sidecars(archive: Path) -> dict:
    digest_sidecar = Path(str(archive) + ".sha256")
    require(digest_sidecar.is_file(), f"Missing SHA-256 sidecar: {digest_sidecar}")
    recorded_line = digest_sidecar.read_text(encoding="utf-8").strip().split()
    require(len(recorded_line) >= 2 and recorded_line[0] == sha256(archive), "Archive SHA-256 sidecar mismatch.")
    manifest_sidecar = (
        archive.with_name(archive.name[:-7] + ".bundle.json")
        if archive.name.endswith(".tar.gz")
        else archive.with_suffix(".bundle.json")
    )
    require(manifest_sidecar.is_file(), f"Missing bundle manifest sidecar: {manifest_sidecar}")
    return json.loads(manifest_sidecar.read_text(encoding="utf-8"))


def extract_bundle(archive: Path, destination: Path) -> Path:
    if archive.suffix.lower() == ".zip":
        with zipfile.ZipFile(archive) as zf:
            zf.extractall(destination)
    elif archive.name.endswith(".tar.gz"):
        with tarfile.open(archive, mode="r:gz") as tf:
            tf.extractall(destination, filter="data")
    else:
        raise RuntimeError(f"Unsupported bundle archive format: {archive}")
    roots = [entry for entry in destination.iterdir() if not entry.name.startswith(".")]
    require(len(roots) == 1 and roots[0].is_dir(), "Bundle archive must unpack a single top-level directory.")
    bundle_root = roots[0]
    if os.name != "nt":
        for exe_rel in ("ZProxy", "omp/bin/bun"):
            candidate = bundle_root / exe_rel
            if candidate.is_file():
                candidate.chmod(0o755)
    return bundle_root


def audit_bundle_structure(bundle_root: Path, sidecar_manifest: dict) -> tuple[Path, Path, Path, dict]:
    manifest_path = bundle_root / "bundle.json"
    require(manifest_path.is_file(), "Extracted bundle is missing bundle.json.")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    require(manifest == sidecar_manifest, "Embedded bundle.json diverged from sidecar .bundle.json.")

    target_name = manifest["target"]
    require(target_name in OMP_TARGETS, f"Unknown bundle target in manifest: {target_name}")
    target_spec = OMP_TARGETS[target_name]

    core_binary = bundle_root / manifest["zproxyExecutable"]
    bun_binary = bundle_root / manifest["bunExecutable"]
    zstd_library = bundle_root / manifest["zstdLibrary"]["path"]
    omp_dir = bundle_root / "omp"

    for path, label in (
        (core_binary, "NativeAOT core executable"),
        (bun_binary, "bundled Bun executable"),
        (zstd_library, "bundled native libzstd"),
        (omp_dir / "local.mjs", "OMP local worker entry"),
        (omp_dir / "forge-worker.mjs", "Forge JS bridge worker"),
        (omp_dir / "forge-bridge/worker.py", "Forge Python worker"),
        (omp_dir / "forge-bridge/bootstrap.py", "Forge Python bootstrap"),
        (omp_dir / "agy-fix/src/main.mjs", "in-process agy-fix patch"),
        (bundle_root / "licenses/OMP-LICENSE", "OMP license"),
        (bundle_root / "licenses/Bun-LICENSE.md", "Bun license"),
        (bundle_root / "licenses/Zstd-LICENSE", "Zstd license"),
    ):
        require(path.is_file(), f"Bundle is missing {label}: {path}")

    require((omp_dir / "forge/site-packages/forge").is_dir(), "Bundle is missing portable Forge site-packages.")
    for forbidden in (
        omp_dir / "forge/venv",
        omp_dir / "remote.json",
        omp_dir / "auth.db",
        omp_dir / "bin/zproxy-gemini-web",
        omp_dir / "bin/zproxy-gemini-remote",
    ):
        require(not forbidden.exists(), f"Bundle must not ship host/server artifact: {forbidden}")

    require(sha256(core_binary) == manifest["zproxySha256"], "Core binary SHA-256 does not match bundle.json.")
    require(sha256(bun_binary) == manifest["bunSha256"], "Bun binary SHA-256 does not match bundle.json.")
    require(sha256(zstd_library) == manifest["zstdLibrary"]["sha256"], "libzstd SHA-256 does not match bundle.json.")

    scope_dir = omp_dir / "node_modules/@oh-my-pi"
    expected_leaf = target_spec["native_pkg"].split("/", 1)[1]
    leaf_dirs = sorted(p.name for p in scope_dir.iterdir() if p.name.startswith("pi-natives-"))
    require(
        leaf_dirs == [expected_leaf],
        f"Expected only {expected_leaf} in bundled node_modules/@oh-my-pi, found {leaf_dirs}.",
    )

    symlinks: list[Path] = []
    resolved_root = bundle_root.resolve(strict=True)
    for dirpath, dirnames, filenames in os.walk(resolved_root, followlinks=False):
        base = Path(dirpath)
        for name in dirnames + filenames:
            entry = base / name
            if entry.is_symlink() or (hasattr(entry, "is_junction") and entry.is_junction()):
                symlinks.append(entry)
                resolved_target = entry.resolve(strict=True)
                require(
                    resolved_target.is_relative_to(resolved_root),
                    f"Symlink escapes bundle root: {entry} -> {resolved_target}",
                )

    if manifest.get("symlinksMaterialized") or manifest.get("archiveFormat") == "zip":
        require(not symlinks, f"Materialized/zip bundle still contained symlinks: {symlinks[:5]}")

    if sys.platform == "darwin" and target_name.startswith("osx-"):
        addons = list((scope_dir / expected_leaf).glob("*.node"))
        require(bool(addons), "Missing .node addon in macOS bundle.")
        allowed_prefixes = ("/usr/lib/", "/System/Library/", "@rpath/")
        for macho in (core_binary, zstd_library, bun_binary, *addons):
            listing = subprocess.check_output(["otool", "-L", str(macho)], text=True).splitlines()
            for raw in listing[1:]:
                dep = raw.strip().split(" (", 1)[0].strip()
                require(
                    not dep or dep.startswith(allowed_prefixes),
                    f"Non-portable macOS dylib dependency in {macho.name}: {dep}",
                )

    return core_binary, bun_binary, omp_dir, manifest


def build_hermetic_environment(working: Path) -> dict[str, str]:
    stripped_prefixes = ("DOTNET_", "ZPROXY_", "BUN_", "PI_")
    stripped_exact = {
        "APPDIR",
        "LD_LIBRARY_PATH",
        "DYLD_LIBRARY_PATH",
        "DYLD_FALLBACK_LIBRARY_PATH",
        "NODE_PATH",
        "NODE_OPTIONS",
    }
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.upper().startswith(stripped_prefixes)
        and key.upper() not in stripped_exact
        and key.upper() != "PATH"
    }
    commands = working / "hermetic-bin"
    commands.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        py_dir = str(Path(sys.executable).resolve().parent)
        sys_root = os.environ.get("SystemRoot", r"C:\Windows")
        win_dirs = [
            py_dir,
            str(Path(sys_root) / "System32"),
            sys_root,
            str(Path(sys_root) / "System32" / "Wbem"),
        ]
        env["PATH"] = os.pathsep.join(win_dirs)
        env.setdefault("PATHEXT", ".COM;.EXE;.BAT;.CMD")
    else:
        (commands / "python3").symlink_to(Path(sys.executable).resolve())
        (commands / "python").symlink_to(Path(sys.executable).resolve())
        for tool in ("sh", "env", "true", "dirname", "uname", "sysctl"):
            located = shutil.which(tool, path="/usr/bin:/bin:/usr/sbin:/sbin")
            if located:
                (commands / tool).symlink_to(Path(located).resolve())
        env["PATH"] = str(commands)
    env["PI_CODING_AGENT_DIR"] = str(working / "empty-omp-agent")
    env["PI_NATIVES_DIR"] = str(working / "empty-omp-natives")
    return env


def kill_windows_process_tree(pid: int) -> None:
    subprocess.run(
        ["taskkill", "/F", "/T", "/PID", str(pid)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )


def force_terminate_windows(process: subprocess.Popen) -> None:
    kill_windows_process_tree(process.pid)
    if process.poll() is None:
        try:
            process.terminate()
        except PermissionError:
            pass


def remove_tree_robust(path: Path) -> None:
    for attempt in range(20):
        if not path.exists():
            return
        try:
            shutil.rmtree(path)
            return
        except OSError:
            if attempt == 19:
                raise
            time.sleep(0.25)


def stop_process(process: subprocess.Popen, strict: bool = True) -> None:
    if os.name == "nt":
        used_ctrl_break = False
        if process.poll() is None:
            if hasattr(signal, "CTRL_BREAK_EVENT"):
                try:
                    process.send_signal(signal.CTRL_BREAK_EVENT)
                    used_ctrl_break = True
                except OSError:
                    force_terminate_windows(process)
            else:
                force_terminate_windows(process)
        try:
            code = process.wait(timeout=4 if used_ctrl_break else 8)
        except subprocess.TimeoutExpired:
            force_terminate_windows(process)
            code = process.wait(timeout=5)
            used_ctrl_break = False
        if strict and used_ctrl_break:
            require(code == 0, f"Bundled process exited with status {code}.")
        return

    if process.poll() is None:
        process.send_signal(signal.SIGTERM)
    try:
        code = process.wait(timeout=10 if strict else 3)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=3)
        if strict:
            raise RuntimeError("Bundled process did not stop after SIGTERM.")
        return
    if strict:
        require(code == 0, f"Bundled process exited with status {code}.")


def verify_omp_and_forge_flow(core_binary: Path, bun_binary: Path, omp_dir: Path, env: dict[str, str], working: Path) -> None:
    # 1. Verify bundled Bun loads native pi_natives, coding-agent ModelRegistry, and agy-fix without host Bun/Node.
    probe_js = (
        'import * as natives from "@oh-my-pi/pi-natives"; '
        'import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry"; '
        'import activateAgyFix from "./agy-fix/src/main.mjs"; '
        'await import("@oh-my-pi/pi-ai/providers/openai-chat-server"); '
        'await activateAgyFix(); '
        'if (typeof ModelRegistry !== "function" || typeof activateAgyFix !== "function" || !natives) '
        'throw new Error("Bundled OMP native/module verification failed.");'
    )
    run([bun_binary, "-e", probe_js], cwd=omp_dir, env=env, timeout=30)

    # 2. End-to-end client bundle run: auto-discovered AppContext.BaseDirectory/omp + omp/bin/bun + lib/libzstd,
    #    authenticated via --uuid-file (with UTF-8 BOM + CRLF), exercising both streaming SSE before EOF and
    #    local Python Forge callback tool rescue.
    release_sse = threading.Event()
    sse_finished = threading.Event()
    origin_errors: queue.Queue[str] = queue.Queue()
    forge_calls: list[dict] = []
    admin_pw = secrets.token_urlsafe(32)
    gw_token = secrets.token_urlsafe(32)

    first_chunk = b'data: {"id":"chatcmpl-bundle","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"bundle-early"},"finish_reason":null}]}\n\n'
    final_chunk = b'data: {"id":"chatcmpl-bundle","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"-tail"},"finish_reason":"stop"}]}\n\n'

    class BundleOrigin(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_):
            pass

        def read_request_body(self) -> bytes:
            if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
                out = bytearray()
                while True:
                    line = self.rfile.readline(8193)
                    count = int(line.split(b";", 1)[0], 16)
                    if count == 0:
                        self.rfile.readline(8193)
                        return bytes(out)
                    out.extend(self.rfile.read(count))
                    self.rfile.read(2)
            length = int(self.headers.get("Content-Length", "0"))
            return self.rfile.read(length)

        def write_chunk(self, payload: bytes) -> None:
            self.wfile.write(f"{len(payload):X}\r\n".encode("ascii") + payload + b"\r\n")
            self.wfile.flush()

        def do_POST(self):
            try:
                require(self.headers.get("Authorization") == "Bearer " + gw_token, "Missing server gateway token.")
                raw = self.read_request_body()
                body = json.loads(raw.decode("utf-8"))
                text_dump = json.dumps(body.get("messages") or [])
                if "forge-bundle-rescue" in text_dump:
                    forge_calls.append(body)
                    # Forge sends stream=True or stream=False OpenAI callback requests; reply with fenced tool JSON
                    # so Python Forge rescues it into structured OpenAI tool_calls.
                    rescued_text = '```json\n{"name":"lookup_city","arguments":{"city":"Shanghai"}}\n```'
                    if body.get("stream"):
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.send_header("Transfer-Encoding", "chunked")
                        self.end_headers()
                        c1 = json.dumps({
                            "id": "chatcmpl-forge-cb",
                            "object": "chat.completion.chunk",
                            "model": body.get("model", "bundle-model"),
                            "choices": [{"index": 0, "delta": {"role": "assistant", "content": rescued_text}, "finish_reason": None}],
                        }).encode("utf-8")
                        c2 = json.dumps({
                            "id": "chatcmpl-forge-cb",
                            "object": "chat.completion.chunk",
                            "model": body.get("model", "bundle-model"),
                            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                            "usage": {"prompt_tokens": 11, "completion_tokens": 7, "total_tokens": 18},
                        }).encode("utf-8")
                        self.write_chunk(b"data: " + c1 + b"\n\n")
                        self.write_chunk(b"data: " + c2 + b"\n\n")
                        self.write_chunk(b"data: [DONE]\n\n")
                        self.wfile.write(b"0\r\n\r\n")
                        self.wfile.flush()
                    else:
                        reply = json.dumps({
                            "id": "chatcmpl-forge-cb",
                            "object": "chat.completion",
                            "model": body.get("model", "bundle-model"),
                            "choices": [{
                                "index": 0,
                                "message": {"role": "assistant", "content": rescued_text},
                                "finish_reason": "stop",
                            }],
                            "usage": {"prompt_tokens": 11, "completion_tokens": 7, "total_tokens": 18},
                        }).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(reply)))
                        self.end_headers()
                        self.wfile.write(reply)
                        self.wfile.flush()
                    return

                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                self.write_chunk(first_chunk)
                require(release_sse.wait(15.0), "SSE first chunk did not reach caller before EOF.")
                self.write_chunk(final_chunk)
                self.write_chunk(b"data: [DONE]\n\n")
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
                sse_finished.set()
            except Exception as exc:
                origin_errors.put(str(exc))
                self.close_connection = True

    origin = http.server.ThreadingHTTPServer(("127.0.0.1", 0), BundleOrigin)
    origin.daemon_threads = True
    threading.Thread(target=lambda: origin.serve_forever(poll_interval=0.05), daemon=True).start()

    server_port, web_port, client_port = choose_ports(3)
    admin_env = "ZPROXY_BUNDLE_SMOKE_ADMIN"
    gw_env = "ZPROXY_BUNDLE_SMOKE_GW"
    server_env = {**env, admin_env: admin_pw, gw_env: gw_token}

    processes: list[subprocess.Popen] = []
    server_log = working / "bundle-server.log"
    client_log = working / "bundle-client.log"

    def spawn_logged(args: list[str], proc_env: dict[str, str], log_file: Path) -> subprocess.Popen:
        popen_kwargs = {}
        if os.name == "nt" and hasattr(subprocess, "CREATE_NEW_PROCESS_GROUP"):
            popen_kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        handle = log_file.open("wb")
        try:
            proc = subprocess.Popen(
                args,
                env=proc_env,
                cwd=str(working),
                stdin=subprocess.DEVNULL,
                stdout=handle,
                stderr=subprocess.STDOUT,
                **popen_kwargs,
            )
        finally:
            handle.close()
        processes.append(proc)
        return proc

    def wait_port(proc: subprocess.Popen, port: int, label: str) -> None:
        deadline = time.monotonic() + 25.0
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                log_tail = (client_log if "client" in label else server_log).read_text(encoding="utf-8", errors="replace")[-4000:]
                raise RuntimeError(f"Bundled {label} exited early with {proc.returncode}:\n{log_tail}")
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=0.25):
                    return
            except OSError:
                time.sleep(0.05)
        raise TimeoutError(f"Timed out waiting for bundled {label} on 127.0.0.1:{port}.")

    try:
        server = spawn_logged(
            [
                str(core_binary),
                "server",
                "--listen", f"127.0.0.1:{server_port}",
                "--web-listen", f"127.0.0.1:{web_port}",
                "--admin-password-env", admin_env,
                "--gateway-token-env", gw_env,
                "--gateway", f"http://127.0.0.1:{origin.server_port}",
                "--data-dir", str(working / "server-data"),
            ],
            server_env,
            server_log,
        )
        wait_port(server, server_port, "server")
        wait_port(server, web_port, "web server")

        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", web_port, timeout=10)) as admin_conn:
            admin_conn.request(
                "POST",
                "/admin/login",
                body=json.dumps({"password": admin_pw}).encode("utf-8"),
                headers={"Content-Type": "application/json", "Origin": f"http://127.0.0.1:{web_port}"},
            )
            login_resp = admin_conn.getresponse()
            require(login_resp.status == 200, "Admin login failed in client bundle smoke.")
            login_resp.read()
            jar = http.cookies.SimpleCookie()
            jar.load(login_resp.getheader("Set-Cookie", ""))
            cookie = "zproxy-admin=" + jar["zproxy-admin"].value

            admin_conn.request(
                "POST",
                "/admin/api/users",
                body=json.dumps({"nickname": "BundleClient"}).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "Origin": f"http://127.0.0.1:{web_port}",
                    "Cookie": cookie,
                },
            )
            user_resp = admin_conn.getresponse()
            require(user_resp.status == 201, "Admin user creation failed in client bundle smoke.")
            user_uuid = json.loads(user_resp.read().decode("utf-8"))["uuid"]

        uuid_file = working / "private-user.uuid"
        # Include UTF-8 BOM and CRLF to verify cross-platform secret file normalization in NativeAOT.
        uuid_file.write_bytes(b"\xef\xbb\xbf" + user_uuid.encode("utf-8") + b"\r\n")
        if os.name != "nt":
            uuid_file.chmod(0o600)

        # Notice: NO --omp-dir and NO --bun flags! ZProxy must auto-discover ./omp and ./omp/bin/bun[.exe].
        client = spawn_logged(
            [
                str(core_binary),
                "client",
                "--listen", f"127.0.0.1:{client_port}",
                "--server", f"http://127.0.0.1:{server_port}",
                "--uuid-file", str(uuid_file),
                "--omp",
            ],
            env,
            client_log,
        )
        wait_port(client, client_port, "OMP client")

        # Test A: Streaming SSE before EOF through --omp request capture + --uuid-file auth.
        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=15)) as conn:
            sse_req = json.dumps({
                "model": "bundle-model",
                "messages": [{"role": "user", "content": "hello streaming bundle"}],
                "stream": True,
            }).encode("utf-8")
            conn.request("POST", "/v1/chat/completions", body=sse_req, headers={"Content-Type": "application/json"})
            resp = conn.getresponse()
            require(resp.status == 200, f"Expected 200 for streaming SSE, got {resp.status}.")
            head_bytes = resp.read(len(first_chunk))
            require(head_bytes == first_chunk, f"Unexpected SSE first chunk: {head_bytes!r}")
            require(not sse_finished.is_set(), "SSE stream was buffered instead of streaming before EOF.")
            release_sse.set()
            rest = resp.read()
            require(rest == final_chunk + b"data: [DONE]\n\n", f"Unexpected SSE tail: {rest!r}")

        # Test B: Local Forge tool interception & Python callback host rescue (0600 Unix socket or 256-bit token TCP).
        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", client_port, timeout=30)) as conn:
            forge_req = json.dumps({
                "model": "muse-code/bundle-model",
                "messages": [{"role": "user", "content": "forge-bundle-rescue"}],
                "tools": [{
                    "type": "function",
                    "function": {
                        "name": "lookup_city",
                        "description": "Look up weather for a city",
                        "parameters": {
                            "type": "object",
                            "properties": {"city": {"type": "string"}},
                            "required": ["city"],
                        },
                    },
                }],
                "stream": False,
            }).encode("utf-8")
            conn.request("POST", "/v1/chat/completions", body=forge_req, headers={"Content-Type": "application/json"})
            forge_resp = conn.getresponse()
            forge_body_raw = forge_resp.read().decode("utf-8", errors="replace")
            if forge_resp.status != 200:
                log_tail = client_log.read_text(encoding="utf-8", errors="replace")[-4000:]
                raise RuntimeError(f"Forge request failed ({forge_resp.status}): {forge_body_raw}\nClient log:\n{log_tail}")
            parsed = json.loads(forge_body_raw)
            choice = (parsed.get("choices") or [{}])[0]
            tool_calls = (choice.get("message") or {}).get("tool_calls") or []
            require(
                choice.get("finish_reason") == "tool_calls"
                and len(tool_calls) == 1
                and tool_calls[0].get("function", {}).get("name") == "lookup_city"
                and json.loads(tool_calls[0]["function"]["arguments"]) == {"city": "Shanghai"},
                f"Forge did not rescue tool call through bundled Python worker: {parsed}",
            )
            require(len(forge_calls) >= 1, "Forge callback never reached upstream tunnel.")

        require(origin_errors.empty(), f"Origin reported error: {origin_errors.get() if not origin_errors.empty() else ''}")
        stop_process(client, strict=True)
        processes.remove(client)
        stop_process(server, strict=True)
        processes.remove(server)
    finally:
        release_sse.set()
        for proc in reversed(processes):
            stop_process(proc, strict=False)
        origin.shutdown()
        origin.server_close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", required=True, type=Path, help="Path to zproxy-omp-client-<target>.tar.gz or .zip")
    arguments = parser.parse_args()

    archive = arguments.bundle.resolve(strict=True)
    sidecar_manifest = verify_sidecars(archive)
    host_target = detect_host_target()

    working = Path(tempfile.mkdtemp(prefix="zproxy-client-smoke-"))
    try:
        bundle_root = extract_bundle(archive, working / "extracted")
        core_binary, bun_binary, omp_dir, manifest = audit_bundle_structure(bundle_root, sidecar_manifest)
        require(
            manifest["target"] == host_target,
            f"Bundle target {manifest['target']} cannot execute natively on {host_target}.",
        )
        env = build_hermetic_environment(working)
        version_out = subprocess.check_output([str(core_binary), "--version"], env=env, text=True, timeout=15).strip()
        require(version_out.startswith("zproxy "), f"Unexpected --version output: {version_out!r}")
        run([core_binary, "--help"], env=env, stdout=subprocess.DEVNULL, timeout=15)
        bun_ver = subprocess.check_output([str(bun_binary), "--version"], env=env, text=True, timeout=15).strip()
        require(bool(bun_ver), "Bundled Bun returned empty --version.")

        run([sys.executable, ROOT / "scripts/smoke-native.py", "--binary", core_binary], env=env, timeout=90)
        verify_omp_and_forge_flow(core_binary, bun_binary, omp_dir, env, working)
    finally:
        remove_tree_robust(working)

    print(
        f"Client bundle smoke passed ({archive.name}): hermetic libzstd, auto-discovered OMP + Bun, "
        "--uuid-file BOM/CRLF normalization, streaming SSE, and Python Forge callback loop."
    )


if __name__ == "__main__":
    main()
