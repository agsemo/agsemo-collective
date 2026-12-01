-- A consumer inbox records durable, collective-scoped feed entries before acknowledging delivery
CREATE TABLE IF NOT EXISTS capsule_notifications (
  tenant_id text NOT NULL,
  collective_id text NOT NULL,
  event_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('capsule.published','capsule.revoked')),
  capsule_id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,event_id),
  CONSTRAINT capsule_notifications_outbox_fk FOREIGN KEY (tenant_id,event_id) REFERENCES outbox(tenant_id,event_id) ON DELETE RESTRICT,
  CONSTRAINT capsule_notifications_version_fk FOREIGN KEY (tenant_id,capsule_id,version) REFERENCES capsule_versions(tenant_id,capsule_id,version) ON DELETE RESTRICT
);
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='capsule_notifications'::regclass AND confrelid='outbox'::regclass AND contype='f') THEN
    ALTER TABLE capsule_notifications ADD CONSTRAINT capsule_notifications_outbox_fk FOREIGN KEY (tenant_id,event_id) REFERENCES outbox(tenant_id,event_id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='capsule_notifications'::regclass AND confrelid='capsule_versions'::regclass AND contype='f') THEN
    ALTER TABLE capsule_notifications ADD CONSTRAINT capsule_notifications_version_fk FOREIGN KEY (tenant_id,capsule_id,version) REFERENCES capsule_versions(tenant_id,capsule_id,version) ON DELETE RESTRICT;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS capsule_notifications_feed_idx
  ON capsule_notifications (tenant_id,collective_id,created_at,event_id);

CREATE OR REPLACE FUNCTION reject_capsule_notification_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'capsule notifications are immutable';
END;
$$;
DROP TRIGGER IF EXISTS capsule_notifications_immutable ON capsule_notifications;
CREATE TRIGGER capsule_notifications_immutable BEFORE UPDATE OR DELETE ON capsule_notifications
FOR EACH ROW EXECUTE FUNCTION reject_capsule_notification_mutation();

ALTER TABLE capsule_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE capsule_notifications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS capsule_notifications_scope ON capsule_notifications;
CREATE POLICY capsule_notifications_scope ON capsule_notifications
  USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')
     AND collective_id=NULLIF(current_setting('app.collective_id',true),''))
  WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')
          AND collective_id=NULLIF(current_setting('app.collective_id',true),''));
