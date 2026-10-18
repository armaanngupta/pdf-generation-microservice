"""Tests for pdf_client.py against a scripted in-process HTTP server (stdlib only).

    cd clients/django && python -m unittest -v
"""
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pdf_client as pc


class Scripted:
    """A tiny HTTP server that replays queued responses per (method, path) and records requests."""

    def __init__(self):
        self.queues: dict[tuple[str, str], list] = {}
        self.requests: list[dict] = []
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):  # quiet
                pass

            def _handle(self):
                n = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(n) if n else b""
                path = self.path.split("?")[0]
                outer.requests.append({"method": self.command, "path": self.path, "headers": dict(self.headers), "body": raw})
                q = outer.queues.get((self.command, path))
                if not q:
                    self.send_response(500)
                    self.end_headers()
                    return
                status, body, headers = q.pop(0) if len(q) > 1 else q[0]
                data = body if isinstance(body, (bytes, str)) else json.dumps(body)
                data = data.encode() if isinstance(data, str) else data
                self.send_response(status)
                self.send_header("Content-Type", "text/plain" if isinstance(body, (bytes, str)) else "application/json")
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = _handle

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def on(self, method, path, *responses):
        self.queues[(method, path)] = list(responses)

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


DOC = {"docId": "INV-1", "documentType": "tax_invoice", "templateVersion": "invoice-gst@0.1.0", "data": {"x": 1}}
PROV = {"capturedAt": "2026-10-12T14:32:07+05:30"}


class ClientTest(unittest.TestCase):
    def setUp(self):
        self.srv = Scripted()
        self.sleeps: list[float] = []
        self.c = pc.PdfClient(self.srv.url, "tok-123", "cust-9", timeout=3, sleep=self.sleeps.append)

    def tearDown(self):
        self.srv.close()

    # ------------------------------------------------------------ rendering
    def test_single_ready_sends_the_contract(self):
        self.srv.on("POST", "/v1/documents:render", (200, {"status": "ready", "documentId": "d1", "downloadUrl": "http://x/f", "contentHash": "ab" * 32}, None))
        r = self.c.render_single(DOC, PROV, idempotency_key="key-1", wait_ms=2000)
        self.assertEqual((r.state, r.document_id, r.download_url, r.content_hash), ("ready", "d1", "http://x/f", "ab" * 32))
        req = self.srv.requests[0]
        self.assertEqual(req["headers"]["Authorization"], "Bearer tok-123")
        self.assertEqual(req["headers"]["Idempotency-Key"], "key-1")
        self.assertIn("wait=2000", req["path"])
        body = json.loads(req["body"])
        self.assertEqual(body, {"customerId": "cust-9", "provenance": PROV, "document": DOC})

    def test_single_accepted_returns_request_id_and_eta(self):
        self.srv.on("POST", "/v1/documents:render", (202, {"status": "accepted", "requestId": "r1", "etaSeconds": 12}, None))
        r = self.c.render_single(DOC, PROV, idempotency_key="k")
        self.assertEqual((r.state, r.request_id, r.eta_seconds), ("accepted", "r1", 12))

    def test_bulk_validates_size_and_posts_all_documents(self):
        with self.assertRaises(ValueError):
            self.c.submit_bulk([], PROV, idempotency_key="k")
        with self.assertRaises(ValueError):
            self.c.submit_bulk([DOC] * 101, PROV, idempotency_key="k")
        self.srv.on("POST", "/v1/jobs", (202, {"status": "accepted", "requestId": "b1", "etaSeconds": None}, None))
        r = self.c.submit_bulk([DOC, DOC], PROV, idempotency_key="k")
        self.assertEqual(r.request_id, "b1")
        self.assertEqual(len(json.loads(self.srv.requests[0]["body"])["documents"]), 2)

    # ------------------------------------------------------------ errors
    def test_busy_raises_with_retry_after_and_scope(self):
        self.srv.on("POST", "/v1/jobs", (429, {"status": "busy", "retryAfterSeconds": 17, "scope": "bulk"}, {"Retry-After": "17"}))
        with self.assertRaises(pc.ServiceBusy) as cm:
            self.c.submit_bulk([DOC], PROV, idempotency_key="k")
        self.assertEqual((cm.exception.retry_after, cm.exception.scope), (17, "bulk"))

    def test_busy_retries_honour_retry_after_with_jitter_then_succeed(self):
        busy = (429, {"retryAfterSeconds": 10, "scope": "all"}, {"Retry-After": "10"})
        ok = (200, {"status": "ready", "documentId": "d", "downloadUrl": "u"}, None)
        self.srv.on("POST", "/v1/documents:render", busy, busy, ok)
        r = self.c.render_single(DOC, PROV, idempotency_key="same", busy_retries=3)
        self.assertEqual(r.state, "ready")
        self.assertEqual(len(self.sleeps), 2)
        for s in self.sleeps:
            self.assertTrue(8.0 <= s <= 12.0, f"sleep {s} should be Retry-After +-20%")
        keys = {q["headers"]["Idempotency-Key"] for q in self.srv.requests}
        self.assertEqual(keys, {"same"}, "retries must reuse the idempotency key")

    def test_busy_gives_up_after_the_retry_budget(self):
        self.srv.on("POST", "/v1/documents:render", (429, {"retryAfterSeconds": 5, "scope": "all"}, {"Retry-After": "5"}))
        with self.assertRaises(pc.ServiceBusy):
            self.c.render_single(DOC, PROV, idempotency_key="k", busy_retries=2)
        self.assertEqual(len(self.srv.requests), 3)

    def test_rejected_conflict_and_server_errors_map_to_distinct_exceptions(self):
        self.srv.on("POST", "/v1/documents:render", (422, {"error": "document_too_large", "message": "3500 rows", "docId": "INV-1"}, None))
        with self.assertRaises(pc.Rejected) as cm:
            self.c.render_single(DOC, PROV, idempotency_key="k")
        self.assertEqual((cm.exception.code, cm.exception.doc_id), ("document_too_large", "INV-1"))

        self.srv.on("POST", "/v1/documents:render", (409, {"error": "idempotency_key_reuse", "message": "different body"}, None))
        with self.assertRaises(pc.Conflict):
            self.c.render_single(DOC, PROV, idempotency_key="k")

        self.srv.on("POST", "/v1/documents:render", (503, {"error": "internal"}, None))
        with self.assertRaises(pc.Unavailable):
            self.c.render_single(DOC, PROV, idempotency_key="k")

    def test_unreachable_service_is_unavailable_not_a_crash(self):
        dead = pc.PdfClient("http://127.0.0.1:9", "t", "c", timeout=1)
        with self.assertRaises(pc.Unavailable):
            dead.render_single(DOC, PROV, idempotency_key="k")

    # ------------------------------------------------------------ progress
    def test_poll_interval_scales_with_eta_and_is_bounded(self):
        f = pc.PdfClient.poll_interval
        self.assertEqual(f(None), 1.0)
        self.assertEqual(f(0), 0.5)
        self.assertEqual(f(8), 2.0)
        self.assertEqual(f(10_000), 5.0)

    def test_wait_until_done_polls_with_eta_backoff_and_reports_progress(self):
        job = lambda status, eta: (200, {"status": status, "etaSeconds": eta, "counts": {}}, None)
        self.srv.on("GET", "/v1/jobs/r9", job("queued", 40), job("running", 8), job("done", 0))
        seen = []
        out = self.c.wait_until_done("r9", on_progress=lambda j: seen.append(j["status"]))
        self.assertEqual(out["status"], "done")
        self.assertEqual(seen, ["queued", "running", "done"])
        self.assertEqual(self.sleeps, [5.0, 2.0], "far ETA polls slowly, near ETA polls quickly")
        self.assertEqual(self.srv.requests[0]["headers"]["X-Customer-Id"], "cust-9")

    def test_wait_until_done_times_out(self):
        self.srv.on("GET", "/v1/jobs/r", (200, {"status": "running", "etaSeconds": 1}, None))
        with self.assertRaises(TimeoutError):
            self.c.wait_until_done("r", timeout=0.0)

    # ------------------------------------------------------------ verification / ops
    def test_verify_sends_raw_bytes_and_the_expected_hash(self):
        self.srv.on("POST", "/v1/verify", (200, {"verdict": "authentic"}, None))
        out = self.c.verify(b"%PDF-bytes", expected_content_hash="ab" * 32)
        self.assertEqual(out["verdict"], "authentic")
        req = self.srv.requests[0]
        self.assertEqual(req["body"], b"%PDF-bytes")
        self.assertEqual(req["headers"]["Content-Type"], "application/pdf")
        self.assertIn("expected=" + "ab" * 32, req["path"])

    def test_metrics_parses_prometheus_text(self):
        text = '# TYPE pdf_queue_depth gauge\npdf_queue_depth{lane="interactive"} 4\npdf_queue_depth{lane="bulk"} 120\npdf_jobs_failed_1h 0\n'
        self.srv.on("GET", "/metrics", (200, text, None))
        m = self.c.metrics()
        self.assertEqual(m['pdf_queue_depth{lane="interactive"}'], 4.0)
        self.assertEqual(m['pdf_queue_depth{lane="bulk"}'], 120.0)
        self.assertEqual(m["pdf_jobs_failed_1h"], 0.0)

    def test_idempotency_keys_are_unique(self):
        self.assertEqual(len({pc.PdfClient.new_idempotency_key() for _ in range(500)}), 500)


if __name__ == "__main__":
    unittest.main()
