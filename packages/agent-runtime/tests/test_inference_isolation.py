import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from src.inference_bridge import InferenceFailure, TrustedInferenceContext
from src.llm_router import LLMRouter
from src.main import app
from src.models import StreamChunk
from src.orchestrator import AgentOrchestrator
from src.providers import AnthropicProvider, GeminiProvider, HuggingFaceProvider, ModelInfo, OllamaProvider, OpenAIProvider, registry

SERVICE = "fixture-internal-service"
SECRET = "fixture-private-provider-key"
CHAT = {"session_id": "session-a", "user_id": "alice", "message": "hello", "provider": "openai", "model": "custom"}


def result(text="Answer"):
    return {"message": {"role": "assistant", "content": text}, "finish_reason": "stop", "model": "custom", "provider": "openai", "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}


def sse(kind, value):
    return f"event: {kind}\ndata: {json.dumps(value)}\n\n".encode()


async def chunks(values):
    for value in values:
        yield value


def fixture_transport(monkeypatch, handler):
    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: client(transport=httpx.MockTransport(handler)))


@pytest.mark.parametrize("path", ["/chat/send", "/chat/stream"])
@pytest.mark.parametrize("authentication", ["missing", "wrong", "browser", "unset"])
def test_chat_auth_precedes_json_and_context_creation(monkeypatch, path, authentication):
    monkeypatch.setenv("AGENT_API_KEY", SERVICE)
    for alias in ("INTERNAL_API_KEY", "INTERNAL_API_TOKEN"):
        monkeypatch.delenv(alias, raising=False)
    if authentication == "unset":
        monkeypatch.delenv("AGENT_API_KEY")
    created = []
    monkeypatch.setattr("src.main.AgentOrchestrator", lambda **kwargs: created.append(kwargs))
    headers = {"content-type": "application/json"}
    if authentication in ("wrong", "browser"):
        headers["authorization"] = "Bearer browser-jwt" if authentication == "browser" else "Bearer wrong"
    response = TestClient(app).post(path, content=f"{{ malformed {SECRET}", headers=headers)
    assert response.status_code == 401 and not created
    assert SECRET not in response.text
    assert TestClient(app).get("/health").status_code == 200


@pytest.mark.parametrize("headers", [
    [("authorization", f"Bearer {SERVICE}"), ("x-internal-token", SERVICE)],
    [("x-internal-token", SERVICE), ("x-internal-token", SERVICE)],
    [("x-internal-token", SERVICE), ("origin", "https://browser.invalid")],
])
def test_chat_rejects_ambiguous_or_browser_authorization(monkeypatch, headers):
    monkeypatch.setenv("AGENT_API_KEY", SERVICE)
    assert TestClient(app).post("/chat/send", json=CHAT, headers=headers).status_code == 401


@pytest.mark.parametrize("invalid", [
    {"apiKey": SECRET}, {"baseUrl": "https://cloud.invalid"}, {"user_id": "alice\u0085"},
    {"model": "custom\n"}, {"provider": "openai/other"}, {"message": "x" * 10001},
    {"tools": [SECRET] * 33}, {"model": 42},
])
def test_chat_validation_does_not_echo_input(monkeypatch, invalid):
    monkeypatch.setenv("AGENT_API_KEY", SERVICE)
    response = TestClient(app).post("/chat/send", json={**CHAT, **invalid}, headers={"x-internal-token": SERVICE})
    assert response.status_code == 422
    assert SECRET not in response.text and "custom" not in response.text


@pytest.mark.parametrize("alias", ["AGENT_API_KEY", "INTERNAL_API_KEY", "INTERNAL_API_TOKEN"])
@pytest.mark.parametrize("path", ["/chat/send", "/chat/stream"])
def test_authenticated_chat_binds_owner_target_and_no_cloud_key(monkeypatch, alias, path, caplog):
    for name in ("AGENT_API_KEY", "INTERNAL_API_KEY", "INTERNAL_API_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv(alias, SERVICE)
    monkeypatch.setenv("OPENAI_API_KEY", SECRET)
    calls = []

    async def handler(request):
        payload = json.loads(request.content)
        calls.append(payload)
        assert request.headers["x-internal-token"] == SERVICE
        assert payload["userId"] == "alice" and payload["provider"] == "openai" and payload["model"] == "custom"
        assert SECRET not in request.content.decode() + str(request.url)
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=sse("chunk", {"delta": {"content": "Answer"}, "model": "custom", "provider": "openai"}) + sse("done", result()))

    fixture_transport(monkeypatch, handler)
    response = TestClient(app).post(path, json=CHAT, headers={"authorization": f"Bearer {SERVICE}"})
    assert response.status_code == 200 and "Answer" in response.text
    assert SECRET not in response.text + caplog.text and SERVICE not in response.text + caplog.text
    assert len(calls) == 1
    if path.endswith("stream"):
        assert response.text.count("event: done") == 1 and "event: error" not in response.text


@pytest.mark.parametrize("code", ["MISSING_CREDENTIAL", "UNREADABLE_CREDENTIAL", "UPSTREAM_ERROR"])
@pytest.mark.parametrize("path", ["/chat/send", "/chat/stream"])
def test_chat_error_is_terminal_safe_and_never_runs_tools(monkeypatch, path, code, caplog):
    monkeypatch.setenv("AGENT_API_KEY", SERVICE)
    executed = AsyncMock()
    monkeypatch.setattr(AgentOrchestrator, "_execute_via_api", executed)

    async def handler(request):
        partial = '<tool name="write">\nfilePath: /fixture/must-not-exist\ncontent: wrong\n</tool>'
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=sse("chunk", {"delta": {"content": partial}, "model": "custom", "provider": "openai"}) + sse("error", {"code": code, "message": SECRET, "status": 401}))

    fixture_transport(monkeypatch, handler)
    response = TestClient(app).post(path, json={**CHAT, "message": "create a portfolio"}, headers={"x-internal-token": SERVICE})
    assert response.status_code == (200 if path.endswith("stream") else 502)
    assert code in response.text and SECRET not in response.text + caplog.text
    assert "event: done" not in response.text and not executed.called
    if path.endswith("stream"):
        assert response.text.count("event: error") == 1


@pytest.mark.parametrize("provider", [OpenAIProvider(), AnthropicProvider(), GeminiProvider()])
def test_cloud_metadata_and_global_chat_cannot_use_environment_keys(monkeypatch, provider):
    for name in ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_API_KEY"):
        monkeypatch.setenv(name, SECRET)
    models = asyncio.run(provider.discover())
    assert models and all(not model.available and not model.local for model in models)
    assert SECRET not in repr(models)

    async def attempt():
        return [chunk async for chunk in provider.chat("custom", [{"role": "user", "content": "hello"}])]

    with pytest.raises(InferenceFailure) as failure:
        asyncio.run(attempt())
    assert failure.value.code == "PROVIDER_UNAVAILABLE"


def test_unmapped_webhook_owner_cannot_become_cloud_capable(monkeypatch, caplog):
    monkeypatch.setenv("AGENT_API_KEY", SERVICE)
    monkeypatch.setenv("OPENAI_API_KEY", SECRET)
    monkeypatch.setenv("ALLOW_OPERATOR_INFERENCE_FALLBACK", "true")
    monkeypatch.setattr(registry, "discover_all", AsyncMock(return_value=[ModelInfo(id="gpt-4o", name="GPT", provider="openai", local=False, available=True)]))
    requests = []

    async def handler(request):
        requests.append(request)
        raise AssertionError("Webhook must not call the cloud bridge")

    fixture_transport(monkeypatch, handler)
    response = TestClient(app).post("/webhook/ingest", headers={"x-internal-token": SERVICE}, json={"channel": "generic", "payload": {"text": "hello", "userId": "alice", "provider": "openai", "model": "gpt-4o"}})
    assert response.status_code == 500 and not requests
    assert SECRET not in response.text + caplog.text


def test_strict_local_selection_and_no_cross_owner_availability_cache(monkeypatch):
    a, b = LLMRouter(), LLMRouter()
    monkeypatch.setattr(registry, "discover_all", AsyncMock(side_effect=[
        [ModelInfo(id="llama3.2:latest", name="llama", provider="ollama", available=True)], [],
    ]))
    asyncio.run(a.discover_models())
    asyncio.run(b.discover_models())
    assert a.select_provider({}) == ("ollama", "llama3.2:latest")
    assert a.select_provider({"model": "llama3.2"}) == ("ollama", "llama3.2:latest")
    for config in ({"model": "unknown"}, {"provider": "openai", "model": "llama3.2"}):
        with pytest.raises(InferenceFailure):
            a.select_provider(config)
    with pytest.raises(InferenceFailure) as failure:
        b.select_provider({})
    assert failure.value.code == "MODEL_UNAVAILABLE"
    assert not hasattr(LLMRouter, "_shared_models")


@pytest.mark.parametrize("frames", [
    [StreamChunk.error(SECRET)], [StreamChunk.done()], [StreamChunk.token("partial")],
])
def test_agent_loop_and_plan_failure_cannot_execute_fallback(monkeypatch, frames):
    orchestrator = AgentOrchestrator("alice", TrustedInferenceContext(user_id="alice", provider="openai", model="custom"))
    monkeypatch.setattr(orchestrator, "_stream_chat", lambda *args, **kwargs: chunks(frames))
    monkeypatch.setattr(orchestrator, "_call_llm", lambda *args, **kwargs: chunks(frames))
    execute = AsyncMock()
    monkeypatch.setattr(orchestrator, "_execute_via_api", execute)
    for operation in (orchestrator.send_message("create a portfolio"), orchestrator._plan_and_execute_fallback("create a portfolio")):
        with pytest.raises(InferenceFailure) as failure:
            asyncio.run(operation)
        assert SECRET not in str(failure.value)
    assert not execute.called
    assert all(memory.role != "assistant" for memory in orchestrator._history)


@pytest.mark.parametrize("data", [
    '{"message":{"content":"partial"},"done":false}\n',
    f'{{"error":"{SECRET}"}}\n', 'malformed\n',
    '{"message":{"content":" "},"done":true}\n',
])
def test_local_ollama_generation_failure_is_terminal_and_safe(monkeypatch, data):
    async def handler(request):
        assert "authorization" not in request.headers
        return httpx.Response(200, content=data)

    fixture_transport(monkeypatch, handler)

    async def attempt():
        return [chunk async for chunk in OllamaProvider().chat("llama3.2:latest", [{"role": "user", "content": "hello"}])]

    with pytest.raises(InferenceFailure) as failure:
        asyncio.run(attempt())
    assert SECRET not in str(failure.value) and failure.value.__cause__ is None


def test_local_huggingface_never_downloads_or_uses_remote_credentials(monkeypatch):
    provider = HuggingFaceProvider()
    monkeypatch.setattr(provider, "_cached_models", lambda: {})
    assert asyncio.run(provider.discover()) == []

    async def absent():
        return [chunk async for chunk in provider.chat("gpt2", [{"role": "user", "content": "hello"}])]

    with pytest.raises(InferenceFailure) as failure:
        asyncio.run(absent())
    assert failure.value.code == "MODEL_UNAVAILABLE"
    observed = []

    def load(path, **kwargs):
        observed.append((path, kwargs))
        return object()

    fake = SimpleNamespace(AutoTokenizer=SimpleNamespace(from_pretrained=load), AutoModelForCausalLM=SimpleNamespace(from_pretrained=load), pipeline=lambda *args, **kwargs: lambda *args, **kwargs: [{"generated_text": "Local answer"}])
    monkeypatch.setitem(__import__("sys").modules, "transformers", fake)
    assert provider._generate_cached("/fixture/cached-snapshot", "hello") == "Local answer"
    assert observed == [("/fixture/cached-snapshot", {"local_files_only": True, "token": False})] * 2


def test_local_cache_metadata_requires_configuration_and_weights(monkeypatch, tmp_path):
    cache = tmp_path / "models--fixture--local" / "snapshots" / "revision"
    cache.mkdir(parents=True)
    monkeypatch.setattr("src.providers.os.path.expanduser", lambda _: str(tmp_path))
    provider = HuggingFaceProvider()
    assert asyncio.run(provider.discover()) == []
    (cache / "config.json").write_text("{}")
    assert asyncio.run(provider.discover()) == []
    (cache / "model.safetensors").write_bytes(b"offline fixture")
    models = asyncio.run(provider.discover())
    assert len(models) == 1 and models[0].id == "fixture/local" and models[0].local
    assert provider._cached_models() == {"fixture/local": str(cache)}


def test_unmapped_webhook_preserves_keyless_installed_ollama(monkeypatch):
    monkeypatch.setenv("AGENT_API_KEY", SERVICE)
    monkeypatch.setenv("OPENAI_API_KEY", SECRET)
    calls = []

    async def handler(request):
        calls.append(str(request.url))
        assert "authorization" not in request.headers and "x-internal-token" not in request.headers
        if request.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": "llama3.2:latest"}]})
        if request.url.path == "/api/show":
            return httpx.Response(200, json={"capabilities": ["completion"]})
        assert request.url.path == "/api/chat"
        assert json.loads(request.content)["model"] == "llama3.2:latest"
        return httpx.Response(200, content='{"message":{"content":"Local answer"},"done":true}\n')

    fixture_transport(monkeypatch, handler)
    response = TestClient(app).post("/webhook/ingest", headers={"x-internal-token": SERVICE}, json={"channel": "generic", "payload": {"text": "hello", "userId": "alice"}})
    assert response.status_code == 200 and response.json()["reply"] == "Local answer"
    assert not any("internal/llm" in url for url in calls)


def test_bridge_is_reinvoked_after_each_agent_tool_step(monkeypatch):
    versions = ["initial", "rotated"]
    observed = []

    async def handler(request):
        payload = json.loads(request.content)
        observed.append((payload["userId"], payload["provider"], payload["model"], versions[len(observed)]))
        text = '<tool name="read">\nfilePath: /fixture/local\n</tool>' if len(observed) == 1 else "Answer"
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=sse("done", result(text)))

    fixture_transport(monkeypatch, handler)
    monkeypatch.setattr(AgentOrchestrator, "_execute_via_api", AsyncMock(return_value="Changed fixture state"))
    orchestrator = AgentOrchestrator("alice", TrustedInferenceContext(user_id="alice", provider="openai", model="custom"))
    assert asyncio.run(orchestrator.send_message("hello")) == "Answer\n\n--- Tool Results ---\n- read: Changed fixture state"
    assert observed == [("alice", "openai", "custom", "initial"), ("alice", "openai", "custom", "rotated")]


@pytest.mark.parametrize("operation", ["agent", "plan"])
def test_error_frame_closes_parent_generator_before_returning(monkeypatch, operation):
    closed = []

    async def failing_stream(*args, **kwargs):
        try:
            yield StreamChunk.error(SECRET)
        finally:
            closed.append(True)

    orchestrator = AgentOrchestrator("alice", TrustedInferenceContext(user_id="alice", provider="openai", model="custom"))
    monkeypatch.setattr(orchestrator, "_stream_chat", failing_stream)
    monkeypatch.setattr(orchestrator, "_call_llm", failing_stream)

    async def fail():
        with pytest.raises(InferenceFailure):
            if operation == "agent":
                await orchestrator.send_message("hello")
            else:
                await orchestrator._plan_and_execute_fallback("hello")
        assert closed == [True]

    asyncio.run(fail())
