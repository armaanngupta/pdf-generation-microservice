-- Queue operations (09 §D.1). Parameters use $n placeholders (node-postgres style).

-- name: claim_next
-- Lease-based claim, not a long-held transaction: a worker that dies simply stops
-- heart-beating and the sweeper below re-queues the job.
--   $1 worker id (text)   $2 lease seconds (int)
-- Interactive before bulk (priority), then oldest first. An exclusive (heavy) job is
-- skipped while another exclusive job runs; jobs_one_exclusive_running is the backstop
-- if two workers race (the loser gets a unique violation and retries the claim).
WITH next AS (
    SELECT j.id
    FROM pdf.jobs j
    WHERE j.status = 'queued'
      AND j.run_after <= now()
      AND (NOT j.exclusive
           OR NOT EXISTS (SELECT 1 FROM pdf.jobs r WHERE r.status = 'running' AND r.exclusive))
    ORDER BY j.priority, j.run_after, j.created_at
    FOR UPDATE SKIP LOCKED
    LIMIT 1
)
UPDATE pdf.jobs j
SET status      = 'running',
    locked_by   = $1,
    lease_until = now() + make_interval(secs => $2),
    attempt     = j.attempt + 1,
    started_at  = COALESCE(j.started_at, now())
FROM next
WHERE j.id = next.id
RETURNING j.*;

-- name: heartbeat
--   $1 job id   $2 worker id   $3 lease seconds
-- Zero rows returned = the lease was lost (re-queued by the sweeper): stop rendering.
UPDATE pdf.jobs
SET lease_until = now() + make_interval(secs => $3)
WHERE id = $1 AND locked_by = $2 AND status = 'running'
RETURNING id;

-- name: complete
--   $1 job id   $2 worker id   $3 document id
UPDATE pdf.jobs
SET status = 'done', document_id = $3, locked_by = NULL, lease_until = NULL, finished_at = now()
WHERE id = $1 AND locked_by = $2 AND status = 'running'
RETURNING id;

-- name: fail
--   $1 job id   $2 worker id   $3 error code   $4 message   $5 retryable (bool)
-- Retryable and attempts remain -> back to queued with jittered backoff (F8), and the
-- next claim uses the next rung of the degradation ladder (state.ts strategyForAttempt).
UPDATE pdf.jobs
SET status = CASE WHEN $5 AND attempt < max_attempts THEN 'queued' ELSE 'permanent_failed' END,
    strategy = CASE attempt WHEN 1 THEN 'chunked' ELSE 'chunked_no_images' END,
    run_after = now() + make_interval(secs => 2 * attempt * (0.5 + random())),
    locked_by = NULL, lease_until = NULL,
    error_code = $3, error_message = left($4, 500),
    finished_at = CASE WHEN $5 AND attempt < max_attempts THEN NULL ELSE now() END
WHERE id = $1 AND locked_by = $2 AND status = 'running'
RETURNING id, status;

-- name: sweep_expired_leases
-- Run every few seconds. A job whose worker vanished goes back to the queue, or fails
-- permanently once its attempts are used up.
UPDATE pdf.jobs
SET status = CASE WHEN attempt >= max_attempts THEN 'permanent_failed' ELSE 'queued' END,
    error_code = CASE WHEN attempt >= max_attempts THEN 'lease_expired' ELSE error_code END,
    finished_at = CASE WHEN attempt >= max_attempts THEN now() ELSE NULL END,
    run_after = now() + make_interval(secs => 2 * attempt * (0.5 + random())),
    locked_by = NULL, lease_until = NULL
WHERE status = 'running' AND lease_until < now()
RETURNING id, status;

-- name: request_counts
--   $1 request id
SELECT count(*) FILTER (WHERE status = 'queued')           AS queued,
       count(*) FILTER (WHERE status = 'running')          AS running,
       count(*) FILTER (WHERE status = 'done')             AS done,
       count(*) FILTER (WHERE status = 'permanent_failed') AS permanent_failed
FROM pdf.jobs
WHERE request_id = $1;

-- name: queue_depth
-- Admission control input (09 §D.3).
SELECT lane, count(*) AS depth FROM pdf.jobs WHERE status IN ('queued', 'running') GROUP BY lane;

-- name: claim_bundle
-- Bundle assembly, leased like a render job. A bulk request is eligible once no child is
-- queued/running (partial success is still bundled). A bundle whose assembler died is
-- re-claimed after its lease expires, up to $2 attempts.
--   $1 lease seconds   $2 max attempts
WITH next AS (
    SELECT r.id
    FROM pdf.requests r
    WHERE r.kind = 'bulk'
      AND (r.bundle_state = 'none'
           OR (r.bundle_state = 'building' AND r.bundle_lease_until < now() AND r.bundle_attempts < $2))
      AND NOT EXISTS (SELECT 1 FROM pdf.jobs j WHERE j.request_id = r.id AND j.status IN ('queued', 'running'))
    ORDER BY r.created_at
    FOR UPDATE OF r SKIP LOCKED
    LIMIT 1
)
UPDATE pdf.requests r
SET bundle_state = 'building',
    bundle_lease_until = now() + make_interval(secs => $1),
    bundle_attempts = r.bundle_attempts + 1
FROM next
WHERE r.id = next.id
RETURNING r.id, r.bundle_attempts;

-- name: extend_bundle_lease
--   $1 request id   $2 lease seconds
UPDATE pdf.requests
SET bundle_lease_until = now() + make_interval(secs => $2)
WHERE id = $1 AND bundle_state = 'building'
RETURNING id;

-- name: release_bundle
-- The assembler failed. Retry after a short delay, or give up once attempts are exhausted.
--   $1 request id   $2 retry delay seconds   $3 max attempts   $4 error text
UPDATE pdf.requests
SET bundle_state = CASE WHEN bundle_attempts >= $3 THEN 'failed' ELSE 'building' END,
    bundle_lease_until = CASE WHEN bundle_attempts >= $3 THEN NULL ELSE now() + make_interval(secs => $2) END,
    bundle_error = left($4, 500)
WHERE id = $1 AND bundle_state = 'building'
RETURNING bundle_state;

-- name: fail_stuck_bundles
-- An assembler that crashed on its last attempt never calls release_bundle.
--   $1 max attempts
UPDATE pdf.requests
SET bundle_state = 'failed', bundle_lease_until = NULL,
    bundle_error = COALESCE(bundle_error, 'assembler stopped responding')
WHERE bundle_state = 'building' AND bundle_lease_until < now() AND bundle_attempts >= $1
RETURNING id;
