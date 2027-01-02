// Independent lifecycle: task receipts outlive the runner lease and any rescores.
export const labSQL = `
CREATE TABLE IF NOT EXISTS ek_lab_settings (
 space text PRIMARY KEY REFERENCES ek_spaces ON DELETE CASCADE, observe boolean NOT NULL DEFAULT false,
 hosts text[] NOT NULL DEFAULT '{}', tools text[] NOT NULL DEFAULT '{}'
);
ALTER TABLE ek_lab_settings ADD COLUMN IF NOT EXISTS sessions boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS session_epoch uuid NOT NULL DEFAULT gen_random_uuid(),
 ADD COLUMN IF NOT EXISTS ae_project text NOT NULL DEFAULT '',
 ADD COLUMN IF NOT EXISTS session_profile jsonb NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS ek_lab_runners (
 space text REFERENCES ek_spaces ON DELETE CASCADE, id text, token_hash text NOT NULL,
 label text NOT NULL, seen timestamptz, capabilities jsonb, PRIMARY KEY(space,id), UNIQUE(space,token_hash)
);
CREATE TABLE IF NOT EXISTS ek_lab_cases (
 space text REFERENCES ek_spaces ON DELETE CASCADE, id text, scenario jsonb NOT NULL, origin text,
 created timestamptz DEFAULT now(), PRIMARY KEY(space,id)
);
CREATE TABLE IF NOT EXISTS ek_lab_tasks (
 space text REFERENCES ek_spaces ON DELETE CASCADE, id text, batch text NOT NULL, slot int NOT NULL,
 spec jsonb NOT NULL, policy jsonb, state text NOT NULL, runner text, lease_hash text, expires timestamptz,
 created timestamptz DEFAULT now(), ended timestamptz, summary jsonb, pinned boolean DEFAULT false,
 PRIMARY KEY(space,id), UNIQUE(space,batch,slot)
);
CREATE INDEX IF NOT EXISTS ek_lab_recent ON ek_lab_tasks(space, created DESC, id);
CREATE INDEX IF NOT EXISTS ek_lab_sessions ON ek_lab_tasks(space,(spec->>'session'),created DESC) WHERE spec ? 'session';
CREATE INDEX IF NOT EXISTS ek_lab_queue ON ek_lab_tasks(space, state, created);
CREATE TABLE IF NOT EXISTS ek_lab_events (
 space text REFERENCES ek_spaces ON DELETE CASCADE, task text NOT NULL, seq bigserial,
 object_key text NOT NULL, bytes int NOT NULL, raw_bytes int NOT NULL, sha text NOT NULL,
 event_hashes jsonb NOT NULL, archived boolean NOT NULL DEFAULT false,
 PRIMARY KEY(space,task,seq), FOREIGN KEY(space,task) REFERENCES ek_lab_tasks ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS ek_lab_scores (
 space text REFERENCES ek_spaces ON DELETE CASCADE, task text, revision int, result jsonb NOT NULL,
 scenario jsonb, created timestamptz DEFAULT now(), through bigint NOT NULL,
 PRIMARY KEY(space,task,revision), FOREIGN KEY(space,task) REFERENCES ek_lab_tasks ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS ek_lab_baselines (
 space text REFERENCES ek_spaces ON DELETE CASCADE, id text, created timestamptz DEFAULT now(),
 snapshot jsonb NOT NULL, PRIMARY KEY(space,id)
);`;
