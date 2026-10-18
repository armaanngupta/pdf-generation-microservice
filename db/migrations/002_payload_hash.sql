-- Idempotency: a retry with the same (customer_id, idempotency_key) must carry the same
-- payload. A different payload under a reused key is a client bug and is rejected (409)
-- rather than silently returning the first request's result.
ALTER TABLE pdf.requests ADD COLUMN payload_hash text;
UPDATE pdf.requests SET payload_hash = '' WHERE payload_hash IS NULL;
ALTER TABLE pdf.requests ALTER COLUMN payload_hash SET NOT NULL;
