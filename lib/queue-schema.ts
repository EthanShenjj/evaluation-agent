export const queueSQL = `
  CREATE TABLE IF NOT EXISTS ek_jobs (
    space text REFERENCES ek_spaces ON DELETE CASCADE, id text NOT NULL, seq bigserial,
    state text NOT NULL, request json, info jsonb NOT NULL, owner text, message text,
    PRIMARY KEY(space,id)
  );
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
