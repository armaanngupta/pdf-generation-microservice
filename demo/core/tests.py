"""Tests for the demo ERP: money, the snapshot, and the API views (with a fake PDF client).

Run (needs the compose Postgres):
    docker compose up -d postgres
    docker compose run --rm --no-deps erp python manage.py test -v 2
"""
import datetime as dt
import json
from unittest import mock

import pdf_client as pc
from django.test import SimpleTestCase, TestCase, TransactionTestCase

from . import money, seed as seeding, snapshot as snap, views
from .models import GenerationItem, Invoice, InvoiceItem, Party, PurchaseOrder
from .stress import StressRun


class MoneyTests(SimpleTestCase):
    def test_amount_in_words_indian_numbering(self):
        self.assertEqual(money.amount_in_words(0), "Zero Rupees Only")
        self.assertEqual(money.amount_in_words(100), "One Rupees Only")
        self.assertEqual(money.amount_in_words(10_000_000), "One Lakh Rupees Only")  # 1,00,000.00
        self.assertEqual(money.amount_in_words(15), "Zero Rupees and Fifteen Paise Only")
        self.assertEqual(
            money.amount_in_words(2_789_335_800),
            "Two Crore Seventy Eight Lakh Ninety Three Thousand Three Hundred Fifty Eight Rupees Only",
        )
        self.assertEqual(money.amount_in_words(12_345), "One Hundred Twenty Three Rupees and Forty Five Paise Only")

    def test_rounding_is_integer_half_up(self):
        self.assertEqual(money.taxable(3, 1_000, 0), 3_000)
        self.assertEqual(money.taxable(1, 333, 10), 300)  # 299.7 -> 300
        self.assertEqual(money.tax(1_005, 18), 181)  # 180.9 -> 181
        self.assertEqual(money.round_to_rupee(12_349), 12_300)
        self.assertEqual(money.round_to_rupee(12_350), 12_400)


class SeedTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        seeding.seed()

    def test_seed_shape_and_idempotence(self):
        self.assertEqual(Invoice.objects.count(), 123)
        self.assertEqual(PurchaseOrder.objects.count(), 62)
        self.assertEqual(Invoice.objects.get(number="INV/2026-27/000902").items.count(), 3500)
        self.assertFalse(seeding.seed()["seeded"], "a second seed must be a no-op")


class SnapshotTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        seeding.seed()
        cls.inv = Invoice.objects.filter(number__startswith="INV/2026-27/0001").first()
        cls.po = PurchaseOrder.objects.filter(number__startswith="PO/2026-27/0002").first()

    def test_documents_match_the_service_contract(self):
        s = snap.take_snapshot([("invoice", self.inv.id), ("po", self.po.id)])
        inv_doc, po_doc = s.documents
        self.assertEqual((inv_doc["documentType"], inv_doc["templateVersion"]), ("tax_invoice", "invoice-gst@0.1.0"))
        self.assertEqual((po_doc["documentType"], po_doc["templateVersion"]), ("purchase_order", "purchase-order@0.1.0"))
        d = inv_doc["data"]
        self.assertEqual(inv_doc["docId"], d["invoiceNo"])
        for it in d["items"]:
            for k in ("ratePaise", "taxablePaise", "cgstPaise", "sgstPaise", "totalPaise", "qty", "slNo"):
                self.assertIsInstance(it[k], int, k)
            self.assertEqual(it["totalPaise"], it["taxablePaise"] + it["cgstPaise"] + it["sgstPaise"])
        t = d["totals"]
        self.assertEqual(t["taxablePaise"], sum(i["taxablePaise"] for i in d["items"]))
        self.assertEqual(t["grandTotalPaise"] % 100, 0, "grand total is rounded to a whole rupee")
        self.assertEqual(t["grandTotalPaise"], t["taxablePaise"] + t["cgstPaise"] + t["sgstPaise"] + t["roundOffPaise"])
        self.assertTrue(d["amountInWords"].endswith("Only"))
        p = po_doc["data"]
        self.assertEqual(p["totals"]["gstPaise"], sum(i["gstPaise"] for i in p["items"]))
        self.assertEqual(p["buyer"]["name"], "Shree Ganesh Industrial Supplies Pvt. Ltd.")

    def test_provenance_records_when_and_which_versions(self):
        s = snap.take_snapshot([("invoice", self.inv.id)])
        pv = s.provenance
        self.assertIsNotNone(dt.datetime.fromisoformat(pv["capturedAt"]).utcoffset(), "capturedAt must carry an offset")
        self.assertEqual(set(pv["sourceVersions"]), {self.inv.number})
        self.assertTrue(pv["dbTxid"].isdigit())

    def test_a_snapshot_is_immutable_to_later_edits(self):
        s1 = snap.take_snapshot([("invoice", self.inv.id)])
        before = json.dumps(s1.documents, sort_keys=True)
        item = self.inv.items.first()
        item.qty += 7
        item.save()
        self.inv.save()
        self.assertEqual(json.dumps(s1.documents, sort_keys=True), before)
        s2 = snap.take_snapshot([("invoice", self.inv.id)])
        self.assertNotEqual(json.dumps(s2.documents, sort_keys=True), before, "a NEW snapshot sees the edit")

    def test_unknown_record_is_reported(self):
        with self.assertRaises(snap.RecordNotFound):
            snap.take_snapshot([("invoice", 10**9)])

    def test_order_is_preserved_for_bulk(self):
        ids = list(Invoice.objects.order_by("-id").values_list("id", flat=True)[:5])
        s = snap.take_snapshot([("invoice", i) for i in ids])
        self.assertEqual([r["id"] for r in s.refs], ids)


class IsolationTests(TransactionTestCase):
    """Needs a real transaction (not the test case's wrapper) to observe REPEATABLE READ."""

    def test_snapshot_runs_at_repeatable_read(self):
        party = Party.objects.create(name="X", gstin="27AAAAA0000A1Z5", state="Maharashtra", state_code="27", address_lines=["a"])
        inv = Invoice.objects.create(number="INV/T/1", date=dt.date(2026, 10, 1), buyer=party, place_of_supply="Maharashtra (27)")
        InvoiceItem.objects.create(invoice=inv, line_no=1, description="d", hsn="730090", qty=1, unit="NOS", rate_paise=1000)
        s = snap.take_snapshot([("invoice", inv.id)])
        self.assertEqual(s.isolation, "repeatable read")


class FakeClient:
    def __init__(self):
        self.calls = []
        self.raises = None

    def render_single(self, doc, prov, *, idempotency_key, wait_ms=3500, busy_retries=0):
        self.calls.append(("single", doc, prov, idempotency_key))
        if self.raises:
            raise self.raises
        return pc.RenderResult("ready", document_id="doc-1", download_url="http://pdf/x", content_hash="ab" * 32)

    def submit_bulk(self, documents, prov, *, idempotency_key, busy_retries=0):
        self.calls.append(("bulk", documents, prov, idempotency_key))
        if self.raises:
            raise self.raises
        return pc.RenderResult("accepted", request_id="req-1", eta_seconds=7)


class ViewTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        seeding.seed()
        cls.inv = Invoice.objects.filter(number__startswith="INV/2026-27/0001").first()

    def setUp(self):
        self.fake = FakeClient()
        p = mock.patch.object(views, "get_client", return_value=self.fake)
        p.start()
        self.addCleanup(p.stop)
        views._ACTIONS.clear()

    def post(self, path, body):
        return self.client.post(path, json.dumps(body), content_type="application/json")

    def test_records_list_filters_and_flags_large_documents(self):
        r = self.client.get("/erp/api/records?type=invoice").json()
        self.assertEqual(r["total"], 123)
        huge = [x for x in r["rows"] if x["items"] >= 3000]
        self.assertEqual(len(huge), 1)
        self.assertTrue(huge[0]["tooLarge"] and huge[0]["heavy"])
        self.assertTrue(all(x["totalPaise"] > 0 for x in r["rows"][:20]))
        q = self.client.get("/erp/api/records?type=invoice&q=" + self.inv.number).json()
        self.assertEqual([x["number"] for x in q["rows"]], [self.inv.number])
        self.assertEqual(self.client.get("/erp/api/records?type=nope").status_code, 400)

    def test_single_generation_sends_a_snapshot_with_the_action_id_as_the_idempotency_key(self):
        r = self.post("/erp/api/generate/single", {"type": "invoice", "id": self.inv.id, "actionId": "action-12345"})
        self.assertEqual(r.status_code, 200, r.content)
        j = r.json()
        self.assertEqual((j["state"], j["documentId"], j["contentHash"]), ("ready", "doc-1", "ab" * 32))
        self.assertIn("snapshotMs", j["timings"])
        kind, doc, prov, key = self.fake.calls[0]
        self.assertEqual((kind, key, doc["docId"]), ("single", "action-12345", self.inv.number))
        self.assertIn(self.inv.number, prov["sourceVersions"])

    def test_a_retry_of_the_same_action_sends_the_click_time_data_even_after_an_edit(self):
        a = {"type": "invoice", "id": self.inv.id, "actionId": "action-retry-1"}
        self.post("/erp/api/generate/single", a)
        self.client.patch(f"/erp/api/records/invoice/{self.inv.id}", json.dumps({"qtyLine1": 999}), content_type="application/json")
        r2 = self.post("/erp/api/generate/single", a)
        self.assertTrue(r2.json()["snapshotReused"])
        first, second = self.fake.calls
        self.assertEqual(json.dumps(first[1], sort_keys=True), json.dumps(second[1], sort_keys=True))
        self.assertEqual(first[2], second[2], "same provenance too, or the service would answer 409")
        # ...while a NEW action sees the edit.
        self.post("/erp/api/generate/single", {**a, "actionId": "action-new-2"})
        self.assertEqual(self.fake.calls[2][1]["data"]["items"][0]["qty"], 999)

    def test_editing_a_record_after_generation_marks_it_stale(self):
        self.post("/erp/api/generate/single", {"type": "invoice", "id": self.inv.id, "actionId": "action-stale-1"})
        row = lambda: next(x for x in self.client.get("/erp/api/records?type=invoice&q=" + self.inv.number).json()["rows"])
        self.assertFalse(row()["stale"])
        self.assertIsNotNone(row()["lastGeneratedAt"])
        self.client.patch(f"/erp/api/records/invoice/{self.inv.id}", json.dumps({"place_of_supply": "Gujarat (24)"}), content_type="application/json")
        self.assertTrue(row()["stale"], "the PDF no longer matches the record")
        self.assertEqual(GenerationItem.objects.filter(number=self.inv.number).count(), 1)

    def test_service_conditions_become_distinct_http_answers(self):
        body = {"type": "invoice", "id": self.inv.id, "actionId": "action-err-1"}
        self.fake.raises = pc.ServiceBusy(17, "bulk")
        r = self.post("/erp/api/generate/single", body)
        self.assertEqual((r.status_code, r.json()["retryAfterSeconds"], r["Retry-After"]), (429, 17, "17"))
        self.fake.raises = pc.Rejected("document_too_large", "3500 rows", "INV-X")
        self.assertEqual(self.post("/erp/api/generate/single", body).status_code, 422)
        self.fake.raises = pc.Unavailable("down")
        r = self.post("/erp/api/generate/single", body)
        self.assertEqual(r.status_code, 503)
        self.assertIn("ERP is unaffected", r.json()["message"])
        self.assertEqual(GenerationItem.objects.count(), 0, "failed submissions must not be recorded as generated")

    def test_bulk_validation_and_submission(self):
        ids = list(Invoice.objects.values_list("id", flat=True)[:3])
        r = self.post("/erp/api/generate/bulk", {"actionId": "action-bulk-1", "items": [{"type": "invoice", "id": i} for i in ids]})
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual((r.json()["total"], r.json()["etaSeconds"]), (3, 7))
        self.assertEqual(len(self.fake.calls[0][1]), 3)
        many = [{"type": "invoice", "id": 1}] * 101
        self.assertEqual(self.post("/erp/api/generate/bulk", {"actionId": "action-bulk-2", "items": many}).status_code, 400)
        self.assertEqual(self.post("/erp/api/generate/bulk", {"actionId": "x", "items": []}).status_code, 400)
        self.assertEqual(self.post("/erp/api/generate/single", {"type": "invoice", "id": 1}).status_code, 400, "actionId is required")


class StressValidationTests(SimpleTestCase):
    def test_bounds_are_enforced(self):
        s = StressRun()
        for bad in (dict(singles_per_min=5000, bulk_per_min=0, bulk_size=1, seconds=5),
                    dict(singles_per_min=10, bulk_per_min=0, bulk_size=500, seconds=5),
                    dict(singles_per_min=10, bulk_per_min=0, bulk_size=1, seconds=500),
                    dict(singles_per_min=0, bulk_per_min=0, bulk_size=1, seconds=5)):
            with self.assertRaises(ValueError):
                s.start(**bad)
