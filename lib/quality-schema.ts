import { monitoringSQL } from "./quality-monitoring-schema";
import { extensionSQL } from "./quality-extensions";
// Null q_first distinguishes legacy rows, including Trace writes during a rollback.
export const qualitySQL = `
ALTER TABLE ek_traces
 ADD COLUMN IF NOT EXISTS q_first bigint,
 ADD COLUMN IF NOT EXISTS q_terminal bigint,
 ADD COLUMN IF NOT EXISTS q_changed bigint,
 ADD COLUMN IF NOT EXISTS q_rev int NOT NULL DEFAULT 0,
 ADD COLUMN IF NOT EXISTS q_due bigint,
 ADD COLUMN IF NOT EXISTS q_owner text,
 ADD COLUMN IF NOT EXISTS q_reason text;
CREATE INDEX IF NOT EXISTS ek_q_due ON ek_traces(space,q_due) WHERE q_due IS NOT NULL;
CREATE TABLE IF NOT EXISTS ek_quality_policies(
 space text REFERENCES ek_spaces ON DELETE CASCADE,id text,revision int NOT NULL,seed text NOT NULL,config jsonb NOT NULL,updated bigint NOT NULL,
 PRIMARY KEY(space,id)
);
CREATE TABLE IF NOT EXISTS ek_quality_versions(
 space text,id text,policy_id text NOT NULL,revision int NOT NULL,seed text NOT NULL,config jsonb NOT NULL,signature text NOT NULL,starts bigint NOT NULL,ends bigint,
 model jsonb,hook bytea,hook_host text,PRIMARY KEY(space,id),FOREIGN KEY(space,policy_id) REFERENCES ek_quality_policies ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS ek_q_active ON ek_quality_versions(space,(config->>'agent'),(config->>'platform')) WHERE ends IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ek_q_policy ON ek_quality_versions(space,policy_id) WHERE ends IS NULL;
CREATE TABLE IF NOT EXISTS ek_quality_samples(
 space text,trace_id text,version_id text NOT NULL,version text NOT NULL,at bigint NOT NULL,
 source_rev int NOT NULL,snapshot int NOT NULL DEFAULT 0,result_id text,valid boolean NOT NULL DEFAULT true,
 decision jsonb NOT NULL,technical text NOT NULL,signals jsonb NOT NULL DEFAULT '{}',
 first_result bigint,updated bigint NOT NULL,group_id text NOT NULL,cleaned boolean NOT NULL DEFAULT false,
 PRIMARY KEY(space,trace_id), FOREIGN KEY(space,version_id) REFERENCES ek_quality_versions ON DELETE CASCADE
);
ALTER TABLE ek_quality_samples ADD COLUMN IF NOT EXISTS q_facts jsonb;
CREATE INDEX IF NOT EXISTS ek_q_time ON ek_quality_samples(space,version_id,at DESC,trace_id DESC);
CREATE INDEX IF NOT EXISTS ek_q_filter ON ek_quality_samples(space,version_id,version,at);
CREATE TABLE IF NOT EXISTS ek_quality_results(
 space text,id text,trace_id text,revision int NOT NULL,created bigint NOT NULL,decision jsonb NOT NULL,source_rev int NOT NULL,
 PRIMARY KEY(space,id),UNIQUE(space,trace_id,revision),FOREIGN KEY(space,trace_id) REFERENCES ek_quality_samples ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS ek_quality_windows(
 space text,version_id text,version text,at bigint,counts jsonb,dirty boolean NOT NULL DEFAULT true,revision int NOT NULL DEFAULT 0,updated bigint,
 PRIMARY KEY(space,version_id,version,at),FOREIGN KEY(space,version_id) REFERENCES ek_quality_versions ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS ek_quality_issues(
 space text,result_id text,issue_id text,PRIMARY KEY(space,result_id,issue_id),
 FOREIGN KEY(space,result_id) REFERENCES ek_quality_results ON DELETE CASCADE,
 FOREIGN KEY(space,issue_id) REFERENCES ek_issues ON DELETE CASCADE
);
${extensionSQL}
${monitoringSQL}
`;
