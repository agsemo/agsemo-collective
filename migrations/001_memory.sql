-- Tenant-scoped immutable memory records and their transactional event trail.
CREATE TABLE IF NOT EXISTS capsules (
  tenant_id text NOT NULL,
  capsule_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, capsule_id)
);

CREATE TABLE IF NOT EXISTS capsule_versions (
  tenant_id text NOT NULL,
  capsule_id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  attestation jsonb NOT NULL CHECK (jsonb_typeof(attestation) = 'object'),
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, capsule_id, version),
  FOREIGN KEY (tenant_id, capsule_id) REFERENCES capsules (tenant_id, capsule_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS capsule_status (
  tenant_id text NOT NULL,
  capsule_id text NOT NULL,
  version integer NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'revoked', 'expired', 'superseded')),
  reason text,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, capsule_id, version),
  FOREIGN KEY (tenant_id, capsule_id, version) REFERENCES capsule_versions (tenant_id, capsule_id, version) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS outcomes (
  tenant_id text NOT NULL,
  outcome_id uuid NOT NULL DEFAULT gen_random_uuid(),
  capsule_id text NOT NULL,
  version integer NOT NULL,
  task_id text NOT NULL,
  agent_id text NOT NULL,
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  passed boolean NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, outcome_id),
  FOREIGN KEY (tenant_id, capsule_id, version) REFERENCES capsule_versions (tenant_id, capsule_id, version) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS outbox (
  tenant_id text NOT NULL,
  event_id uuid NOT NULL DEFAULT gen_random_uuid(),
  aggregate_type text NOT NULL,
  aggregate_id text NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivered_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  PRIMARY KEY (tenant_id, event_id)
);

CREATE INDEX IF NOT EXISTS capsule_versions_lookup_idx ON capsule_versions (tenant_id, capsule_id, version DESC);
CREATE INDEX IF NOT EXISTS outcomes_capsule_idx ON outcomes (tenant_id, capsule_id, version, recorded_at DESC);
CREATE INDEX IF NOT EXISTS outbox_pending_idx ON outbox (tenant_id, created_at) WHERE delivered_at IS NULL;

-- A published payload and its attestation are evidence and cannot be rewritten or removed.
CREATE OR REPLACE FUNCTION reject_published_version_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'published capsule versions are immutable';
END;
$$;
DROP TRIGGER IF EXISTS capsule_versions_immutable ON capsule_versions;
CREATE TRIGGER capsule_versions_immutable BEFORE UPDATE OR DELETE ON capsule_versions
FOR EACH ROW EXECUTE FUNCTION reject_published_version_mutation();

-- Every tenant-owned table fails closed when the transaction has no tenant context.
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['capsules','capsule_versions','capsule_status','outcomes','outbox'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')) WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      table_name
    );
  END LOOP;
END;
$$;
