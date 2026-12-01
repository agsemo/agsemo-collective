ALTER TABLE outbox ADD COLUMN IF NOT EXISTS lease_token uuid;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS lease_until timestamptz;
CREATE INDEX IF NOT EXISTS outbox_ready_idx ON outbox(tenant_id,lease_until,created_at) WHERE delivered_at IS NULL;
