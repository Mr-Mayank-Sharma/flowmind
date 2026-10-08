import os
import re
from pathlib import Path

import httpx
import pytest


for name in list(os.environ):
    if re.search(r"(_KEY|_SECRET|_TOKEN)$|^SMTP|^STRIPE|^SENTRY", name):
        os.environ.pop(name)
os.environ.pop("QDRANT_URL", None)
for line in (Path(__file__).resolve().parents[3] / "e2e" / ".env.example").read_text().splitlines():
    line = line.strip()
    if line and not line.startswith("#") and "=" in line:
        name, value = line.split("=", 1)
        os.environ[name] = value.strip().strip('"').strip("'")
os.environ["FLOWMIND_API_URL"] = "http://127.0.0.1:53001"
os.environ["OLLAMA_HOST"] = "http://127.0.0.1:51434"


@pytest.fixture(autouse=True)
def offline_http(monkeypatch):
    client = httpx.AsyncClient

    async def deny_network(request: httpx.Request):
        raise AssertionError("Unexpected HTTP outside an offline fixture")

    def offline_client(*args, **kwargs):
        kwargs.setdefault("transport", httpx.MockTransport(deny_network))
        return client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", offline_client)
