// Autonomous acquisition task: decide, at most once purchase, verify, then report.
//
// Flow: selectAction decides with no local candidates. Only the exact action 'buy'
// may call the injected purchase function, once. The delivered answer is parsed and
// run through runDemo, which verifies, signs, checks and transfers the procedure.
// Any failure after a rejected answer may run a built-in local procedure, reported
// separately and never counted as purchased content.
import { createHash } from 'node:crypto';
import { runDemo } from './demo.mts';
import { environmentFor } from './inventory-api.mts';
import type { JobResponse, PurchaseJournal, PurchaseOperation } from './purchase.mts';
import type { Procedure } from './runtime.mts';
import { selectAction, type Action, type CostSummary, type Economics, type Selection, type TaskContext } from './selection.mts';

export const AUTONOMOUS_SCHEMA_VERSION = 1 as const;

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,100}$/;
const RESERVED_IDS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const MAX_MESSAGE_CHARS = 2000;
const ACCESS = { tenant: 'autonomous-demo', collective: 'inventory-team' };
const PURPOSE = 'inventory-export';
const TASK_QUERY = 'export every fire record without losses or duplicates across pages of a snapshot-stable API';
const PROCEDURE_ORIGIN = 'Built-in procedure authored in code, not discovered by a model or purchased';

export type DemoReport = Awaited<ReturnType<typeof runDemo>>;
export type Outcome = 'not_purchased' | 'delivery_unresolved' | 'purchased_procedure_rejected' | 'purchased_procedure_used';
export type FailurePhase = 'purchase' | 'delivery' | 'parse' | 'execution_and_verification' | 'transfer_gates';

export interface Failure {
  phase: FailurePhase;
  error_type: string;
  reason: string;
}

export interface AutonomousEvent {
  type: string;
  action?: Action;
  state?: string;
  phase?: FailurePhase;
  passed?: boolean;
  reason?: string;
}

export interface Decision {
  action: Action;
  reasons: string[];
  costs: CostSummary;
  // Policy inputs as supplied, so a refusal can be audited.
  inputs: { max_micro_usdc: number; budget_micro_usdc: number; kill_switch: boolean };
}

export interface LocalExploration {
  used_purchased_content: false;
  procedure_origin: string;
  report: DemoReport | null;
  error_type: string | null;
}

export interface AutonomousInput {
  operationId: string;
  message: string;
  parse: (answer: unknown) => Procedure;
  purchase: (request: { id: string; message: string; maxMicroUsdc: number }) => Promise<PurchaseOperation>;
  maxMicroUsdc: number;
  budgetMicroUsdc: number;
  killSwitch?: boolean;
  // Only an explicit 'testnet' value is accepted and labelled; the network is never inferred.
  networkLabel?: 'testnet';
  onEvent?: (event: AutonomousEvent) => void;
}

export interface AutonomousReport {
  schema_version: typeof AUTONOMOUS_SCHEMA_VERSION;
  operation_id: string;
  request_sha256: string;
  job_id: string | null;
  purchase_state: PurchaseOperation['state'] | null;
  http_status: number | null;
  decision: Decision;
  outcome: Outcome;
  failure: Failure | null;
  answer_sha256: string | null;
  reported_cost_usd: number | null;
  settlement: 'unverified';
  // Calls this run made to the injected purchase function. The journal may return an
  // existing operation for a repeated id without sending a new request.
  purchase_attempts: 0 | 1;
  used_purchased_content: boolean;
  transfer: DemoReport | null;
  local_exploration: LocalExploration | null;
  labels: string[];
  events: AutonomousEvent[];
}

const REJECTION_REASONS: Record<'parse' | 'execution_and_verification' | 'transfer_gates', string> = {
  parse: 'Delivered answer is not a valid bounded procedure',
  execution_and_verification: 'Delivered procedure failed execution or verification',
  transfer_gates: 'Delivered procedure failed transfer gates',
};

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'Error');
const reportedCost = (response: JobResponse | undefined): number | null =>
  typeof response?.costUsd === 'number' ? response.costUsd : null;

function validateInput(input: AutonomousInput): void {
  if (typeof input.operationId !== 'string' || RESERVED_IDS.includes(input.operationId) || !ID_PATTERN.test(input.operationId)) {
    throw new Error('Invalid operation id');
  }
  if (typeof input.message !== 'string' || input.message.length < 1 || input.message.length > MAX_MESSAGE_CHARS) {
    throw new Error(`Public message must contain 1 to ${MAX_MESSAGE_CHARS} characters`);
  }
  if (!Number.isSafeInteger(input.maxMicroUsdc) || input.maxMicroUsdc < 1) throw new Error('Explicit positive request budget required');
  if (!Number.isSafeInteger(input.budgetMicroUsdc) || input.budgetMicroUsdc < 0) throw new Error('Budget must be a non-negative integer');
  if (input.killSwitch !== undefined && typeof input.killSwitch !== 'boolean') throw new Error('Invalid kill switch');
  if (input.networkLabel !== undefined && input.networkLabel !== 'testnet') throw new Error('Invalid network label');
  if (typeof input.parse !== 'function' || typeof input.purchase !== 'function') throw new Error('parse and purchase are required');
}

/**
 * Pure policy decision for one task with no local candidates.
 *
 * Policy configuration, not measurements (documented here so reviewers can audit them):
 * - exploreCostEstimate null: this runner has no local author that could discover a
 *   procedure, so the cost is unknown. A blocked purchase therefore ends in 'abstain'
 *   with its reason. The built-in run after a rejection is a separate control, not exploration.
 * - revalidateCostEstimate null: there are no candidates, so revalidation cannot occur.
 * - purchase.available true and payloadPublicSafe true: this runner is configured with one
 *   purchase path and sends only caller-supplied public text (the CLI uses the public
 *   acquisition message). Callers must not pass private text.
 * Inputs from the caller, not estimates:
 * - purchase.maxCost is the request cap the run is authorized to reserve. The real price is
 *   unknown until the provider answers, so it is never reported as a measured cost.
 * - budgetRemaining is the total budget supplied for this run, an upper bound (the journal
 *   enforces its own reservation cap), not a live balance.
 * - killSwitch is passed through unchanged.
 *
 * With budget >= maxMicroUsdc and no kill switch, 'buy' follows from the policy itself:
 * no usable knowledge, purchase available, public payload, affordable buy.
 */
export function decideAutonomousAction({ maxMicroUsdc, budgetMicroUsdc, killSwitch = false }: {
  maxMicroUsdc: number;
  budgetMicroUsdc: number;
  killSwitch?: boolean;
}): Selection {
  const task: TaskContext = {
    access: ACCESS,
    purpose: PURPOSE,
    environment: environmentFor('v1'),
    query: TASK_QUERY,
    impact: 'low',
  };
  const economics: Economics = {
    exploreCostEstimate: null,
    revalidateCostEstimate: null,
    purchase: { available: true, maxCost: maxMicroUsdc, payloadPublicSafe: true },
    budgetRemaining: budgetMicroUsdc,
    killSwitch,
  };
  return selectAction([], task, economics);
}

/**
 * Purchase once, then wait for a pending job. perform() sends at most one POST per operation id
 * and returns the existing operation on a repeat; every later request is a GET for the same job.
 * An operation without a job id cannot be reconciled and is returned unchanged.
 */
export async function purchaseAndReconcile(
  journal: Pick<PurchaseJournal, 'perform' | 'reconcile'>,
  request: { id: string; message: string; maxMicroUsdc: number },
  { polls = 12, delayMs = 10_000 }: { polls?: number; delayMs?: number } = {},
): Promise<PurchaseOperation> {
  let operation = await journal.perform(request);
  for (let poll = 0; poll < polls && operation.state !== 'delivered' && operation.jobId; poll++) {
    await new Promise(done => setTimeout(done, delayMs));
    try {
      operation = await journal.reconcile(request.id);
    } catch {
      // A failed status read never changes the operation and never triggers another purchase.
    }
  }
  return operation;
}

async function localExploration(): Promise<LocalExploration> {
  try {
    return { used_purchased_content: false, procedure_origin: PROCEDURE_ORIGIN, report: await runDemo(), error_type: null };
  } catch (error) {
    return { used_purchased_content: false, procedure_origin: PROCEDURE_ORIGIN, report: null, error_type: errorName(error) };
  }
}

export async function runAutonomousTask(input: AutonomousInput): Promise<AutonomousReport> {
  validateInput(input);
  const { operationId, message, parse, purchase, maxMicroUsdc, budgetMicroUsdc, killSwitch = false, networkLabel, onEvent } = input;
  const events: AutonomousEvent[] = [];
  const emit = (event: AutonomousEvent): void => {
    events.push(event);
    onEvent?.(event);
  };

  const selection = decideAutonomousAction({ maxMicroUsdc, budgetMicroUsdc, killSwitch });
  emit({ type: 'decision', action: selection.action, reason: selection.reasons.join(', ') });
  const base = {
    schema_version: AUTONOMOUS_SCHEMA_VERSION,
    operation_id: operationId,
    request_sha256: sha256(message),
    decision: {
      action: selection.action,
      reasons: [...selection.reasons],
      costs: selection.costs,
      inputs: { max_micro_usdc: maxMicroUsdc, budget_micro_usdc: budgetMicroUsdc, kill_switch: killSwitch },
    },
    settlement: 'unverified' as const,
    labels: ['synthetic data', 'same operator', ...(networkLabel === 'testnet' ? ['testnet'] : [])],
  };
  const state: {
    job_id: string | null;
    purchase_state: PurchaseOperation['state'] | null;
    http_status: number | null;
    outcome: Outcome;
    failure: Failure | null;
    answer_sha256: string | null;
    reported_cost_usd: number | null;
    purchase_attempts: 0 | 1;
    transfer: DemoReport | null;
    local_exploration: LocalExploration | null;
  } = {
    job_id: null,
    purchase_state: null,
    http_status: null,
    outcome: 'not_purchased',
    failure: null,
    answer_sha256: null,
    reported_cost_usd: null,
    purchase_attempts: 0,
    transfer: null,
    local_exploration: null,
  };
  const finish = (): AutonomousReport => {
    emit({ type: 'outcome', reason: state.outcome });
    return { ...base, ...state, used_purchased_content: state.outcome === 'purchased_procedure_used', events };
  };

  // Only the exact 'buy' action reaches the purchase function, and only once.
  if (selection.action !== 'buy') return finish();

  state.purchase_attempts = 1;
  emit({ type: 'purchase_requested' });
  let operation: PurchaseOperation;
  try {
    operation = await purchase({ id: operationId, message, maxMicroUsdc });
  } catch (error) {
    // The journal may have sent the request before failing, so the outcome stays unresolved.
    state.outcome = 'delivery_unresolved';
    state.failure = { phase: 'purchase', error_type: errorName(error), reason: 'Purchase call failed; delivery state unknown, not repeated' };
    emit({ type: 'purchase_failed', phase: 'purchase', reason: state.failure.error_type });
    return finish();
  }

  const response = operation.response;
  state.job_id = operation.jobId ?? null;
  state.purchase_state = operation.state;
  state.http_status = operation.http_status ?? null;
  state.reported_cost_usd = reportedCost(response);
  emit({ type: 'purchase_returned', state: operation.state });

  if (operation.state !== 'delivered' || response?.status !== 'complete') {
    state.outcome = 'delivery_unresolved';
    state.failure = {
      phase: 'delivery',
      error_type: 'DeliveryUnresolved',
      reason: operation.state === 'delivered' ? 'Provider response is not complete' : `Purchase state is ${operation.state}; not confirmed`,
    };
    emit({ type: 'delivery_unresolved', state: operation.state });
    return finish();
  }

  const answer = response.answer;
  state.answer_sha256 = typeof answer === 'string' ? sha256(answer) : null;
  const providerEvidence = {
    operation_id: operationId,
    job_id: operation.jobId ?? null,
    request_hash: operation.requestHash,
    reported_cost_usd: state.reported_cost_usd,
    source: 'Telegraph API',
    settlement: 'unverified',
  };

  let phase: FailurePhase = 'parse';
  try {
    const proposal = parse(answer);
    emit({ type: 'parsed' });
    phase = 'execution_and_verification';
    const transfer = await runDemo({ proposal, providerEvidence });
    state.transfer = transfer;
    phase = 'transfer_gates';
    const passed = Object.values(transfer.checks).every(value => value === true);
    emit({ type: 'transfer_checked', passed });
    if (!passed) throw new Error('Transfer gates failed');
    state.outcome = 'purchased_procedure_used';
  } catch (error) {
    state.outcome = 'purchased_procedure_rejected';
    const reason = phase === 'parse' || phase === 'execution_and_verification' || phase === 'transfer_gates'
      ? REJECTION_REASONS[phase]
      : 'Delivered procedure rejected';
    state.failure = { phase, error_type: errorName(error), reason };
    emit({ type: 'rejected', phase, reason });
    // Never changes the outcome: a separate built-in run, labelled as not purchased content.
    state.local_exploration = await localExploration();
    emit({ type: 'local_exploration', passed: state.local_exploration.report !== null });
  }
  return finish();
}
