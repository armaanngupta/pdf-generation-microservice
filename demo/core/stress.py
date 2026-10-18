"""Stress runner: fire the assignment's stated peak at the PDF service and watch the queue.

Runs in background threads of the demo server. It uses unique copies of real ERP documents (so
every request is a genuine render, not a cache hit) and measures what a client would see:
how fast the service ANSWERS, how deep the queue gets, what is rejected (429), and how long
completion takes. Completion latency is sampled (1 in 8 singles) to avoid a poll storm.
"""
from __future__ import annotations

import copy
import random
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor

import pdf_client as pc
from django.conf import settings
from django.utils import timezone

from . import snapshot as snap
from .models import Invoice, PurchaseOrder

_tl = threading.local()


def _client() -> pc.PdfClient:
    c = getattr(_tl, "c", None)
    if c is None:
        c = pc.PdfClient(settings.PDF_SERVICE_URL, settings.PDF_SERVICE_TOKEN, settings.PDF_CUSTOMER_ID, timeout=30)
        _tl.c = c
    return c


def _pct(xs: list[float], p: float):
    if not xs:
        return None
    s = sorted(xs)
    return s[min(len(s) - 1, max(0, int(-(-p / 100 * len(s) // 1)) - 1))]


def _poisson_offsets(per_min: float, seconds: float, rng: random.Random) -> list[float]:
    out, t = [], 0.0
    if per_min <= 0:
        return out
    while True:
        t += rng.expovariate(per_min / 60.0)
        if t > seconds:
            return out
        out.append(t)


class StressRun:
    MAX_DRAIN_S = 900

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._stop = threading.Event()
        self._reset()

    def _reset(self) -> None:
        self.state = "idle"  # idle | running | draining | finished | stopped
        self.params: dict = {}
        self.t0 = 0.0
        self.arrivals_ended_at: float | None = None
        self.drained_at: float | None = None
        self.counts = dict(single_sent=0, single_ready=0, single_queued=0, single_busy=0, single_failed=0,
                           bulk_sent=0, bulk_accepted=0, bulk_busy=0, bulk_failed=0, bulk_docs_accepted=0, bulk_docs_rejected=0)
        self.answer_ms: list[float] = []
        self.completion_ms: list[float] = []
        self.bulk_completion_s: list[float] = []
        self.series: list[list[float]] = []  # [t, interactive, bulk, rendered_1h]
        self.peak_depth = 0
        self.tracked: list[tuple[str, float, str]] = []  # (request_id, submitted_monotonic, kind)

    # ------------------------------------------------------------------ control
    def start(self, *, singles_per_min: int, bulk_per_min: int, bulk_size: int, seconds: int) -> None:
        if not (0 <= singles_per_min <= 2000 and 0 <= bulk_per_min <= 30 and 1 <= bulk_size <= 100 and 1 <= seconds <= 120):
            raise ValueError("singlesPerMin 0..2000, bulkPerMin 0..30, bulkSize 1..100, seconds 1..120")
        if singles_per_min == 0 and bulk_per_min == 0:
            raise ValueError("nothing to send")
        with self._lock:
            if self.state in ("running", "draining"):
                raise RuntimeError("a stress run is already in progress")
            self._reset()
            self._stop.clear()
            self.params = dict(singlesPerMin=singles_per_min, bulkPerMin=bulk_per_min, bulkSize=bulk_size, seconds=seconds)
            self.state = "running"
            self.t0 = time.monotonic()
        base = self._base_documents()
        threading.Thread(target=self._run, args=(base,), daemon=True).start()

    def stop(self) -> None:
        self._stop.set()

    @staticmethod
    def _base_documents() -> list[dict]:
        """A pool of small real documents to clone with unique numbers."""
        from django.db.models import Count
        inv = list(Invoice.objects.annotate(n=Count("items")).filter(n__lte=30).values_list("id", flat=True)[:30])
        po = list(PurchaseOrder.objects.annotate(n=Count("items")).filter(n__lte=30).values_list("id", flat=True)[:10])
        refs = [("invoice", i) for i in inv] + [("po", i) for i in po]
        return snap.take_snapshot(refs).documents

    # ------------------------------------------------------------------ worker threads
    def _doc(self, base: list[dict], n: int) -> dict:
        d = copy.deepcopy(base[n % len(base)])
        key = "invoiceNo" if "invoiceNo" in d["data"] else "poNo"
        d["data"][key] = f"{d['data'][key]}-S{n}"
        d["docId"] = d["data"][key]
        return d

    def _run(self, base: list[dict]) -> None:
        rng = random.Random()
        p = self.params
        seconds = p["seconds"]
        singles = _poisson_offsets(p["singlesPerMin"], seconds, rng)
        bulks = [i * 60.0 / p["bulkPerMin"] for i in range(int(p["bulkPerMin"] * seconds / 60 + 0.999))] if p["bulkPerMin"] else []
        events = sorted([(t, "s") for t in singles] + [(t, "b") for t in bulks])
        threading.Thread(target=self._sampler, daemon=True).start()
        threading.Thread(target=self._tracker, daemon=True).start()
        pool = ThreadPoolExecutor(max_workers=96)
        n = 0
        for at, kind in events:
            if self._stop.is_set():
                break
            delay = self.t0 + at - time.monotonic()
            if delay > 0:
                self._stop.wait(delay)
            n += 1
            pool.submit(self._single if kind == "s" else self._bulk, base, n)
        with self._lock:
            self.arrivals_ended_at = time.monotonic() - self.t0
            if self.state == "running":
                self.state = "draining"
        pool.shutdown(wait=True)
        # drain: queue empty and tracked requests complete
        quiet = 0
        while not self._stop.is_set() and time.monotonic() - self.t0 < seconds + self.MAX_DRAIN_S:
            with self._lock:
                depth = self.series[-1][1] + self.series[-1][2] if self.series else 1
                pending = len(self.tracked)
            quiet = quiet + 1 if depth == 0 and pending == 0 else 0
            if quiet >= 2:
                break
            time.sleep(1)
        with self._lock:
            self.drained_at = time.monotonic() - self.t0
            self.state = "stopped" if self._stop.is_set() else "finished"

    def _inc(self, k: str, n: int = 1) -> None:
        with self._lock:
            self.counts[k] += n

    def _single(self, base: list[dict], n: int) -> None:
        self._inc("single_sent")
        doc = self._doc(base, n)
        t = time.monotonic()
        try:
            r = _client().render_single(doc, {"capturedAt": timezone.localtime().isoformat()}, idempotency_key=uuid.uuid4().hex, wait_ms=3500)
        except pc.ServiceBusy:
            self._inc("single_busy")
            return
        except pc.PdfServiceError:
            self._inc("single_failed")
            return
        ms = (time.monotonic() - t) * 1000
        with self._lock:
            self.answer_ms.append(ms)
            if r.state == "ready":
                self.counts["single_ready"] += 1
                self.completion_ms.append(ms)
            else:
                self.counts["single_queued"] += 1
                if n % 8 == 0 and r.request_id:
                    self.tracked.append((r.request_id, t, "single"))

    def _bulk(self, base: list[dict], n: int) -> None:
        self._inc("bulk_sent")
        size = self.params["bulkSize"]
        docs = [self._doc(base, n * 1000 + i) for i in range(size)]
        t = time.monotonic()
        try:
            r = _client().submit_bulk(docs, {"capturedAt": timezone.localtime().isoformat()}, idempotency_key=uuid.uuid4().hex)
        except pc.ServiceBusy:
            self._inc("bulk_busy")
            self._inc("bulk_docs_rejected", size)
            return
        except pc.PdfServiceError:
            self._inc("bulk_failed")
            return
        with self._lock:
            self.counts["bulk_accepted"] += 1
            self.counts["bulk_docs_accepted"] += size
            if r.request_id:
                self.tracked.append((r.request_id, t, "bulk"))

    def _sampler(self) -> None:
        c = pc.PdfClient(settings.PDF_SERVICE_URL, settings.PDF_SERVICE_TOKEN, settings.PDF_CUSTOMER_ID, timeout=10)
        while self.state in ("running", "draining") and not self._stop.is_set():
            try:
                m = c.metrics()
                i, b = int(m.get('pdf_queue_depth{lane="interactive"}', 0)), int(m.get('pdf_queue_depth{lane="bulk"}', 0))
                with self._lock:
                    self.series.append([round(time.monotonic() - self.t0, 1), i, b, int(m.get("pdf_jobs_rendered_1h", 0))])
                    del self.series[:-900]
                    self.peak_depth = max(self.peak_depth, i + b)
            except pc.PdfServiceError:
                pass
            time.sleep(1)

    def _tracker(self) -> None:
        c = pc.PdfClient(settings.PDF_SERVICE_URL, settings.PDF_SERVICE_TOKEN, settings.PDF_CUSTOMER_ID, timeout=10)
        while self.state in ("running", "draining") and not self._stop.is_set():
            with self._lock:
                batch = list(self.tracked[:40])
            for item in batch:
                rid, t, kind = item
                try:
                    job = c.get_job(rid)
                except pc.PdfServiceError:
                    continue
                done = job.get("status") in ("done", "partial", "failed")
                if kind == "bulk":
                    done = done and (job.get("bundle", {}).get("state") in ("ready", "unavailable", "failed"))
                if done:
                    with self._lock:
                        if item in self.tracked:
                            self.tracked.remove(item)
                        (self.completion_ms if kind == "single" else self.bulk_completion_s).append(
                            (time.monotonic() - t) * (1000 if kind == "single" else 1))
            time.sleep(1.5)

    # ------------------------------------------------------------------ report
    def status(self) -> dict:
        with self._lock:
            now = time.monotonic() - self.t0 if self.t0 else 0
            ser = self.series
            rate = None
            if len(ser) >= 6:
                a, z = ser[-6], ser[-1]
                if z[0] > a[0]:
                    rate = round((z[3] - a[3]) / (z[0] - a[0]) * 60)
            last = ser[-1] if ser else [0, 0, 0, 0]
            return {
                "state": self.state, "params": self.params, "elapsedS": round(now, 1),
                "arrivalsEndedAtS": self.arrivals_ended_at and round(self.arrivals_ended_at, 1),
                "drainedAtS": self.drained_at and round(self.drained_at, 1),
                "drainSeconds": (round(self.drained_at - self.arrivals_ended_at, 1) if self.drained_at and self.arrivals_ended_at else None),
                "counts": dict(self.counts),
                "queue": {"interactive": last[1], "bulk": last[2], "peak": self.peak_depth},
                "renderRatePerMin": rate,
                "answerMs": {"n": len(self.answer_ms), "p50": _pct(self.answer_ms, 50), "p95": _pct(self.answer_ms, 95), "max": max(self.answer_ms, default=None)},
                "completionMs": {"n": len(self.completion_ms), "p50": _pct(self.completion_ms, 50), "p95": _pct(self.completion_ms, 95), "max": max(self.completion_ms, default=None)},
                "bulkCompletionS": {"n": len(self.bulk_completion_s), "p50": _pct(self.bulk_completion_s, 50), "max": max(self.bulk_completion_s, default=None)},
                "trackedPending": len(self.tracked),
                "series": ser[-300:],
            }


STRESS = StressRun()
