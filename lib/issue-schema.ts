export const issueSQL = `
 CREATE TABLE IF NOT EXISTS ek_issues(
  space text REFERENCES ek_spaces ON DELETE CASCADE,id text,trace_id text NOT NULL,span_id text NOT NULL,
  category text NOT NULL,severity text NOT NULL,description text NOT NULL,source_stamp text NOT NULL,
  source_flags jsonb NOT NULL,draft jsonb,revision int NOT NULL DEFAULT 1,cycle int NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'open' CHECK(state IN ('open','resolved','ignored')),current_link_id text,updated_at bigint NOT NULL,
  PRIMARY KEY(space,id), UNIQUE(space,trace_id,span_id,category)
 );
 CREATE INDEX IF NOT EXISTS ek_issue_order ON ek_issues(space,updated_at DESC,id DESC);
 CREATE TABLE IF NOT EXISTS ek_issue_cases(
  space text,id text,issue_id text NOT NULL,dataset_id text NOT NULL,case_id text NOT NULL,case_digest text NOT NULL,
  origin_link_id text NOT NULL,parent_link_id text,kind text NOT NULL,created_at bigint NOT NULL,
  PRIMARY KEY(space,id),UNIQUE(space,issue_id,dataset_id,case_id),
  FOREIGN KEY(space,issue_id) REFERENCES ek_issues ON DELETE CASCADE
 );
 CREATE INDEX IF NOT EXISTS ek_issue_asset ON ek_issue_cases(space,dataset_id,case_id);
 CREATE TABLE IF NOT EXISTS ek_issue_verifications(
  space text,id text,seq bigserial,issue_id text NOT NULL,cycle int NOT NULL,link_id text NOT NULL,
  role text NOT NULL CHECK(role IN ('original','candidate')),job_id text NOT NULL,agent_id text NOT NULL,agent_version text NOT NULL,
  mode text NOT NULL,rubric_id text,k int NOT NULL,report_id text,result jsonb,decided_at bigint,created_at bigint NOT NULL,
  owner text,due bigint NOT NULL DEFAULT 0,attempts int NOT NULL DEFAULT 0,
  PRIMARY KEY(space,id),UNIQUE(space,job_id),
  FOREIGN KEY(space,issue_id) REFERENCES ek_issues ON DELETE CASCADE,
  FOREIGN KEY(space,link_id) REFERENCES ek_issue_cases ON DELETE CASCADE,
  FOREIGN KEY(space,job_id) REFERENCES ek_jobs, FOREIGN KEY(space,report_id) REFERENCES ek_runs
 );
 CREATE INDEX IF NOT EXISTS ek_issue_verified ON ek_issue_verifications(space,issue_id,cycle,seq DESC);
 CREATE UNIQUE INDEX IF NOT EXISTS ek_issue_running ON ek_issue_verifications(space,issue_id) WHERE result IS NULL;
 CREATE TABLE IF NOT EXISTS ek_issue_events(
  space text,seq bigserial,issue_id text NOT NULL,cycle int NOT NULL,action text NOT NULL,
  request_id text NOT NULL,request_digest text NOT NULL,refs jsonb NOT NULL,note text,created_at bigint NOT NULL,
  PRIMARY KEY(space,request_id),FOREIGN KEY(space,issue_id) REFERENCES ek_issues ON DELETE CASCADE
 );
 CREATE INDEX IF NOT EXISTS ek_issue_history ON ek_issue_events(space,issue_id,seq DESC);
`;
