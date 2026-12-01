-- Immutable graph snapshots are versioned so every published provenance fact remains auditable.
CREATE TABLE IF NOT EXISTS provenance_revisions (
  tenant_id text NOT NULL,
  collective_id text NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, collective_id, revision)
);
CREATE TABLE IF NOT EXISTS provenance_heads (
  tenant_id text NOT NULL,
  collective_id text NOT NULL,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  PRIMARY KEY (tenant_id, collective_id)
);
CREATE TABLE IF NOT EXISTS provenance_nodes (
  tenant_id text NOT NULL,
  collective_id text NOT NULL,
  revision bigint NOT NULL,
  node_id text NOT NULL,
  kind text NOT NULL,
  attrs jsonb NOT NULL CHECK (jsonb_typeof(attrs) = 'object'),
  PRIMARY KEY (tenant_id, collective_id, revision, node_id),
  FOREIGN KEY (tenant_id, collective_id, revision) REFERENCES provenance_revisions(tenant_id, collective_id, revision) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS provenance_edges (
  tenant_id text NOT NULL,
  collective_id text NOT NULL,
  revision bigint NOT NULL,
  edge_kind text NOT NULL,
  from_id text NOT NULL,
  from_kind text NOT NULL,
  to_id text NOT NULL,
  to_kind text NOT NULL,
  PRIMARY KEY (tenant_id, collective_id, revision, edge_kind, from_id, to_id),
  FOREIGN KEY (tenant_id, collective_id, revision, from_id) REFERENCES provenance_nodes(tenant_id, collective_id, revision, node_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, collective_id, revision, to_id) REFERENCES provenance_nodes(tenant_id, collective_id, revision, node_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS provenance_latest_idx ON provenance_revisions(tenant_id, collective_id, revision DESC);
CREATE OR REPLACE FUNCTION reject_provenance_snapshot_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'provenance snapshots are append-only'; END;
$$;
DROP TRIGGER IF EXISTS provenance_revision_immutable ON provenance_revisions;
CREATE TRIGGER provenance_revision_immutable BEFORE UPDATE OR DELETE ON provenance_revisions FOR EACH ROW EXECUTE FUNCTION reject_provenance_snapshot_mutation();
DROP TRIGGER IF EXISTS provenance_nodes_immutable ON provenance_nodes;
CREATE TRIGGER provenance_nodes_immutable BEFORE UPDATE OR DELETE ON provenance_nodes FOR EACH ROW EXECUTE FUNCTION reject_provenance_snapshot_mutation();
DROP TRIGGER IF EXISTS provenance_edges_immutable ON provenance_edges;
CREATE TRIGGER provenance_edges_immutable BEFORE UPDATE OR DELETE ON provenance_edges FOR EACH ROW EXECUTE FUNCTION reject_provenance_snapshot_mutation();
DO $$
DECLARE t text;
BEGIN
 FOREACH t IN ARRAY ARRAY['provenance_revisions','provenance_heads','provenance_nodes','provenance_edges'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('DROP POLICY IF EXISTS provenance_scope ON %I',t);
  EXECUTE format('CREATE POLICY provenance_scope ON %I USING (tenant_id=NULLIF(current_setting(''app.tenant_id'',true),'''') AND collective_id=NULLIF(current_setting(''app.collective_id'',true),'''')) WITH CHECK (tenant_id=NULLIF(current_setting(''app.tenant_id'',true),'''') AND collective_id=NULLIF(current_setting(''app.collective_id'',true),''''))',t);
 END LOOP;
END $$;

-- Once the head advances, no fact may be appended to that completed snapshot.
CREATE OR REPLACE FUNCTION reject_completed_snapshot_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_revision bigint;
BEGIN
 SELECT revision INTO current_revision FROM provenance_heads
 WHERE tenant_id=NEW.tenant_id AND collective_id=NEW.collective_id FOR SHARE;
 IF current_revision IS NULL OR NEW.revision <= current_revision THEN
  RAISE EXCEPTION 'completed provenance snapshot is immutable';
 END IF;
 RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS provenance_nodes_frozen ON provenance_nodes;
CREATE TRIGGER provenance_nodes_frozen BEFORE INSERT ON provenance_nodes FOR EACH ROW EXECUTE FUNCTION reject_completed_snapshot_insert();
DROP TRIGGER IF EXISTS provenance_edges_frozen ON provenance_edges;
CREATE TRIGGER provenance_edges_frozen BEFORE INSERT ON provenance_edges FOR EACH ROW EXECUTE FUNCTION reject_completed_snapshot_insert();
