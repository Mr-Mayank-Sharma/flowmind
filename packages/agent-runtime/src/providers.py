from __future__ import annotations

import asyncio
import json
import os
from typing import Any, AsyncGenerator
from dataclasses import dataclass, field
from contextlib import aclosing

import httpx

from src.inference_bridge import InferenceFailure, safe_inference_failure
from src.models import StreamChunk


@dataclass
class ModelInfo:
    id: str
    provider: str
    name: str
    description: str = ""
    capabilities: list[str] = field(default_factory=lambda: ["text"])
    context_length: int = 4096
    pricing: str = ""
    local: bool = True
    available: bool = False
    size: str = ""


# ── Provider Registry ─────────────────────────────────────────────────


class ProviderRegistry:
    def __init__(self):
        self._providers: dict[str, "BaseProvider"] = {}
        self._models: list[ModelInfo] = []

    def register(self, provider: "BaseProvider"):
        self._providers[provider.name] = provider

    def get(self, name: str) -> "BaseProvider | None":
        return self._providers.get(name)

    def list_providers(self) -> list[str]:
        return list(self._providers.keys())

    async def discover_all(self) -> list[ModelInfo]:
        all_models: list[ModelInfo] = []
        for provider in self._providers.values():
            try:
                models = await asyncio.wait_for(provider.discover(), timeout=5)
                all_models.extend(models)
            except Exception:
                pass
        self._models = all_models
        return all_models

    async def chat(
        self, provider: str, model: str, messages: list[dict], **kwargs
    ) -> AsyncGenerator[StreamChunk, None]:
        p = self._providers.get(provider)
        if not p:
            raise InferenceFailure("PROVIDER_UNAVAILABLE")
        async with aclosing(p.chat(model, messages, **kwargs)) as stream:
            async for chunk in stream:
                yield chunk


registry = ProviderRegistry()


# ── Base Provider ────────────────────────────────────────────────────


class BaseProvider:
    name: str = "base"

    async def discover(self) -> list[ModelInfo]:
        return []

    def chat(
        self, model: str, messages: list[dict], **kwargs
    ) -> AsyncGenerator[StreamChunk, None]:
        raise InferenceFailure("PROVIDER_UNAVAILABLE")


# ── Ollama Provider ──────────────────────────────────────────────────


OLLAMA_HOST = os.environ.get("OLLAMA_HOST", "http://localhost:11434")


class OllamaProvider(BaseProvider):
    name = "ollama"

    async def _request(self, method: str, path: str, **kwargs) -> Any:
        async with httpx.AsyncClient(timeout=30) as client:
            r = await client.request(method, f"{OLLAMA_HOST}{path}", **kwargs)
            r.raise_for_status()
            return r

    POPULAR_MODELS = [
        ("llama3.2", "3B", 8192, "Meta's latest compact model, fast and capable"),
        ("llama3.2-vision", "11B", 8192, "Meta's multimodal model with vision support"),
        ("llama3.1", "8B", 131072, "Meta's flagship open model with 128K context"),
        ("mistral", "7B", 32768, "Mistral AI's efficient 7B model"),
        ("mixtral", "8x7B", 32768, "Mistral AI's mixture-of-experts model"),
        ("codellama", "7B", 16384, "Meta's code-specialized Llama variant"),
        ("phi3", "3.8B", 131072, "Microsoft Phi-3 mini efficient model"),
        ("phi3-medium", "14B", 131072, "Microsoft Phi-3 medium model"),
        ("gemma2", "2B", 8192, "Google's lightweight Gemma 2 model"),
        ("qwen2.5", "7B", 32768, "Alibaba's Qwen 2.5 general model"),
        ("deepseek-r1", "7B", 131072, "DeepSeek's reasoning model"),
        ("command-r", "35B", 131072, "Cohere's RAG-optimized model"),
        ("nomic-embed-text", "137M", 2048, "Nomic's embedding model for RAG"),
        ("llava", "7B", 4096, "LLaVA multimodal vision-language model"),
    ]

    async def _get_model_capabilities(self, name: str) -> list[str]:
        try:
            r = await self._request("POST", "/api/show", json={"name": name})
            data = r.json()
            return data.get("capabilities", ["text"])
        except Exception:
            return ["text"]

    _EMBEDDING_FAMILIES = {"bert", "nomic-bert", "gte", "bge"}

    async def discover(self) -> list[ModelInfo]:
        models: list[ModelInfo] = []
        pulled = set()
        try:
            r = await self._request("GET", "/api/tags")
            data = r.json()
            for m in data.get("models", []):
                name = m["name"]
                pulled.add(name.split(":")[0])
                caps = await self._get_model_capabilities(name)
                can_chat = any(c in caps for c in ("chat", "completion", "vision"))
                models.append(
                    ModelInfo(
                        id=name,
                        provider="ollama",
                        name=name,
                        description=f"Ollama local model ({_fmt_size(m.get('size', 0))})",
                        capabilities=caps,
                        context_length=8192,
                        local=True,
                        available=can_chat,
                        size=_fmt_size(m.get("size", 0)),
                    )
                )
        except Exception:
            pass

        for mname, size_str, ctx, desc in self.POPULAR_MODELS:
            if mname not in pulled:
                models.append(
                    ModelInfo(
                        id=mname,
                        provider="ollama",
                        name=mname,
                        description=f"{desc} — available for pull ({size_str})",
                        capabilities=["text"],
                        context_length=ctx,
                        local=True,
                        available=False,
                        size=size_str,
                    )
                )
        return models

    async def chat(
        self, model: str, messages: list[dict], **kwargs
    ) -> AsyncGenerator[StreamChunk, None]:
        try:
            content = ""
            async with httpx.AsyncClient(timeout=120, trust_env=False) as client:
                async with client.stream(
                    "POST",
                    f"{OLLAMA_HOST}/api/chat",
                    json={"model": model, "messages": messages, "stream": True},
                ) as resp:
                    if not resp.is_success:
                        raise InferenceFailure(status=resp.status_code)
                    async for line in resp.aiter_lines():
                        if not line.strip():
                            continue
                        data = json.loads(line)
                        if not isinstance(data, dict) or "error" in data or type(data.get("done")) is not bool:
                            raise InferenceFailure()
                        text = data.get("message", {}).get("content", "")
                        if not isinstance(text, str):
                            raise InferenceFailure()
                        if text:
                            content += text
                            yield StreamChunk.token(text)
                        if data["done"]:
                            if not content.strip():
                                raise InferenceFailure("EMPTY_RESPONSE")
                            yield StreamChunk.done()
                            return
                    raise InferenceFailure()
        except Exception as error:
            raise safe_inference_failure(error) from None

    async def pull_model(self, name: str) -> AsyncGenerator[str, None]:
        try:
            async with httpx.AsyncClient(timeout=600) as client:
                async with client.stream(
                    "POST", f"{OLLAMA_HOST}/api/pull", json={"name": name}
                ) as resp:
                    async for line in resp.aiter_lines():
                        if not line.strip():
                            continue
                        try:
                            data = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        yield data.get("status", "")
                        if data.get("completed"):
                            return
        except Exception as e:
            yield f"error: {e}"

    async def list_available(self) -> list[dict]:
        try:
            r = await self._request("GET", "https://ollama.com/api/tags")
            return r.json().get("models", [])
        except Exception:
            return []


# ── HuggingFace Provider ────────────────────────────────────────────


class HuggingFaceProvider(BaseProvider):
    name = "huggingface"

    def _cached_models(self) -> dict[str, str]:
        models: dict[str, str] = {}
        hf_cache = os.path.expanduser("~/.cache/huggingface/hub")
        if not os.path.isdir(hf_cache):
            return models
        try:
            for entry in os.listdir(hf_cache):
                if not entry.startswith("models--"):
                    continue
                name = entry.replace("models--", "").replace("--", "/")
                snapshots = os.path.join(hf_cache, entry, "snapshots")
                if not os.path.isdir(snapshots):
                    continue
                for revision in sorted(os.listdir(snapshots), reverse=True):
                    path = os.path.join(snapshots, revision)
                    if not os.path.isdir(path):
                        continue
                    files = os.listdir(path)
                    weights_present = any(file.endswith(".safetensors") or (file.startswith("pytorch_model") and file.endswith(".bin")) for file in files)
                    if "config.json" not in files or not weights_present:
                        continue
                    models[name] = path
                    break
        except OSError:
            pass
        return models

    async def discover(self) -> list[ModelInfo]:
        return [
            ModelInfo(id=name, provider="huggingface", name=name, description="Cached local HuggingFace model", context_length=2048, local=True, available=True, size="cached")
            for name in self._cached_models()
        ]

    def _generate_cached(self, path: str, prompt: str) -> str:
        from transformers import AutoModelForCausalLM, AutoTokenizer, pipeline

        tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True, token=False)
        model = AutoModelForCausalLM.from_pretrained(path, local_files_only=True, token=False)
        output = pipeline("text-generation", model=model, tokenizer=tokenizer)(prompt, max_length=200, do_sample=True)
        text = output[0]["generated_text"]
        if not isinstance(text, str) or not text.strip():
            raise InferenceFailure("EMPTY_RESPONSE")
        return text

    async def chat(
        self, model: str, messages: list[dict], **kwargs
    ) -> AsyncGenerator[StreamChunk, None]:
        last = messages[-1]["content"] if messages else ""
        try:
            path = self._cached_models().get(model)
            if not path:
                raise InferenceFailure("MODEL_UNAVAILABLE")
            out = await asyncio.to_thread(self._generate_cached, path, last)
            for word in out.split():
                yield StreamChunk.token(word + " ")
                await asyncio.sleep(0.01)
            yield StreamChunk.done()
        except Exception as error:
            raise safe_inference_failure(error) from None


# ── OpenAI Provider ──────────────────────────────────────────────────


class CloudMetadataProvider(BaseProvider):
    catalog: tuple[tuple[str, str, int], ...] = ()

    async def discover(self) -> list[ModelInfo]:
        return [
            ModelInfo(id=model, provider=self.name, name=name, description="Personal credentials are resolved by the authenticated FlowMind API", capabilities=["text"], context_length=context, local=False, available=False)
            for model, name, context in self.catalog
        ]


class OpenAIProvider(CloudMetadataProvider):
    name = "openai"
    catalog = (("gpt-4o", "GPT-4o", 128000), ("gpt-4o-mini", "GPT-4o Mini", 128000), ("gpt-4-turbo", "GPT-4 Turbo", 128000), ("gpt-3.5-turbo", "GPT-3.5 Turbo", 16385))


# ── Anthropic Provider ──────────────────────────────────────────────


class AnthropicProvider(CloudMetadataProvider):
    name = "anthropic"
    catalog = (("claude-sonnet-4-20250514", "Claude Sonnet 4", 200000), ("claude-haiku-3-5", "Claude Haiku 3.5", 200000))


# ── Google Gemini Provider ──────────────────────────────────────────


class GeminiProvider(CloudMetadataProvider):
    name = "google"
    catalog = (("gemini-2.5-flash", "Gemini 2.5 Flash", 1000000), ("gemini-2.5-pro", "Gemini 2.5 Pro", 1000000))


# ── Helpers ─────────────────────────────────────────────────────────


def _fmt_size(size_bytes: int) -> str:
    if size_bytes == 0:
        return "?"
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if size_bytes < 1024:
            return f"{size_bytes:.1f}{unit}"
        size_bytes /= 1024
    return f"{size_bytes:.1f}PB"


# ── Register built-in providers ─────────────────────────────────────

registry.register(OllamaProvider())
registry.register(HuggingFaceProvider())
registry.register(OpenAIProvider())
registry.register(AnthropicProvider())
registry.register(GeminiProvider())
