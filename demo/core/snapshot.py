"""The Django side of data consistency (assignment constraint 4, the "87th PDF").

``take_snapshot`` reads EVERY requested document in ONE short transaction, at REPEATABLE READ,
so document #1 and document #87 come from the same instant even if users edit records
concurrently. The result is sent to the PDF service, which renders from that immutable copy and
never reads ERP tables. The record versions at snapshot time are kept so the UI can later flag a
PDF as stale ("source changed after this PDF was generated").
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Iterable

from django.conf import settings
from django.db import connection, transaction
from django.utils import timezone

from . import money
from .models import Invoice, PurchaseOrder

INVOICE_TEMPLATE = "invoice-gst@0.1.0"
PO_TEMPLATE = "purchase-order@0.1.0"
INVOICE_TERMS = [
    "Goods once sold will not be taken back or exchanged.",
    "Interest @ 18% p.a. will be charged on overdue payments.",
    "Subject to Pune jurisdiction only.",
    "This is a computer generated invoice.",
]


class RecordNotFound(Exception):
    pass


@dataclass
class Snapshot:
    documents: list[dict]
    provenance: dict
    refs: list[dict]  # [{type, id, number, updated_at}]
    isolation: str
    rows: int
    took_ms: float = 0.0
    extra: dict = field(default_factory=dict)


def _party(p) -> dict:
    return {"name": p.name, "gstin": p.gstin, "addressLines": list(p.address_lines), "state": p.state, "stateCode": p.state_code}


def invoice_data(inv: Invoice) -> dict:
    items, tot_taxable, tot_cgst = [], 0, 0
    for it in inv.items.all():
        t = money.taxable(it.qty, it.rate_paise, it.discount_pct)
        half = (t * it.gst_rate_pct + 100) // 200  # CGST == SGST == half of the GST
        items.append({
            "slNo": it.line_no, "description": it.description, "hsn": it.hsn, "qty": it.qty, "unit": it.unit,
            "ratePaise": it.rate_paise, "discountPct": it.discount_pct, "taxablePaise": t,
            "cgstRatePct": it.gst_rate_pct / 2, "cgstPaise": half, "sgstRatePct": it.gst_rate_pct / 2, "sgstPaise": half,
            "totalPaise": t + 2 * half,
        })
        tot_taxable += t
        tot_cgst += half
    gross = tot_taxable + 2 * tot_cgst
    grand = money.round_to_rupee(gross)
    return {
        "invoiceNo": inv.number,
        "invoiceDate": inv.date.isoformat(),
        "placeOfSupply": inv.place_of_supply,
        "seller": settings.OUR_COMPANY,
        "buyer": _party(inv.buyer),
        "items": items,
        "totals": {"taxablePaise": tot_taxable, "cgstPaise": tot_cgst, "sgstPaise": tot_cgst,
                   "roundOffPaise": grand - gross, "grandTotalPaise": grand},
        "amountInWords": money.amount_in_words(grand),
        "bank": settings.OUR_BANK,
        "terms": INVOICE_TERMS,
    }


def po_data(po: PurchaseOrder) -> dict:
    items, tot_taxable, tot_gst = [], 0, 0
    for it in po.items.all():
        t = money.taxable(it.qty, it.rate_paise, it.discount_pct)
        g = money.tax(t, it.gst_rate_pct)
        items.append({
            "slNo": it.line_no, "description": it.description, "hsn": it.hsn, "qty": it.qty, "unit": it.unit,
            "ratePaise": it.rate_paise, "discountPct": it.discount_pct, "taxablePaise": t,
            "gstRatePct": it.gst_rate_pct, "gstPaise": g, "totalPaise": t + g,
        })
        tot_taxable += t
        tot_gst += g
    gross = tot_taxable + tot_gst
    grand = money.round_to_rupee(gross)
    our = settings.OUR_COMPANY
    return {
        "poNo": po.number,
        "poDate": po.date.isoformat(),
        "expectedDelivery": po.expected_delivery.isoformat(),
        "buyer": our,
        "vendor": _party(po.vendor),
        "shipToLines": list(our["addressLines"]) + ["Attn: Stores"],
        "items": items,
        "totals": {"taxablePaise": tot_taxable, "gstPaise": tot_gst, "roundOffPaise": grand - gross, "grandTotalPaise": grand},
        "amountInWords": money.amount_in_words(grand),
        "paymentTerms": po.payment_terms,
        "deliveryTerms": po.delivery_terms,
        "notes": list(po.notes),
        "preparedBy": po.prepared_by,
    }


def take_snapshot(refs: Iterable[tuple[str, int]]) -> Snapshot:
    """refs: [('invoice', 12), ('po', 3), ...] in the order they should appear in the bulk."""
    refs = list(refs)
    t0 = time.perf_counter()
    inv_ids = [i for t, i in refs if t == "invoice"]
    po_ids = [i for t, i in refs if t == "po"]

    # SET TRANSACTION must be the first statement of the transaction; if a caller already holds an
    # outer transaction (e.g. a test case) we inherit its isolation instead of failing.
    fresh = not connection.in_atomic_block
    with transaction.atomic():
        if fresh:
            with connection.cursor() as cur:
                cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        with connection.cursor() as cur:
            cur.execute("SELECT txid_current(), current_setting('transaction_isolation')")
            txid, isolation = cur.fetchone()
        captured_at = timezone.localtime()
        invs = {o.id: o for o in Invoice.objects.filter(id__in=inv_ids).select_related("buyer").prefetch_related("items")}
        pos = {o.id: o for o in PurchaseOrder.objects.filter(id__in=po_ids).select_related("vendor").prefetch_related("items")}

        documents, out_refs, source_versions, rows = [], [], {}, 0
        for rtype, rid in refs:
            obj = (invs if rtype == "invoice" else pos).get(rid)
            if obj is None:
                raise RecordNotFound(f"{rtype} {rid} does not exist")
            if rtype == "invoice":
                data, dtype, version = invoice_data(obj), "tax_invoice", INVOICE_TEMPLATE
            else:
                data, dtype, version = po_data(obj), "purchase_order", PO_TEMPLATE
            documents.append({"docId": obj.number, "documentType": dtype, "templateVersion": version, "data": data})
            out_refs.append({"type": rtype, "id": rid, "number": obj.number, "updated_at": obj.updated_at})
            source_versions[obj.number] = obj.updated_at.isoformat()
            rows += len(data["items"])

    return Snapshot(
        documents=documents,
        provenance={"capturedAt": captured_at.isoformat(), "dbTxid": str(txid), "sourceVersions": source_versions},
        refs=out_refs,
        isolation=isolation,
        rows=rows,
        took_ms=(time.perf_counter() - t0) * 1000,
    )
