#!/usr/bin/env python3
"""Private credential-free Forge library worker, speaking newline-delimited JSON."""
import argparse
import asyncio
import hmac
import json
import os
import sys
from copy import deepcopy
from dataclasses import dataclass

from forge.clients.base import (
    InferenceRequest,
    RequestMetadata,
    TokenUsage,
    _capture_usage,
    format_tool,
)
from forge.clients.replies import openai_reply
from forge.clients.requests import request_extras
from forge.context.manager import ContextManager
from forge.context.strategies import NoCompact
from forge.core.codecs import argument_value, render_openai, replay_messages
from forge.core.reasoning import REASONING_MESSAGE_FIELDS
from forge.core.inference import run_inference
from forge.core.messages import (
    ConversationState,
    ReasoningPart,
    RichMessage,
    TextPart,
    ToolCallPart,
)
from forge.core.workflow import ToolDefinition
from forge.errors import ToolCallError
from forge.guardrails import ErrorTracker, ResponseValidator
from forge.prompts.nudges import retry_nudge
from forge.proxy.convert import (
    openai_to_messages,
    reply_to_openai,
    reply_to_sse_events,
    text_response_to_openai,
    text_to_sse_events,
)
from forge.tools.respond import RESPOND_TOOL_NAME, respond_definition

LIMIT = 16 * 1024 * 1024

INJECTED_RESPOND_RETRY_NUDGE = (
    "Your previous response was not a valid tool call. If more tool work is needed, "
    "call the appropriate tool. If done or replying to the user with no further tool "
    "action needed, call respond with your final message to end the turn. "
    "Do not call ask unless the user must decide a tradeoff; do not use ask just to reply or report completion."
)


class Validator(ResponseValidator):
    def __init__(self, names, retry_nudge_fn=None):
        super().__init__(names, retry_nudge_fn=retry_nudge_fn)
        self.errors = []
        self.rescued = False

    def validate(self, response: RichMessage):
        had_calls = bool(response.tool_calls)
        result = super().validate(response)
        if result.needs_retry:
            self.errors.append(result.nudge.kind)
        elif not had_calls and bool(response.tool_calls):
            self.rescued = True
        return result


@dataclass(frozen=True)
class CapturedUsage(TokenUsage):
    raw: dict | None = None


def normalize_usage(raw):
    if not isinstance(raw, dict):
        return None
    details = raw.get("prompt_tokens_details")
    if not isinstance(details, dict):
        details = {}

    def count(value):
        return value if type(value) is int and value >= 0 else 0

    cache_write = count(raw.get("cache_creation_input_tokens", details.get("cache_write_tokens")))
    cache_read = count(details.get("cached_tokens", raw.get("cache_read_input_tokens")))
    # OpenAI prompt_tokens includes cached input; Forge keeps cache counts separate.
    prompt = max(0, count(raw.get("prompt_tokens")) - cache_read - cache_write)
    completion = count(raw.get("completion_tokens"))
    return CapturedUsage(
        prompt_tokens=prompt,
        completion_tokens=completion,
        total_tokens=prompt + completion,
        cache_creation_input_tokens=cache_write,
        cache_read_input_tokens=cache_read,
        raw=raw,
    )


def restore_usage(output, usage, stream):
    raw = getattr(usage, "raw", None)
    if stream:
        for event in output:
            if "usage" in event:
                if raw is None:
                    event.pop("usage")
                else:
                    event["usage"] = raw
    elif raw is None:
        output.pop("usage", None)
    else:
        output["usage"] = raw
    return output


def extract_reasoning(reply: RichMessage | None, fallback: str | None = None) -> str | None:
    if reply is not None:
        joined = "\n".join(p.text for p in reply.parts if isinstance(p, ReasoningPart) and p.text)
        if joined:
            return joined
    return fallback


def prepare_forge_messages(raw_messages):
    """Normalize OpenAI messages for Forge codecs while preserving multimodal blocks for replay."""
    sentinel = f"__zproxy_raw_content_{id(raw_messages)}__"
    raw_contents = {}
    prepared = []
    for index, message in enumerate(raw_messages):
        if not isinstance(message, dict):
            prepared.append(message)
            continue
        item = dict(message)
        if item.get("role") == "developer":
            item["role"] = "system"
        if item.get("role") == "assistant":
            for key in REASONING_MESSAGE_FIELDS:
                if key in item and item[key] is None:
                    item.pop(key)
        content = item.get("content")
        if isinstance(content, list) and any(
            isinstance(block, dict) and isinstance(block.get("type"), str) and block.get("type") != "text"
            for block in content
        ):
            raw_contents[index] = content
            item["content"] = [
                block
                for block in content
                if isinstance(block, str) or (isinstance(block, dict) and block.get("type") == "text")
            ]
            item[sentinel] = index
        prepared.append(item)
    return prepared, raw_contents, sentinel


class Client:
    api_format = "openai"

    def __init__(
        self,
        peer,
        identifier,
        model,
        reasoning_replay="full",
        raw_openai_messages=None,
        raw_tools=None,
        raw_contents=None,
        raw_content_sentinel=None,
    ):
        self.peer, self.identifier, self.model = peer, identifier, model
        self.injected_respond = False
        self.reasoning_replay = reasoning_replay
        self.raw_openai_messages = raw_openai_messages
        self.raw_tools = raw_tools if raw_tools is not None else []
        self.raw_contents = raw_contents if raw_contents is not None else {}
        self.raw_content_sentinel = raw_content_sentinel
        self.attempts = 0
        self.pending = None
        self.reasoning = None

    def render_request(
        self,
        state: ConversationState,
        tools: list[ToolDefinition] | None,
        metadata: RequestMetadata,
        *,
        stream: bool = False,
    ) -> InferenceRequest:
        if self.attempts == 0 and self.raw_openai_messages is not None:
            messages = list(self.raw_openai_messages)
        else:
            messages = render_openai(replay_messages(state, metadata.reasoning_replay))
            if self.raw_content_sentinel and self.raw_contents:
                for message in messages:
                    index = message.pop(self.raw_content_sentinel, None)
                    if index in self.raw_contents:
                        message["content"] = deepcopy(self.raw_contents[index])
        body = request_extras(metadata, "openai")
        body["messages"] = messages
        body["stream"] = False
        if tools:
            # Keep caller schemas intact on retries as well as the first attempt.
            body["tools"] = self.raw_tools
        return InferenceRequest(
            payload=body,
            url="ipc://forge",
            tool_names=tuple(t.name for t in tools) if tools else (),
        )

    async def send(self, request: InferenceRequest) -> RichMessage:
        self.attempts += 1
        self.pending = asyncio.get_running_loop().create_future()
        await self.peer.send({"type": "infer", "id": self.identifier, "attempt": self.attempts, "body": request.payload})
        data = await self.pending
        normalize_usage(data.get("usage"))
        message = data["choices"][0]["message"]
        self.reasoning = message.get("reasoning_content") or message.get("reasoning") or message.get("reasoning_text")
        return openai_reply(message, capture_reasoning=True)

    async def get_context_length(self) -> int | None:
        return None

    async def aclose(self) -> None:
        return None


def emit_text(text, model, stream, usage, reasoning):
    out = text_to_sse_events(text, model=model, usage=usage) if stream else text_response_to_openai(text, model=model, usage=usage)
    if reasoning:
        target = out[0]["choices"][0]["delta"] if stream else out["choices"][0]["message"]
        target["reasoning_content"] = reasoning
    return out


async def execute(peer, identifier, body, options):
    try:
        await execute_request(peer, identifier, body, options)
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        print(f"zproxy-omp forge request error: {type(exc).__name__} (request setup)", file=sys.stderr, flush=True)
        await peer.send({"type": "error", "id": identifier, "error": "Invalid Forge request."})
    finally:
        peer.clients.pop(identifier, None)
        peer.tasks.pop(identifier, None)


async def execute_request(peer, identifier, body, options):
    replay = options.get("reasoningReplay", "full")
    client = Client(
        peer,
        identifier,
        body.get("model"),
        replay,
        raw_openai_messages=body.get("messages"),
    )
    peer.clients[identifier] = client
    # Forge validates tool names and argument shape, not individual schema fields.
    # Keep caller JSON Schemas untouched via raw_tools so nullable/union types survive.
    specs: list[ToolDefinition] = []
    for tool in body.get("tools") or []:
        if not isinstance(tool, dict):
            raise TypeError("invalid tool")
        if tool.get("type") == "function":
            function = tool.get("function")
            if not isinstance(function, dict) or not isinstance(function.get("name"), str):
                raise TypeError("invalid function")
            specs.append(ToolDefinition(name=function["name"], description="", input_schema={}))
    synthetic = bool(options.get("injectRespondTool", True) and specs and not any(s.name == RESPOND_TOOL_NAME for s in specs))
    client.injected_respond = synthetic
    raw_tools = list(body.get("tools") or [])
    if synthetic:
        spec = respond_definition()
        spec.description = ("Deliver the final text reply to the user and end the turn. Use respond when chatting, "
                            "answering, or reporting completion with no further tool action needed. "
                            "Do not use ask just to reply or report results.")
        specs.append(spec)
        raw_tools.append(format_tool(spec))
    client.raw_tools = raw_tools
    validator = Validator(
        [s.name for s in specs],
        retry_nudge_fn=(lambda _text: INJECTED_RESPOND_RETRY_NUDGE) if synthetic else retry_nudge,
    )
    model, stream = body.get("model", "forge"), bool(body.get("stream"))
    passthrough = {k: v for k, v in body.items() if k not in ("messages", "tools", "stream", "stream_options")}
    result = None
    usage = None
    exhausted = False
    try:
        if not specs:
            payload = {
                **passthrough,
                "messages": body.get("messages", []),
                "stream": False,
                **({"tools": raw_tools} if raw_tools else {}),
            }
            with _capture_usage() as capture:
                reply = await client.send(InferenceRequest(payload=payload, url="ipc://forge"))
            usage = capture.usage
            text = "\n".join(p.text for p in reply.parts if isinstance(p, TextPart))
            reasoning = extract_reasoning(reply, client.reasoning) if replay != "none" else None
            output = emit_text(text, model, stream, usage, reasoning)
        else:
            try:
                messages, raw_contents, sentinel = prepare_forge_messages(body.get("messages", []))
                client.raw_contents = raw_contents
                client.raw_content_sentinel = sentinel
                metadata = RequestMetadata(model=model, extra_fields=passthrough, reasoning_replay=replay)
                result = await run_inference(
                    state=openai_to_messages(messages),
                    client=client,
                    context_manager=ContextManager(NoCompact(), None),
                    validator=validator,
                    error_tracker=ErrorTracker(
                        max_retries=options.get("maxRetries", 3),
                        max_tool_errors=options.get("maxToolErrors", 2),
                    ),
                    tool_definitions=specs,
                    metadata=metadata,
                )
            except ToolCallError as exc:
                exhausted = True
                usage = getattr(exc, "usage", None)
                output = emit_text(exc.raw_response or "", model, stream, usage, client.reasoning if replay != "none" else None)
            if result is not None:
                usage = result.usage
                reply = result.response
                calls = reply.tool_calls
                stripped = [c for c in calls if synthetic and c.name == RESPOND_TOOL_NAME]
                kept = [c for c in calls if not (synthetic and c.name == RESPOND_TOOL_NAME)]
                if kept:
                    out_reply = (
                        RichMessage(
                            reply.role,
                            [p for p in reply.parts if not (isinstance(p, ToolCallPart) and p.name == RESPOND_TOOL_NAME)],
                            reply.step_index,
                            reply.kind,
                        )
                        if stripped
                        else reply
                    )
                    mode = "none" if replay == "none" else "keep-last"
                    output = (
                        reply_to_sse_events(out_reply, model=model, usage=result.usage, reasoning_replay=mode)
                        if stream
                        else reply_to_openai(out_reply, model=model, usage=result.usage, reasoning_replay=mode)
                    )
                else:
                    args = argument_value(stripped[0]) if stripped else {}
                    text = args.get("message", "") if isinstance(args, dict) else ""
                    reasoning = extract_reasoning(reply, client.reasoning) if replay != "none" else None
                    output = emit_text(text, model, stream, result.usage, reasoning)
        output = restore_usage(output, usage, stream)
        await peer.send({
            "type": "result",
            "id": identifier,
            "response": output,
            "meta": {
                "attempts": client.attempts,
                "retries": max(0, client.attempts - 1),
                "rescued": validator.rescued,
                "validationErrors": validator.errors,
                "respondStripped": bool(result and synthetic and any(c.name == RESPOND_TOOL_NAME for c in result.response.tool_calls)),
                "exhausted": exhausted,
            },
        })
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        print(f"zproxy-omp forge request error: {type(exc).__name__} (inference)", file=sys.stderr, flush=True)
        await peer.send({"type": "error", "id": identifier, "error": "Invalid Forge request."})
    finally:
        peer.clients.pop(identifier, None)
        peer.tasks.pop(identifier, None)


def parse_tcp_endpoint(spec: str) -> tuple[str, int] | None:
    if not spec.startswith("tcp://"):
        return None
    prefix = "tcp://127.0.0.1:"
    if not spec.startswith(prefix):
        raise RuntimeError("loopback TCP endpoint must use tcp://127.0.0.1:<port>")
    port_text = spec[len(prefix):].strip()
    if not port_text.isdigit():
        raise RuntimeError("invalid loopback TCP port")
    port = int(port_text)
    if port < 0 or port > 65535:
        raise RuntimeError("invalid loopback TCP port")
    return "127.0.0.1", port


class Peer:
    def __init__(self, reader, writer, expected_token=None, claim_owner=None, on_owner_disconnect=None):
        self.reader, self.writer = reader, writer
        self.expected_token = expected_token
        self.authenticated = expected_token is None
        self._claim_owner = claim_owner
        self._on_owner_disconnect = on_owner_disconnect
        self._is_owner = False
        self.tasks, self.clients = {}, {}
        self.lock = asyncio.Lock()

    async def send(self, data):
        encoded = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
        if len(encoded) > LIMIT:
            raise ValueError("message exceeds limit")
        async with self.lock:
            self.writer.write(encoded)
            await self.writer.drain()

    async def run(self):
        try:
            if self.authenticated:
                if self._claim_owner is not None and not self._claim_owner():
                    return
                self._is_owner = True
            while line := await self.reader.readline():
                try:
                    msg = json.loads(line)
                except Exception:
                    return
                if not isinstance(msg, dict):
                    return
                if not self.authenticated:
                    token = msg.get("token")
                    if (
                        msg.get("type") == "auth"
                        and isinstance(token, str)
                        and isinstance(self.expected_token, str)
                        and len(self.expected_token) >= 32
                        and hmac.compare_digest(token.encode("utf-8"), self.expected_token.encode("utf-8"))
                    ):
                        if self._claim_owner is not None and not self._claim_owner():
                            return
                        self.authenticated = True
                        self._is_owner = True
                        continue
                    return
                kind, identifier = msg.get("type"), msg.get("id")
                if kind == "run":
                    if identifier in self.tasks:
                        await self.send({"type": "error", "id": identifier, "error": "duplicate id"})
                    else:
                        self.tasks[identifier] = asyncio.create_task(execute(self, identifier, msg["request"], msg.get("options") or {}))
                elif kind == "cancel":
                    task = self.tasks.get(identifier)
                    if task:
                        task.cancel()
                elif kind == "infer_result":
                    client = self.clients.get(identifier)
                    if client and client.attempts == msg.get("attempt") and client.pending and not client.pending.done():
                        if "error" in msg:
                            client.pending.set_exception(RuntimeError(msg["error"]))
                        else:
                            client.pending.set_result(msg["response"])
        finally:
            tasks = list(self.tasks.values())
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            self.writer.close()
            await self.writer.wait_closed()
            if self._is_owner and self._on_owner_disconnect is not None:
                self._on_owner_disconnect()


async def main():
    ipc_token = os.environ.pop("ZPROXY_IPC_TOKEN", None)
    parser = argparse.ArgumentParser()
    parser.add_argument("--socket", required=True)
    args = parser.parse_args()
    owner_claimed = False
    owner_connected = asyncio.Event()
    stop_event = asyncio.Event()

    def claim_owner():
        nonlocal owner_claimed
        if owner_claimed:
            return False
        owner_claimed = True
        owner_connected.set()
        return True

    tcp_target = parse_tcp_endpoint(args.socket)
    if tcp_target is not None:
        if not isinstance(ipc_token, str) or len(ipc_token) < 32:
            raise RuntimeError("loopback TCP socket requires a 256-bit ZPROXY_IPC_TOKEN")
        host, port = tcp_target
        server = await asyncio.start_server(
            lambda r, w: Peer(
                r, w, expected_token=ipc_token, claim_owner=claim_owner, on_owner_disconnect=stop_event.set
            ).run(),
            host=host,
            port=port,
            limit=LIMIT,
        )
        bound_port = server.sockets[0].getsockname()[1]
        print(f"READY tcp://127.0.0.1:{bound_port}", flush=True)
    else:
        directory = os.path.dirname(os.path.abspath(args.socket))
        if os.name != "nt" and (os.stat(directory).st_mode & 0o077):
            raise RuntimeError("socket directory must be private")
        server = await asyncio.start_unix_server(
            lambda r, w: Peer(r, w, claim_owner=claim_owner, on_owner_disconnect=stop_event.set).run(),
            path=args.socket,
            limit=LIMIT,
        )
        os.chmod(args.socket, 0o600)
        print("READY", flush=True)
    watch_stdin = os.environ.pop("ZPROXY_PARENT_STDIN", "") == "1"
    if watch_stdin:
        import sys, threading
        loop = asyncio.get_running_loop()
        def _watch_parent_stdin():
            try:
                while sys.stdin.buffer.read(4096):
                    pass
            except Exception:
                pass
            loop.call_soon_threadsafe(stop_event.set)
            loop.call_soon_threadsafe(owner_connected.set)
        threading.Thread(target=_watch_parent_stdin, daemon=True).start()
    async with server:
        try:
            await asyncio.wait_for(owner_connected.wait(), timeout=30.0)
        except asyncio.TimeoutError:
            return
        if not owner_claimed and stop_event.is_set():
            return
        await stop_event.wait()


if __name__ == "__main__":
    asyncio.run(main())
