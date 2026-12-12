"""Small single-process catalog; source files and parse artifacts live on disk."""

from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from pathlib import Path
from threading import RLock

from .models import CHUNK_LENGTH, Document, DocumentTask, now


class Repository:
    def __init__(self, root: Path):
        root.mkdir(parents=True, exist_ok=True)
        self.path = root / "catalog.sqlite3"
        self.lock = RLock()
        with self.connect() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute(
                "CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, body TEXT NOT NULL)"
            )

    @contextmanager
    def connect(self):
        connection = sqlite3.connect(self.path, timeout=30)
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    def save(self, document: Document):
        with self.lock, self.connect() as db:
            db.execute(
                "INSERT INTO documents VALUES (?, ?) "
                "ON CONFLICT(id) DO UPDATE SET body=excluded.body",
                (document.document_id, document.model_dump_json()),
            )

    def get(self, document_id: str) -> Document | None:
        with self.connect() as db:
            row = db.execute("SELECT body FROM documents WHERE id=?", (document_id,)).fetchone()
        return Document.model_validate_json(row[0]) if row else None

    def list(self) -> list[Document]:
        with self.connect() as db:
            rows = db.execute("SELECT body FROM documents ORDER BY rowid DESC").fetchall()
        return [Document.model_validate_json(row[0]) for row in rows]

    def list_tasks(self) -> list[DocumentTask]:
        with self.connect() as db:
            db.row_factory = sqlite3.Row
            rows = db.execute(
                """SELECT id AS document_id,
                          json_extract(body, '$.filename') AS filename,
                          CASE WHEN json_type(body, '$.metadata.title') = 'text'
                               THEN json_extract(body, '$.metadata.title') END AS title,
                          CASE WHEN json_type(body, '$.metadata.department') = 'text'
                               THEN json_extract(body, '$.metadata.department') END AS department,
                          CASE WHEN json_type(body, '$.metadata.type') = 'text'
                               THEN json_extract(body, '$.metadata.type') END AS document_type,
                          json_extract(body, '$.created_at') AS created_at,
                          json_extract(body, '$.updated_at') AS updated_at,
                          json_extract(body, '$.status') AS status,
                          coalesce(json_extract(body, '$.index_status'), 'not_indexed')
                              AS index_status,
                          json_extract(body, '$.parser.name') IS NOT NULL AS parsed,
                          json_extract(body, '$.delete_error') AS delete_error,
                          json_extract(body, '$.dataset_id') AS dataset_id,
                          coalesce(json_extract(body, '$.index_chunk_size'), ?) AS index_chunk_size,
                          json_extract(body, '$.index_details.chunk_size') AS indexed_chunk_size,
                          json_extract(body, '$.index_details.chunk_count') AS chunk_count,
                          json_extract(body, '$.last_query.finished_at') AS last_query_at
                   FROM documents ORDER BY rowid DESC""",
                (CHUNK_LENGTH,),
            ).fetchall()
        tasks = []
        for row in rows:
            data = dict(row)
            if data["index_status"] == "indexed" and data["indexed_chunk_size"] is None:
                data["indexed_chunk_size"] = CHUNK_LENGTH
            for name in ("title", "department", "document_type"):
                # Historical metadata accepted arbitrary values under these keys.
                value = data[name]
                data[name] = value.strip() if isinstance(value, str) else ""
            tasks.append(DocumentTask.model_validate(data))
        return tasks

    def delete(self, document_id: str):
        with self.lock, self.connect() as db:
            db.execute("DELETE FROM documents WHERE id=?", (document_id,))

    def update(self, document_id: str, **changes) -> Document:
        with self.lock:
            document = self.get(document_id)
            if document is None:
                raise KeyError(document_id)
            data = document.model_dump()
            data.update(changes, updated_at=now())
            updated = Document.model_validate(data)
            self.save(updated)
            return updated

    def recover(self):
        for doc in self.list():
            if doc.status == "deleting":
                if not doc.delete_error:
                    self.update(doc.document_id, delete_error="删除过程已中断，可继续删除。")
                continue
            if doc.status in {"parsing", "publishing"}:
                self.update(
                    doc.document_id, status="failed", error="进程中断，可重试同一解析任务。"
                )
            if doc.index_provider is None and doc.index_status != "not_indexed":
                self.update(
                    doc.document_id,
                    index_status="not_indexed",
                    index_error=None,
                )
            elif doc.index_provider == "milvus" and doc.index_status == "indexing":
                self.update(
                    doc.document_id,
                    index_status="indexed" if doc.index_details else "failed",
                    index_error="索引建立中断，可以重新提交。",
                )
