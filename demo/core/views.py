"""JSON API for the demo single-page UI.

These views are what the real ERP's views would look like: take a snapshot, call the PDF service
through ``pdf_client``, and relay progress. The service token never reaches the browser.
"""
from __future__ import annotations

import json
import threading
import time

import pdf_client as pc
from django.conf import settings
from django.db.models import BigIntegerField, Count, ExpressionWrapper, F, Sum
from django.http import HttpRequest, HttpResponse, JsonResponse
from django.shortcuts import render
from django.utils import timezone
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_http_methods

from . import snapshot as snap
from .models import Generation, GenerationItem, Invoice, InvoiceItem, PurchaseOrder, PurchaseOrderItem
from .stress import STRESS

# ---- the PDF client (one per thread: requests.Session is not guaranteed thread-safe) -----------
_local = threading.local()


def get_client() -> pc.PdfClient:
    c = getattr(_local, "client", None)
    if c is None:
        c = pc.PdfClient(settings.PDF_SERVICE_URL, settings.PDF_SERVICE_TOKEN, settings.PDF_CUSTOMER_ID)
        _local.client = c
    return c


# ---- per-user-action snapshot cache ------------------------------------------------------------
# A retry of the SAME user action (e.g. after a 429) must send the SAME body, or the service
# rightly answers 409. So the snapshot is taken once per action and reused: the PDF then reflects
# the data as of the click, not as of the retry.
_ACTIONS: dict[str, tuple[float, snap.Snapshot]] = {}
_ACTIONS_LOCK = threading.Lock()
_ACTION_TTL_S = 900


def _snapshot_for_action(action_id: str, refs: list[tuple[str, int]]) -> tuple[snap.Snapshot, bool]:
    now = time.monotonic()
    with _ACTIONS_LOCK:
        for k in [k for k, (t, _) in _ACTIONS.items() if now - t > _ACTION_TTL_S]:
            del _ACTIONS[k]
        hit = _ACTIONS.get(action_id)
    if hit:
        return hit[1], True
    s = snap.take_snapshot(refs)
    with _ACTIONS_LOCK:
        _ACTIONS[action_id] = (now, s)
    return s, False


# ---- helpers -----------------------------------------------------------------------------------
def _body(request: HttpRequest) -> dict:
    try:
        v = json.loads(request.body or b"{}")
        return v if isinstance(v, dict) else {}
    except ValueError:
        return {}


def _service_error(e: Exception) -> JsonResponse:
    if isinstance(e, pc.ServiceBusy):
        r = JsonResponse({"busy": True, "retryAfterSeconds": e.retry_after, "scope": e.scope}, status=429)
        r["Retry-After"] = str(e.retry_after)
        return r
    if isinstance(e, pc.Rejected):
        return JsonResponse({"rejected": True, "code": e.code, "message": e.message, "docId": e.doc_id}, status=422)
    if isinstance(e, pc.Conflict):
        return JsonResponse({"conflict": True, "message": str(e)}, status=409)
    if isinstance(e, pc.Unavailable):
        # The ERP keeps working; only PDF generation is degraded.
        return JsonResponse({"unavailable": True, "message": "The PDF service is unavailable. The ERP is unaffected; try again shortly."}, status=503)
    return JsonResponse({"error": str(e)}, status=502)


MODELS = {"invoice": (Invoice, InvoiceItem, "buyer", "items"), "po": (PurchaseOrder, PurchaseOrderItem, "vendor", "items")}


def _persist_generation(action_id: str, kind: str, request_id: str, s: snap.Snapshot) -> None:
    gen, created = Generation.objects.get_or_create(
        action_id=action_id,
        defaults={"kind": kind, "request_id": request_id or "", "captured_at": s.provenance["capturedAt"]},
    )
    if not created and request_id and not gen.request_id:
        gen.request_id = request_id
        gen.save(update_fields=["request_id"])
    if created:
        GenerationItem.objects.bulk_create([
            GenerationItem(generation=gen, record_type=r["type"], record_id=r["id"], number=r["number"], source_updated_at=r["updated_at"])
            for r in s.refs
        ])


# ---- pages / config ------------------------------------------------------------------------------
def index(request: HttpRequest) -> HttpResponse:
    return render(request, "index.html", {"pdf_public_url": settings.PDF_SERVICE_PUBLIC_URL, "company": settings.OUR_COMPANY["name"]})


def config(request: HttpRequest) -> JsonResponse:
    return JsonResponse({"company": settings.OUR_COMPANY["name"], "pdfServicePublicUrl": settings.PDF_SERVICE_PUBLIC_URL, "maxBulk": 100, "targetMs": 5000})


# ---- records ---------------------------------------------------------------------------------------
@require_http_methods(["GET"])
def records_list(request: HttpRequest) -> JsonResponse:
    rtype = request.GET.get("type", "invoice")
    if rtype not in MODELS:
        return JsonResponse({"error": "type must be invoice or po"}, status=400)
    model, _item, party_field, _ = MODELS[rtype]
    q = (request.GET.get("q") or "").strip()
    qs = model.objects.select_related(party_field).annotate(
        n_items=Count("items"),
        total=Sum(ExpressionWrapper(
            F("items__qty") * F("items__rate_paise") * (100 - F("items__discount_pct")) * (100 + F("items__gst_rate_pct")),
            output_field=BigIntegerField())),
    ).order_by("-date", "-id")
    if q:
        from django.db.models import Q
        qs = qs.filter(Q(number__icontains=q) | Q(**{f"{party_field}__name__icontains": q}))
    rows = list(qs[:400])
    ids = [r.id for r in rows]
    latest: dict[int, GenerationItem] = {}
    for gi in GenerationItem.objects.filter(record_type=rtype, record_id__in=ids).select_related("generation").order_by("-id"):
        latest.setdefault(gi.record_id, gi)
    out = []
    for r in rows:
        gi = latest.get(r.id)
        out.append({
            "type": rtype, "id": r.id, "number": r.number, "party": getattr(r, party_field).name,
            "date": r.date.isoformat(), "items": r.n_items, "totalPaise": int((r.total or 0) // 10000),
            "updatedAt": r.updated_at.isoformat(),
            "lastGeneratedAt": gi.generation.created_at.isoformat() if gi else None,
            "stale": bool(gi and r.updated_at > gi.source_updated_at),
            "tooLarge": r.n_items > 3000, "heavy": r.n_items >= 1000,
        })
    return JsonResponse({"rows": out, "total": len(out)})


@csrf_exempt
@require_http_methods(["GET", "PATCH"])
def record_detail(request: HttpRequest, rtype: str, rid: int) -> JsonResponse:
    if rtype not in MODELS:
        return JsonResponse({"error": "unknown type"}, status=400)
    model = MODELS[rtype][0]
    try:
        obj = model.objects.prefetch_related("items").get(pk=rid)
    except model.DoesNotExist:
        return JsonResponse({"error": "not found"}, status=404)
    field = "place_of_supply" if rtype == "invoice" else "payment_terms"
    if request.method == "PATCH":
        b = _body(request)
        items = list(obj.items.all()[:1])
        if "qtyLine1" in b and items:
            q = int(b["qtyLine1"])
            if not 1 <= q <= 100000:
                return JsonResponse({"error": "qtyLine1 out of range"}, status=400)
            items[0].qty = q
            items[0].save(update_fields=["qty"])
        if field in b and isinstance(b[field], str):
            setattr(obj, field, b[field][:300])
        obj.save()  # bumps updated_at: this is what makes earlier PDFs "stale"
    first = obj.items.all()[:3]
    return JsonResponse({
        "type": rtype, "id": obj.id, "number": obj.number, "updatedAt": obj.updated_at.isoformat(),
        "itemsCount": obj.items.count(), field: getattr(obj, field),
        "firstItems": [{"lineNo": i.line_no, "description": i.description, "qty": i.qty, "ratePaise": i.rate_paise} for i in first],
    })


# ---- generation -------------------------------------------------------------------------------------
def _ref(item: dict) -> tuple[str, int]:
    t, i = item.get("type"), item.get("id")
    if t not in MODELS or not isinstance(i, int):
        raise ValueError("each item needs type (invoice|po) and integer id")
    return t, i


@csrf_exempt
@require_http_methods(["POST"])
def generate_single(request: HttpRequest) -> JsonResponse:
    b = _body(request)
    action_id = str(b.get("actionId") or "")
    if len(action_id) < 8:
        return JsonResponse({"error": "actionId (>= 8 chars) is required: it is the idempotency key"}, status=400)
    try:
        refs = [_ref(b)]
        s, reused = _snapshot_for_action(action_id, refs)
    except (ValueError, snap.RecordNotFound) as e:
        return JsonResponse({"error": str(e)}, status=400)
    t0 = time.perf_counter()
    try:
        res = get_client().render_single(
            s.documents[0], s.provenance, idempotency_key=action_id, wait_ms=int(b.get("waitMs") or 3500))
    except pc.PdfServiceError as e:
        return _service_error(e)
    service_ms = (time.perf_counter() - t0) * 1000
    _persist_generation(action_id, "single", res.request_id or "", s)
    return JsonResponse({
        "actionId": action_id, "kind": "single", "state": res.state, "requestId": res.request_id,
        "documentId": res.document_id, "downloadUrl": res.download_url, "contentHash": res.content_hash,
        "etaSeconds": res.eta_seconds, "capturedAt": s.provenance["capturedAt"], "rows": s.rows,
        "snapshotReused": reused, "isolation": s.isolation,
        "timings": {"snapshotMs": round(s.took_ms, 1), "serviceMs": round(service_ms, 1)},
    })


@csrf_exempt
@require_http_methods(["POST"])
def generate_bulk(request: HttpRequest) -> JsonResponse:
    b = _body(request)
    action_id = str(b.get("actionId") or "")
    items = b.get("items")
    if len(action_id) < 8 or not isinstance(items, list) or not 1 <= len(items) <= 100:
        return JsonResponse({"error": "actionId and 1..100 items are required"}, status=400)
    try:
        refs = [_ref(i) for i in items]
        s, reused = _snapshot_for_action(action_id, refs)
    except (ValueError, snap.RecordNotFound) as e:
        return JsonResponse({"error": str(e)}, status=400)
    t0 = time.perf_counter()
    try:
        res = get_client().submit_bulk(s.documents, s.provenance, idempotency_key=action_id)
    except pc.PdfServiceError as e:
        return _service_error(e)
    service_ms = (time.perf_counter() - t0) * 1000
    _persist_generation(action_id, "bulk", res.request_id or "", s)
    return JsonResponse({
        "actionId": action_id, "kind": "bulk", "state": "accepted", "requestId": res.request_id, "etaSeconds": res.eta_seconds,
        "total": len(s.documents), "rows": s.rows, "capturedAt": s.provenance["capturedAt"], "snapshotReused": reused,
        "isolation": s.isolation, "timings": {"snapshotMs": round(s.took_ms, 1), "serviceMs": round(service_ms, 1)},
    })


@require_http_methods(["GET"])
def generation_status(request: HttpRequest, action_id: str) -> JsonResponse:
    try:
        gen = Generation.objects.get(action_id=action_id)
    except Generation.DoesNotExist:
        return JsonResponse({"error": "unknown generation"}, status=404)
    if not gen.request_id:
        return JsonResponse({"error": "not submitted yet"}, status=409)
    t0 = time.perf_counter()
    try:
        job = get_client().get_job(gen.request_id)
    except pc.PdfServiceError as e:
        return _service_error(e)
    stale = {}
    for gi in gen.items.all():
        model = MODELS[gi.record_type][0]
        cur = model.objects.filter(pk=gi.record_id).values_list("updated_at", flat=True).first()
        stale[gi.number] = bool(cur and cur > gi.source_updated_at)
    for j in job.get("jobs", []):
        j["stale"] = stale.get(j.get("docId"), False)
    return JsonResponse({
        "generation": {"actionId": gen.action_id, "kind": gen.kind, "capturedAt": gen.captured_at.isoformat()},
        "job": job, "serviceMs": round((time.perf_counter() - t0) * 1000, 1),
    })


@require_http_methods(["GET"])
def generation_manifest(request: HttpRequest, action_id: str) -> JsonResponse:
    try:
        gen = Generation.objects.get(action_id=action_id)
        return JsonResponse(get_client().get_manifest(gen.request_id))
    except Generation.DoesNotExist:
        return JsonResponse({"error": "unknown generation"}, status=404)
    except pc.PdfServiceError as e:
        return _service_error(e)


# ---- verification / ops -----------------------------------------------------------------------------
@csrf_exempt
@require_http_methods(["POST"])
def verify(request: HttpRequest) -> JsonResponse:
    expected = request.GET.get("expected") or None
    try:
        return JsonResponse(get_client().verify(request.body, expected))
    except pc.PdfServiceError as e:
        return _service_error(e)


@require_http_methods(["GET"])
def ops(request: HttpRequest) -> JsonResponse:
    t0 = time.perf_counter()
    try:
        m = get_client().metrics()
        out = {
            "reachable": True, "latencyMs": round((time.perf_counter() - t0) * 1000, 1),
            "queue": {"interactive": int(m.get('pdf_queue_depth{lane="interactive"}', 0)), "bulk": int(m.get('pdf_queue_depth{lane="bulk"}', 0))},
            "rendered1h": int(m.get("pdf_jobs_rendered_1h", 0)), "failed1h": int(m.get("pdf_jobs_failed_1h", 0)),
        }
        if request.GET.get("audit"):
            out["ledger"] = get_client().audit_ledger()
        return JsonResponse(out)
    except pc.Unavailable:
        return JsonResponse({"reachable": False}, status=200)
    except pc.PdfServiceError as e:
        return _service_error(e)


# ---- stress ------------------------------------------------------------------------------------------
@csrf_exempt
@require_http_methods(["POST"])
def stress_start(request: HttpRequest) -> JsonResponse:
    b = _body(request)
    try:
        STRESS.start(
            singles_per_min=int(b.get("singlesPerMin", 1000)), bulk_per_min=int(b.get("bulkPerMin", 10)),
            bulk_size=int(b.get("bulkSize", 100)), seconds=int(b.get("seconds", 10)))
    except ValueError as e:
        return JsonResponse({"error": str(e)}, status=400)
    except RuntimeError as e:
        return JsonResponse({"error": str(e)}, status=409)
    return JsonResponse(STRESS.status())


@csrf_exempt
@require_http_methods(["POST"])
def stress_stop(request: HttpRequest) -> JsonResponse:
    STRESS.stop()
    return JsonResponse(STRESS.status())


@require_http_methods(["GET"])
def stress_status(request: HttpRequest) -> JsonResponse:
    return JsonResponse(STRESS.status())
