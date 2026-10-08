import asyncio
import json
import os
import sys
from urllib.parse import urlsplit

import httpx

from src.inference_bridge import InferenceBridge, TrustedInferenceContext, safe_inference_failure
from src.orchestrator import AgentOrchestrator


class OwnedApiTransport(httpx.AsyncHTTPTransport):
    async def handle_async_request(self, request):
        expected = urlsplit(os.environ["FLOWMIND_API_URL"])
        actual = urlsplit(str(request.url))
        if (actual.scheme, actual.hostname, actual.port) != (expected.scheme, expected.hostname, expected.port):
            raise AssertionError("Unexpected network outside the owned API")
        if actual.path not in ("/api/internal/llm/complete", "/api/internal/llm/stream"):
            raise AssertionError("Unexpected request outside inference")
        return await super().handle_async_request(request)


original_client = httpx.AsyncClient


def owned_client(*args, **kwargs):
    kwargs["transport"] = OwnedApiTransport()
    kwargs["trust_env"] = False
    return original_client(*args, **kwargs)


httpx.AsyncClient = owned_client


def emit(value):
    print(json.dumps(value), flush=True)


async def dispatch(command):
    context = TrustedInferenceContext(user_id=command["userId"], provider="openai", model="custom-model")
    bridge = InferenceBridge(context)
    if command["mode"] == "complete":
        return (await bridge.complete([{"role": "user", "content": "Hello"}])).model_dump()
    if command["mode"] == "stream":
        return [chunk.model_dump() async for chunk in bridge.stream([{"role": "user", "content": "Hello"}])]
    if command["mode"] != "agent":
        raise AssertionError("Unexpected probe command")

    async def fixture_tool(name, _arguments):
        if name != "read":
            raise AssertionError("Unexpected host tool")
        emit({"event": "tool"})
        acknowledgement = await asyncio.to_thread(sys.stdin.readline)
        if json.loads(acknowledgement) != {"continue": True}:
            raise AssertionError("Unexpected probe acknowledgement")
        return "Fixture tool completed"

    orchestrator = AgentOrchestrator(context.user_id, context)
    orchestrator._execute_via_api = fixture_tool
    return await orchestrator.send_message("Hello")


emit({"event": "ready"})
for line in sys.stdin:
    try:
        emit({"event": "result", "data": asyncio.run(dispatch(json.loads(line)))})
    except Exception as error:
        safe = safe_inference_failure(error)
        emit({"event": "error", "code": safe.code, "message": str(safe)})
