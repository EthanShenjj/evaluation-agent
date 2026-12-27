import { officialSQL, autoSQL } from "./workbuddy/schema";
export const queueSQL = `
  ${officialSQL}
  CREATE TABLE IF NOT EXISTS ek_jobs (
    space text REFERENCES ek_spaces ON DELETE CASCADE, id text NOT NULL, seq bigserial,
    state text NOT NULL, request json, info jsonb NOT NULL, owner text, message text,
    PRIMARY KEY(space,id)
  );
  CREATE TABLE IF NOT EXISTS ek_workbuddy_devices(
    space text PRIMARY KEY REFERENCES ek_spaces ON DELETE CASCADE, connection_id text NOT NULL,
    generation int NOT NULL, token_hash text, challenge_hash text, expires bigint, seen bigint, last_receipt bigint);
  CREATE TABLE IF NOT EXISTS ek_workbuddy_attempts(
    space text, job_id text, position int, ref text NOT NULL UNIQUE, connection_id text NOT NULL,
    generation int NOT NULL, lease text, state text NOT NULL, created bigint NOT NULL, deadline bigint NOT NULL,
    claimed bigint, finished bigint, task json NOT NULL, frozen json,
    PRIMARY KEY(space,job_id,position), FOREIGN KEY(space,job_id) REFERENCES ek_jobs ON DELETE CASCADE);
  CREATE UNIQUE INDEX IF NOT EXISTS ek_wb_one_desktop ON ek_workbuddy_attempts(space)
    WHERE state IN ('awaiting_claim','executing','needs_input','uncertain');
  CREATE INDEX IF NOT EXISTS ek_wb_due ON ek_workbuddy_attempts(space,deadline)
    WHERE state IN ('awaiting_claim','executing','needs_input');
  CREATE INDEX IF NOT EXISTS ek_wb_finished ON ek_workbuddy_attempts(space,finished)
    WHERE finished IS NOT NULL;
  CREATE TABLE IF NOT EXISTS ek_workbuddy_events(
    ref text REFERENCES ek_workbuddy_attempts(ref) ON DELETE CASCADE, request_id text, seq bigserial,
    fingerprint text NOT NULL, event json, receipt json NOT NULL, PRIMARY KEY(ref,request_id));
  CREATE TABLE IF NOT EXISTS ek_workbuddy_artifacts(
    ref text PRIMARY KEY REFERENCES ek_workbuddy_attempts(ref) ON DELETE CASCADE, proof json NOT NULL);
  ${autoSQL}
  CREATE INDEX IF NOT EXISTS ek_job_order ON ek_jobs(space,seq);
  CREATE TABLE IF NOT EXISTS ek_job_steps (
    space text, job_id text, version int, position int, trial json NOT NULL,
    PRIMARY KEY(space,job_id,version,position),
    FOREIGN KEY(space,job_id) REFERENCES ek_jobs ON DELETE CASCADE
  );
  ALTER TABLE ek_jobs ADD COLUMN IF NOT EXISTS hook bytea;
  CREATE INDEX IF NOT EXISTS ek_job_plan ON ek_jobs(space,(info->>'planId'),seq DESC);
  CREATE TABLE IF NOT EXISTS ek_schedules(
    space text REFERENCES ek_spaces ON DELETE CASCADE, id text NOT NULL,
    seq bigserial, revision int NOT NULL DEFAULT 1, enabled boolean NOT NULL DEFAULT true,
    config json NOT NULL, hook bytea, next_at bigint, last_at bigint,
    skipped int NOT NULL DEFAULT 0, PRIMARY KEY(space,id)
  );
  CREATE INDEX IF NOT EXISTS ek_schedules_next ON ek_schedules(space,next_at) WHERE enabled;
  CREATE TABLE IF NOT EXISTS ek_notices(
    space text REFERENCES ek_spaces ON DELETE CASCADE, id text NOT NULL, seq bigserial,
    job_id text NOT NULL, event text NOT NULL, payload json NOT NULL, seen boolean NOT NULL DEFAULT false,
    delivery text NOT NULL, hook bytea, attempts int NOT NULL DEFAULT 0, due bigint,
    PRIMARY KEY(space,id), UNIQUE(space,job_id,event)
  );
  CREATE INDEX IF NOT EXISTS ek_notices_order ON ek_notices(space,seq DESC);
  CREATE INDEX IF NOT EXISTS ek_notices_due ON ek_notices(space,due) WHERE delivery='pending';
`;
