ALTER TABLE task_operations ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT clock_timestamp();
ALTER TABLE task_operations ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
ALTER TABLE task_operations ADD COLUMN IF NOT EXISTS lease_token uuid;
ALTER TABLE task_operations ADD COLUMN IF NOT EXISTS lease_until timestamptz;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='task_operations'::regclass AND conname='task_operations_attempts_nonnegative') THEN
  ALTER TABLE task_operations ADD CONSTRAINT task_operations_attempts_nonnegative CHECK(attempts>=0);
 END IF;
END $$;
CREATE INDEX IF NOT EXISTS task_operations_ready_idx ON task_operations(tenant_id,collective_id,lease_until,created_at) WHERE state IN ('queued','running');
