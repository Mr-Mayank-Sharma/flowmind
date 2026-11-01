import asyncio
import json

import httpx
import pytest
from pydantic import ValidationError

from src.inference_bridge import (
    BODY_LIMIT, InferenceBridge, InferenceFailure, TrustedInferenceContext,
    has_service_authorization,
)

SERVICE = "fixture-internal-service"
SECRET = "fixture-provider-secret-never-received"
MESSAGES = [{"role": "user", "content": "Hello"}]
RESULT = {"message": {"role": "assistant", "content": "héllo"}, "model": "custom", "provider": "openai", "finish_reason": "stop", "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}
CHUNK = {"delta": {"content": "héllo"}, "model": "custom", "provider": "openai"}


def event(kind, data):
    return f"event: {kind}\r\ndata: {json.dumps(data, ensure_ascii=False)}\r\n\r\n".encode()


class FragmentedBody(httpx.AsyncByteStream):
    def __init__(self, body: bytes, block=False):
        self.body, self.closed, self.block = body, False, block

    async def __aiter__(self):
        size = 3 if len(self.body) < 8192 else 65536
        for index in range(0, len(self.body), size):
            yield self.body[index:index + size]
        if self.block:
            await asyncio.Event().wait()

    async def aclose(self):
        self.closed = True


def bridge_fixture(monkeypatch, handler, owner="alice"):
    monkeypatch.setenv("AGENT_API_KEY", SERVICE)
    clients = []

    def factory():
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        clients.append(client)
        return client

    return InferenceBridge(TrustedInferenceContext(user_id=owner, provider="openai", model="custom"), factory), clients


async def collect(bridge):
    return [chunk async for chunk in bridge.stream(MESSAGES)]


@pytest.mark.parametrize("mode", ["complete", "stream"])
def test_request_local_content_only_and_closed_clients(monkeypatch, mode):
    observed = []
    bodies = []

    async def handler(request):
        observed.append(json.loads(request.content))
        assert request.headers["x-internal-token"] == SERVICE
        assert str(request.url) == f"http://127.0.0.1:53001/api/internal/llm/{mode}"
        assert SECRET not in str(request.url) + request.content.decode()
        if mode == "complete":
            return httpx.Response(200, json=RESULT)
        body = FragmentedBody(event("chunk", CHUNK) + event("done", RESULT), block=True)
        bodies.append(body)
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=body)

    a, clients_a = bridge_fixture(monkeypatch, handler)
    b, clients_b = bridge_fixture(monkeypatch, handler, "bob")

    async def dispatch():
        if mode == "complete":
            return await asyncio.gather(a.complete(MESSAGES), b.complete(MESSAGES))
        return await asyncio.gather(collect(a), collect(b))

    results = asyncio.run(dispatch())
    assert sorted(value["userId"] for value in observed) == ["alice", "bob"]
    assert all(value["provider"] == "openai" and value["model"] == "custom" for value in observed)
    assert all(client.is_closed for client in clients_a + clients_b)
    assert all(body.closed for body in bodies)
    if mode == "stream":
        assert all([chunk.type for chunk in chunks] == ["token", "done"] for chunks in results)
        assert all(chunks[0].content == "héllo" for chunks in results)
    else:
        assert all(result.message.content == "héllo" for result in results)


def test_frozen_owner_and_target(monkeypatch):
    context = TrustedInferenceContext(user_id="alice", provider="openai", model="custom")
    with pytest.raises(ValidationError):
        context.user_id = "bob"
    with pytest.raises(ValidationError):
        TrustedInferenceContext(user_id="\u0085alice")
    with pytest.raises(ValidationError):
        TrustedInferenceContext(user_id="alice", apiKey=SECRET)


def test_service_alias_resolution_skips_invalid_higher_priority_alias(monkeypatch):
    monkeypatch.setenv("AGENT_API_KEY", "bad\nkey")
    monkeypatch.setenv("INTERNAL_API_KEY", SERVICE)
    monkeypatch.delenv("INTERNAL_API_TOKEN", raising=False)
    from src.inference_bridge import get_service_token

    assert get_service_token() == SERVICE


@pytest.mark.parametrize("alias", ["AGENT_API_KEY", "INTERNAL_API_KEY", "INTERNAL_API_TOKEN"])
def test_service_aliases_and_strict_headers(monkeypatch, alias):
    for name in ("AGENT_API_KEY", "INTERNAL_API_KEY", "INTERNAL_API_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv(alias, SERVICE)
    bearer = (b"authorization", f"Bearer {SERVICE}".encode())
    internal = (b"x-internal-token", SERVICE.encode())
    assert has_service_authorization([bearer])
    assert has_service_authorization([internal])
    assert not has_service_authorization([])
    assert not has_service_authorization([bearer, internal])
    assert not has_service_authorization([internal, internal])
    assert not has_service_authorization([internal, (b"origin", b"https://browser.invalid")])
    assert not has_service_authorization([(b"authorization", b"Bearer browser-jwt")])


@pytest.mark.parametrize("mode", ["complete", "stream"])
def test_missing_service_token_cannot_dispatch(monkeypatch, mode):
    calls = []

    async def handler(request):
        calls.append(request)
        return httpx.Response(200, json=RESULT)

    bridge, clients = bridge_fixture(monkeypatch, handler)
    for name in ("AGENT_API_KEY", "INTERNAL_API_KEY", "INTERNAL_API_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    with pytest.raises(InferenceFailure) as failure:
        asyncio.run(bridge.complete(MESSAGES) if mode == "complete" else collect(bridge))
    assert failure.value.code == "UNAUTHORIZED"
    assert not calls and not clients


@pytest.mark.parametrize("mode", ["complete", "stream"])
@pytest.mark.parametrize("code", ["MISSING_CREDENTIAL", "UNREADABLE_CREDENTIAL", "UPSTREAM_ERROR", "unknown-secret-code"])
def test_error_echo_is_discarded_and_resources_close(monkeypatch, mode, code):
    failure = {"code": code, "message": f"echo {SECRET}", "status": 401, "apiKey": SECRET}
    body = FragmentedBody(event("chunk", CHUNK) + event("error", failure))

    async def handler(request):
        if mode == "complete":
            return httpx.Response(502, json={"error": failure})
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=body)

    bridge, clients = bridge_fixture(monkeypatch, handler)
    with pytest.raises(InferenceFailure) as raised:
        asyncio.run(bridge.complete(MESSAGES) if mode == "complete" else collect(bridge))
    assert raised.value.code == (code if code != "unknown-secret-code" else "UPSTREAM_ERROR")
    assert raised.value.status == 401
    assert SECRET not in str(raised.value) + repr(raised.value.stream_chunk())
    assert raised.value.__cause__ is None
    assert all(client.is_closed for client in clients)
    if mode == "stream":
        assert body.closed


@pytest.mark.parametrize("response", [
    event("chunk", CHUNK), b"event: chunk\ndata: {malformed-secret\n\n",
    event("done", {**RESULT, "apiKey": SECRET}),
    event("done", {**RESULT, "message": {"role": "assistant", "content": " "}}),
    event("done", {**RESULT, "provider": "anthropic"}),
    b"data: " + b"x" * (BODY_LIMIT + 1),
])
def test_invalid_stream_never_completes(monkeypatch, response):
    body = FragmentedBody(response)

    async def handler(request):
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=body)

    bridge, clients = bridge_fixture(monkeypatch, handler)
    with pytest.raises(InferenceFailure) as raised:
        asyncio.run(collect(bridge))
    assert SECRET not in str(raised.value)
    assert body.closed and all(client.is_closed for client in clients)


def test_each_generation_makes_a_new_bridge_request(monkeypatch):
    requests = []
    state = "first"

    async def handler(request):
        requests.append(json.loads(request.content))
        if state == "removed":
            return httpx.Response(400, json={"error": {"code": "MISSING_CREDENTIAL", "message": SECRET}})
        return httpx.Response(200, json={**RESULT, "message": {"role": "assistant", "content": state}})

    bridge, clients = bridge_fixture(monkeypatch, handler)
    assert asyncio.run(bridge.complete(MESSAGES)).message.content == "first"
    state = "rotated"
    assert asyncio.run(bridge.complete(MESSAGES)).message.content == "rotated"
    state = "removed"
    with pytest.raises(InferenceFailure) as raised:
        asyncio.run(bridge.complete(MESSAGES))
    assert raised.value.code == "MISSING_CREDENTIAL"
    assert len(requests) == len(clients) == 3 and all(client.is_closed for client in clients)


def test_cancellation_closes_open_stream(monkeypatch):
    body = FragmentedBody(event("chunk", CHUNK), block=True)

    async def handler(request):
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=body)

    bridge, clients = bridge_fixture(monkeypatch, handler)

    async def cancel():
        stream = bridge.stream(MESSAGES)
        assert (await anext(stream)).type == "token"
        task = asyncio.create_task(anext(stream))
        await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        await stream.aclose()

    asyncio.run(cancel())
    assert body.closed and all(client.is_closed for client in clients)


@pytest.mark.parametrize("options", [{"apiKey": SECRET}, {"model": "different"}, {"provider": "google"}, {"maxTokens": 0}, {"temperature": float("nan")}])
def test_invalid_or_overriding_options_fail_before_client(monkeypatch, options):
    async def handler(request):
        raise AssertionError("Unexpected HTTP")

    bridge, clients = bridge_fixture(monkeypatch, handler)
    with pytest.raises(InferenceFailure) as raised:
        asyncio.run(bridge.complete(MESSAGES, **options))
    assert raised.value.code == "INVALID_REQUEST"
    assert SECRET not in str(raised.value) and not clients
