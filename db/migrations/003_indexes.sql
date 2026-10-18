-- ETA estimate reads the most recent rendered completions; keep it an index scan as history grows.
CREATE INDEX jobs_recent_done_idx ON pdf.jobs (finished_at DESC) WHERE status = 'done' AND attempt > 0;
-- Failures are the signal worth alerting on; keep "failed in the last hour" cheap.
CREATE INDEX jobs_failed_idx ON pdf.jobs (finished_at DESC) WHERE status = 'permanent_failed';
-- Per-customer admission control counts active jobs through their requests.
CREATE INDEX jobs_active_idx ON pdf.jobs (request_id) WHERE status IN ('queued', 'running');
