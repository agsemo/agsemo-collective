ALTER TABLE task_operations
 ADD COLUMN IF NOT EXISTS execution_contract jsonb NOT NULL DEFAULT '{"schema_version":1,"task_kind":"inventory-transfer","environment":{"domain":"inventory","contract_version":"v1","contract_digest":"inventory-cursor-snapshot-v1","runner_fingerprint":"bounded-dsl-v1","capability_fingerprint":"inventory-read-filter-v1","read_write_class":"read-only"},"policy_ref":{"id":"inventory-transfer-policy","version":1,"digest":"bc6e8f049652bc84a9ad07aebe362b65ae719d199613eac7fa5e1fa6a9e35249"}}'::jsonb;

CREATE OR REPLACE FUNCTION reject_task_execution_contract_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.execution_contract IS DISTINCT FROM NEW.execution_contract THEN
  RAISE EXCEPTION 'Admitted task execution contract is immutable' USING ERRCODE='check_violation';
 END IF;
 RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS task_execution_contract_immutable ON task_operations;
CREATE TRIGGER task_execution_contract_immutable
 BEFORE UPDATE OF execution_contract ON task_operations
 FOR EACH ROW EXECUTE FUNCTION reject_task_execution_contract_update();
