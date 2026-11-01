import asyncio

import pytest

from src.main import IndexRequest, _knowledge_store, delete_knowledge, index_document


@pytest.fixture(autouse=True)
def isolated_store():
    snapshot = dict(_knowledge_store)
    _knowledge_store.clear()
    yield
    _knowledge_store.clear()
    _knowledge_store.update(snapshot)


def test_index_does_not_report_success_when_durable_save_fails(monkeypatch):
    monkeypatch.setattr("src.main._get_vector_engine", lambda: None)
    monkeypatch.setattr("src.main._get_embedding", lambda _content: asyncio.sleep(0, result=[0.1]))
    monkeypatch.setattr("src.main._save_knowledge", lambda: (_ for _ in ()).throw(OSError("disk full")))

    with pytest.raises(OSError, match="disk full"):
        asyncio.run(index_document(IndexRequest(user_id="u1", doc_id="d1", content="content")))

    assert _knowledge_store == {}


def test_delete_does_not_report_success_when_durable_save_fails(monkeypatch):
    monkeypatch.setattr("src.main._get_vector_engine", lambda: None)
    _knowledge_store.update({"u1": [{"id": "d1", "content": "content", "embedding": [], "metadata": {}}]})
    monkeypatch.setattr("src.main._save_knowledge", lambda: (_ for _ in ()).throw(OSError("disk full")))

    with pytest.raises(OSError, match="disk full"):
        asyncio.run(delete_knowledge(IndexRequest(user_id="u1", doc_id="d1", content="")))

    assert _knowledge_store == {"u1": [{"id": "d1", "content": "content", "embedding": [], "metadata": {}}]}
