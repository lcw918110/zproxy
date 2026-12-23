import unittest
import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location("bridge_worker", Path(__file__).with_name("worker.py"))
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
from forge.core.messages import InvalidArguments, MessageRole, RichMessage, TextPart, ToolCallPart, ValidArguments
from forge.guardrails import ResponseValidator


class ForgeLibraryTests(unittest.TestCase):
    def test_validation(self):
        validator = ResponseValidator(["lookup"])
        unknown_reply = RichMessage(MessageRole.ASSISTANT, [ToolCallPart("other", ValidArguments({}), "call_1")])
        invalid_reply = RichMessage(MessageRole.ASSISTANT, [ToolCallPart("lookup", InvalidArguments("{"), "call_2")])
        text_reply = RichMessage(MessageRole.ASSISTANT, [TextPart("ordinary answer")])
        self.assertEqual(validator.validate(unknown_reply).nudge.kind, "unknown_tool")
        self.assertEqual(validator.validate(invalid_reply).nudge.kind, "tool_arg_validation")
        self.assertTrue(validator.validate(text_reply).needs_retry)

    def test_rescue(self):
        validator = ResponseValidator(["lookup"])
        for text in ('```json\n{"name":"lookup","arguments":{"q":"a"}}\n```',
                     '[TOOL_CALLS] [{"name":"lookup","arguments":{"q":"a"}}]',
                     '<tool_call>{"name":"lookup","arguments":{"q":"a"}}</tool_call>'):
            with self.subTest(text=text):
                reply = RichMessage(MessageRole.ASSISTANT, [TextPart(text)])
                result = validator.validate(reply)
                self.assertFalse(result.needs_retry)
                self.assertEqual(result.tool_calls[0].name, "lookup")


class BridgeRetryTests(unittest.IsolatedAsyncioTestCase):
    async def test_realistic_schemas_and_retry_preserve_tools(self):
        class Peer:
            def __init__(self):
                self.clients, self.tasks, self.sent = {}, {}, []

            async def send(self, data):
                self.sent.append(data)
                if data['type'] == 'infer':
                    message = ({'content': 'bare'} if data['attempt'] == 1 else
                               {'tool_calls': [{'function': {'name': 'lookup', 'arguments': '{}'}}]})
                    self.clients['id'].pending.set_result({'choices': [{'message': message}]})

        for schema in [None, {'type': 'object', 'properties': {
                'model_config': {'type': ['string', 'null']},
                'nested': {'anyOf': [{'type': 'object', 'properties': {'items': {'oneOf': [{'type': 'string'}, {'type': 'null'}]}}}, {'type': 'null'}]}}}]:
            with self.subTest(schema=schema):
                tools = [{'type': 'function', 'function': {'name': 'lookup', 'parameters': schema}},
                         {'type': 'custom', 'name': 'other'}]
                body = {'model': 'muse-code/muse-ember-1.0', 'messages': [
                    {'role': 'developer', 'content': [{'type': 'text', 'text': 'rules'}]},
                    {'role': 'assistant', 'content': None, 'tool_calls': [{'id': 'a', 'type': 'function', 'function': {'name': 'lookup', 'arguments': '{}'}}]},
                    {'role': 'tool', 'tool_call_id': 'a', 'content': 'ok'},
                    {'role': 'user', 'content': 'hello'}], 'tools': tools,
                    'reasoning_effort': 'high', 'max_completion_tokens': 100, 'stream_options': {'include_usage': True}, 'extra': 1}
                peer = Peer()
                await worker.execute(peer, 'id', body, {})
                self.assertEqual([x['type'] for x in peer.sent], ['infer', 'infer', 'result'])
                self.assertEqual(peer.sent[0]['body']['messages'], body['messages'])
                self.assertEqual(peer.sent[1]['body']['tools'][:2], tools)
                self.assertEqual(peer.sent[1]['body']['messages'][0]['role'], 'system')
                self.assertEqual(peer.sent[1]['body']['reasoning_effort'], 'high')

    async def test_usage_survives_text_tool_json_and_sse(self):
        class Peer:
            def __init__(self):
                self.clients, self.tasks, self.sent = {}, {}, []
            async def send(self, data):
                self.sent.append(data)
                if data['type'] == 'infer':
                    message = {'tool_calls': [{'function': {
                        'name': self.name, 'arguments': '{"message":"hello"}' if self.name == 'respond' else '{}',
                    }}]}
                    self.clients['id'].pending.set_result({'choices': [{'message': message}], 'usage': self.raw})
        for name in ('respond', 'lookup'):
            for raw in (None, {}, {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
                        {"prompt_tokens": 11, "completion_tokens": 7, "total_tokens": 18,
                         "prompt_tokens_details": {"cached_tokens": 5, "cache_write_tokens": 2},
                         "completion_tokens_details": {"reasoning_tokens": 4},
                         "cost": {"input": 0.01, "output": 0.02, "total": 0.03},
                         "provider_extension": {"kept": True}}):
                for stream in (False, True):
                    with self.subTest(name=name, raw=raw, stream=stream):
                        peer, peer.name, peer.raw = Peer(), name, raw
                        body = {"messages": [{"role": "user", "content": "hi"}], "stream": stream,
                                "tools": [{"type": "function", "function": {"name": "lookup", "parameters": {"type": "object", "properties": {}}}}]}
                        await worker.execute(peer, "id", body, {})
                        result = peer.sent[-1]
                        self.assertEqual(result["type"], "result")
                        if stream:
                            events = result["response"]
                            if raw is None:
                                self.assertTrue(all("usage" not in event for event in events))
                            else:
                                self.assertEqual(events[-1]["usage"], raw)
                                self.assertTrue(all("usage" not in event for event in events[:-1]))
                        elif raw is None:
                            self.assertNotIn("usage", result["response"])
                        else:
                            self.assertEqual(result["response"]["usage"], raw)
                        if name == "respond" and not stream:
                            self.assertEqual(result["response"]["choices"][0]["message"]["content"], "hello")
                        if name == "lookup" and not stream:
                            self.assertEqual(result["response"]["choices"][0]["message"]["tool_calls"][0]["function"]["name"], "lookup")

    async def test_missing_usage_is_not_replaced_with_zeroes(self):
        class Peer:
            def __init__(self):
                self.clients, self.tasks, self.sent = {}, {}, []
            async def send(self, data):
                self.sent.append(data)
                if data['type'] == 'infer':
                    message = {'tool_calls': [{'function': {'name': 'lookup', 'arguments': '{}'}}]}
                    self.clients['id'].pending.set_result({'choices': [{'message': message}]})
        for stream in (False, True):
            with self.subTest(stream=stream):
                peer = Peer()
                body = {'messages': [{'role': 'user', 'content': 'hi'}], 'stream': stream,
                        'tools': [{'type': 'function', 'function': {'name': 'lookup', 'parameters': {'type': 'object', 'properties': {}}}}]}
                await worker.execute(peer, 'id', body, {})
                response = peer.sent[-1]['response']
                if stream:
                    self.assertTrue(all('usage' not in event for event in response))
                else:
                    self.assertNotIn('usage', response)

    async def test_empty_and_zero_usage_remain_distinct_from_missing_usage(self):
        class Peer:
            def __init__(self):
                self.clients, self.tasks, self.sent = {}, {}, []
            async def send(self, data):
                self.sent.append(data)
                if data['type'] == 'infer':
                    self.clients['id'].pending.set_result({
                        'choices': [{'message': {'content': 'hello'}}],
                        'usage': self.usage,
                    })
        for usage in ({}, {'prompt_tokens': 0, 'completion_tokens': 0, 'total_tokens': 0}, None):
            for stream in (False, True):
                with self.subTest(usage=usage, stream=stream):
                    peer = Peer()
                    peer.usage = usage
                    await worker.execute(peer, 'id', {'messages': [{'role': 'user', 'content': 'hi'}], 'stream': stream}, {})
                    response = peer.sent[-1]['response']
                    if stream:
                        events = response
                        if usage is None:
                            self.assertTrue(all('usage' not in event for event in events))
                        else:
                            self.assertEqual(events[-1]['usage'], usage)
                    elif usage is None:
                        self.assertNotIn('usage', response)
                    else:
                        self.assertEqual(response['usage'], usage)

    async def test_direct_text_uses_the_same_usage_capture(self):
        usage = {'prompt_tokens': 3, 'completion_tokens': 2, 'total_tokens': 5, 'cost': 0.1}
        class Peer:
            def __init__(self):
                self.clients, self.tasks, self.sent = {}, {}, []
            async def send(self, data):
                self.sent.append(data)
                if data['type'] == 'infer':
                    self.clients['id'].pending.set_result({
                        'choices': [{'message': {'content': 'hello'}}], 'usage': usage,
                    })
        peer = Peer()
        await worker.execute(peer, 'id', {'messages': [{'role': 'user', 'content': 'hi'}]}, {})
        self.assertEqual(peer.sent[-1]['response']['usage'], usage)

    async def test_retries_report_the_successful_attempt_usage(self):
        class Peer:
            def __init__(self):
                self.clients, self.tasks, self.sent = {}, {}, []
            async def send(self, data):
                self.sent.append(data)
                if data['type'] == 'infer':
                    attempt = data['attempt']
                    message = ({'content': 'bare'} if attempt == 1 else
                               {'tool_calls': [{'function': {'name': 'lookup', 'arguments': '{}'}}]})
                    self.clients['id'].pending.set_result({
                        'choices': [{'message': message}],
                        'usage': {'prompt_tokens': attempt, 'completion_tokens': 2, 'total_tokens': attempt + 2},
                    })
        peer = Peer()
        body = {'messages': [{'role': 'user', 'content': 'hi'}],
                'tools': [{'type': 'function', 'function': {'name': 'lookup', 'parameters': {'type': 'object', 'properties': {}}}}]}
        await worker.execute(peer, 'id', body, {})
        result = peer.sent[-1]
        self.assertEqual(result['meta']['attempts'], 2)
        self.assertEqual(result['response']['usage'], {'prompt_tokens': 2, 'completion_tokens': 2, 'total_tokens': 4})

    async def test_exhaustion_reports_the_last_attempt_usage(self):
        class Peer:
            def __init__(self):
                self.clients, self.tasks, self.sent = {}, {}, []
            async def send(self, data):
                self.sent.append(data)
                if data['type'] == 'infer':
                    attempt = data['attempt']
                    message = {'tool_calls': [{'function': {'name': 'missing', 'arguments': '{}'}}]}
                    self.clients['id'].pending.set_result({
                        'choices': [{'message': message}],
                        'usage': {'prompt_tokens': attempt, 'completion_tokens': 1, 'total_tokens': attempt + 1},
                    })
        peer = Peer()
        body = {'messages': [{'role': 'user', 'content': 'hi'}],
                'tools': [{'type': 'function', 'function': {'name': 'lookup', 'parameters': {'type': 'object', 'properties': {}}}}]}
        await worker.execute(peer, 'id', body, {})
        result = peer.sent[-1]
        self.assertTrue(result['meta']['exhausted'])
        self.assertEqual(result['meta']['attempts'], 4)
        self.assertEqual(result['response']['usage'], {'prompt_tokens': 4, 'completion_tokens': 1, 'total_tokens': 5})

    async def test_exception_diagnostic_is_sanitized(self):
        import contextlib
        import io
        class Peer:
            clients, tasks = {}, {}
            async def send(self, data):
                self.sent = data
        peer = Peer()
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            await worker.execute(peer, 'id', {'tools': [None], 'secret': 'secret-value'}, {})
        self.assertEqual(peer.sent['error'], 'Invalid Forge request.')
        self.assertIn('TypeError', stderr.getvalue())
        self.assertNotIn('secret-value', stderr.getvalue())

    async def test_retry_nudge_and_ownership(self):
        class Peer:
            def __init__(self):
                self.clients, self.tasks, self.sent = {}, {}, []

            async def send(self, data):
                self.sent.append(data)
                if data['type'] == 'infer':
                    message = ({'content': 'bare'} if data['attempt'] == 1 else
                               {'tool_calls': [{'function': {'name': 'lookup' if self.name == 'lookup' else 'respond', 'arguments': '{}'}}]})
                    self.clients['id'].pending.set_result({'choices': [{'message': message}]})

        for name, options, injected in [('lookup', {}, True), ('respond', {}, False),
                                        ('lookup', {'injectRespondTool': False}, False)]:
            with self.subTest(name=name, options=options):
                peer = Peer()
                peer.name = name
                body = {'messages': [{'role': 'user', 'content': 'hi'}], 'tools': [
                    {'type': 'function', 'function': {'name': name, 'parameters': {'type': 'object', 'properties': {}}}}]}
                await worker.execute_request(peer, 'id', body, options)
                first, second, result = peer.sent
                nudge = second['body']['messages'][-1]['content']
                if injected:
                    self.assertIn('call respond with your final message to end the turn', nudge)
                    self.assertIn('call the appropriate tool', nudge)
                    self.assertIn('Do not call ask', nudge)
                    description = next(t['function']['description'] for t in first['body']['tools'] if t['function']['name'] == 'respond')
                    self.assertIn('end the turn', description)
                else:
                    self.assertEqual(nudge, worker.retry_nudge(''))
                self.assertEqual(result['response']['choices'][0]['message']['tool_calls'][0]['function']['name'], name)


    async def test_multimodal_compaction_and_null_reasoning_survive_retries(self):
        class Peer:
            def __init__(self):
                self.clients, self.tasks, self.sent = {}, {}, []

            async def send(self, data):
                self.sent.append(data)
                if data['type'] == 'infer':
                    message = ({'content': 'bare'} if data['attempt'] == 1 else
                               {'tool_calls': [{'function': {'name': 'lookup', 'arguments': '{}'}}]})
                    self.clients['id'].pending.set_result({'choices': [{'message': message}]})

        frame_1 = {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,AAAA'}}
        frame_2 = {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,BBBB'}}
        tool_img = {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,CCCC'}}
        compaction_content = [{'type': 'text', 'text': 'compacted summary'}, frame_1, frame_2]
        image_only_content = [frame_1]
        tool_content = [{'type': 'text', 'text': 'ok'}, tool_img]
        body = {
            'model': 'muse-code/muse-ember-1.1',
            'messages': [
                {'role': 'developer', 'content': 'system instructions'},
                {'role': 'user', 'content': compaction_content},
                {
                    'role': 'assistant',
                    'content': None,
                    'reasoning_content': None,
                    'tool_calls': [{'id': 'call_1', 'type': 'function', 'function': {'name': 'lookup', 'arguments': '{}'}}],
                },
                {'role': 'tool', 'tool_call_id': 'call_1', 'content': tool_content},
                {'role': 'user', 'content': image_only_content},
            ],
            'tools': [{'type': 'function', 'function': {'name': 'lookup', 'parameters': {'type': 'object', 'properties': {}}}}],
        }
        peer = Peer()
        await worker.execute_request(peer, 'id', body, {})
        first, second, result = peer.sent
        self.assertEqual(first['body']['messages'][1]['content'], compaction_content)
        self.assertEqual(first['body']['messages'][3]['content'], tool_content)
        self.assertEqual(first['body']['messages'][4]['content'], image_only_content)
        self.assertEqual(second['body']['messages'][1]['content'], compaction_content)
        self.assertEqual(second['body']['messages'][3]['content'], tool_content)
        self.assertEqual(second['body']['messages'][4]['content'], image_only_content)
        for msg in second['body']['messages']:
            for key in msg:
                self.assertFalse(key.startswith('__zproxy_raw_content_'), f'leaked sentinel key: {key}')
        self.assertEqual(result['meta']['attempts'], 2)
        self.assertEqual(result['response']['choices'][0]['message']['tool_calls'][0]['function']['name'], 'lookup')



    async def test_unlimited_concurrent_tasks_and_duplicate_id_rejection(self):
        import asyncio
        import json as _json

        class FakeReader:
            def __init__(self, lines):
                self._lines = list(lines)

            async def readline(self):
                if not self._lines:
                    await asyncio.sleep(0.05)
                    return b""
                return self._lines.pop(0)

        class FakeWriter:
            def __init__(self):
                self.lines = []

            def write(self, data):
                self.lines.append(data)

            async def drain(self):
                pass

            def close(self):
                pass

            async def wait_closed(self):
                pass

        gate = asyncio.Event()
        entered = 0
        all_entered = asyncio.Event()
        count = 40

        async def fake_execute(peer, identifier, request, options):
            nonlocal entered
            entered += 1
            if entered == count:
                all_entered.set()
            await gate.wait()
            await peer.send({"type": "result", "id": identifier, "response": {"ok": True}, "meta": {}})

        lines = [
            (_json.dumps({"type": "run", "id": str(i), "request": {}, "options": {}}) + "\n").encode()
            for i in range(count)
        ]
        # Also send a duplicate id while task "0" is still in flight
        lines.append((_json.dumps({"type": "run", "id": "0", "request": {}, "options": {}}) + "\n").encode())

        reader = FakeReader(lines)
        writer = FakeWriter()
        peer = worker.Peer(reader, writer)
        orig_execute = worker.execute
        worker.execute = fake_execute
        try:
            run_task = asyncio.create_task(peer.run())
            await asyncio.wait_for(all_entered.wait(), timeout=2.0)
            self.assertEqual(len(peer.tasks), count)
            gate.set()
            await asyncio.wait_for(run_task, timeout=2.0)
        finally:
            worker.execute = orig_execute

        sent = [_json.loads(line.decode()) for line in writer.lines]
        errors = [m for m in sent if m.get("type") == "error"]
        results = [m for m in sent if m.get("type") == "result"]
        self.assertEqual(len(results), count)
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0]["id"], "0")
        self.assertEqual(errors[0]["error"], "duplicate id")

    def test_parse_tcp_endpoint_enforces_strict_loopback(self):
        self.assertIsNone(worker.parse_tcp_endpoint("/tmp/forge.sock"))
        self.assertEqual(worker.parse_tcp_endpoint("tcp://127.0.0.1:0"), ("127.0.0.1", 0))
        self.assertEqual(worker.parse_tcp_endpoint("tcp://127.0.0.1:54321"), ("127.0.0.1", 54321))
        for invalid in ("tcp://0.0.0.0:1234", "tcp://localhost:1234", "tcp://127.0.0.1:70000", "tcp://127.0.0.1:abc"):
            with self.assertRaises(RuntimeError):
                worker.parse_tcp_endpoint(invalid)

    async def test_peer_loopback_token_auth_blocks_unauthenticated_and_allows_valid(self):
        import asyncio, json as _json
        valid_token = "a" * 64
        executed = []

        class FakeReader:
            def __init__(self, lines):
                self._lines = list(lines)

            async def readline(self):
                if not self._lines:
                    await asyncio.sleep(0.05)
                    return b""
                return self._lines.pop(0)

        class FakeWriter:
            def __init__(self):
                self.lines = []
                self.closed = False

            def write(self, data):
                self.lines.append(data)

            async def drain(self):
                pass

            def close(self):
                self.closed = True

            async def wait_closed(self):
                pass

        async def fake_execute(peer, identifier, request, options):
            executed.append(identifier)
            await peer.send({"type": "result", "id": identifier, "response": {"ok": True}, "meta": {}})

        orig_execute = worker.execute
        worker.execute = fake_execute
        try:
            # Missing auth frame -> immediately closed, zero executions
            w1 = FakeWriter()
            p1 = worker.Peer(FakeReader([(_json.dumps({"type": "run", "id": "1", "request": {}, "options": {}}) + "\n").encode()]), w1, expected_token=valid_token)
            await p1.run()
            self.assertEqual(executed, [])
            self.assertTrue(w1.closed)

            # Wrong auth token -> immediately closed, zero executions
            w2 = FakeWriter()
            p2 = worker.Peer(FakeReader([
                (_json.dumps({"type": "auth", "token": "b" * 64}) + "\n").encode(),
                (_json.dumps({"type": "run", "id": "2", "request": {}, "options": {}}) + "\n").encode(),
            ]), w2, expected_token=valid_token)
            await p2.run()
            self.assertEqual(executed, [])
            self.assertTrue(w2.closed)

            # Valid auth token -> claims single-owner slot, executes normally, and signals owner disconnect on EOF
            owner_claimed = False
            disconnected = []

            def claim():
                nonlocal owner_claimed
                if owner_claimed:
                    return False
                owner_claimed = True
                return True

            w3 = FakeWriter()
            p3 = worker.Peer(FakeReader([
                (_json.dumps({"type": "auth", "token": valid_token}) + "\n").encode(),
                (_json.dumps({"type": "run", "id": "3", "request": {}, "options": {}}) + "\n").encode(),
            ]), w3, expected_token=valid_token, claim_owner=claim, on_owner_disconnect=lambda: disconnected.append(True))
            await p3.run()
            self.assertEqual(executed, ["3"])
            self.assertEqual(len(w3.lines), 1)
            self.assertEqual(disconnected, [True])

            # Second connection replaying the valid token after single owner claimed is rejected
            w4 = FakeWriter()
            p4 = worker.Peer(FakeReader([
                (_json.dumps({"type": "auth", "token": valid_token}) + "\n").encode(),
                (_json.dumps({"type": "run", "id": "4", "request": {}, "options": {}}) + "\n").encode(),
            ]), w4, expected_token=valid_token, claim_owner=claim)
            await p4.run()
            self.assertEqual(executed, ["3"])
        finally:
            worker.execute = orig_execute


if __name__ == "__main__":
    unittest.main()
