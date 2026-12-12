"""Exercise the PDF upload, MinIO links, and optional document-scoped prompt."""

import argparse
import json
import time
from pathlib import Path
from typing import get_args

import httpx

from multiparserag.config import Settings
from multiparserag.models import UserIntent

parser = argparse.ArgumentParser()
parser.add_argument("pdf", type=Path)
parser.add_argument("--base-url", default="http://localhost:8080")
parser.add_argument("--dataset-id")
parser.add_argument("--query", default="请概括这份文档的主要内容")
parser.add_argument("--require-images", action="store_true")
parser.add_argument("--require-minio-markdown", action="store_true")
parser.add_argument("--expect-markdown", action="append", default=[], metavar="TEXT")
parser.add_argument("--expect-evidence", action="append", default=[], metavar="TEXT")
parser.add_argument("--expect-intent", choices=get_args(UserIntent))
args = parser.parse_args()
settings = Settings()
headers = {"X-API-Key": settings.api_key.get_secret_value()}
with httpx.Client(base_url=args.base_url, headers=headers, timeout=90) as client:
    with args.pdf.open("rb") as file:
        response = client.post("/api/v1/documents", files={"file": (args.pdf.name, file)})
    response.raise_for_status()
    doc = response.json()
    document_id = doc["document_id"]
    deadline = time.monotonic() + settings.parse_timeout_seconds + 180
    while doc["status"] not in {"ready", "failed"} and time.monotonic() < deadline:
        time.sleep(2)
        response = client.get(f"/api/v1/documents/{document_id}")
        response.raise_for_status()
        doc = response.json()
    if doc["status"] != "ready":
        raise SystemExit(f"Parse failed: {doc.get('error') or 'timed out'}")
    if not doc["markdown"].strip():
        raise SystemExit("Markdown is empty")
    for text in args.expect_markdown:
        if text not in doc["markdown"]:
            raise SystemExit(f"Markdown does not contain {text!r}")
    if args.require_images and not doc["assets"]:
        raise SystemExit("Expected at least one extracted image")
    # Deliberately omit API credentials: public browser URLs must work anonymously.
    for asset in doc["assets"]:
        image = httpx.get(asset["url"], timeout=30)
        image.raise_for_status()
        if not image.headers.get("content-type", "").startswith("image/"):
            raise SystemExit("Asset URL does not return an image")
    print(
        f"PASS: document={document_id}, assets={len(doc['assets'])}, anonymous image GET verified"
    )
    if args.require_minio_markdown:
        response = client.get(f"/api/v1/documents/{document_id}/published-markdown")
        response.raise_for_status()
        markdown = httpx.get(response.json()["url"], timeout=30)
        markdown.raise_for_status()
        if markdown.text != doc["markdown"]:
            raise SystemExit("MinIO Markdown differs from the document")
        print("PASS: signed MinIO Markdown GET verified")
    if args.expect_intent:
        response = client.post("/api/v1/intent", json={"query": args.query})
        response.raise_for_status()
        trace = response.json()
        if trace["intent"] != args.expect_intent:
            raise SystemExit(f"Expected {args.expect_intent}, got {trace['intent']}")
        print(json.dumps(trace, ensure_ascii=False, indent=2))
    if args.dataset_id:
        response = client.post(
            f"/api/v1/documents/{document_id}/index",
            json={"dataset_id": args.dataset_id},
            timeout=600,
        )
        response.raise_for_status()
        doc = response.json()
        if doc["index_status"] != "indexed":
            raise SystemExit(f"Index incomplete: {doc['index_status']}")
        response = client.post(f"/api/v1/documents/{document_id}/index/refresh")
        response.raise_for_status()
        if response.json()["index_status"] != "indexed":
            raise SystemExit("Milvus could not confirm the index")
        response = client.post(
            f"/api/v1/documents/{document_id}/query",
            json={"query": args.query},
        )
        response.raise_for_status()
        completed = response.json()
        context = completed["result"]
        if context["provider"] != "milvus" or not context["evidence"]:
            raise SystemExit("No evidence returned from the indexed document")
        if any(item["document_id"] != document_id for item in context["evidence"]):
            raise SystemExit("Evidence returned from outside the selected document")
        if args.expect_intent and context["intent_trace"] != trace:
            raise SystemExit("Intent preview and retrieval query disagree")
        for text in args.expect_evidence:
            if text not in context["context_text"]:
                raise SystemExit(f"Evidence does not contain {text!r}")
        prompt = context["augmented_prompt"]
        if args.query.strip() not in prompt or context["context_text"] not in prompt:
            raise SystemExit("Augmented prompt is missing the user's query or retrieved evidence")
        response = client.get(f"/api/v1/documents/{document_id}")
        response.raise_for_status()
        if response.json()["last_query"] != completed:
            raise SystemExit("Completed query was not saved")
        print(f"PASS: scoped evidence and saved prompt verified, intent={context['intent']}")
