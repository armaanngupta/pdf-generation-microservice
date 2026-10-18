-- PDF service schema. Lives in its own schema on the existing RDS instance (09 §D.1).
-- Requires PostgreSQL >= 13 (built-in gen_random_uuid) and >= 11 (built-in sha256()).
-- No extensions needed.

CREATE SCHEMA IF NOT EXISTS pdf;

-- One row per API call (single or bulk). Snapshot bytes live in S3, never in this table.
CREATE TABLE pdf.requests (
    id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id      text        NOT NULL,
    kind             text        NOT NULL CHECK (kind IN ('single', 'bulk')),
    idempotency_key  text        NOT NULL,
    snapshot_s3_key  text        NOT NULL,
    captured_at      timestamptz NOT NULL,      -- provenance: printed as "Data as of"
    db_txid          text,                      -- provenance
    source_versions  jsonb,                     -- provenance: staleness detection
    total_documents  integer     NOT NULL CHECK (total_documents BETWEEN 1 AND 100),
    deadline_at      timestamptz,               -- stale-job sweeper finalises after this
    created_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (customer_id, idempotency_key)       -- retried POSTs return the same request
);

-- A rendered PDF. UNIQUE(content_hash) is the dedupe/idempotency key (08 G5): two
-- concurrent renders of identical content collide here; the loser uses the winner's row.
CREATE TABLE pdf.documents (
    id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    content_hash      text        NOT NULL UNIQUE CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    s3_key            text        NOT NULL,
    sha256            text        NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),   -- of the FINAL bytes
    byte_size         bigint      NOT NULL CHECK (byte_size > 0),
    page_count        integer,
    template_version  text        NOT NULL,
    renderer_version  text        NOT NULL,
    created_at        timestamptz NOT NULL DEFAULT now()
);

-- The queue. One row = one document render. `request_id` fans a bulk out into children.
CREATE TABLE pdf.jobs (
    id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    request_id       uuid        NOT NULL REFERENCES pdf.requests (id) ON DELETE CASCADE,
    doc_id           text        NOT NULL,
    doc_index        integer     NOT NULL,
    lane             text        NOT NULL CHECK (lane IN ('interactive', 'bulk')),
    priority         smallint    GENERATED ALWAYS AS (CASE lane WHEN 'interactive' THEN 1 ELSE 2 END) STORED,
    content_hash     text        NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    status           text        NOT NULL DEFAULT 'queued'
                         CHECK (status IN ('queued', 'running', 'done', 'permanent_failed')),
    strategy         text        NOT NULL DEFAULT 'single_pass'
                         CHECK (strategy IN ('single_pass', 'chunked', 'chunked_no_images')),
    complexity_score integer     NOT NULL DEFAULT 0,
    exclusive        boolean     NOT NULL DEFAULT false,   -- heavy: at most one running (below)
    attempt          integer     NOT NULL DEFAULT 0,
    max_attempts     integer     NOT NULL DEFAULT 3,
    run_after        timestamptz NOT NULL DEFAULT now(),   -- retry backoff
    locked_by        text,
    lease_until      timestamptz,
    document_id      uuid        REFERENCES pdf.documents (id),
    error_code       text,
    error_message    text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    started_at       timestamptz,
    finished_at      timestamptz,
    UNIQUE (request_id, doc_index),
    -- state-machine invariants, enforced by the database rather than by code review
    CHECK ((status = 'running') = (locked_by IS NOT NULL AND lease_until IS NOT NULL)),
    CHECK (status <> 'done' OR document_id IS NOT NULL),
    CHECK (status <> 'permanent_failed' OR error_code IS NOT NULL)
);

-- Claim order: interactive before bulk, then oldest first. Partial: only queued rows.
CREATE INDEX jobs_claim_idx ON pdf.jobs (priority, run_after, created_at) WHERE status = 'queued';
-- Lease sweeper.
CREATE INDEX jobs_lease_idx ON pdf.jobs (lease_until) WHERE status = 'running';
-- Progress counts for a request (also covered by the UNIQUE above, kept explicit for status).
CREATE INDEX jobs_request_status_idx ON pdf.jobs (request_id, status);
-- At most ONE exclusive (heavy) job running at a time: the second claim fails with a
-- unique violation instead of silently occupying both render slots (09 §D.1).
CREATE UNIQUE INDEX jobs_one_exclusive_running ON pdf.jobs ((true)) WHERE status = 'running' AND exclusive;

-- ---------------------------------------------------------------------------------
-- Tamper-evidence ledger: append-only hash chain (04 C5). Rows are only ever created by
-- pdf.append_ledger(), which serialises appends with an advisory lock so two workers
-- cannot fork the chain. The service role has no direct INSERT/UPDATE/DELETE.
-- LIMIT (stated, not hidden): the table owner / a superuser can still rewrite history;
-- pdf.verify_ledger() detects that, and anchoring the chain head externally (KMS
-- signature + RFC 3161 timestamp) is the documented upgrade.
-- ---------------------------------------------------------------------------------
CREATE TABLE pdf.document_ledger (
    seq               bigint      PRIMARY KEY,
    document_id       uuid        NOT NULL UNIQUE REFERENCES pdf.documents (id),
    sha256            text        NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    byte_size         bigint      NOT NULL,
    generated_at      timestamptz NOT NULL,
    template_version  text        NOT NULL,
    renderer_version  text        NOT NULL,
    content_hash      text        NOT NULL,
    prev_row_hash     text        NOT NULL,
    row_hash          text        NOT NULL UNIQUE
);

CREATE FUNCTION pdf.ledger_row_hash(
    p_seq bigint, p_prev text, p_document_id uuid, p_sha256 text, p_byte_size bigint,
    p_generated_at timestamptz, p_template_version text, p_renderer_version text, p_content_hash text
) RETURNS text LANGUAGE sql IMMUTABLE AS $$
    SELECT encode(sha256(convert_to(concat_ws('|',
        p_seq, p_prev, p_document_id, p_sha256, p_byte_size,
        to_char(p_generated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        p_template_version, p_renderer_version, p_content_hash), 'UTF8')), 'hex')
$$;

CREATE FUNCTION pdf.append_ledger(
    p_document_id uuid, p_sha256 text, p_byte_size bigint, p_generated_at timestamptz,
    p_template_version text, p_renderer_version text, p_content_hash text
) RETURNS pdf.document_ledger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pdf, pg_catalog AS $$
DECLARE
    v_prev text;
    v_seq  bigint;
    v_row  pdf.document_ledger;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('pdf.document_ledger'));

    SELECT * INTO v_row FROM pdf.document_ledger WHERE document_id = p_document_id;
    IF FOUND THEN RETURN v_row; END IF;                 -- idempotent: already recorded

    SELECT row_hash, seq INTO v_prev, v_seq FROM pdf.document_ledger ORDER BY seq DESC LIMIT 1;
    v_prev := COALESCE(v_prev, repeat('0', 64));
    v_seq  := COALESCE(v_seq, 0) + 1;

    INSERT INTO pdf.document_ledger AS l
        (seq, document_id, sha256, byte_size, generated_at, template_version, renderer_version,
         content_hash, prev_row_hash, row_hash)
    VALUES
        (v_seq, p_document_id, p_sha256, p_byte_size, p_generated_at, p_template_version,
         p_renderer_version, p_content_hash, v_prev,
         pdf.ledger_row_hash(v_seq, v_prev, p_document_id, p_sha256, p_byte_size, p_generated_at,
                             p_template_version, p_renderer_version, p_content_hash))
    RETURNING l.* INTO v_row;
    RETURN v_row;
END $$;

-- Returns the first seq whose link is broken, or NULL if the whole chain verifies.
CREATE FUNCTION pdf.verify_ledger() RETURNS bigint LANGUAGE plpgsql STABLE SET search_path = pdf, pg_catalog AS $$
DECLARE
    r      pdf.document_ledger;
    v_prev text := repeat('0', 64);
    v_seq  bigint := 0;
BEGIN
    FOR r IN SELECT * FROM pdf.document_ledger ORDER BY seq LOOP
        v_seq := v_seq + 1;
        IF r.seq <> v_seq OR r.prev_row_hash <> v_prev OR r.row_hash <> pdf.ledger_row_hash(
               r.seq, r.prev_row_hash, r.document_id, r.sha256, r.byte_size, r.generated_at,
               r.template_version, r.renderer_version, r.content_hash) THEN
            RETURN r.seq;
        END IF;
        v_prev := r.row_hash;
    END LOOP;
    RETURN NULL;
END $$;

-- Friction against accidental or casual edits (does not stop an owner who drops the trigger).
CREATE FUNCTION pdf.ledger_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'pdf.document_ledger is append-only';
END $$;
CREATE TRIGGER ledger_no_update_delete BEFORE UPDATE OR DELETE ON pdf.document_ledger
    FOR EACH ROW EXECUTE FUNCTION pdf.ledger_immutable();
CREATE TRIGGER ledger_no_truncate BEFORE TRUNCATE ON pdf.document_ledger
    FOR EACH STATEMENT EXECUTE FUNCTION pdf.ledger_immutable();

-- ---------------------------------------------------------------------------------
-- Roles. `pdf_service` is what the API and workers connect as (grant it to a login role).
-- ---------------------------------------------------------------------------------
DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pdf_service') THEN
        CREATE ROLE pdf_service NOLOGIN;
    END IF;
END $$;

GRANT USAGE ON SCHEMA pdf TO pdf_service;
GRANT SELECT, INSERT, UPDATE ON pdf.requests, pdf.jobs TO pdf_service;
GRANT SELECT, INSERT ON pdf.documents TO pdf_service;
GRANT SELECT ON pdf.document_ledger TO pdf_service;                  -- read-only
REVOKE ALL ON FUNCTION pdf.append_ledger(uuid, text, bigint, timestamptz, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pdf.append_ledger(uuid, text, bigint, timestamptz, text, text, text) TO pdf_service;
GRANT EXECUTE ON FUNCTION pdf.verify_ledger() TO pdf_service;
