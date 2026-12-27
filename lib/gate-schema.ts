export const gateSQL = `
CREATE TABLE IF NOT EXISTS ek_gate_policies(
 space text REFERENCES ek_spaces ON DELETE CASCADE, id text NOT NULL,
 draft jsonb NOT NULL, revision int NOT NULL DEFAULT 1, active_version int NOT NULL DEFAULT 0,
 enabled boolean NOT NULL DEFAULT false, updated_at bigint NOT NULL,
 PRIMARY KEY(space,id)
);
CREATE TABLE IF NOT EXISTS ek_gate_versions(
 space text,policy_id text,version int,config jsonb NOT NULL,created_at bigint NOT NULL,
 engine int NOT NULL DEFAULT 1,valid_ms bigint NOT NULL,
 PRIMARY KEY(space,policy_id,version),
 FOREIGN KEY(space,policy_id) REFERENCES ek_gate_policies ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS ek_gate_checks(
 space text,id text,seq bigserial,request_id text NOT NULL,policy_id text NOT NULL,version int NOT NULL,
 agent_id text NOT NULL,expected_version text NOT NULL,job_id text NOT NULL,previous_id text,
 snapshot jsonb NOT NULL,report_id text,baseline_report_id text,
 outcome text NOT NULL DEFAULT 'PENDING' CHECK(outcome IN ('PENDING','BLOCK','PASS','WARN','INVALID')),
 result jsonb,created_at bigint NOT NULL,decided_at bigint,expires_at bigint,
 owner text,due bigint NOT NULL DEFAULT 0,attempts int NOT NULL DEFAULT 0,last_error text,
 PRIMARY KEY(space,id), UNIQUE(space,request_id),UNIQUE(space,job_id),
 FOREIGN KEY(space,policy_id,version) REFERENCES ek_gate_versions,
 FOREIGN KEY(space,job_id) REFERENCES ek_jobs,
 FOREIGN KEY(space,previous_id) REFERENCES ek_gate_checks,
 FOREIGN KEY(space,report_id) REFERENCES ek_runs,
 FOREIGN KEY(space,baseline_report_id) REFERENCES ek_runs,
 CHECK ((outcome='PENDING')=(result IS NULL)),
 CHECK (outcome NOT IN ('PASS','WARN','BLOCK') OR (report_id IS NOT NULL AND expires_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS ek_gate_list ON ek_gate_checks(space,seq DESC);
CREATE INDEX IF NOT EXISTS ek_gate_current ON ek_gate_checks(space,policy_id,agent_id,expected_version,seq DESC);
CREATE INDEX IF NOT EXISTS ek_gate_pending ON ek_gate_checks(space,due) WHERE outcome='PENDING';
CREATE INDEX IF NOT EXISTS ek_job_reports ON ek_jobs USING gin ((info->'versions') jsonb_path_ops) WHERE state='completed';
`;
