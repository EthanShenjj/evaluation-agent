export const extensionSQL = `
CREATE TABLE IF NOT EXISTS ek_quality_jobs(
 space text,id text,trace_id text,version_id text NOT NULL,fingerprint text NOT NULL,request_id text NOT NULL,
 state text NOT NULL,due bigint NOT NULL,created bigint NOT NULL,attempts int NOT NULL DEFAULT 0,
 answer jsonb,PRIMARY KEY(space,id),UNIQUE(space,trace_id,request_id),
 FOREIGN KEY(space,trace_id) REFERENCES ek_quality_samples ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ek_q_jobs ON ek_quality_jobs(space,state,due);
CREATE TABLE IF NOT EXISTS ek_quality_usage(
 space text,job_id text,attempt int,policy_id text,version_id text,day bigint NOT NULL,reserved int NOT NULL,price numeric,
 tokens int,started bigint NOT NULL,finished bigint,status text NOT NULL,PRIMARY KEY(space,job_id,attempt),
 FOREIGN KEY(space,job_id) REFERENCES ek_quality_jobs ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ek_q_budget ON ek_quality_usage(space,day,policy_id);
CREATE TABLE IF NOT EXISTS ek_feedback_keys(
 space text REFERENCES ek_spaces ON DELETE CASCADE,source text, fingerprint text UNIQUE,suffix text,types text[] NOT NULL,revoked bigint,PRIMARY KEY(space,source)
);
CREATE TABLE IF NOT EXISTS ek_feedback_events(
 space text,source text,event_id text,trace_id text,body jsonb NOT NULL,received bigint NOT NULL,
 status text NOT NULL,due bigint,PRIMARY KEY(space,source,event_id),
 FOREIGN KEY(space,source) REFERENCES ek_feedback_keys ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ek_q_event_time ON ek_feedback_events(space,received);
CREATE INDEX IF NOT EXISTS ek_q_events_due ON ek_feedback_events(space,due) WHERE due IS NOT NULL;
CREATE INDEX IF NOT EXISTS ek_q_events_trace ON ek_feedback_events(space,trace_id);
`;
