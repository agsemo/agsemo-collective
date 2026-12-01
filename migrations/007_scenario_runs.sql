-- A completed scenario, its signed lifecycle records and its graph revision commit together.
CREATE TABLE IF NOT EXISTS scenario_runs (
  tenant_id text NOT NULL,
  collective_id text NOT NULL,
  run_id uuid NOT NULL,
  provenance_revision bigint NOT NULL CHECK (provenance_revision > 0),
  report jsonb NOT NULL CHECK (jsonb_typeof(report) = 'object'),
  lifecycle_snapshots jsonb NOT NULL CHECK (jsonb_typeof(lifecycle_snapshots) = 'object'),
  verification_keys jsonb NOT NULL CHECK (jsonb_typeof(verification_keys) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, collective_id, run_id),
  FOREIGN KEY (tenant_id, collective_id, provenance_revision)
    REFERENCES provenance_revisions(tenant_id, collective_id, revision) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS scenario_runs_scope_created_idx
  ON scenario_runs(tenant_id, collective_id, created_at DESC, run_id);

CREATE OR REPLACE FUNCTION reject_scenario_run_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'completed scenario runs are immutable';
END;
$$;
DROP TRIGGER IF EXISTS scenario_runs_immutable ON scenario_runs;
CREATE TRIGGER scenario_runs_immutable BEFORE UPDATE OR DELETE ON scenario_runs
FOR EACH ROW EXECUTE FUNCTION reject_scenario_run_mutation();

ALTER TABLE scenario_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE scenario_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS scenario_runs_scope ON scenario_runs;
CREATE POLICY scenario_runs_scope ON scenario_runs
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')
     AND collective_id = NULLIF(current_setting('app.collective_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')
          AND collective_id = NULLIF(current_setting('app.collective_id', true), ''));
