-- Bulk ZIP bundles (04 C3 layer 4, 09 §D.5). A bundle is built after every child job of a bulk
-- request is terminal, in parts of at most BUNDLE_PART_BYTES so a failed download costs one
-- part. Assembly runs under a lease (like rendering) so a crashed assembler is retried.
ALTER TABLE pdf.requests
    ADD COLUMN bundle_state       text        NOT NULL DEFAULT 'none'
        CHECK (bundle_state IN ('none', 'building', 'ready', 'skipped', 'failed')),
    ADD COLUMN bundle_lease_until timestamptz,
    ADD COLUMN bundle_attempts    integer     NOT NULL DEFAULT 0,
    ADD COLUMN bundle_error       text,
    ADD COLUMN bundle_built_at    timestamptz,
    ADD CONSTRAINT bundle_building_has_lease CHECK (bundle_state <> 'building' OR bundle_lease_until IS NOT NULL);

CREATE TABLE pdf.bundle_parts (
    request_id   uuid    NOT NULL REFERENCES pdf.requests (id) ON DELETE CASCADE,
    part_no      integer NOT NULL CHECK (part_no >= 1),
    total_parts  integer NOT NULL CHECK (total_parts >= part_no),
    s3_key       text    NOT NULL,
    byte_size    bigint  NOT NULL CHECK (byte_size > 0),
    sha256       text    NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    -- [{docIndex, docId, filename, bytes, sha256}] : what is in this part (the manifest source)
    entries      jsonb   NOT NULL,
    PRIMARY KEY (request_id, part_no)
);

-- Finds bulk requests that still need a bundle without scanning finished ones.
CREATE INDEX requests_bundle_idx ON pdf.requests (created_at) WHERE kind = 'bulk' AND bundle_state IN ('none', 'building');
