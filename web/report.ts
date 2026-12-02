/*
 * Console report contract
 * =======================
 *
 * The operations console renders ONE JSON object, a `ConsoleReport`. Whoever
 * produces it (the scenario endpoint, a recorded run, a test fixture) only
 * needs this file. All field names are snake_case. Unknown extra fields are
 * ignored by the parser; wrongly typed or out-of-range known fields are
 * rejected with `Error('Invalid console report: <path>')`.
 *
 * Transport
 *   POST /api/scenario  (same-origin, JSON body, response = ConsoleReport)
 *   The console falls back to POST /api/demo (legacy single-page demo report)
 *   and adapts it with `adaptDemoReport` when /api/scenario answers 404.
 *
 * Top level
 *   run_id      string, unique per run
 *   created_at  ISO 8601 timestamp of the run
 *   labels      REQUIRED, always shown in the header, never hidden:
 *                 data     'synthetic' | 'live'
 *                 network  'none' | 'testnet' | 'mainnet'
 *                 operator 'same operator' | any other string (the operator
 *                          name when agents belong to different operators)
 *                 mode     'recorded' | 'live'  ('live' only for a real,
 *                          current external call)
 *   limitations string[] honest statements about what this run does NOT show
 *   raw         optional, any JSON (the source report, kept for export)
 *
 * Sections. Each one is optional. A missing (undefined/null) section renders
 * "not available in this run"; an empty array renders "none in this run".
 *
 *   tasks[]       one entry per task an agent handled (view 1, timeline)
 *     task_id, agent ('A'|'B'|'C'|...), title, input_summary?
 *     decision    'reuse' | 'revalidate' | 'buy' | 'explore' | 'abstain'
 *     reasons     string[] why the decision was taken
 *     capsule_id?, capsule_version?   the capsule the decision refers to
 *     actions[]   {operation, description, connector_calls, status
 *                 ('ok'|'failed'|'skipped'), detail?}
 *     outcome     {status ('succeeded'|'failed'|'refused'|'blocked'|'pending'),
 *                 summary, checked (WHAT property was checked, for example
 *                 "passed checker inventory-oracle on 12 of 12 cases"),
 *                 connector_calls?, duration_ms?}
 *     cost?       Money
 *
 *   capsules[]    capsule cards (view 2)
 *     capsule_id, version, title, lifecycle_state
 *       ('candidate'|'active'|'revalidating'|'blocked'|'revoked'|'expired')
 *     applicability {domain, read_write_class?, required_conditions[]}
 *     environment   string->string fingerprint (contract_version,
 *                   contract_digest, runner_fingerprint, ...)
 *     evidence      four SEPARATE items, never merged into one score:
 *                   self_reported, reproduced, heldout, independent_operator,
 *                   each {state ('present'|'absent'|'pending'),
 *                   description (what was checked, or why absent)}
 *     rights        {license, scope, permitted_uses[], holder?}
 *     validity      {issued_at?, expires_at?, revalidate_after?}
 *     forbidden_conditions string[]
 *     author?, digest?, provenance_roots? string[]
 *
 *   transfer      A -> capsule -> B (view 3)
 *     capsule_id, capsule_version
 *     source_input, receiver_input  {agent, label, records?}
 *     runs[]      {agent, arm ('baseline'|'with_capsule'), success, connector_calls,
 *                 checked, cost?, note?}
 *     refusals[]  {agent, capsule_id, capsule_version?, reason,
 *                 expected_contract?, offered_contract?}
 *
 *   purchases[]   budget and evidence (view 4)
 *     operation_id, description, provider?
 *     reservation?, actual_cost?   Money (actual_cost null while unknown)
 *     operation_state  'requested'|'policy_checked'|'reserved'|'dispatched'|
 *                      'unknown'|'reconciling'|'delivered'|'accepted'|
 *                      'rejected'|'failed'|'manual_review'
 *     payment_state    'not_authorized'|'authorized'|'submitted'|'confirmed'|
 *                      'credited'|'unknown'
 *     accounting_evidence 'none'|'receipt_observed'|'node_verified'|
 *                      'epoch_pending'|'settlement_verified'
 *     note?
 *     Money = {amount: decimal string, unit: string,
 *              environment: 'local'|'testnet'|'production'}.
 *     Only environment 'production' is real currency; everything else is
 *     rendered as test units and never as USD.
 *
 *   queue[]       conflict / revocation queue (view 5)
 *     item_id, kind ('conflict'|'revocation'|'blocked'|'rejection'),
 *     state ('open'|'resolved'), reason, affected_agents string[],
 *     capsule_id?, capsule_version?, checked?, detected_at?
 *
 *   operations    (view 6)
 *     gates[]         {name, status ('passed'|'failed'|'pending'|'skipped'),
 *                     checked, detail?}
 *     kill_switches[] {name, scope, state ('inactive'|'engaged'|'unknown'),
 *                     effect}
 *     benchmark       {comparison, sample_size, metrics[]}
 *       metrics[]     {name, value (number|null), sample_size,
 *                     status ('measured'|'insufficient_evidence'),
 *                     label?, unit?, baseline_value?, minimum_sample_size?,
 *                     note?}
 *       Conventional names: task_success_rate, cost_per_verified_success,
 *       negative_transfer_rate. Use status 'insufficient_evidence' (and
 *       value null) whenever the sample is too small to report a number.
 */

export const DATA_LABELS = ['synthetic', 'live'] as const;
export const NETWORK_LABELS = ['none', 'testnet', 'mainnet'] as const;
export const MODE_LABELS = ['recorded', 'live'] as const;
export const DECISIONS = ['reuse', 'revalidate', 'buy', 'explore', 'abstain'] as const;
export const ACTION_STATUSES = ['ok', 'failed', 'skipped'] as const;
export const OUTCOME_STATUSES = ['succeeded', 'failed', 'refused', 'blocked', 'pending'] as const;
export const LIFECYCLE_STATES = ['candidate', 'active', 'revalidating', 'blocked', 'revoked', 'expired'] as const;
export const EVIDENCE_STATES = ['present', 'absent', 'pending'] as const;
export const EVIDENCE_LEVELS = ['self_reported', 'reproduced', 'heldout', 'independent_operator'] as const;
export const ARMS = ['baseline', 'with_capsule'] as const;
export const MONEY_ENVIRONMENTS = ['local', 'testnet', 'production'] as const;
export const OPERATION_STATES = [
  'requested', 'policy_checked', 'reserved', 'dispatched', 'unknown', 'reconciling',
  'delivered', 'accepted', 'rejected', 'failed', 'manual_review',
] as const;
export const PAYMENT_STATES = ['not_authorized', 'authorized', 'submitted', 'confirmed', 'credited', 'unknown'] as const;
export const ACCOUNTING_STATES = ['none', 'receipt_observed', 'node_verified', 'epoch_pending', 'settlement_verified'] as const;
export const QUEUE_KINDS = ['conflict', 'revocation', 'blocked', 'rejection'] as const;
export const QUEUE_STATES = ['open', 'resolved'] as const;
export const GATE_STATUSES = ['passed', 'failed', 'pending', 'skipped'] as const;
export const KILL_SWITCH_STATES = ['inactive', 'engaged', 'unknown'] as const;
export const METRIC_STATUSES = ['measured', 'insufficient_evidence'] as const;

export type DataLabel = (typeof DATA_LABELS)[number];
export type NetworkLabel = (typeof NETWORK_LABELS)[number];
export type ModeLabel = (typeof MODE_LABELS)[number];
export type Decision = (typeof DECISIONS)[number];
export type ActionStatus = (typeof ACTION_STATUSES)[number];
export type OutcomeStatus = (typeof OUTCOME_STATUSES)[number];
export type LifecycleState = (typeof LIFECYCLE_STATES)[number];
export type EvidenceState = (typeof EVIDENCE_STATES)[number];
export type EvidenceLevel = (typeof EVIDENCE_LEVELS)[number];
export type Arm = (typeof ARMS)[number];
export type MoneyEnvironment = (typeof MONEY_ENVIRONMENTS)[number];
export type OperationState = (typeof OPERATION_STATES)[number];
export type PaymentState = (typeof PAYMENT_STATES)[number];
export type AccountingState = (typeof ACCOUNTING_STATES)[number];
export type QueueKind = (typeof QUEUE_KINDS)[number];
export type QueueState = (typeof QUEUE_STATES)[number];
export type GateStatus = (typeof GATE_STATUSES)[number];
export type KillSwitchState = (typeof KILL_SWITCH_STATES)[number];
export type MetricStatus = (typeof METRIC_STATUSES)[number];

export interface Labels {
  data: DataLabel;
  network: NetworkLabel;
  operator: string;
  mode: ModeLabel;
}

export interface Money {
  amount: string;
  unit: string;
  environment: MoneyEnvironment;
}

export interface TaskAction {
  operation: string;
  description: string;
  connector_calls: number;
  status: ActionStatus;
  detail?: string;
}

export interface TaskOutcome {
  status: OutcomeStatus;
  summary: string;
  checked: string;
  connector_calls?: number;
  duration_ms?: number;
}

export interface TaskEntry {
  task_id: string;
  agent: string;
  title: string;
  input_summary?: string;
  decision: Decision;
  reasons: string[];
  capsule_id?: string;
  capsule_version?: number;
  actions: TaskAction[];
  outcome: TaskOutcome;
  cost?: Money;
}

export interface EvidenceItem {
  state: EvidenceState;
  description: string;
}

export type CapsuleEvidence = Record<EvidenceLevel, EvidenceItem>;

export interface CapsuleEntry {
  capsule_id: string;
  version: number;
  title: string;
  lifecycle_state: LifecycleState;
  applicability: {
    domain: string;
    read_write_class?: string;
    required_conditions: string[];
  };
  environment: Record<string, string>;
  evidence: CapsuleEvidence;
  rights: {
    license: string;
    scope: string;
    permitted_uses: string[];
    holder?: string;
  };
  validity: {
    issued_at?: string;
    expires_at?: string;
    revalidate_after?: string;
  };
  forbidden_conditions: string[];
  author?: string;
  digest?: string;
  provenance_roots?: string[];
}

export interface TransferInput {
  agent: string;
  label: string;
  records?: number;
}

export interface TransferRun {
  agent: string;
  arm: Arm;
  success: boolean;
  connector_calls: number;
  checked: string;
  cost?: Money;
  note?: string;
}

export interface TransferRefusal {
  agent: string;
  capsule_id: string;
  capsule_version?: number;
  reason: string;
  expected_contract?: string;
  offered_contract?: string;
}

export interface TransferSection {
  capsule_id: string;
  capsule_version: number;
  source_input: TransferInput;
  receiver_input: TransferInput;
  runs: TransferRun[];
  refusals: TransferRefusal[];
}

export interface PurchaseEntry {
  operation_id: string;
  description: string;
  provider?: string;
  reservation?: Money;
  actual_cost?: Money;
  operation_state: OperationState;
  payment_state: PaymentState;
  accounting_evidence: AccountingState;
  note?: string;
}

export interface QueueEntry {
  item_id: string;
  kind: QueueKind;
  state: QueueState;
  reason: string;
  affected_agents: string[];
  capsule_id?: string;
  capsule_version?: number;
  checked?: string;
  detected_at?: string;
}

export interface GateCheck {
  name: string;
  status: GateStatus;
  checked: string;
  detail?: string;
}

export interface KillSwitch {
  name: string;
  scope: string;
  state: KillSwitchState;
  effect: string;
}

export interface BenchmarkMetric {
  name: string;
  value: number | null;
  sample_size: number;
  status: MetricStatus;
  label?: string;
  unit?: string;
  baseline_value?: number | null;
  minimum_sample_size?: number;
  note?: string;
}

export interface Benchmark {
  comparison: string;
  sample_size: number;
  metrics: BenchmarkMetric[];
}

export interface OperationsSection {
  gates?: GateCheck[];
  kill_switches?: KillSwitch[];
  benchmark?: Benchmark;
}

export interface ConsoleReport {
  run_id: string;
  created_at: string;
  labels: Labels;
  tasks?: TaskEntry[];
  capsules?: CapsuleEntry[];
  transfer?: TransferSection;
  purchases?: PurchaseEntry[];
  queue?: QueueEntry[];
  operations?: OperationsSection;
  limitations: string[];
  raw?: unknown;
}

export const AUTONOMOUS_BUNDLE_FORMAT = 'agsemo-autonomous-evidence/1' as const;

type Rec = Record<string, unknown>;

const MAX_TEXT = 4000;
const MAX_ITEMS = 500;
const MAX_COUNT = 1_000_000_000;

function fail(path: string): never {
  throw new Error(`Invalid console report: ${path}`);
}

function isRec(value: unknown): value is Rec {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rec(value: unknown, path: string): Rec {
  if (!isRec(value)) fail(path);
  return value;
}

function absent(value: unknown): boolean {
  return value === undefined || value === null;
}

function text(o: Rec, key: string, path: string): string {
  const value = o[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TEXT) fail(`${path}.${key}`);
  return value;
}

function optText(o: Rec, key: string, path: string): string | undefined {
  return absent(o[key]) ? undefined : text(o, key, path);
}

function count(o: Rec, key: string, path: string): number {
  const value = o[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_COUNT) fail(`${path}.${key}`);
  return value;
}

function optCount(o: Rec, key: string, path: string): number | undefined {
  return absent(o[key]) ? undefined : count(o, key, path);
}

function finite(o: Rec, key: string, path: string): number {
  const value = o[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${path}.${key}`);
  return value;
}

function nullableFinite(o: Rec, key: string, path: string): number | null {
  return o[key] === null ? null : finite(o, key, path);
}

function bool(o: Rec, key: string, path: string): boolean {
  const value = o[key];
  if (typeof value !== 'boolean') fail(`${path}.${key}`);
  return value;
}

function oneOf<T extends string>(o: Rec, key: string, path: string, allowed: readonly T[]): T {
  const value = o[key];
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) fail(`${path}.${key}`);
  return value as T;
}

function timestamp(o: Rec, key: string, path: string): string {
  const value = text(o, key, path);
  if (Number.isNaN(Date.parse(value))) fail(`${path}.${key}`);
  return value;
}

function reportTimestamp(o: Rec): string {
  const value = text(o, 'created_at', 'report');
  if (value !== 'not stated' && Number.isNaN(Date.parse(value))) fail('report.created_at');
  return value;
}

function optTimestamp(o: Rec, key: string, path: string): string | undefined {
  return absent(o[key]) ? undefined : timestamp(o, key, path);
}

function items<T>(o: Rec, key: string, path: string, parse: (item: unknown, itemPath: string) => T): T[] {
  const value = o[key];
  if (!Array.isArray(value) || value.length > MAX_ITEMS) fail(`${path}.${key}`);
  return value.map((item, index) => parse(item, `${path}.${key}[${index}]`));
}

function optItems<T>(o: Rec, key: string, path: string, parse: (item: unknown, itemPath: string) => T): T[] | undefined {
  return absent(o[key]) ? undefined : items(o, key, path, parse);
}

function strings(o: Rec, key: string, path: string): string[] {
  return items(o, key, path, (item, itemPath) => {
    if (typeof item !== 'string' || item.length === 0 || item.length > MAX_TEXT) fail(itemPath);
    return item;
  });
}

function optStrings(o: Rec, key: string, path: string): string[] | undefined {
  return absent(o[key]) ? undefined : strings(o, key, path);
}

// Optional keys are only set when present so parsed output stays free of undefined values.
function compact<T extends object>(value: T): T {
  for (const key of Object.keys(value) as Array<keyof T>) {
    if (value[key] === undefined) delete value[key];
  }
  return value;
}

function parseMoney(value: unknown, path: string): Money {
  const o = rec(value, path);
  const amount = text(o, 'amount', path);
  if (!/^\d{1,30}(\.\d{1,18})?$/.test(amount)) fail(`${path}.amount`);
  return {
    amount,
    unit: text(o, 'unit', path),
    environment: oneOf(o, 'environment', path, MONEY_ENVIRONMENTS),
  };
}

function optMoney(o: Rec, key: string, path: string): Money | undefined {
  return absent(o[key]) ? undefined : parseMoney(o[key], `${path}.${key}`);
}

function parseLabels(value: unknown): Labels {
  const o = rec(value, 'labels');
  return {
    data: oneOf(o, 'data', 'labels', DATA_LABELS),
    network: oneOf(o, 'network', 'labels', NETWORK_LABELS),
    operator: text(o, 'operator', 'labels'),
    mode: oneOf(o, 'mode', 'labels', MODE_LABELS),
  };
}

function parseTask(value: unknown, path: string): TaskEntry {
  const o = rec(value, path);
  const outcome = rec(o.outcome, `${path}.outcome`);
  return compact({
    task_id: text(o, 'task_id', path),
    agent: text(o, 'agent', path),
    title: text(o, 'title', path),
    input_summary: optText(o, 'input_summary', path),
    decision: oneOf(o, 'decision', path, DECISIONS),
    reasons: strings(o, 'reasons', path),
    capsule_id: optText(o, 'capsule_id', path),
    capsule_version: optCount(o, 'capsule_version', path),
    actions: items(o, 'actions', path, (item, itemPath) => {
      const a = rec(item, itemPath);
      return compact({
        operation: text(a, 'operation', itemPath),
        description: text(a, 'description', itemPath),
        connector_calls: count(a, 'connector_calls', itemPath),
        status: oneOf(a, 'status', itemPath, ACTION_STATUSES),
        detail: optText(a, 'detail', itemPath),
      });
    }),
    outcome: compact({
      status: oneOf(outcome, 'status', `${path}.outcome`, OUTCOME_STATUSES),
      summary: text(outcome, 'summary', `${path}.outcome`),
      checked: text(outcome, 'checked', `${path}.outcome`),
      connector_calls: optCount(outcome, 'connector_calls', `${path}.outcome`),
      duration_ms: absent(outcome.duration_ms) ? undefined : finite(outcome, 'duration_ms', `${path}.outcome`),
    }),
    cost: optMoney(o, 'cost', path),
  });
}

function parseEvidence(value: unknown, path: string): CapsuleEvidence {
  const o = rec(value, path);
  const level = (name: EvidenceLevel): EvidenceItem => {
    const item = rec(o[name], `${path}.${name}`);
    return {
      state: oneOf(item, 'state', `${path}.${name}`, EVIDENCE_STATES),
      description: text(item, 'description', `${path}.${name}`),
    };
  };
  return {
    self_reported: level('self_reported'),
    reproduced: level('reproduced'),
    heldout: level('heldout'),
    independent_operator: level('independent_operator'),
  };
}

function parseCapsule(value: unknown, path: string): CapsuleEntry {
  const o = rec(value, path);
  const applicability = rec(o.applicability, `${path}.applicability`);
  const rights = rec(o.rights, `${path}.rights`);
  const validity = rec(o.validity, `${path}.validity`);
  const environment = rec(o.environment, `${path}.environment`);
  const fingerprint: Record<string, string> = {};
  for (const [key, entry] of Object.entries(environment)) {
    if (typeof entry !== 'string' || entry.length > MAX_TEXT) fail(`${path}.environment.${key}`);
    fingerprint[key] = entry;
  }
  return compact({
    capsule_id: text(o, 'capsule_id', path),
    version: count(o, 'version', path),
    title: text(o, 'title', path),
    lifecycle_state: oneOf(o, 'lifecycle_state', path, LIFECYCLE_STATES),
    applicability: compact({
      domain: text(applicability, 'domain', `${path}.applicability`),
      read_write_class: optText(applicability, 'read_write_class', `${path}.applicability`),
      required_conditions: strings(applicability, 'required_conditions', `${path}.applicability`),
    }),
    environment: fingerprint,
    evidence: parseEvidence(o.evidence, `${path}.evidence`),
    rights: compact({
      license: text(rights, 'license', `${path}.rights`),
      scope: text(rights, 'scope', `${path}.rights`),
      permitted_uses: strings(rights, 'permitted_uses', `${path}.rights`),
      holder: optText(rights, 'holder', `${path}.rights`),
    }),
    validity: compact({
      issued_at: optTimestamp(validity, 'issued_at', `${path}.validity`),
      expires_at: optTimestamp(validity, 'expires_at', `${path}.validity`),
      revalidate_after: optTimestamp(validity, 'revalidate_after', `${path}.validity`),
    }),
    forbidden_conditions: strings(o, 'forbidden_conditions', path),
    author: optText(o, 'author', path),
    digest: optText(o, 'digest', path),
    provenance_roots: optStrings(o, 'provenance_roots', path),
  });
}

function parseTransferInput(value: unknown, path: string): TransferInput {
  const o = rec(value, path);
  return compact({
    agent: text(o, 'agent', path),
    label: text(o, 'label', path),
    records: optCount(o, 'records', path),
  });
}

function parseTransfer(value: unknown): TransferSection {
  const o = rec(value, 'transfer');
  return {
    capsule_id: text(o, 'capsule_id', 'transfer'),
    capsule_version: count(o, 'capsule_version', 'transfer'),
    source_input: parseTransferInput(o.source_input, 'transfer.source_input'),
    receiver_input: parseTransferInput(o.receiver_input, 'transfer.receiver_input'),
    runs: items(o, 'runs', 'transfer', (item, path) => {
      const r = rec(item, path);
      return compact({
        agent: text(r, 'agent', path),
        arm: oneOf(r, 'arm', path, ARMS),
        success: bool(r, 'success', path),
        connector_calls: count(r, 'connector_calls', path),
        checked: text(r, 'checked', path),
        cost: optMoney(r, 'cost', path),
        note: optText(r, 'note', path),
      });
    }),
    refusals: items(o, 'refusals', 'transfer', (item, path) => {
      const r = rec(item, path);
      return compact({
        agent: text(r, 'agent', path),
        capsule_id: text(r, 'capsule_id', path),
        capsule_version: optCount(r, 'capsule_version', path),
        reason: text(r, 'reason', path),
        expected_contract: optText(r, 'expected_contract', path),
        offered_contract: optText(r, 'offered_contract', path),
      });
    }),
  };
}

function parsePurchase(value: unknown, path: string): PurchaseEntry {
  const o = rec(value, path);
  return compact({
    operation_id: text(o, 'operation_id', path),
    description: text(o, 'description', path),
    provider: optText(o, 'provider', path),
    reservation: optMoney(o, 'reservation', path),
    actual_cost: optMoney(o, 'actual_cost', path),
    operation_state: oneOf(o, 'operation_state', path, OPERATION_STATES),
    payment_state: oneOf(o, 'payment_state', path, PAYMENT_STATES),
    accounting_evidence: oneOf(o, 'accounting_evidence', path, ACCOUNTING_STATES),
    note: optText(o, 'note', path),
  });
}

function parseQueueEntry(value: unknown, path: string): QueueEntry {
  const o = rec(value, path);
  return compact({
    item_id: text(o, 'item_id', path),
    kind: oneOf(o, 'kind', path, QUEUE_KINDS),
    state: oneOf(o, 'state', path, QUEUE_STATES),
    reason: text(o, 'reason', path),
    affected_agents: strings(o, 'affected_agents', path),
    capsule_id: optText(o, 'capsule_id', path),
    capsule_version: optCount(o, 'capsule_version', path),
    checked: optText(o, 'checked', path),
    detected_at: optTimestamp(o, 'detected_at', path),
  });
}

function parseMetric(value: unknown, path: string): BenchmarkMetric {
  const o = rec(value, path);
  const metric = compact({
    name: text(o, 'name', path),
    value: nullableFinite(o, 'value', path),
    sample_size: count(o, 'sample_size', path),
    status: oneOf(o, 'status', path, METRIC_STATUSES),
    label: optText(o, 'label', path),
    unit: optText(o, 'unit', path),
    baseline_value: absent(o.baseline_value) ? undefined : nullableFinite(o, 'baseline_value', path),
    minimum_sample_size: optCount(o, 'minimum_sample_size', path),
    note: optText(o, 'note', path),
  });
  // A number next to "insufficient evidence" would be read as a result.
  if (metric.status === 'insufficient_evidence' && metric.value !== null) fail(`${path}.value`);
  if (metric.status === 'measured' && metric.value === null) fail(`${path}.value`);
  return metric;
}

function parseOperations(value: unknown): OperationsSection {
  const o = rec(value, 'operations');
  const benchmark = absent(o.benchmark) ? undefined : rec(o.benchmark, 'operations.benchmark');
  return compact({
    gates: optItems(o, 'gates', 'operations', (item, path) => {
      const g = rec(item, path);
      return compact({
        name: text(g, 'name', path),
        status: oneOf(g, 'status', path, GATE_STATUSES),
        checked: text(g, 'checked', path),
        detail: optText(g, 'detail', path),
      });
    }),
    kill_switches: optItems(o, 'kill_switches', 'operations', (item, path) => {
      const k = rec(item, path);
      return {
        name: text(k, 'name', path),
        scope: text(k, 'scope', path),
        state: oneOf(k, 'state', path, KILL_SWITCH_STATES),
        effect: text(k, 'effect', path),
      };
    }),
    benchmark: benchmark && {
      comparison: text(benchmark, 'comparison', 'operations.benchmark'),
      sample_size: count(benchmark, 'sample_size', 'operations.benchmark'),
      metrics: items(benchmark, 'metrics', 'operations.benchmark', parseMetric),
    },
  });
}

export function parseConsoleReport(value: unknown): ConsoleReport {
  const o = rec(value, 'report');
  const report: ConsoleReport = compact({
    run_id: text(o, 'run_id', 'report'),
    created_at: reportTimestamp(o),
    labels: parseLabels(o.labels),
    tasks: optItems(o, 'tasks', 'report', parseTask),
    capsules: optItems(o, 'capsules', 'report', parseCapsule),
    transfer: absent(o.transfer) ? undefined : parseTransfer(o.transfer),
    purchases: optItems(o, 'purchases', 'report', parsePurchase),
    queue: optItems(o, 'queue', 'report', parseQueueEntry),
    operations: absent(o.operations) ? undefined : parseOperations(o.operations),
    limitations: absent(o.limitations) ? [] : strings(o, 'limitations', 'report'),
    raw: o.raw,
  });
  return report;
}

/* ---------------------------------------------------------------------------
 * Legacy demo report adapter
 *
 * POST /api/demo returns the original single-scenario report. Only facts that
 * report actually states are mapped. Everything it cannot say (baselines,
 * purchases, kill switches, benchmark) stays undefined, so the console shows
 * "not available in this run" instead of invented values.
 * ------------------------------------------------------------------------- */

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, MAX_TEXT) : fallback;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

function strList(value: unknown): string[] {
  return arr(value).filter((item): item is string => typeof item === 'string' && item.length > 0);
}

interface LegacyAgent {
  agent: string;
  passed: boolean;
  reason: string | undefined;
  calls: number;
  expectedCount?: number;
  actualCount?: number;
  datasetSize: number;
  durationMs: number;
  task: string;
}

function legacyAgent(value: unknown): LegacyAgent {
  const a = rec(value, 'legacy.agents[]');
  const verification = rec(a.verification, 'legacy.agents[].verification');
  const trace = rec(a.trace, 'legacy.agents[].trace');
  return {
    agent: str(a.agent, 'unknown'),
    passed: verification.passed === true,
    reason: typeof verification.reason === 'string' ? verification.reason : undefined,
    calls: num(trace.calls),
    expectedCount: typeof verification.expectedCount === 'number' && Number.isSafeInteger(verification.expectedCount) && verification.expectedCount >= 0
      ? verification.expectedCount
      : undefined,
    actualCount: typeof verification.actualCount === 'number' && Number.isSafeInteger(verification.actualCount) && verification.actualCount >= 0
      ? verification.actualCount
      : undefined,
    datasetSize: num(a.dataset_size),
    durationMs: typeof a.duration_ms === 'number' && Number.isFinite(a.duration_ms) ? a.duration_ms : 0,
    task: str(a.task, 'Inventory export'),
  };
}

export function adaptDemoReport(value: unknown): ConsoleReport {
  const legacy = rec(value, 'legacy');
  const runId = text(legacy, 'run_id', 'legacy');
  const createdAt = Number.isNaN(Date.parse(str(legacy.created_at, ''))) ? new Date().toISOString() : str(legacy.created_at, '');
  const agents = items(legacy, 'agents', 'legacy', (item) => legacyAgent(item));
  const authorRun = agents.find((agent) => agent.agent === 'A');
  const receiverRun = agents.find((agent) => agent.agent === 'B');
  if (!authorRun || !receiverRun) fail('legacy.agents');
  const checks = isRec(legacy.checks) ? legacy.checks : {};
  const capsule = isRec(legacy.capsule) ? legacy.capsule : undefined;
  const attestation = isRec(legacy.attestation) ? legacy.attestation : undefined;
  const capsuleId = capsule ? str(capsule.capsule_id, 'capsule') : 'capsule';
  const capsuleVersion = capsule ? Math.max(1, num(capsule.version)) : 1;
  const contractVersion = capsule && isRec(capsule.environment) ? str(capsule.environment.contract_version, 'v1') : 'v1';
  const checkedText = (agent: LegacyAgent): string => {
    if (agent.expectedCount !== undefined && agent.actualCount !== undefined) {
      const count = `${agent.actualCount} of ${agent.expectedCount} matching records`;
      return agent.passed
        ? `Checker passed: ${count} returned`
        : `Checker failed: ${count} returned${agent.reason ? ` (${agent.reason})` : ''}`;
    }
    return `Inventory result compared with its source records by the checker (${agent.passed ? 'passed' : 'failed' + (agent.reason ? `: ${agent.reason}` : '')})`;
  };
  const taskOutcome = (agent: LegacyAgent): TaskOutcome =>
    compact({
      status: agent.passed ? ('succeeded' as const) : ('failed' as const),
      summary: agent.expectedCount !== undefined && agent.actualCount !== undefined
        ? agent.passed ? `Checker passed on ${agent.actualCount} of ${agent.expectedCount} matching records` : `Checker failed on ${agent.actualCount} of ${agent.expectedCount} matching records`
        : agent.passed ? 'Result matched the source records' : 'Result did not match the source records',
      checked: checkedText(agent),
      connector_calls: agent.calls,
      duration_ms: agent.durationMs,
    });
  const tasks: TaskEntry[] = [
    {
      task_id: `${runId}-a`,
      agent: 'A',
      title: authorRun.task,
      input_summary: `${authorRun.datasetSize} source records`,
      decision: 'explore',
      reasons: ['No capsule existed for this contract; the author runs the curated procedure'],
      actions: [
        {
          operation: 'inventory.list + inventory.filter',
          description: 'Paged listing and category filter',
          connector_calls: authorRun.calls,
          status: authorRun.passed ? 'ok' : 'failed',
        },
      ],
      outcome: taskOutcome(authorRun),
    },
    compact({
      task_id: `${runId}-b`,
      agent: 'B',
      title: receiverRun.task,
      input_summary: `${receiverRun.datasetSize} source records (different data from agent A)`,
      decision: 'reuse' as const,
      reasons: [`Capsule ${capsuleId} matches contract ${contractVersion} and its attestation was verified`],
      capsule_id: capsule ? capsuleId : undefined,
      capsule_version: capsule ? capsuleVersion : undefined,
      actions: [
        {
          operation: 'inventory.list + inventory.filter',
          description: 'Capsule procedure executed on agent B data',
          connector_calls: receiverRun.calls,
          status: receiverRun.passed ? ('ok' as const) : ('failed' as const),
        },
      ],
      outcome: taskOutcome(receiverRun),
    }),
  ];
  if (typeof checks.incompatible === 'boolean') {
    tasks.push({
      task_id: `${runId}-c`,
      agent: 'C',
      title: 'Request the same capsule under contract v2',
      decision: 'abstain',
      reasons: [`Contract v2 does not match capsule contract ${contractVersion}`],
      capsule_id: capsule ? capsuleId : undefined,
      capsule_version: capsule ? capsuleVersion : undefined,
      actions: [],
      outcome: {
        status: checks.incompatible ? 'refused' : 'failed',
        summary: checks.incompatible ? 'No capsule was offered, nothing executed' : 'An incompatible capsule was offered',
        checked: 'capsule search under contract v2 returned no applicable result',
      },
    } as TaskEntry);
  }

  const cases = attestation ? `${num(attestation.cases_passed)} of ${num(attestation.cases_total)} cases` : undefined;
  const capsules: CapsuleEntry[] | undefined = capsule
    ? [
        compact({
          capsule_id: capsuleId,
          version: capsuleVersion,
          title: 'Inventory category export procedure',
          lifecycle_state: checks.revoked === true ? ('revoked' as const) : ('active' as const),
          applicability: compact({
            domain: isRec(capsule.applicability) ? str(capsule.applicability.domain, 'inventory') : 'inventory',
            read_write_class: isRec(capsule.applicability) && typeof capsule.applicability.read_write_class === 'string' ? capsule.applicability.read_write_class : undefined,
            required_conditions: isRec(capsule.applicability) ? strList(capsule.applicability.required_conditions) : [],
          }),
          environment: Object.fromEntries(
            Object.entries(isRec(capsule.environment) ? capsule.environment : {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
          ),
          evidence: {
            self_reported: {
              state: authorRun.passed ? 'present' : 'absent',
              description: authorRun.passed ? 'Author run matched the source records' : 'Author run did not match the source records',
            },
            reproduced: attestation
              ? { state: 'present', description: `Separate checker process passed ${cases} (${str(attestation.evidence_mode, 'synthetic')} data)` }
              : { state: 'absent', description: 'No attestation in the report' },
            heldout: { state: 'absent', description: 'The legacy report has no held-out dataset' },
            independent_operator: { state: 'absent', description: 'Agents A and B belong to the same operator' },
          },
          rights: {
            license: 'Not stated in the legacy report',
            scope: capsule.scope && isRec(capsule.scope) ? `${str(capsule.scope.tenant, 'tenant')} / ${str(capsule.scope.collective, 'collective')}` : 'Not stated',
            permitted_uses: [],
          },
          validity: compact({
            expires_at: isRec(capsule.validity) && !Number.isNaN(Date.parse(str(capsule.validity.expires_at, ''))) ? str(capsule.validity.expires_at, '') : undefined,
          }),
          forbidden_conditions: isRec(capsule.applicability) ? strList(capsule.applicability.forbidden_conditions) : [],
          digest: isRec(capsule.integrity) && typeof capsule.integrity.digest === 'string' ? capsule.integrity.digest : undefined,
          provenance_roots: strList(capsule.provenance_roots),
        }),
      ]
    : undefined;

  const refusals: TransferRefusal[] =
    checks.incompatible === true
      ? [
          {
            agent: 'C',
            capsule_id: capsuleId,
            capsule_version: capsuleVersion,
            reason: `Capsule contract ${contractVersion} is not applicable under contract v2`,
            expected_contract: 'v2',
            offered_contract: contractVersion,
          },
        ]
      : [];
  const transfer: TransferSection | undefined = capsule
    ? {
        capsule_id: capsuleId,
        capsule_version: capsuleVersion,
        source_input: { agent: 'A', label: 'source dataset', records: authorRun.datasetSize },
        receiver_input: { agent: 'B', label: 'different dataset', records: receiverRun.datasetSize },
        runs: [
          {
            agent: 'B',
            arm: 'with_capsule',
            success: receiverRun.passed,
            connector_calls: receiverRun.calls,
            checked: checkedText(receiverRun),
          },
        ],
        refusals,
      }
    : undefined;

  const queue: QueueEntry[] = [];
  if (checks.revoked === true) {
    queue.push({
      item_id: `${runId}-revocation`,
      kind: 'revocation',
      state: 'open',
      reason: 'Contract changed, revalidation required',
      affected_agents: ['A', 'B'],
      capsule_id: capsule ? capsuleId : undefined,
      capsule_version: capsule ? capsuleVersion : undefined,
      checked: 'after revocation the capsule search returned no applicable capsule',
    } as QueueEntry);
  }
  if (typeof checks.malicious === 'boolean') {
    queue.push({
      item_id: `${runId}-unsafe-procedure`,
      kind: 'rejection',
      state: checks.malicious ? 'resolved' : 'open',
      reason: checks.malicious
        ? 'Procedure calling an undeclared operation (shell.exec) was rejected before execution'
        : 'Procedure calling an undeclared operation was NOT rejected',
      affected_agents: [],
      checked: 'bounded procedure runtime refuses operations outside its registry',
    });
  }

  const gateNames: Record<string, [string, string]> = {
    transfer: ['Transfer to different data', 'agent B result matched its source records'],
    incompatible: ['Incompatible contract refused', 'capsule search under contract v2 returned nothing'],
    malicious: ['Unsafe procedure rejected', 'undeclared operation shell.exec was refused by the runtime'],
    revoked: ['Revoked capsule not served', 'search after revocation returned nothing'],
  };
  const gates: GateCheck[] = Object.entries(checks)
    .filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')
    .map(([key, passed]) => ({
      name: gateNames[key]?.[0] ?? key,
      status: passed ? ('passed' as const) : ('failed' as const),
      checked: gateNames[key]?.[1] ?? `legacy check ${key}`,
    }));

  const providerEvidence = legacy.provider_evidence;
  const purchases = absent(providerEvidence) ? [] : undefined;
  const limitations = [
    ...strList(legacy.limitations),
    str(legacy.affiliation, 'Agents belong to the same operator'),
    'Produced by the legacy demo report: no baseline run, benchmark, kill switch state or purchase ledger is included',
    ...(absent(providerEvidence) ? [] : ['Provider evidence is attached under raw; the legacy report does not describe it in the console schema']),
  ];

  return compact({
    run_id: runId,
    created_at: createdAt,
    labels: { data: 'synthetic', network: 'none', operator: 'same operator', mode: 'recorded' },
    tasks,
    capsules,
    transfer,
    purchases,
    queue,
    operations: gates.length > 0 ? { gates } : undefined,
    limitations,
    raw: value,
  } as ConsoleReport);
}

/* ---------------------------------------------------------------------------
 * Autonomous acquisition report adapter
 *
 * This schema records a policy decision and provider claims. It does not prove
 * delivery, payment, settlement, or independence. Only an explicit successful
 * outcome exposes the purchased transfer as the console transfer view.
 * ------------------------------------------------------------------------- */

const AUTONOMOUS_OUTCOMES = [
  'not_purchased',
  'delivery_unresolved',
  'purchased_procedure_rejected',
  'purchased_procedure_used',
] as const;
const AUTONOMOUS_FAILURE_PHASES = ['purchase', 'delivery', 'parse', 'execution_and_verification', 'transfer_gates'] as const;
const PURCHASE_STATES = ['unknown', 'running', 'delivered', 'failed'] as const;
const ACTIONS = ['reuse', 'revalidate', 'buy', 'explore', 'abstain'] as const;
const HASH_PATTERN = /^[a-f0-9]{64}$/i;

/** A cheap discriminator only; callers must still use adaptAutonomousReport for validation. */
export function isAutonomousReport(value: unknown): value is Rec {
  return isRec(value) && Object.hasOwn(value, 'schema_version') && Object.hasOwn(value, 'operation_id') &&
    Object.hasOwn(value, 'outcome') && Object.hasOwn(value, 'purchase_attempts') && Object.hasOwn(value, 'used_purchased_content');
}

function autonomousFailure(value: unknown): { phase: (typeof AUTONOMOUS_FAILURE_PHASES)[number]; error_type: string; reason: string } | null {
  if (value === null) return null;
  const o = rec(value, 'autonomous.failure');
  return {
    phase: oneOf(o, 'phase', 'autonomous.failure', AUTONOMOUS_FAILURE_PHASES),
    error_type: text(o, 'error_type', 'autonomous.failure'),
    reason: text(o, 'reason', 'autonomous.failure'),
  };
}

function autonomousReportRecord(value: unknown): Rec {
  const o = rec(value, 'autonomous');
  if (o.schema_version !== 1) fail('autonomous.schema_version');
  text(o, 'operation_id', 'autonomous');
  const requestHash = text(o, 'request_sha256', 'autonomous');
  if (!HASH_PATTERN.test(requestHash)) fail('autonomous.request_sha256');
  if (o.job_id !== null && (typeof o.job_id !== 'string' || o.job_id.length === 0 || o.job_id.length > MAX_TEXT)) fail('autonomous.job_id');
  if (o.purchase_state !== null && (typeof o.purchase_state !== 'string' || !(PURCHASE_STATES as readonly string[]).includes(o.purchase_state))) fail('autonomous.purchase_state');
  if (o.http_status !== null && (typeof o.http_status !== 'number' || !Number.isInteger(o.http_status) || o.http_status < 0 || o.http_status > 999)) fail('autonomous.http_status');
  const decision = rec(o.decision, 'autonomous.decision');
  oneOf(decision, 'action', 'autonomous.decision', ACTIONS);
  strings(decision, 'reasons', 'autonomous.decision');
  const costs = rec(decision.costs, 'autonomous.decision.costs');
  for (const key of ['explore', 'revalidate', 'buy']) {
    if (costs[key] !== null && (typeof costs[key] !== 'number' || !Number.isFinite(costs[key]) || (costs[key] as number) < 0)) fail(`autonomous.decision.costs.${key}`);
  }
  if (typeof costs.budgetRemaining !== 'number' || !Number.isFinite(costs.budgetRemaining) || costs.budgetRemaining < 0) fail('autonomous.decision.costs.budgetRemaining');
  const affordable = rec(costs.affordable, 'autonomous.decision.costs.affordable');
  for (const key of ['explore', 'revalidate', 'buy']) bool(affordable, key, 'autonomous.decision.costs.affordable');
  const inputs = rec(decision.inputs, 'autonomous.decision.inputs');
  count(inputs, 'max_micro_usdc', 'autonomous.decision.inputs');
  count(inputs, 'budget_micro_usdc', 'autonomous.decision.inputs');
  bool(inputs, 'kill_switch', 'autonomous.decision.inputs');
  oneOf(o, 'outcome', 'autonomous', AUTONOMOUS_OUTCOMES);
  autonomousFailure(o.failure);
  if (o.answer_sha256 !== null && (typeof o.answer_sha256 !== 'string' || !HASH_PATTERN.test(o.answer_sha256))) fail('autonomous.answer_sha256');
  if (o.reported_cost_usd !== null && (typeof o.reported_cost_usd !== 'number' || !Number.isFinite(o.reported_cost_usd) || o.reported_cost_usd < 0)) fail('autonomous.reported_cost_usd');
  if (o.settlement !== 'unverified') fail('autonomous.settlement');
  if (o.purchase_attempts !== 0 && o.purchase_attempts !== 1) fail('autonomous.purchase_attempts');
  const used = bool(o, 'used_purchased_content', 'autonomous');
  if (!Array.isArray(o.labels) || o.labels.length > MAX_ITEMS || o.labels.some((label) => typeof label !== 'string' || label.length === 0 || label.length > MAX_TEXT)) fail('autonomous.labels');
  if (!Array.isArray(o.events) || o.events.length > MAX_ITEMS) fail('autonomous.events');
  o.events.forEach((event, index) => {
    const e = rec(event, `autonomous.events[${index}]`);
    text(e, 'type', `autonomous.events[${index}]`);
    if (e.action !== undefined) oneOf(e, 'action', `autonomous.events[${index}]`, ACTIONS);
    if (e.state !== undefined && typeof e.state !== 'string') fail(`autonomous.events[${index}].state`);
    if (e.phase !== undefined) oneOf(e, 'phase', `autonomous.events[${index}]`, AUTONOMOUS_FAILURE_PHASES);
    if (e.passed !== undefined) bool(e, 'passed', `autonomous.events[${index}]`);
    if (e.reason !== undefined && typeof e.reason !== 'string') fail(`autonomous.events[${index}].reason`);
  });
  if (o.transfer !== null) adaptDemoReport(o.transfer);
  if (o.local_exploration !== null) {
    const local = rec(o.local_exploration, 'autonomous.local_exploration');
    if (local.used_purchased_content !== false) fail('autonomous.local_exploration.used_purchased_content');
    text(local, 'procedure_origin', 'autonomous.local_exploration');
    if (local.report !== null) adaptDemoReport(local.report);
    if (local.error_type !== null && (typeof local.error_type !== 'string' || local.error_type.length === 0)) fail('autonomous.local_exploration.error_type');
  }
  const outcome = o.outcome;
  if ((outcome === 'purchased_procedure_used') !== used) fail('autonomous.used_purchased_content');
  if (outcome === 'not_purchased' && (o.purchase_attempts !== 0 || o.purchase_state !== null || o.transfer !== null)) fail('autonomous.outcome');
  if (outcome !== 'not_purchased' && o.purchase_attempts !== 1) fail('autonomous.purchase_attempts');
  if (outcome === 'purchased_procedure_used') {
    if (o.purchase_state !== 'delivered' || o.transfer === null || o.failure !== null) fail('autonomous.outcome');
    const transfer = rec(o.transfer, 'autonomous.transfer');
    const checks = rec(transfer.checks, 'autonomous.transfer.checks');
    for (const key of ['transfer', 'incompatible', 'malicious', 'revoked']) {
      if (checks[key] !== true) fail(`autonomous.transfer.checks.${key}`);
    }
  }
  if ((outcome === 'purchased_procedure_rejected' || outcome === 'delivery_unresolved') && o.failure === null) fail('autonomous.failure');
  return o;
}

function autonomousCost(value: number, labels: string[]): Money {
  // Keep the provider's reported value visibly qualified and in a non-production environment.
  const amount = value.toFixed(18).replace(/0+$/, '').replace(/\.$/, '');
  return { amount: amount || '0', unit: 'USD provider reported', environment: labels.includes('testnet') ? 'testnet' : 'local' };
}

function localExplorationTask(value: unknown, runId: string): TaskEntry | undefined {
  if (value === null) return undefined;
  const local = rec(value, 'autonomous.local_exploration');
  if (local.report === null) return undefined;
  const report = adaptDemoReport(local.report);
  const checks = rec(rec(local.report, 'autonomous.local_exploration.report').checks, 'autonomous.local_exploration.report.checks');
  const passed = Object.keys(checks).length > 0 && Object.values(checks).every((check) => check === true);
  const calls = isRec(rec(local.report, 'autonomous.local_exploration.report').cost)
    ? num((rec(local.report, 'autonomous.local_exploration.report').cost as Rec).total)
    : 0;
  return {
    task_id: `${runId}-local-control`,
    agent: 'Local control',
    title: 'Built-in local procedure',
    decision: 'explore',
    reasons: [str(local.procedure_origin, 'Built-in local procedure; not purchased content')],
    actions: [{ operation: 'local control', description: 'Separate built-in procedure run; not purchased content', connector_calls: calls, status: passed ? 'ok' : 'failed' }],
    outcome: {
      status: passed ? 'succeeded' : 'failed',
      summary: passed ? 'Built-in local procedure passed its checks; purchased content was not used for this task' : 'Built-in local procedure did not pass all checks; purchased content was not used for this task',
      checked: Object.entries(checks).map(([name, check]) => `${name}: ${check === true ? 'passed' : 'failed'}`).join('; ') || 'No checks were recorded',
      connector_calls: calls,
    },
  };
}

/** Strictly validate and adapt a bare version 1 AutonomousReport. */
export function adaptAutonomousReport(value: unknown): ConsoleReport {
  const o = autonomousReportRecord(value);
  const decision = rec(o.decision, 'autonomous.decision');
  const action = oneOf(decision, 'action', 'autonomous.decision', ACTIONS);
  const operationId = text(o, 'operation_id', 'autonomous');
  const outcome = oneOf(o, 'outcome', 'autonomous', AUTONOMOUS_OUTCOMES);
  const labels = o.labels as string[];
  const failure = o.failure === null ? null : rec(o.failure, 'autonomous.failure');
  const used = outcome === 'purchased_procedure_used';
  const purchaseAttempts = o.purchase_attempts as 0 | 1;
  const transferSource = o.transfer === null ? undefined : rec(o.transfer, 'autonomous.transfer');
  const baseTransfer = o.transfer === null ? undefined : adaptDemoReport(o.transfer);
  const sourceCreatedAt = typeof transferSource?.created_at === 'string' && !Number.isNaN(Date.parse(transferSource.created_at))
    ? transferSource.created_at
    : undefined;
  const decisionReasons = strings(decision, 'reasons', 'autonomous.decision');
  const tasks: TaskEntry[] = [];
  if (purchaseAttempts === 0) {
    const status: OutcomeStatus = action === 'abstain' ? 'refused' : 'blocked';
    tasks.push({
      task_id: operationId,
      agent: 'Runner',
      title: 'Autonomous acquisition decision',
      decision: action,
      reasons: decisionReasons,
      actions: [],
      outcome: { status, summary: 'No purchase was made for this task', checked: `Decision: ${action}. Settlement: unverified` },
    });
  } else {
    const purchaseState = o.purchase_state;
    const acquisitionStatus: OutcomeStatus = purchaseState === 'delivered' ? 'succeeded' : purchaseState === 'failed' ? 'failed' : 'pending';
    const acquisitionSummary = purchaseState === 'delivered'
      ? `Provider reported delivery${typeof o.job_id === 'string' ? ` for job ${o.job_id}` : ''}`
      : purchaseState === 'failed'
        ? 'Provider reported a failed acquisition'
        : 'Acquisition delivery is not confirmed';
    const acquisitionDetails = [
      `Purchase state: ${purchaseState ?? 'unknown'}`,
      `HTTP status: ${o.http_status ?? 'not stated'}`,
      `Job ID: ${typeof o.job_id === 'string' ? o.job_id : 'not stated'}`,
      `Request SHA-256: ${o.request_sha256}`,
      ...(typeof o.answer_sha256 === 'string' ? [`Answer SHA-256: ${o.answer_sha256}`] : []),
    ];
    tasks.push({
      task_id: `${operationId}-acquisition`,
      agent: 'Provider',
      title: 'Acquire procedure from provider',
      input_summary: typeof o.job_id === 'string' ? `Provider job ${o.job_id}` : `Operation ${operationId}`,
      decision: 'buy',
      reasons: decisionReasons,
      actions: [],
      outcome: { status: acquisitionStatus, summary: acquisitionSummary, checked: acquisitionDetails.join('. ') },
    });

    const eventList = o.events as Rec[];
    const parsedEvent = eventList.find((event) => event.type === 'parsed');
    const transferEvent = eventList.find((event) => event.type === 'transfer_checked');
    const parsed = Boolean(parsedEvent);
    const gatesPassed = transferEvent?.passed === true;
    const parseTaskStatus: OutcomeStatus = gatesPassed ? 'succeeded'
      : failure?.phase === 'parse' || failure?.phase === 'execution_and_verification' || failure?.phase === 'transfer_gates' ? 'failed'
        : parsed ? 'pending' : 'blocked';
    const parseSummary = gatesPassed
      ? 'Delivered procedure parsed and recorded transfer checks passed'
      : failure?.phase === 'parse'
        ? 'Delivered answer was rejected by the procedure parser'
        : failure?.phase === 'execution_and_verification'
          ? 'Procedure parsed but execution or verification did not pass'
          : failure?.phase === 'transfer_gates'
            ? 'Procedure parsed but a transfer gate failed'
            : 'Parse and verification result is not stated';
    const parseDetails = [
      `Parser event: ${parsed ? 'recorded' : failure?.phase === 'parse' ? 'rejected' : 'not stated'}`,
      `Transfer check event: ${transferEvent ? transferEvent.passed === true ? 'passed' : 'failed' : 'not stated'}`,
      `Settlement: ${o.settlement}`,
      ...(failure ? [`Failure: ${text(failure, 'reason', 'autonomous.failure')} (${text(failure, 'phase', 'autonomous.failure')})`] : []),
    ];
    tasks.push({
      task_id: `${operationId}-parse-verify`,
      agent: 'Runner',
      title: 'Parse and verify delivered procedure',
      decision: 'buy',
      reasons: ['The delivered answer is parsed and its execution and transfer checks are reported separately'],
      actions: [
        { operation: 'bounded procedure parser', description: 'Parse delivered answer', connector_calls: 0, status: parsed ? 'ok' : failure?.phase === 'parse' ? 'failed' : 'skipped' },
        { operation: 'transfer checks', description: 'Run execution, verification, and transfer gates', connector_calls: 0, status: gatesPassed ? 'ok' : failure?.phase === 'transfer_gates' || failure?.phase === 'execution_and_verification' ? 'failed' : 'skipped' },
      ],
      outcome: { status: parseTaskStatus, summary: parseSummary, checked: parseDetails.join('. ') },
    });
  }

  if (baseTransfer) {
    for (const task of baseTransfer.tasks ?? []) {
      if (task.agent === 'A') {
        tasks.push({
          ...task,
          title: 'Run acquired procedure on source data',
          decision: 'buy',
          reasons: ['The delivered procedure was run on agent A source data', ...decisionReasons],
        });
      } else if (task.agent === 'B') {
        tasks.push({ ...task, title: 'Reuse procedure with agent B data' });
      } else {
        tasks.push(task);
      }
    }
  }
  const localTask = localExplorationTask(o.local_exploration, operationId);
  if (localTask) tasks.push(localTask);

  const purchases: PurchaseEntry[] = purchaseAttempts === 0 ? [] : [{
    operation_id: operationId,
    description: 'Autonomous provider acquisition; cost and settlement are not independently verified',
    provider: 'Telegraph API',
    ...(typeof o.reported_cost_usd === 'number' ? { actual_cost: autonomousCost(o.reported_cost_usd, labels) } : {}),
    operation_state: o.purchase_state === 'delivered' ? 'delivered' : o.purchase_state === 'failed' ? 'failed' : o.purchase_state === 'running' ? 'dispatched' : 'unknown',
    payment_state: 'unknown',
    accounting_evidence: 'none',
    note: typeof o.reported_cost_usd === 'number' ? 'Provider-reported cost; settlement remains unverified' : 'Cost is unknown; no provider-reported amount was included',
  }];
  const limitations = [
    'Autonomous report values are supplied by the run and are not independently verified by this console',
    'Provider-reported delivery is not proof of payment or settlement; settlement is unverified',
    'Request and answer digests are retained as source values; this adapter does not recompute or authenticate them',
    ...labels,
  ];
  if (o.local_exploration !== null) limitations.push('A built-in local control may appear as a separate task; it is not purchased content');
  if (typeof o.reported_cost_usd !== 'number') limitations.push('Acquisition cost is unknown because the provider report did not include a cost');

  return compact({
    ...(used ? baseTransfer ?? {} : {}),
    run_id: operationId,
    created_at: sourceCreatedAt ?? 'not stated',
    labels: { data: 'synthetic', network: labels.includes('testnet') ? 'testnet' : 'none', operator: labels.includes('same operator') ? 'same operator' : 'not independently stated', mode: 'recorded' },
    tasks,
    ...(used ? { transfer: baseTransfer?.transfer } : { transfer: undefined, capsules: undefined, queue: undefined, operations: undefined }),
    purchases,
    limitations,
    raw: value,
  } as ConsoleReport);
}

/** Validate a versioned autonomous bundle and adapt its unchanged source report. */
export function parseAutonomousBundle(value: unknown): { report: ConsoleReport; source: unknown } {
  const bundle = rec(value, 'autonomous_bundle');
  if (bundle.bundle_format !== AUTONOMOUS_BUNDLE_FORMAT) fail('autonomous_bundle.bundle_format');
  if (!Object.hasOwn(bundle, 'source_report')) fail('autonomous_bundle.source_report');
  return { report: adaptAutonomousReport(bundle.source_report), source: bundle.source_report };
}
