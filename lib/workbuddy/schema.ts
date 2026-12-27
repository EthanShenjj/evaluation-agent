export const officialSQL = `
CREATE TABLE IF NOT EXISTS ek_wb_oauth_states(
 space text REFERENCES ek_spaces ON DELETE CASCADE, id text, state_hash text PRIMARY KEY,
 browser_hash text NOT NULL, config text NOT NULL, nonce text NOT NULL,consuming boolean NOT NULL DEFAULT false,expires bigint NOT NULL, UNIQUE(space,id));
CREATE TABLE IF NOT EXISTS ek_wb_grants(
 space text REFERENCES ek_spaces ON DELETE CASCADE, id text, account text NOT NULL, config text NOT NULL,
 generation integer NOT NULL, revision integer NOT NULL, scopes text[] NOT NULL, expires bigint NOT NULL,
 secret bytea, refresh_owner text, refresh_until bigint, failures integer NOT NULL DEFAULT 0, PRIMARY KEY(space,id));
CREATE TABLE IF NOT EXISTS ek_wb_capabilities(
 space text, id text, generation integer NOT NULL, verified bigint NOT NULL, capabilities text[] NOT NULL, evidence text NOT NULL,profile text NOT NULL, PRIMARY KEY(space,id),
 FOREIGN KEY(space,id) REFERENCES ek_wb_grants ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS ek_wb_usage(space text REFERENCES ek_spaces ON DELETE CASCADE, account text,day text, tasks integer NOT NULL, turns integer NOT NULL, PRIMARY KEY(space,account,day));
`;

// The v1 attempt owns immutable input and the final frozen checkpoint for both transports.
export const autoSQL = `
CREATE TABLE IF NOT EXISTS ek_wb_timed_pilots(
 space text REFERENCES ek_spaces ON DELETE CASCADE,id text,generation int,scheduled bigint NOT NULL,PRIMARY KEY(space,id,generation));
CREATE TABLE IF NOT EXISTS ek_wb_probes(
 space text REFERENCES ek_spaces ON DELETE CASCADE, id text NOT NULL, tag text NOT NULL, account text NOT NULL, generation integer NOT NULL,
 phase text NOT NULL, started bigint NOT NULL, remote text, recovery text, PRIMARY KEY(space,tag));
CREATE UNIQUE INDEX IF NOT EXISTS ek_wb_probe_owner ON ek_wb_probes(space) WHERE phase IN ('started','created','sent','uncertain');
CREATE TABLE IF NOT EXISTS ek_wb_auto_attempts(
 ref text PRIMARY KEY REFERENCES ek_workbuddy_attempts(ref) ON DELETE CASCADE,
 account text NOT NULL,target text NOT NULL,remote text,phase text NOT NULL DEFAULT 'ready',
 owner text,until_ms bigint,due bigint NOT NULL,round integer NOT NULL DEFAULT 0,
 checkpoint jsonb NOT NULL DEFAULT '{}',problem text,started bigint,received bigint,
 UNIQUE(account,target,remote));
CREATE UNIQUE INDEX IF NOT EXISTS ek_wb_active_account ON ek_wb_auto_attempts(account) WHERE phase NOT IN ('done','stopped');
CREATE INDEX IF NOT EXISTS ek_wb_ready ON ek_wb_auto_attempts(due) WHERE phase IN ('ready','active','sent');
CREATE TABLE IF NOT EXISTS ek_wb_dispatches(
 ref text REFERENCES ek_wb_auto_attempts ON DELETE CASCADE,action text,round integer,
 fingerprint text NOT NULL,created bigint NOT NULL,confirmed bigint,PRIMARY KEY(ref,action,round));
CREATE TABLE IF NOT EXISTS ek_wb_auto_events(
 ref text REFERENCES ek_wb_auto_attempts ON DELETE CASCADE,round integer, event jsonb NOT NULL, PRIMARY KEY(ref,round));
CREATE UNIQUE INDEX IF NOT EXISTS ek_wb_due_once ON ek_jobs(space,(info->>'planId'),(info->>'scheduledAt'),(info->>'planRevision'))
 WHERE info ? 'automation' AND info ? 'scheduledAt';
`;
