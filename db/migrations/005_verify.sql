-- Public document verification (04 C5): look a PDF up in the ledger by the content hash in its
-- QR code, or by the SHA-256 of an uploaded file, and check the ledger row itself.
CREATE INDEX document_ledger_content_hash_idx ON pdf.document_ledger (content_hash);
CREATE INDEX document_ledger_sha256_idx ON pdf.document_ledger (sha256);

-- Cheap per-entry check used on every public lookup: the row's own hash recomputes, and the
-- link to the previous row is intact. It does NOT prove the rest of the chain; a rewrite of
-- LATER rows is caught only by pdf.verify_ledger() (the full scan, run as an audit).
-- Returns NULL when the document has no ledger row.
CREATE FUNCTION pdf.verify_ledger_entry(p_document_id uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path = pdf, pg_catalog AS $$
DECLARE
    r    pdf.document_ledger;
    prev text;
BEGIN
    SELECT * INTO r FROM pdf.document_ledger WHERE document_id = p_document_id;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF r.row_hash <> pdf.ledger_row_hash(r.seq, r.prev_row_hash, r.document_id, r.sha256, r.byte_size,
                                         r.generated_at, r.template_version, r.renderer_version, r.content_hash) THEN
        RETURN false;
    END IF;
    IF r.seq = 1 THEN RETURN r.prev_row_hash = repeat('0', 64); END IF;
    SELECT row_hash INTO prev FROM pdf.document_ledger WHERE seq = r.seq - 1;
    RETURN prev IS NOT NULL AND prev = r.prev_row_hash;
END $$;

GRANT EXECUTE ON FUNCTION pdf.verify_ledger_entry(uuid) TO pdf_service;
