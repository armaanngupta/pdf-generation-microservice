"""Client for the PDF service, meant to be dropped into the Django ERP monolith.

The monolith never changes shape: it makes HTTP calls, nothing more. This module is the whole
integration surface (the plan called it "a ~150-line client library"). It deliberately has no
Django import, so it works from views, Celery tasks and management commands alike.

Rules it encodes (see .claude/plan/09 and docs/LOAD-TEST.md):

* Build the snapshot of ALL documents in ONE short read-only transaction FIRST, then call this
  client. The service renders from that immutable snapshot and never reads ERP tables.
* ``provenance.capturedAt`` is fixed per user action. Reuse the same ``idempotency_key`` and the
  same body when retrying that action: a retry then returns the original request instead of
  creating a second one. Reusing a key with a different body is a bug and raises ``Conflict``.
* Treat the service as a degradable feature: ``Unavailable`` / ``ServiceBusy`` must never become
  an ERP error page.
"""
from __future__ import annotations

import random
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

import requests


class PdfServiceError(Exception):
    """Base class for everything this client raises."""


class Unavailable(PdfServiceError):
    """The service could not be reached or returned a 5xx. Degrade, do not crash the ERP."""


class ServiceBusy(PdfServiceError):
    """HTTP 429: the queue is too deep. Retry after ``retry_after`` seconds (scope: bulk | all)."""

    def __init__(self, retry_after: int, scope: str):
        super().__init__(f"service busy ({scope}); retry in {retry_after}s")
        self.retry_after = retry_after
        self.scope = scope


class Rejected(PdfServiceError):
    """HTTP 422: the document itself is unacceptable (too large, invalid data, unknown template)."""

    def __init__(self, code: str, message: str, doc_id: Optional[str] = None):
        super().__init__(f"{code}: {message}")
        self.code, self.message, self.doc_id = code, message, doc_id


class Conflict(PdfServiceError):
    """HTTP 409: this Idempotency-Key was already used with a different body."""


@dataclass
class RenderResult:
    state: str  # 'ready' (download_url present) | 'accepted' (poll with request_id)
    request_id: Optional[str] = None
    document_id: Optional[str] = None
    download_url: Optional[str] = None
    content_hash: Optional[str] = None  # the verification key (/v1/verify/<content_hash>)
    eta_seconds: Optional[int] = None
    queue_depth: Optional[int] = None  # not provided by the API today; kept for forward use
    raw: dict = field(default_factory=dict)


class PdfClient:
    def __init__(
        self,
        base_url: str,
        token: str,
        customer_id: str,
        *,
        timeout: float = 15.0,
        session: Optional[requests.Session] = None,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.customer_id = customer_id
        self.timeout = timeout
        self._s = session or requests.Session()
        self._s.headers.update({"Authorization": f"Bearer {token}"})
        self._sleep = sleep

    # ------------------------------------------------------------------ helpers
    @staticmethod
    def new_idempotency_key() -> str:
        return uuid.uuid4().hex  # one per USER ACTION; keep it for retries of that action

    def _request(self, method: str, path: str, **kw: Any) -> requests.Response:
        kw.setdefault("timeout", self.timeout)
        try:
            return self._s.request(method, f"{self.base_url}{path}", **kw)
        except requests.RequestException as e:
            raise Unavailable(str(e)) from e

    def _check(self, r: requests.Response) -> dict:
        if r.status_code == 429:
            body = _json(r)
            retry = int(r.headers.get("Retry-After") or body.get("retryAfterSeconds") or 30)
            raise ServiceBusy(retry, body.get("scope", "all"))
        if r.status_code == 422:
            b = _json(r)
            raise Rejected(b.get("error", "rejected"), b.get("message", ""), b.get("docId"))
        if r.status_code == 409:
            raise Conflict(_json(r).get("message", "idempotency key reuse"))
        if r.status_code >= 500:
            raise Unavailable(f"service returned HTTP {r.status_code}")
        if r.status_code >= 400:
            raise PdfServiceError(f"HTTP {r.status_code}: {r.text[:200]}")
        return _json(r)

    def _post_with_busy_retry(self, path: str, body: dict, headers: dict, params: Optional[dict], busy_retries: int) -> dict:
        attempt = 0
        while True:
            try:
                return self._check(self._request("POST", path, json=body, headers=headers, params=params))
            except ServiceBusy as busy:
                if attempt >= busy_retries:
                    raise
                attempt += 1
                # Honour Retry-After, add jitter so a burst of clients does not retry in lockstep.
                self._sleep(busy.retry_after * (0.8 + 0.4 * random.random()))

    def _headers(self, idempotency_key: str) -> dict:
        return {"Idempotency-Key": idempotency_key}

    # ------------------------------------------------------------------ rendering
    def render_single(
        self,
        document: dict,
        provenance: dict,
        *,
        idempotency_key: str,
        wait_ms: int = 3500,
        busy_retries: int = 0,
    ) -> RenderResult:
        """Render one document. ``ready`` if it finished inside the wait window, else ``accepted``."""
        body = {"customerId": self.customer_id, "provenance": provenance, "document": document}
        d = self._post_with_busy_retry("/v1/documents:render", body, self._headers(idempotency_key), {"wait": wait_ms}, busy_retries)
        if d.get("status") == "ready":
            return RenderResult("ready", document_id=d.get("documentId"), download_url=d.get("downloadUrl"), content_hash=d.get("contentHash"), raw=d)
        return RenderResult("accepted", request_id=d.get("requestId"), eta_seconds=d.get("etaSeconds"), raw=d)

    def submit_bulk(
        self, documents: list[dict], provenance: dict, *, idempotency_key: str, busy_retries: int = 0
    ) -> RenderResult:
        """Submit up to 100 documents. Always asynchronous: poll ``get_job`` for progress."""
        if not 1 <= len(documents) <= 100:
            raise ValueError("a bulk request takes 1..100 documents")
        body = {"customerId": self.customer_id, "provenance": provenance, "documents": documents}
        d = self._post_with_busy_retry("/v1/jobs", body, self._headers(idempotency_key), None, busy_retries)
        return RenderResult("accepted", request_id=d.get("requestId"), eta_seconds=d.get("etaSeconds"), raw=d)

    # ------------------------------------------------------------------ progress
    def get_job(self, request_id: str) -> dict:
        r = self._request("GET", f"/v1/jobs/{request_id}", headers={"X-Customer-Id": self.customer_id})
        return self._check(r)

    def get_manifest(self, request_id: str) -> dict:
        r = self._request("GET", f"/v1/jobs/{request_id}/manifest", headers={"X-Customer-Id": self.customer_id})
        return self._check(r)

    @staticmethod
    def poll_interval(eta_seconds: Optional[int]) -> float:
        """Poll often when the answer is near, rarely when it is far: a deep queue must not be
        hammered by every waiting client (a 100 ms poll storm measurably slowed the service)."""
        if eta_seconds is None:
            return 1.0
        return min(5.0, max(0.5, eta_seconds / 4))

    def wait_until_done(self, request_id: str, *, timeout: float = 300.0, on_progress: Optional[Callable[[dict], None]] = None) -> dict:
        """Block until every document is terminal (done/failed). For tasks and tests, not web views."""
        deadline = time.monotonic() + timeout
        while True:
            job = self.get_job(request_id)
            if on_progress:
                on_progress(job)
            if job.get("status") in ("done", "partial", "failed"):
                return job
            if time.monotonic() > deadline:
                raise TimeoutError(f"request {request_id} not finished after {timeout}s")
            self._sleep(self.poll_interval(job.get("etaSeconds")))

    # ------------------------------------------------------------------ verification / ops
    def verify(self, pdf_bytes: bytes, expected_content_hash: Optional[str] = None) -> dict:
        params = {"expected": expected_content_hash} if expected_content_hash else None
        r = self._request("POST", "/v1/verify", data=pdf_bytes, headers={"Content-Type": "application/pdf"}, params=params)
        return self._check(r)

    def metrics(self) -> dict:
        """Queue depth and recent counters from /metrics (Prometheus text) as a dict."""
        r = self._request("GET", "/metrics")
        out: dict[str, float] = {}
        for line in r.text.splitlines():
            if line and not line.startswith("#"):
                name, _, value = line.rpartition(" ")
                out[name] = float(value)
        return out

    def audit_ledger(self) -> dict:
        return self._check(self._request("GET", "/v1/ledger/verify"))


def _json(r: requests.Response) -> dict:
    try:
        v = r.json()
        return v if isinstance(v, dict) else {}
    except ValueError:
        return {}
