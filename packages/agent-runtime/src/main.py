from __future__ import annotations

import copy
import logging
import os
import time
import uuid
from contextlib import aclosing
from typing import Any, AsyncGenerator

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, PlainTextResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sse_starlette.sse import EventSourceResponse

from src.models import StreamChunk
from src.inference_bridge import InferenceFailure, TrustedInferenceContext, get_service_token, has_service_authorization, safe_inference_failure
from src.orchestrator import AgentOrchestrator
from src.providers import registry, OllamaProvider
from src.webhooks import extract_channel_id, extract_text, extract_user_id, verify_meta_handshake

logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "info").upper(),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
logger = logging.getLogger("flowmind.webhook")

app = FastAPI(title="FlowMind Agent Runtime")

app.add_middleware(
    CORSMiddleware,
    allow_origins=os.environ.get("CORS_ORIGINS", "*").split(","),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def auth_middleware(request: Request, call_next):
    # Health is the only unauthenticated runtime endpoint. Every operational,
    # model, knowledge, chat, and webhook request requires the configured token;
    # a missing token therefore fails closed instead of becoming an auth bypass.
    if request.url.path == "/health":
        return await call_next(request)
    if not has_service_authorization(request.scope["headers"]):
        return JSONResponse(status_code=401, content={"detail": {"code": "UNAUTHORIZED", "message": "Service authentication is required."}})
    return await call_next(request)


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, error: RequestValidationError):
    if request.url.path in ("/chat/send", "/chat/stream"):
        return JSONResponse(status_code=422, content={"detail": {"code": "INVALID_REQUEST", "message": "The inference request is invalid."}})
    return await request_validation_exception_handler(request, error)


class ChatRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    session_id: str = Field(min_length=1, max_length=128)
    message: str = Field(max_length=10000)
    user_id: str = Field(min_length=1, max_length=128)
    provider: str | None = Field(default=None, min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9-]*$")
    model: str | None = Field(default=None, min_length=1, max_length=256)
    tools: list[str] | None = Field(default=None, max_length=32)

    @field_validator("session_id", "user_id", "provider", "model")
    @classmethod
    def identifiers(cls, value: str | None) -> str | None:
        return TrustedInferenceContext.identifiers(value)

    @field_validator("tools")
    @classmethod
    def tool_names(cls, value: list[str] | None) -> list[str] | None:
        if value is not None and any(not name or len(name) > 128 or TrustedInferenceContext.identifiers(name) is None for name in value):
            raise ValueError("Invalid tool name")
        return value


class ChatResponse(BaseModel):
    session_id: str
    reply: str


# ── System Health ───────────────────────────────────────────────────


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


# ── Model Discovery & Management ────────────────────────────────────


@app.get("/models")
async def list_models() -> list[dict]:
    models = await registry.discover_all()
    seen = set()
    result = []
    for m in models:
        key = f"{m.provider}:{m.id}"
        if key in seen:
            continue
        seen.add(key)
        result.append({
            "id": m.id,
            "provider": m.provider,
            "name": m.name,
            "description": m.description,
            "capabilities": m.capabilities,
            "contextLength": m.context_length,
            "pricing": m.pricing,
            "local": m.local,
            "available": m.available,
            "size": m.size,
        })
    return result


@app.get("/models/providers")
async def list_providers() -> list[dict]:
    providers = registry.list_providers()
    result = []
    for name in providers:
        p = registry.get(name)
        try:
            models = await p.discover() if hasattr(p, 'discover') else []
        except Exception:
            models = []
        result.append({
            "id": name,
            "name": name.capitalize(),
            "available": any(m.available for m in models),
            "modelCount": len(models),
        })
    return result


class PullRequest(BaseModel):
    name: str = Field(max_length=256)


@app.post("/models/pull")
async def pull_model(body: PullRequest):
    ollama = registry.get("ollama")
    if not isinstance(ollama, OllamaProvider):
        raise HTTPException(status_code=400, detail="Ollama not available")

    return EventSourceResponse(_pull_generator(ollama, body.name))


async def _pull_generator(ollama: OllamaProvider, name: str):
    async for status in ollama.pull_model(name):
        yield {"event": "status", "data": status}


@app.post("/models/pull/status")
async def pull_model_sync(body: PullRequest) -> dict:
    ollama = registry.get("ollama")
    if not isinstance(ollama, OllamaProvider):
        raise HTTPException(status_code=400, detail="Ollama not available")

    last_status = None
    async for status in ollama.pull_model(body.name):
        last_status = status
    return {"status": last_status or "completed"}


@app.get("/models/search")
async def search_models(q: str = "") -> list[dict]:
    ollama = registry.get("ollama")
    if isinstance(ollama, OllamaProvider):
        available = await ollama.list_available()
        if q:
            available = [m for m in available if q.lower() in m.get("name", "").lower()]
        return available[:50]
    return []


# ── Knowledge / Embeddings ──────────────────────────────────────────

import math
import json
import os

KNOWLEDGE_FILE = os.path.join(os.path.dirname(__file__), "..", "data", "knowledge_store.json")

_knowledge_store: dict[str, list[dict]] = {}  # user_id -> [{id, content, embedding, metadata}]

def _load_knowledge() -> None:
    global _knowledge_store
    if not os.path.exists(KNOWLEDGE_FILE):
        return
    try:
        with open(KNOWLEDGE_FILE) as file:
            loaded = json.load(file)
    except Exception as error:
        raise RuntimeError("Knowledge store could not be read") from error
    if not isinstance(loaded, dict) or any(not isinstance(value, list) for value in loaded.values()):
        raise RuntimeError("Knowledge store has an invalid shape")
    for documents in loaded.values():
        for document in documents:
            if (
                not isinstance(document, dict)
                or not isinstance(document.get("id"), str)
                or not isinstance(document.get("content"), str)
                or not isinstance(document.get("embedding"), list)
                or not isinstance(document.get("metadata", {}), dict)
            ):
                raise RuntimeError("Knowledge store has an invalid document")
    _knowledge_store = loaded

def _save_knowledge() -> None:
    os.makedirs(os.path.dirname(KNOWLEDGE_FILE), exist_ok=True)
    temporary_file = f"{KNOWLEDGE_FILE}.tmp"
    try:
        with open(temporary_file, "w") as file:
            json.dump(_knowledge_store, file)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary_file, KNOWLEDGE_FILE)
    except Exception:
        try:
            os.unlink(temporary_file)
        except FileNotFoundError:
            pass
        raise


def _restore_knowledge(snapshot: dict[str, list[dict]]) -> None:
    _knowledge_store.clear()
    _knowledge_store.update(snapshot)

_load_knowledge()

from src.context_engine import ContextEngine as VectorContextEngine

_vector_engine: "VectorContextEngine | None" = None


def _get_vector_engine() -> "VectorContextEngine | None":
    """Return the Qdrant-backed engine only when it is genuinely usable."""
    global _vector_engine
    qdrant_url = os.environ.get("QDRANT_URL", "").strip()
    if not qdrant_url:
        return None
    if _vector_engine is None:
        _vector_engine = VectorContextEngine(qdrant_url=qdrant_url)
    if _vector_engine.is_mock:
        return None
    return _vector_engine

def _cosine_sim(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(x * x for x in b))
    return dot / (na * nb) if na and nb else 0.0

async def _get_embedding(text: str) -> list[float]:
    try:
        base_url = os.environ.get("OLLAMA_BASE_URL", os.environ.get("OLLAMA_URL", "http://localhost:11434")).rstrip("/")
        async with httpx.AsyncClient(timeout=30) as client:
            r = await client.post(f"{base_url}/api/embeddings", json={
                "model": os.environ.get("EMBEDDING_MODEL", "all-minilm"),
                "prompt": text,
            })
            data = r.json()
            return data.get("embedding", [])
    except Exception:
        return []

class IndexRequest(BaseModel):
    user_id: str = Field(min_length=1, max_length=128)
    doc_id: str = Field(min_length=1, max_length=256)
    content: str = Field(max_length=50000)
    metadata: dict = {}

class SearchRequest(BaseModel):
    user_id: str = Field(min_length=1, max_length=128)
    query: str = Field(max_length=5000)
    top_k: int = Field(default=5, ge=1, le=50)

@app.post("/knowledge/index")
async def index_document(body: IndexRequest) -> dict:
    snapshot = copy.deepcopy(_knowledge_store)
    engine = _get_vector_engine()
    if engine is not None:
        await engine.ingest(body.user_id, [{
            "id": body.doc_id,
            "content": body.content,
            "source": "upload",
            "metadata": {"doc_id": body.doc_id, **body.metadata},
        }])
    embedding = await _get_embedding(body.content)
    store = _knowledge_store.setdefault(body.user_id, [])
    store[:] = [document for document in store if document.get("id") != body.doc_id]
    store.append({
        "id": body.doc_id,
        "content": body.content,
        "embedding": embedding,
        "metadata": body.metadata,
    })
    try:
        _save_knowledge()
    except Exception:
        _restore_knowledge(snapshot)
        if engine is not None:
            await engine.delete_by_document(body.user_id, body.doc_id)
        raise
    return {"indexed": True, "doc_id": body.doc_id, "chunks": 1, "embedding_length": len(embedding)}

@app.post("/knowledge/search")
async def search_knowledge(body: SearchRequest) -> list[dict]:
    engine = _get_vector_engine()
    if engine is not None:
        blocks = await engine.retrieve_context(body.user_id, body.query, body.top_k)
        return [
            {
                "id": b.metadata.get("doc_id", b.source),
                "content": b.content[:500],
                "score": round(b.relevance, 4),
                "metadata": b.metadata,
            }
            for b in blocks
        ]

    query_emb = await _get_embedding(body.query)
    if not query_emb:
        return []

    store = _knowledge_store.get(body.user_id, [])
    scored = []
    for doc in store:
        if doc["embedding"]:
            score = _cosine_sim(query_emb, doc["embedding"])
            scored.append((score, doc))
    scored.sort(key=lambda x: x[0], reverse=True)

    return [
        {
            "id": d["id"],
            "content": d["content"][:500],
            "score": round(s, 4),
            "metadata": d.get("metadata", {}),
        }
        for s, d in scored[:body.top_k]
    ]

@app.post("/knowledge/delete")
async def delete_knowledge(body: IndexRequest) -> dict:
    snapshot = copy.deepcopy(_knowledge_store)
    engine = _get_vector_engine()
    if engine is not None:
        await engine.delete_by_document(body.user_id, body.doc_id)
    store = _knowledge_store.get(body.user_id, [])
    store[:] = [document for document in store if document.get("id") != body.doc_id]
    if not store:
        _knowledge_store.pop(body.user_id, None)
    try:
        _save_knowledge()
    except Exception:
        _restore_knowledge(snapshot)
        if engine is not None:
            previous = next((document for document in snapshot.get(body.user_id, []) if document.get("id") == body.doc_id), None)
            if previous is not None:
                await engine.ingest(body.user_id, [{
                    "id": body.doc_id,
                    "content": previous.get("content", ""),
                    "source": "upload",
                    "metadata": previous.get("metadata", {}),
                }])
        raise
    return {"deleted": True, "doc_id": body.doc_id}

# ── LLM Generation (for pipeline node runners) ──────────────────────

class GenerateRequest(BaseModel):
    system_prompt: str = Field(default="", max_length=10000)
    prompt: str = Field(default="", max_length=10000)
    model: str = Field(default="tinyllama", max_length=256)
    temperature: float = Field(default=0.7, ge=0.0, le=2.0)
    max_tokens: int = Field(default=500, ge=1, le=16384)

@app.post("/llm/generate")
async def llm_generate(body: GenerateRequest) -> dict:
    try:
        messages = []
        if body.system_prompt:
            messages.append({"role": "system", "content": body.system_prompt})
        messages.append({"role": "user", "content": body.prompt})

        async with httpx.AsyncClient(timeout=60) as client:
            r = await client.post("http://localhost:11434/api/chat", json={
                "model": body.model,
                "messages": messages,
                "stream": False,
                "options": {
                    "temperature": body.temperature,
                    "num_predict": body.max_tokens,
                },
            })
            data = r.json()
            content = data.get("message", {}).get("content", "")
            return {
                "content": content,
                "model": body.model,
                "usage": {
                    "prompt_tokens": data.get("prompt_eval_count", 0),
                    "completion_tokens": data.get("eval_count", 0),
                },
            }
    except Exception as e:
        return {
            "content": f"Error calling LLM: {e}",
            "model": body.model,
            "error": str(e),
        }

# ── Chat ────────────────────────────────────────────────────────────


@app.post("/chat/stream")
async def chat_stream(body: ChatRequest) -> StreamingResponse:
    context = TrustedInferenceContext(user_id=body.user_id, provider=body.provider, model=body.model)
    orchestrator = AgentOrchestrator(user_id=body.user_id, inference_context=context)

    async def event_generator() -> AsyncGenerator[bytes, None]:
        async with aclosing(orchestrator.stream_response(body.message)) as stream:
            async for chunk in stream:
                yield f"event: {chunk.type}\ndata: {chunk.model_dump_json()}\n\n".encode()

    return StreamingResponse(event_generator(), media_type="text/event-stream", headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


@app.post("/chat/send", response_model=ChatResponse)
async def chat_send(body: ChatRequest) -> ChatResponse:
    context = TrustedInferenceContext(user_id=body.user_id, provider=body.provider, model=body.model)
    orchestrator = AgentOrchestrator(user_id=body.user_id, inference_context=context)
    try:
        reply = await orchestrator.send_message(body.message)
        if not reply.strip():
            raise InferenceFailure("EMPTY_RESPONSE")
    except Exception as error:
        safe = safe_inference_failure(error)
        detail = {"code": safe.code, "message": str(safe)}
        if safe.status is not None:
            detail["status"] = safe.status
        raise HTTPException(status_code=502, detail=detail) from None
    return ChatResponse(session_id=body.session_id, reply=reply)


# ── Webhooks ────────────────────────────────────────────────────────


class WebhookIngestRequest(BaseModel):
    channel: str = Field(default="generic", max_length=32)
    payload: dict[str, Any] = Field(default_factory=dict)


@app.post("/webhook/ingest")
async def webhook_ingest(body: WebhookIngestRequest, request: Request) -> dict:
    request_id = request.headers.get("X-Request-Id") or uuid.uuid4().hex[:12]
    started = time.perf_counter()
    channel = body.channel

    text = extract_text(channel, body.payload)
    if not text:
        logger.warning(
            "webhook_ingest request_id=%s channel=%s status=empty_text duration_ms=%.1f",
            request_id, channel, (time.perf_counter() - started) * 1000,
        )
        raise HTTPException(status_code=400, detail="No message text found in payload")

    user_id = extract_user_id(channel, body.payload) or "webhook"
    channel_id = extract_channel_id(channel, body.payload)
    session_id = f"webhook:{channel}:{user_id or channel_id or 'anon'}"[:128]

    try:
        orchestrator = AgentOrchestrator(user_id=user_id[:128])
        reply = await orchestrator.send_message(text)
    except Exception as e:
        safe = safe_inference_failure(e)
        logger.error(
            "webhook_ingest request_id=%s channel=%s status=error duration_ms=%.1f error=%s",
            request_id, channel, (time.perf_counter() - started) * 1000, str(safe),
        )
        raise HTTPException(status_code=500, detail="Agent processing failed") from None

    logger.info(
        "webhook_ingest request_id=%s channel=%s status=ok duration_ms=%.1f text_len=%d",
        request_id, channel, (time.perf_counter() - started) * 1000, len(text),
    )
    return {"received": True, "channel": channel, "session_id": session_id, "reply": reply}


@app.get("/webhook/verify")
async def webhook_verify(
    request: Request,
    hub_mode: str | None = None,
    hub_verify_token: str | None = None,
    hub_challenge: str | None = None,
) -> PlainTextResponse:
    request_id = request.headers.get("X-Request-Id") or uuid.uuid4().hex[:12]
    expected = os.environ.get("WHATSAPP_VERIFY_TOKEN", "")
    challenge = verify_meta_handshake(hub_mode, hub_verify_token, hub_challenge, expected)

    if challenge is None:
        logger.warning(
            "webhook_verify request_id=%s status=rejected mode=%s",
            request_id, hub_mode,
        )
        raise HTTPException(status_code=403, detail="Verification token mismatch")

    logger.info("webhook_verify request_id=%s status=ok mode=%s", request_id, hub_mode)
    return PlainTextResponse(challenge)
