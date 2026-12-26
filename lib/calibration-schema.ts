export const calibrationSQL = `
  CREATE TABLE IF NOT EXISTS ek_calibrations (
    space text, id text, run_id text NOT NULL, name text NOT NULL,
    state text NOT NULL DEFAULT 'labeling' CHECK(state IN ('labeling','analyzing','finalized')),
    revision int NOT NULL DEFAULT 1, preview jsonb NOT NULL, algorithm int NOT NULL DEFAULT 1,
    rubric_id text NOT NULL, threshold int NOT NULL CHECK(threshold BETWEEN 1 AND 100),
    candidate int CHECK(candidate BETWEEN 1 AND 100), result jsonb, saved_id text,
    reviewed int NOT NULL, reused boolean NOT NULL,
    created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), sort_id bigserial,
    PRIMARY KEY(space,id), UNIQUE(space,id,run_id),
    FOREIGN KEY(space,run_id) REFERENCES ek_runs
  );
  CREATE INDEX IF NOT EXISTS ek_calibration_order ON ek_calibrations(space,sort_id DESC);
  CREATE INDEX IF NOT EXISTS ek_calibration_run ON ek_calibrations(space,run_id);
  CREATE TABLE IF NOT EXISTS ek_calibration_items (
    space text, calibration_id text, run_id text NOT NULL, idx int, position int NOT NULL,
    case_id text NOT NULL, attempt int NOT NULL, held boolean NOT NULL,
    score double precision NOT NULL CHECK(score BETWEEN 0 AND 100),
    line int CHECK(line BETWEEN 1 AND 100), label text CHECK(label IN ('pass','fail','unsure')),
    tag text, note text NOT NULL DEFAULT '', revision int NOT NULL DEFAULT 1,
    updated_at timestamptz DEFAULT now(),
    PRIMARY KEY(space,calibration_id,idx), UNIQUE(space,calibration_id,position),
    FOREIGN KEY(space,calibration_id,run_id) REFERENCES ek_calibrations(space,id,run_id) ON DELETE CASCADE,
    FOREIGN KEY(space,run_id,idx) REFERENCES ek_trials
  );
`;
