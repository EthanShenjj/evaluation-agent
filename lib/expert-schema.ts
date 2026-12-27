export const expertSQL = `
CREATE TABLE IF NOT EXISTS ek_expert_people (
 space text REFERENCES ek_spaces ON DELETE CASCADE,id text,name text NOT NULL,
 fingerprint text NOT NULL UNIQUE,PRIMARY KEY(space,id), UNIQUE(space,name)
);
CREATE TABLE IF NOT EXISTS ek_expert_standards (
 space text REFERENCES ek_spaces ON DELETE CASCADE,id text,name text NOT NULL,version int NOT NULL,
 dimensions jsonb NOT NULL, seq bigserial, PRIMARY KEY(space,id), UNIQUE(space,name,version)
);
CREATE TABLE IF NOT EXISTS ek_expert_tasks (
 space text,id text, run_id text NOT NULL, name text NOT NULL, config jsonb NOT NULL,
 indices integer[] NOT NULL, disputed integer[] NOT NULL DEFAULT '{}',
 state text NOT NULL CHECK(state IN ('blind','arbitration','complete','cancelled')),
 created bigint NOT NULL, set_name text, PRIMARY KEY(space,id), UNIQUE(space,set_name),
 FOREIGN KEY(space,run_id) REFERENCES ek_runs ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ek_expert_run ON ek_expert_tasks(space,run_id);
CREATE TABLE IF NOT EXISTS ek_expert_votes(
 space text, task_id text,idx int,person_id text, ballot jsonb NOT NULL,
 revision int NOT NULL, submitted boolean NOT NULL, updated bigint NOT NULL,
 PRIMARY KEY(space,task_id,idx,person_id),
 FOREIGN KEY(space,task_id) REFERENCES ek_expert_tasks ON DELETE CASCADE,
 FOREIGN KEY(space,person_id) REFERENCES ek_expert_people ON DELETE CASCADE
);
`;
