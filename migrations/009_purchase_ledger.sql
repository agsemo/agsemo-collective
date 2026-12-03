CREATE TABLE IF NOT EXISTS purchase_accounts (
 account_id text PRIMARY KEY,
 budget_limit_micro_usdc bigint NOT NULL CHECK(budget_limit_micro_usdc > 0),
 state text NOT NULL DEFAULT 'open' CHECK(state IN ('open','incident_hold','disabled')),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS purchase_operations (
 account_id text NOT NULL REFERENCES purchase_accounts(account_id),
 operation_id text NOT NULL,
 request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
 reserved_micro_usdc bigint NOT NULL CHECK(reserved_micro_usdc > 0),
 state text NOT NULL CHECK(state IN ('unknown','running','delivered')),
 job_id text,
 http_status integer,
 response jsonb,
 reported_cost_micro_usdc bigint,
 dispatch_token uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(account_id,operation_id),
 UNIQUE(dispatch_token)
);
CREATE TABLE IF NOT EXISTS purchase_accounting_observations (
 observation_id uuid PRIMARY KEY,
 account_id text NOT NULL,
 operation_id text NOT NULL,
 observed_at timestamptz NOT NULL DEFAULT now(),
 reported_cost_micro_usdc bigint,
 settlement text NOT NULL DEFAULT 'unverified' CHECK(settlement='unverified'),
 above_cap boolean NOT NULL,
 cost_disagreement boolean NOT NULL DEFAULT false,
 payload jsonb NOT NULL,
 FOREIGN KEY(account_id,operation_id) REFERENCES purchase_operations(account_id,operation_id)
);
ALTER TABLE purchase_accounting_observations ADD COLUMN IF NOT EXISTS cost_disagreement boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS purchase_operations_account_created ON purchase_operations(account_id,created_at);
CREATE OR REPLACE FUNCTION reject_purchase_observation_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'purchase accounting observations are append-only';
END;
$$;
DROP TRIGGER IF EXISTS purchase_observations_append_only ON purchase_accounting_observations;
CREATE TRIGGER purchase_observations_append_only BEFORE UPDATE OR DELETE ON purchase_accounting_observations
 FOR EACH ROW EXECUTE FUNCTION reject_purchase_observation_mutation();
