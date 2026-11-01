from __future__ import annotations

import codecs
import hashlib
import hmac
import json
import os
import unicodedata
from collections.abc import AsyncIterator, Callable
from typing import Literal
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from src.models import StreamChunk

BODY_LIMIT = 512 * 1024
STREAM_LIMIT = 2 * 1024 * 1024
FAILURE_MESSAGES = {
    "UNAUTHORIZED": "Service authentication is required.",
    "OWNER_UNAVAILABLE": "The inference owner is unavailable.",
    "INVALID_OWNER": "The inference owner is invalid.",
    "UNKNOWN_PROVIDER": "The inference provider is unknown.",
    "INVALID_CREDENTIAL": "The provider credential is invalid.",
    "NOT_API_KEY_PROVIDER": "This provider does not accept an API key.",
    "MISSING_CREDENTIAL": "Add a personal API key for the selected provider.",
    "UNREADABLE_CREDENTIAL": "The saved provider key cannot be read. Replace or remove it.",
    "INVALID_OPERATOR_CREDENTIAL": "The operator provider credential is invalid.",
    "UNSUPPORTED_PROVIDER": "This provider requires unsupported account setup.",
    "CREDENTIAL_STORAGE_UNAVAILABLE": "Provider credential storage is unavailable.",
    "INVALID_REQUEST": "The inference request is invalid.",
    "PROVIDER_REQUIRED": "Select an explicit inference provider.",
    "PROVIDER_UNAVAILABLE": "The selected inference provider is unavailable or requires additional setup.",
    "MODEL_REQUIRED": "Select a model for the inference provider.",
    "MODEL_UNAVAILABLE": "The selected model is unavailable. Select an installed local model or an explicit supported provider.",
    "AMBIGUOUS_MODEL": "The model exists at multiple providers. Select an explicit provider.",
    "UPSTREAM_ERROR": "The inference provider could not complete the request.",
    "EMPTY_RESPONSE": "The inference provider returned an empty response.",
}


class InferenceFailure(Exception):
    def __init__(self, code: str = "UPSTREAM_ERROR", status: int | None = None):
        self.code = code if code in FAILURE_MESSAGES else "UPSTREAM_ERROR"
        self.status = status if type(status) is int and 100 <= status <= 599 else None
        super().__init__(FAILURE_MESSAGES[self.code])

    def stream_chunk(self) -> StreamChunk:
        metadata: dict[str, str | int] = {"code": self.code}
        if self.status is not None:
            metadata["status"] = self.status
        return StreamChunk(type="error", content=str(self), metadata=metadata)


def safe_inference_failure(error: BaseException) -> InferenceFailure:
    return error if isinstance(error, InferenceFailure) else InferenceFailure()


def require_inference_chunk(chunk: StreamChunk) -> None:
    if chunk.type == "error":
        code = chunk.metadata.get("code")
        raise InferenceFailure(code if isinstance(code, str) else "UPSTREAM_ERROR", chunk.metadata.get("status"))


def get_service_token() -> str:
    for name in ("AGENT_API_KEY", "INTERNAL_API_KEY", "INTERNAL_API_TOKEN"):
        token = os.environ.get(name, "")
        if token.strip() and not _has_controls(token):
            return token
    return ""


def _has_controls(value: str) -> bool:
    return any(unicodedata.category(char) == "Cc" for char in value)


def internal_auth_headers() -> dict[str, str]:
    token = get_service_token()
    if not token or not token.strip() or _has_controls(token):
        raise InferenceFailure("UNAUTHORIZED")
    return {"x-internal-token": token}


def has_service_authorization(headers: list[tuple[bytes, bytes]]) -> bool:
    expected = get_service_token()
    if not expected or not expected.strip() or _has_controls(expected):
        return False
    if any(name.lower() == b"origin" for name, _value in headers):
        return False
    credentials = [(name.lower(), value) for name, value in headers if name.lower() in (b"authorization", b"x-internal-token")]
    if len(credentials) != 1:
        return False
    name, value = credentials[0]
    try:
        supplied = value.decode("utf-8")
    except UnicodeDecodeError:
        return False
    if name == b"authorization":
        if not supplied.startswith("Bearer "):
            return False
        supplied = supplied[7:]
    if not supplied or _has_controls(supplied):
        return False
    return hmac.compare_digest(hashlib.sha256(supplied.encode()).digest(), hashlib.sha256(expected.encode()).digest())


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, populate_by_name=True)


class TrustedInferenceContext(StrictModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    user_id: str = Field(min_length=1, max_length=128)
    provider: str | None = Field(default=None, min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9-]*$")
    model: str | None = Field(default=None, min_length=1, max_length=256)

    @field_validator("user_id", "provider", "model")
    @classmethod
    def identifiers(cls, value: str | None) -> str | None:
        if value is not None and (not value.strip() or _has_controls(value)):
            raise ValueError("Invalid inference identifier")
        return value


class ToolFunction(StrictModel):
    name: str = Field(min_length=1, max_length=128, pattern=r"^[a-zA-Z0-9_-]+$")
    arguments: str = Field(max_length=100000)


class InferenceToolCall(StrictModel):
    id: str = Field(min_length=1, max_length=128)
    type: Literal["function"]
    function: ToolFunction


class InferenceMessage(StrictModel):
    role: Literal["user", "assistant", "system", "tool"]
    content: str = Field(max_length=100000)
    name: str | None = Field(default=None, min_length=1, max_length=128, pattern=r"^[a-zA-Z0-9_-]+$")
    tool_calls: list[InferenceToolCall] | None = Field(default=None, min_length=1, max_length=32)
    tool_call_id: str | None = Field(default=None, min_length=1, max_length=128)

    @model_validator(mode="after")
    def tool_roles(self) -> InferenceMessage:
        if self.tool_calls and self.role != "assistant":
            raise ValueError("Invalid tool role")
        if (self.role == "tool") != (self.tool_call_id is not None):
            raise ValueError("Invalid tool identifier")
        return self


class BridgeRequest(StrictModel):
    user_id: str = Field(alias="userId", min_length=1, max_length=128)
    provider: str | None = None
    model: str | None = None
    messages: list[InferenceMessage] = Field(min_length=1, max_length=100)
    temperature: float | None = Field(default=None, ge=0, le=2, allow_inf_nan=False)
    max_tokens: int | None = Field(default=None, alias="maxTokens", ge=1, le=32768)


class InferenceUsage(StrictModel):
    prompt_tokens: int = Field(ge=0)
    completion_tokens: int = Field(ge=0)
    total_tokens: int = Field(ge=0)


class BridgeResult(StrictModel):
    message: InferenceMessage
    finish_reason: str = Field(min_length=1, max_length=64)
    usage: InferenceUsage
    model: str = Field(min_length=1, max_length=256)
    provider: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9-]*$")

    @model_validator(mode="after")
    def answer(self) -> BridgeResult:
        if self.message.role != "assistant":
            raise ValueError("Invalid response role")
        if not self.message.content.strip() and not self.message.tool_calls:
            raise InferenceFailure("EMPTY_RESPONSE")
        return self


class ToolDeltaFunction(StrictModel):
    name: str = Field(max_length=128)
    arguments: str = Field(max_length=100000)


class ToolDelta(StrictModel):
    id: str = Field(max_length=128)
    type: Literal["function"]
    function: ToolDeltaFunction


class InferenceDelta(StrictModel):
    role: Literal["user", "assistant", "system", "tool"] | None = None
    content: str | None = Field(default=None, max_length=100000)
    tool_calls: list[ToolDelta] | None = Field(default=None, max_length=32)


class BridgeChunk(StrictModel):
    delta: InferenceDelta
    model: str = Field(min_length=1, max_length=256)
    provider: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9-]*$")
    finish_reason: str | None = Field(default=None, min_length=1, max_length=64)
    usage: InferenceUsage | None = None


def _failure_payload(value: object) -> InferenceFailure:
    if not isinstance(value, dict):
        return InferenceFailure()
    code = value.get("code")
    return InferenceFailure(code if isinstance(code, str) else "UPSTREAM_ERROR", value.get("status"))


async def _bounded_body(response: httpx.Response) -> bytes:
    content = bytearray()
    async for part in response.aiter_bytes():
        if len(content) + len(part) > BODY_LIMIT:
            raise InferenceFailure()
        content.extend(part)
    return bytes(content)


async def _sse_events(response: httpx.Response) -> AsyncIterator[tuple[str, str]]:
    decoder = codecs.getincrementaldecoder("utf-8")("strict")
    buffer = ""
    data: list[str] = []
    event = "message"
    event_size = 0
    total = 0
    async for part in response.aiter_bytes():
        total += len(part)
        if total > STREAM_LIMIT:
            raise InferenceFailure()
        buffer += decoder.decode(part)
        if len(buffer.encode()) > BODY_LIMIT:
            raise InferenceFailure()
        while "\n" in buffer:
            line, buffer = buffer.split("\n", 1)
            line = line.removesuffix("\r")
            if not line:
                if data:
                    yield event, "\n".join(data)
                event, data, event_size = "message", [], 0
            elif line.startswith("event:"):
                event = line[6:].removeprefix(" ")
            elif line.startswith("data:"):
                value = line[5:].removeprefix(" ")
                event_size += len(value.encode())
                if event_size > BODY_LIMIT:
                    raise InferenceFailure()
                data.append(value)
    buffer += decoder.decode(b"", final=True)
    if buffer:
        line = buffer.removesuffix("\r")
        if line.startswith("data:"):
            value = line[5:].removeprefix(" ")
            if event_size + len(value.encode()) > BODY_LIMIT:
                raise InferenceFailure()
            data.append(value)
    if data:
        yield event, "\n".join(data)


class InferenceBridge:
    def __init__(self, context: TrustedInferenceContext, client_factory: Callable[[], httpx.AsyncClient] | None = None):
        self.context = context
        self._client_factory = client_factory or (lambda: httpx.AsyncClient(timeout=120, trust_env=False))

    def _request(self, messages: list[dict], options: dict) -> bytes:
        if any(key in options for key in ("userId", "user_id", "provider", "model")):
            raise InferenceFailure("INVALID_REQUEST")
        try:
            request = BridgeRequest(userId=self.context.user_id, provider=self.context.provider, model=self.context.model, messages=messages, **options)
            encoded = json.dumps(request.model_dump(by_alias=True, exclude_none=True), ensure_ascii=False, allow_nan=False).encode()
            if len(encoded) > BODY_LIMIT:
                raise InferenceFailure("INVALID_REQUEST")
            return encoded
        except Exception:
            raise InferenceFailure("INVALID_REQUEST") from None

    def _url(self, mode: str) -> str:
        url = os.environ.get("FLOWMIND_API_URL", "http://localhost:3001").rstrip("/")
        parsed = urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise InferenceFailure("INVALID_REQUEST")
        return f"{url}/api/internal/llm/{mode}"

    def _require_provider(self, provider: str) -> None:
        if self.context.provider and provider != self.context.provider:
            raise InferenceFailure()

    async def complete(self, messages: list[dict], **options) -> BridgeResult:
        payload = self._request(messages, options)
        headers = {**internal_auth_headers(), "content-type": "application/json"}
        try:
            async with self._client_factory() as client:
                async with client.stream("POST", self._url("complete"), content=payload, headers=headers) as response:
                    data = json.loads(await _bounded_body(response))
                    if not response.is_success:
                        raise _failure_payload(data.get("error") if isinstance(data, dict) else None)
                    result = BridgeResult.model_validate(data)
                    self._require_provider(result.provider)
                    return result
        except Exception as error:
            raise safe_inference_failure(error) from None

    async def stream(self, messages: list[dict], **options) -> AsyncIterator[StreamChunk]:
        payload = self._request(messages, options)
        headers = {**internal_auth_headers(), "content-type": "application/json"}
        try:
            async with self._client_factory() as client:
                async with client.stream("POST", self._url("stream"), content=payload, headers=headers) as response:
                    if not response.is_success:
                        data = json.loads(await _bounded_body(response))
                        raise _failure_payload(data.get("error") if isinstance(data, dict) else None)
                    if response.headers.get("content-type", "").split(";", 1)[0] != "text/event-stream":
                        raise InferenceFailure()
                    content = ""
                    async for event, text in _sse_events(response):
                        data = json.loads(text)
                        if event == "error":
                            raise _failure_payload(data)
                        if event == "chunk":
                            chunk = BridgeChunk.model_validate(data)
                            self._require_provider(chunk.provider)
                            if chunk.delta.content:
                                content += chunk.delta.content
                                yield StreamChunk.token(chunk.delta.content)
                            continue
                        if event != "done":
                            raise InferenceFailure()
                        result = BridgeResult.model_validate(data)
                        self._require_provider(result.provider)
                        if content and content != result.message.content:
                            raise InferenceFailure()
                        if not content and result.message.content:
                            yield StreamChunk.token(result.message.content)
                        yield StreamChunk(type="done", metadata={"model": result.model, "provider": result.provider, "usage": result.usage.model_dump()})
                        return
                    raise InferenceFailure()
        except Exception as error:
            raise safe_inference_failure(error) from None
