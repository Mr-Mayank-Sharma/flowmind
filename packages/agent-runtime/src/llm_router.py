from __future__ import annotations

from typing import AsyncGenerator
from contextlib import aclosing

from src.inference_bridge import InferenceBridge, InferenceFailure, TrustedInferenceContext
from src.models import StreamChunk
from src.providers import ModelInfo, registry


class LLMRouter:
    def __init__(self, inference_context: TrustedInferenceContext | None = None):
        self.inference_context = inference_context
        self._bridge = InferenceBridge(inference_context) if inference_context and inference_context.provider != "huggingface" else None
        self._models: list[ModelInfo] = []

    async def discover_models(self) -> list[ModelInfo]:
        if not self._bridge:
            self._models = await registry.discover_all()
        return list(self._models)

    def get_available_models(self) -> list[ModelInfo]:
        return list(self._models)

    def get_models_by_provider(self, provider: str) -> list[ModelInfo]:
        return [m for m in self._models if m.provider == provider]

    def select_provider(self, model_config: dict) -> tuple[str | None, str | None]:
        if self._bridge:
            return self.inference_context.provider, self.inference_context.model
        provider = self.inference_context.provider if self.inference_context else model_config.get("provider")
        model = self.inference_context.model if self.inference_context else model_config.get("model")
        if provider is not None and provider not in ("ollama", "huggingface"):
            raise InferenceFailure("PROVIDER_UNAVAILABLE")
        local = [item for item in self._models if item.local and item.available and (provider is None or item.provider == provider)]
        if model:
            matching = [item for item in local if item.id == model or (item.provider == "ollama" and item.id == f"{model}:latest")]
            if len(matching) != 1:
                raise InferenceFailure("AMBIGUOUS_MODEL" if len(matching) > 1 else "MODEL_UNAVAILABLE")
            return matching[0].provider, matching[0].id
        if provider == "huggingface":
            raise InferenceFailure("MODEL_REQUIRED")
        installed = [item for item in local if item.provider == "ollama"]
        if not installed:
            raise InferenceFailure("MODEL_UNAVAILABLE")
        for preferred in ("llama3.1", "llama3.2", "qwen2.5", "qwen2.5-coder", "llama3", "mistral", "gemma2"):
            match = next((item for item in installed if item.id.split(":", 1)[0] == preferred), None)
            if match:
                return match.provider, match.id
        return installed[0].provider, installed[0].id

    async def stream_response(
        self, prompt: str, provider: str | None, model: str | None = None
    ) -> AsyncGenerator[StreamChunk, None]:
        messages = [{"role": "user", "content": prompt}]
        async with aclosing(self.stream_chat(provider, model, messages)) as stream:
            async for chunk in stream:
                yield chunk

    async def stream_chat(
        self, provider: str | None, model: str | None, messages: list[dict], **kwargs
    ) -> AsyncGenerator[StreamChunk, None]:
        if self._bridge:
            if provider != self.inference_context.provider or model != self.inference_context.model:
                raise InferenceFailure("INVALID_REQUEST")
            async with aclosing(self._bridge.stream(messages, **kwargs)) as stream:
                async for chunk in stream:
                    yield chunk
            return
        selected = self.select_provider({"provider": provider, "model": model})
        if selected != (provider, model):
            raise InferenceFailure("INVALID_REQUEST")
        async with aclosing(registry.chat(provider, model, messages, **kwargs)) as stream:
            async for chunk in stream:
                yield chunk
