export const monitoringSQL = `
CREATE TABLE IF NOT EXISTS ek_quality_reviews(
 space text,id text,result_id text NOT NULL,version_id text NOT NULL,cohort text NOT NULL,held boolean NOT NULL,
 selected bigint NOT NULL,decision text,reason text,reviewed bigint,
 PRIMARY KEY(space,id),UNIQUE(space,result_id,cohort),
 FOREIGN KEY(space,result_id) REFERENCES ek_quality_results ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ek_q_review ON ek_quality_reviews(space,version_id,cohort);
CREATE TABLE IF NOT EXISTS ek_quality_alerts(
 space text,id text,version_id text NOT NULL,version text NOT NULL,kind text NOT NULL,identity text NOT NULL,
 trace_id text,opened bigint NOT NULL,updated bigint NOT NULL,first_seen jsonb NOT NULL,current_data jsonb NOT NULL,
 ack bigint,closed bigint,revision int NOT NULL DEFAULT 1,
 PRIMARY KEY(space,id),FOREIGN KEY(space,version_id) REFERENCES ek_quality_versions ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS ek_q_alert_active ON ek_quality_alerts(space,identity) WHERE closed IS NULL;
CREATE INDEX IF NOT EXISTS ek_q_alert_log ON ek_quality_alerts(space,version_id,updated DESC);
CREATE TABLE IF NOT EXISTS ek_quality_deliveries(
 space text,id text,alert_id text NOT NULL,due bigint NOT NULL,status text NOT NULL,event jsonb NOT NULL,attempts int NOT NULL DEFAULT 0,
 PRIMARY KEY(space,id),FOREIGN KEY(space,alert_id) REFERENCES ek_quality_alerts ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ek_q_hook_due ON ek_quality_deliveries(space,due) WHERE status='pending';
`;
