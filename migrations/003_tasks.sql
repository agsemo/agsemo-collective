CREATE TABLE IF NOT EXISTS task_operations (
 tenant_id text NOT NULL,
 collective_id text NOT NULL,
 operation_id uuid NOT NULL,
 task_id uuid NOT NULL,
 idempotency_key text NOT NULL,
 request_hash text NOT NULL,
 state text NOT NULL CHECK(state IN ('queued','running','succeeded','failed')),
 result jsonb,
 error text,
 started_at timestamptz,
 completed_at timestamptz,
 PRIMARY KEY(tenant_id,operation_id),
 UNIQUE(tenant_id,collective_id,idempotency_key),
 UNIQUE(tenant_id,task_id)
);
ALTER TABLE task_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_operations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON task_operations;
CREATE POLICY tenant_isolation ON task_operations
 USING(tenant_id=NULLIF(current_setting('app.tenant_id',true),''))
 WITH CHECK(tenant_id=NULLIF(current_setting('app.tenant_id',true),''));
