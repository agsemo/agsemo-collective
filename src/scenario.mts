// End-to-end product scenario for the operations console.
//
// One call wires the modules together and returns a single report object:
//   A explores contract v1 and publishes a capsule through the lifecycle gate,
//   B reuses it on different data, C on contract v2 is refused and publishes its
//   own capsule, a hostile capsule is rejected before any connector call, and the
//   v1 capsule is finally revoked.
//
// Everything runs in process on synthetic data. All agents and the checker belong
// to the same operator; the checker only adds process separation. The report
// follows the console contract (snake_case fields); the contract itself lives with
// the console code and is mirrored here as plain types.
import { createHash, generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto';
import { runBenchmark } from './benchmark.mts';
import { checkInSeparateProcess, type CheckerEvidence } from './checker.mts';
import {
  createInventoryService,
  environmentFor,
  expectedRecords,
  expectedRecordsV2,
  generateInventory,
  inventoryProcedureV2,
  registryFor,
  verifyV2Result,
  type ContractVersion,
  type RowV1,
} from './inventory-api.mts';
import {
  LifecycleRegistry,
  type CapsuleRef,
  type LifecycleState,
  type LifecycleStatus,
} from './lifecycle.mts';
import {
  CollectiveMemory,
  capsuleDigest,
  signAttestation,
  signCapsule,
  type Access,
  type Attestation,
  type Capsule,
  type Context,
} from './memory.mts';
import { ProvenanceGraph, type RevocationFanout } from './provenance.mts';
import type { ProvenanceStorage } from './provenance-storage.mts';
import type { ScenarioStorage, ScenarioPublication } from './scenario-storage.mts';
import {
  executeProcedure,
  inventoryProcedure,
  verifyInventoryResult,
  type InventoryRow,
  type Json,
  type Procedure,
  type Registry,
} from './runtime.mts';
import { selectAction, type Candidate, type Economics, type Selection, type TaskContext } from './selection.mts';

// ---------------------------------------------------------------------------
// Report types (mirror of the console contract)
// ---------------------------------------------------------------------------

export type DataLabel = 'synthetic' | 'live';
export type NetworkLabel = 'none' | 'testnet' | 'mainnet';
export type ModeLabel = 'recorded' | 'live';
export type Decision = 'reuse' | 'revalidate' | 'buy' | 'explore' | 'abstain';
export type ActionStatus = 'ok' | 'failed' | 'skipped';
export type OutcomeStatus = 'succeeded' | 'failed' | 'refused' | 'blocked' | 'pending';
export type ReportLifecycleState = 'candidate' | 'active' | 'revalidating' | 'blocked' | 'revoked' | 'expired';
export type EvidenceState = 'present' | 'absent' | 'pending';
export type EvidenceLevelName = 'self_reported' | 'reproduced' | 'heldout' | 'independent_operator';
export type Arm = 'baseline' | 'with_capsule';
export type MoneyEnvironment = 'local' | 'testnet' | 'production';
export type OperationState =
  | 'requested' | 'policy_checked' | 'reserved' | 'dispatched' | 'unknown' | 'reconciling'
  | 'delivered' | 'accepted' | 'rejected' | 'failed' | 'manual_review';
export type PaymentState = 'not_authorized' | 'authorized' | 'submitted' | 'confirmed' | 'credited' | 'unknown';
export type AccountingState = 'none' | 'receipt_observed' | 'node_verified' | 'epoch_pending' | 'settlement_verified';
export type QueueKind = 'conflict' | 'revocation' | 'blocked' | 'rejection';
export type QueueState = 'open' | 'resolved';
export type GateStatus = 'passed' | 'failed' | 'pending' | 'skipped';
export type KillSwitchState = 'inactive' | 'engaged' | 'unknown';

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

export type CapsuleEvidence = Record<EvidenceLevelName, EvidenceItem>;

export interface CapsuleEntry {
  capsule_id: string;
  version: number;
  title: string;
  lifecycle_state: ReportLifecycleState;
  applicability: { domain: string; read_write_class?: string; required_conditions: string[] };
  environment: Record<string, string>;
  evidence: CapsuleEvidence;
  rights: { license: string; scope: string; permitted_uses: string[]; holder?: string };
  validity: { issued_at?: string; expires_at?: string; revalidate_after?: string };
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
  status: 'measured' | 'insufficient_evidence';
  label?: string;
  unit?: string;
  baseline_value?: number | null;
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

// Summarises the held-out benchmark for the console. Solvers are scripted and
// the data is synthetic, so the comparison text says so next to every number.
export async function benchmarkSummary(seed = 1): Promise<Benchmark> {
  const report = await runBenchmark({ seed });
  const capsule = report.arms['verified-capsule'];
  const none = report.arms['no-memory'];
  const text = report.arms['text-memory'];
  const n = report.sample.paired_tasks;
  const measured = (
    name: string,
    label: string,
    value: number,
    baseline: number | null,
    unit: string,
    note?: string,
  ): BenchmarkMetric => ({
    name,
    label,
    value,
    sample_size: n,
    status: 'measured',
    unit,
    ...(baseline === null ? {} : { baseline_value: baseline }),
    ...(note ? { note } : {}),
  });
  const metrics: BenchmarkMetric[] = [
    measured('task_success_rate', 'Task success rate', capsule.task_success_rate, none.task_success_rate, 'share', 'Baseline is the no-memory arm'),
    measured('mean_calls_per_task', 'Connector calls per task', capsule.mean_calls_per_task, none.mean_calls_per_task, 'calls', 'Baseline is the no-memory arm'),
    measured('stale_execution_rate', 'Stale executions', capsule.stale_execution_rate, text.stale_execution_rate, 'share', 'Baseline is the unverified text-memory arm'),
    measured('negative_transfer_rate', 'Negative transfer', capsule.negative_transfer_rate, text.negative_transfer_rate, 'share', 'Baseline is the unverified text-memory arm'),
  ];
  metrics.push(
    capsule.break_even_reuse_count === null
      ? { name: 'break_even_reuse_count', label: 'Reuses to break even', value: null, sample_size: n, status: 'insufficient_evidence', note: 'No break-even point in this run' }
      : measured('break_even_reuse_count', 'Reuses to break even', capsule.break_even_reuse_count, null, 'reuses', 'Counts authoring and verification calls as one-time cost'),
  );
  return {
    comparison: `Verified capsules against no memory and unverified text memory, scripted solvers on synthetic held-out tasks, same operator, seed ${seed}`,
    sample_size: n,
    metrics,
  };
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

// Counts, digests and traces kept under `raw`. Never contains dataset rows.
export interface ScenarioTaskDetail {
  task_id: string;
  agent: string;
  contract_version: ContractVersion;
  category: string;
  dataset: { seed: string; digest: string; records: number; page_size: number };
  decision: Decision;
  executed_capsule_id: string | null;
  connector_calls: number;
  trace_calls: number;
  baseline_calls: number | null;
  records_count: number | null;
  expected_count: number | null;
  passed: boolean | null;
  checked_by: string[];
}

export interface ScenarioRaw {
  seed: string;
  tasks: ScenarioTaskDetail[];
  selections: Record<'A' | 'B' | 'C' | 'B2', Selection>;
  baseline: { label: string; discovery_calls: number; operations: string[]; calls: number; capsule_calls: number };
  diagnostics: {
    label: string;
    counted_as_task_outcome: false;
    agent: string;
    capsule_id: string;
    connector_calls: number;
    error: string | null;
  };
  malicious: {
    capsule_id: string;
    operations_outside_allowlist: string[];
    connector_calls: number;
    error: string | null;
    final_state: LifecycleState;
  };
  revocation: { capsule_id: string; reason: string; severity: string; fanout: RevocationFanout; affected_agents: string[] };
  executions: Array<{ agent: string; capsule_id: string; connector_calls: number }>;
  memory_search_hits: Record<string, number>;
  capsule_lifecycle: Record<string, {
    state: LifecycleState;
    evidence: LifecycleStatus['evidence'];
    verifications: Array<{
      evidence_level: string;
      checker_id: string;
      cases_passed: number;
      cases_total: number;
      heldout: boolean;
      qualifying: boolean;
      author_self_attested: boolean;
      result: string;
    }>;
    history: LifecycleStatus['history'];
  }>;
  provenance: { nodes: number; edges: number; storage: 'postgresql' | 'ephemeral'; revision?: number };
  persistence?: { storage: 'postgresql'; atomic: true };
}

export interface ScenarioReport extends ConsoleReport {
  raw: ScenarioRaw;
}

export interface ScenarioOptions {
  // Base seed for every synthetic dataset. Same seed, same decisions and counts.
  seed?: number | string;
  // Clock for lifecycle timestamps and validity. Must be close to the real time.
  now?: Date;
  // Passed through verbatim; this scenario never creates purchases itself.
  purchases?: PurchaseEntry[];
  // 'live' only when the caller attaches a real, current external call.
  mode?: ModeLabel;
  // Trusted caller scope for the provenance graph. Defaults to the local demo scope.
  access?: Access;
  // Optional durable snapshot adapter. A run saves a new snapshot using revision CAS.
  provenanceStorage?: Pick<ProvenanceStorage, 'load' | 'save'>;
  // Optional completed-run transaction, mutually exclusive with graph-only storage
  scenarioStorage?: Pick<ScenarioStorage, 'load' | 'saveCompleted'>;
}

export const GATE_NAMES = {
  transfer: 'Transfer to changed data',
  incompatible: 'Incompatible contract refused before execution',
  malicious: 'Hostile capsule rejected with zero connector calls',
  revoked: 'Revoked capsule not runnable',
  selfAttest: 'Author cannot attest its own capsule',
  evidence: 'Evidence levels kept separate',
} as const;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_TENANT = 'demo';
const DEFAULT_COLLECTIVE = 'inventory-team';
const DEFAULT_ACCESS: Access = { tenant: DEFAULT_TENANT, collective: DEFAULT_COLLECTIVE };
const OPERATOR = 'demo-operator';
const CHECKER_ID = 'isolated-checker';
const PURPOSE = 'inventory-export';
const VALIDITY_MS = 60 * 60 * 1000;
const MAX_PAGES = 30;
const CALL_LIMIT = 60;
// Upper bound used as the exploration estimate: the runtime call limit.
const EXPLORE_ESTIMATE = CALL_LIMIT;
const REVALIDATE_ESTIMATE = 10;
const BUDGET = 100;
// The scripted baseline spends these probes before it walks the data: the first page
// (learn the row shape and cursor field) and one follow-up page (confirm the cursor).
const DISCOVERY_CALLS = 2;
const HOSTILE_OPERATION = 'shell.exec';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const round = (value: number): number => Math.round(value * 100) / 100;
const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : 'Unknown error');
const shortId = (id: string): string => id.slice(0, 8);
const callsCost = (calls: number): Money => ({ amount: String(calls), unit: 'connector calls', environment: 'local' });

interface Dataset {
  seed: string;
  items: RowV1[];
  pageSize: number;
  category: string;
  digest: string;
}

function makeDataset(baseSeed: string, role: string, count: number, pageSize: number, category: string): Dataset {
  const seed = `${baseSeed}:${role}`;
  const items = generateInventory({ seed, count });
  return { seed, items, pageSize, category, digest: sha256(JSON.stringify(items)) };
}

interface Metered {
  registry: Registry;
  calls: () => number;
  operations: () => string[];
}

// Counts every connector call so call totals do not depend on the runtime's own trace.
function meterRegistry(registry: Registry): Metered {
  const seen: string[] = [];
  const metered: Registry = {};
  for (const [name, handler] of Object.entries(registry)) {
    metered[name] = (params) => {
      seen.push(name);
      return handler(params);
    };
  }
  return { registry: metered, calls: () => seen.length, operations: () => [...seen] };
}

interface RunResult {
  result: Json;
  calls: number;
  traceCalls: number;
  operations: string[];
  durationMs: number;
}

async function runProcedure(procedure: Procedure, input: Json, registry: Registry): Promise<RunResult> {
  const meter = meterRegistry(registry);
  const started = performance.now();
  const output = await executeProcedure({
    capsule: procedure,
    input,
    registry: meter.registry,
    limits: { maxToolCalls: CALL_LIMIT },
  });
  return {
    result: output.result,
    calls: meter.calls(),
    traceCalls: output.trace.calls,
    operations: meter.operations(),
    durationMs: round(performance.now() - started),
  };
}

// Baseline without a capsule. Not a model: a fixed script that probes the API first.
async function scriptedBaselineV1(registry: Registry, category: string): Promise<{ records: RowV1[]; operations: string[]; calls: number }> {
  const meter = meterRegistry(registry);
  const list = async (cursor: string | null): Promise<{ data: RowV1[]; next_cursor: string | null }> =>
    await meter.registry['inventory.list']({ cursor }) as unknown as { data: RowV1[]; next_cursor: string | null };
  const first = await list(null);
  if (first.next_cursor === null) throw new Error('Baseline needs at least two pages');
  await list(first.next_cursor);
  const rows: RowV1[] = [];
  let cursor: string | null = null;
  do {
    const page = await list(cursor);
    rows.push(...page.data);
    cursor = page.next_cursor;
  } while (cursor !== null);
  const selected = await meter.registry['inventory.filter']({ rows: rows as unknown as Json, category }) as unknown as RowV1[];
  return { records: selected, operations: meter.operations(), calls: meter.calls() };
}

function operationsOutsideAllowlist(procedure: Procedure, registry: Registry): string[] {
  const found = new Set<string>();
  const visit = (steps: Procedure['steps']): void => {
    for (const step of steps) {
      if (step.op === 'call' && step.operation_id !== undefined && !Object.hasOwn(registry, step.operation_id)) {
        found.add(step.operation_id);
      }
      if (step.steps) visit(step.steps);
    }
  };
  visit(procedure.steps);
  return [...found].sort();
}

function mapState(state: LifecycleState): ReportLifecycleState {
  switch (state) {
    case 'published':
      return 'active';
    case 'revoked':
      return 'revoked';
    case 'disputed':
      return 'revalidating';
    case 'stale':
    case 'superseded':
      return 'expired';
    default:
      return 'candidate';
  }
}

function normalizeOptions(options: ScenarioOptions): { seed: string; now: Date | undefined; purchases: PurchaseEntry[]; mode: ModeLabel; access: Access; provenanceStorage?: Pick<ProvenanceStorage, 'load' | 'save'>; scenarioStorage?: Pick<ScenarioStorage, 'load' | 'saveCompleted'> } {
  if (options === null || typeof options !== 'object') throw new Error('Invalid scenario options');
  const { seed = 'collective-scenario', now, purchases = [], mode = 'recorded' } = options;
  const validSeed = typeof seed === 'number' ? Number.isSafeInteger(seed) : typeof seed === 'string' && seed.length > 0 && seed.length <= 100;
  if (!validSeed) throw new Error('Invalid seed');
  if (now !== undefined && (!(now instanceof Date) || !Number.isFinite(now.getTime()))) throw new Error('Invalid now');
  if (now !== undefined && now.getTime() + VALIDITY_MS <= Date.now()) throw new Error('now is too far in the past');
  if (!Array.isArray(purchases)) throw new Error('Invalid purchases');
  if (mode !== 'recorded' && mode !== 'live') throw new Error('Invalid mode');
  const requestedAccess=options.access===undefined?DEFAULT_ACCESS:options.access;
  if(!requestedAccess||typeof requestedAccess.tenant!=='string'||!requestedAccess.tenant.trim()||typeof requestedAccess.collective!=='string'||!requestedAccess.collective.trim())throw new Error('Invalid scenario access');
  const access={tenant:requestedAccess.tenant,collective:requestedAccess.collective};
  const provenanceStorage=options.provenanceStorage;
  if(provenanceStorage!==undefined&&(!provenanceStorage||typeof provenanceStorage.load!=='function'||typeof provenanceStorage.save!=='function'))throw new Error('Invalid provenance storage');
  const scenarioStorage=options.scenarioStorage;
  if(scenarioStorage!==undefined&&(!scenarioStorage||typeof scenarioStorage.load!=='function'||typeof scenarioStorage.saveCompleted!=='function'))throw new Error('Invalid scenario storage');
  if(provenanceStorage&&scenarioStorage)throw new Error('Choose either scenario or provenance storage');
  return { seed: String(seed), now, purchases, mode, access, provenanceStorage, scenarioStorage };
}

// ---------------------------------------------------------------------------
// Scenario
// ---------------------------------------------------------------------------

interface Shelf {
  capsule: Capsule;
  attestation: Attestation;
  policy: ConstructorParameters<typeof CollectiveMemory>[0];
  ref: CapsuleRef;
  registry: LifecycleRegistry;
  memory: CollectiveMemory;
  contract: ContractVersion;
  description: string;
  authorKeyId: string;
  heldout: { seed: string; digest: string; records: number; pageSize: number; calls: number };
  publishedEvidence: LifecycleStatus['evidence'];
}

export async function runScenario(options: ScenarioOptions = {}): Promise<ScenarioReport> {
  const { seed, now: fixedNow, purchases, mode, access, provenanceStorage, scenarioStorage } = normalizeOptions(options);
  const TENANT=access.tenant,COLLECTIVE=access.collective,ACCESS=access;
  const selectedStorage=scenarioStorage??provenanceStorage;
  const expectedProvenanceRevision=selectedStorage?(await selectedStorage.load(access)).revision:undefined;
  const clock = (): Date => (fixedNow ? new Date(fixedNow.getTime()) : new Date());
  const runId = randomUUID();
  const createdAt = clock().toISOString();
  const taskId = (agent: string): string => `${shortId(runId)}-${agent.toLowerCase()}`;

  // --- keys ---------------------------------------------------------------
  const authorA = generateKeyPairSync('ed25519');
  const authorC = generateKeyPairSync('ed25519');
  const contributor = generateKeyPairSync('ed25519');
  const authorKeys = new Map<string, KeyObject>([
    ['author-a', authorA.publicKey],
    ['author-c', authorC.publicKey],
    ['contributor-x', contributor.publicKey],
  ]);

  // --- datasets -----------------------------------------------------------
  const dsA = makeDataset(seed, 'A', 23, 5, 'fire');
  const dsAHeldout = makeDataset(seed, 'A-heldout', 19, 4, 'fire');
  const dsB = makeDataset(seed, 'B', 41, 8, 'water');
  const dsC = makeDataset(seed, 'C', 29, 6, 'fire');
  const dsCHeldout = makeDataset(seed, 'C-heldout', 21, 5, 'fire');
  const dsB2 = makeDataset(seed, 'B2', 35, 7, 'fire');

  // Persisted history is immutable. Each run builds its own graph and snapshots it
  // with CAS; the previous graph is intentionally not merged into this run.
  const graph = new ProvenanceGraph(TENANT);
  const executions: ScenarioRaw['executions'] = [];
  const details: ScenarioTaskDetail[] = [];
  const shelves: Shelf[] = [];
  const memorySearchHits: Record<string, number> = {};

  const contextFor = (version: ContractVersion): Context => environmentFor(version);
  const taskContext = (version: ContractVersion, query: string): TaskContext => ({
    access: ACCESS,
    purpose: PURPOSE,
    environment: contextFor(version),
    query,
    impact: 'low',
    now: clock(),
  });
  const economics = (): Economics => ({
    exploreCostEstimate: EXPLORE_ESTIMATE,
    revalidateCostEstimate: REVALIDATE_ESTIMATE,
    purchase: { available: false, maxCost: null, payloadPublicSafe: true },
    budgetRemaining: BUDGET,
    killSwitch: false,
  });

  const statusOf = (shelf: Shelf): LifecycleStatus => {
    const status = shelf.registry.status(shelf.ref, clock());
    if (!status) throw new Error('Capsule status missing');
    return status;
  };
  const nodeRef = (capsule: Capsule): { capsuleId: string; version: number } => ({ capsuleId: capsule.capsule_id, version: capsule.version });
  const sharingOf = (capsule: Capsule): string => String((capsule as unknown as { rights?: { sharing?: unknown } }).rights?.sharing);

  function candidatesFromShelves(): Candidate[] {
    return shelves.map((shelf) => {
      const status = statusOf(shelf);
      const lines = graph.independentLines(nodeRef(shelf.capsule));
      const unresolved = graph.conflicts(nodeRef(shelf.capsule)).some((conflict) => conflict.status === 'unresolved');
      const outcomes = shelf.memory.outcomes(shelf.capsule.capsule_id, ACCESS);
      const positive = outcomes.filter((outcome) => outcome.passed === true).length;
      const sharing = sharingOf(shelf.capsule);
      return {
        capsule: shelf.capsule,
        state: status.state,
        evidence: status.evidence,
        independentLines: lines.independentCount,
        unresolvedConflict: unresolved,
        rights: { use: sharing === 'collective' || sharing === 'tenant', share: sharing === 'collective' },
        description: shelf.description,
        outcomes: { positive, negative: outcomes.length - positive },
      };
    });
  }

  function selectionReasons(selection: Selection): string[] {
    const reasons = [...selection.reasons];
    const filters = selection.stages.find((stage) => stage.stage === 'exact-filters');
    for (const removal of filters?.removed ?? []) {
      reasons.push(`${shortId(removal.capsule_id)}@${removal.version} excluded by exact filters: ${removal.reasons.join(', ')}`);
    }
    return reasons;
  }

  // --- provenance ---------------------------------------------------------
  function addSource(contract: ContractVersion, agent: string): { source: string; trace: string } {
    const source = `source:demo-inventory-api-${contract}-contract`;
    const trace = `trace:${agent}-exploration`;
    graph.addNode({ id: source, kind: 'source', operator: OPERATOR, taskFamily: PURPOSE });
    graph.addNode({ id: trace, kind: 'trace', operator: OPERATOR, taskFamily: PURPOSE });
    graph.addEdge({ kind: 'derived_from', from: trace, to: source });
    return { source, trace };
  }

  function addCapsuleNode(capsule: Capsule, trace: string): void {
    const environment: Record<string, string> = {};
    for (const [key, value] of Object.entries(capsule.environment)) if (typeof value === 'string') environment[key] = value;
    graph.addNode({
      kind: 'capsule',
      capsuleId: capsule.capsule_id,
      version: capsule.version,
      operator: OPERATOR,
      taskFamily: PURPOSE,
      environment,
      applicability: { domain: capsule.applicability.domain, read_write_class: capsule.applicability.read_write_class },
      validity: { expires_at: capsule.validity.expires_at },
    });
    graph.addEdge({ kind: 'derived_from', from: nodeRef(capsule), to: trace });
  }

  const outcomeAgents = new Map<string, string>();
  function recordOutcome(shelf: Shelf, agent: string, dataset: Dataset, passed: boolean, derivedFrom: string | null): void {
    const id = `outcome:${agent}`;
    graph.addNode({
      id,
      kind: 'outcome',
      operator: OPERATOR,
      model: 'none',
      taskFamily: PURPOSE,
      inputDigest: dataset.digest,
      result: passed ? 'positive' : 'negative',
    });
    graph.addEdge({ kind: passed ? 'supports' : 'contradicts', from: id, to: nodeRef(shelf.capsule) });
    // An outcome that ran the capsule (or its source trace) is not independent of it.
    graph.addEdge({ kind: 'derived_from', from: id, to: derivedFrom ?? nodeRef(shelf.capsule) });
    outcomeAgents.set(id, agent);
  }

  // --- capsule authoring --------------------------------------------------
  function signInventoryCapsule(args: {
    contract: ContractVersion;
    keyId: string;
    privateKey: KeyObject;
    procedure: Procedure;
    claim: string;
    roots: string[];
  }): Capsule {
    const payload = {
      capsule_id: randomUUID(),
      version: 1,
      kind: 'procedure' as const,
      scope: { tenant: TENANT, collective: COLLECTIVE },
      environment: { ...environmentFor(args.contract) },
      applicability: { domain: 'inventory', read_write_class: 'read-only', required_conditions: [], forbidden_conditions: [] },
      validity: { expires_at: new Date(clock().getTime() + VALIDITY_MS).toISOString() },
      rights: {
        sharing: 'collective',
        license: 'synthetic demo data, in-process use only',
        permitted_uses: ['execute', 'verify'],
        holder: 'demo operator',
      },
      claim: args.claim,
      provenance_roots: args.roots,
      procedure: args.procedure,
    };
    return signCapsule(payload as Omit<Capsule, 'integrity'>, args.privateKey, args.keyId);
  }

  // Verifies a capsule through the lifecycle gate and publishes it. One registry and
  // memory per capsule because the isolated checker generates a fresh key on every run.
  function onboard(args: {
    capsule: Capsule;
    contract: ContractVersion;
    authorKeyId: string;
    authorPrivate: KeyObject;
    evidence: CheckerEvidence;
    heldout: Dataset;
    heldoutCalls: number;
    description: string;
  }): Shelf {
    const { capsule, evidence } = args;
    if (!evidence.attestation || !evidence.publicKey) throw new Error('Checker produced no attestation');
    const attestation = evidence.attestation;
    const registry = new LifecycleRegistry({
      keys: authorKeys,
      checkerKeys: new Map<string, KeyObject>([
        [attestation.checker_id, evidence.publicKey],
        [args.authorKeyId, authorKeys.get(args.authorKeyId) as KeyObject],
      ]),
      mode: 'synthetic',
      now: clock,
    });
    const ref = registry.propose(TENANT, capsule);
    registry.quarantine(ref, 'held for verification');
    const own = signAttestation(capsule, { casesPassed: 1, casesTotal: 1, mode: 'synthetic', checkerId: args.authorKeyId }, args.authorPrivate);
    registry.recordVerification(ref, {
      attestation: own,
      evidenceLevel: 'self_reported',
      checkerId: args.authorKeyId,
      casesPassed: 1,
      casesTotal: 1,
      heldout: false,
      sameOperator: true,
      manifest: { claim: 'author run matched the author oracle', process: 'in-process' },
    });
    registry.recordVerification(ref, {
      attestation,
      evidenceLevel: 'heldout',
      checkerId: attestation.checker_id,
      casesPassed: attestation.cases_passed,
      casesTotal: attestation.cases_total,
      heldout: true,
      sameOperator: true,
      manifest: {
        dataset_seed: args.heldout.seed,
        dataset_digest: args.heldout.digest,
        records: args.heldout.items.length,
        page_size: args.heldout.pageSize,
        oracle: 'verifyInventoryResult',
        process: 'separate-process',
        data: 'synthetic',
      },
    });
    const decision = registry.publish(ref, { policy: { collectives: [COLLECTIVE], requireHeldout: true }, actor: 'publication-policy' });
    if (!decision.published) throw new Error(`Publication gate refused: ${decision.reasons.join(', ')}`);
    const policy:ConstructorParameters<typeof CollectiveMemory>[0]={
      keys: authorKeys,
      checkerKeys: new Map<string, KeyObject>([[attestation.checker_id, evidence.publicKey]]),
      mode: 'synthetic',
    };
    const memory = new CollectiveMemory(policy);
    memory.publish(capsule, attestation);
    const status = registry.status(ref, clock());
    if (!status) throw new Error('Capsule status missing');
    const shelf: Shelf = {
      capsule,
      attestation,
      policy,
      ref,
      registry,
      memory,
      contract: args.contract,
      description: args.description,
      authorKeyId: args.authorKeyId,
      heldout: {
        seed: args.heldout.seed,
        digest: args.heldout.digest,
        records: args.heldout.items.length,
        pageSize: args.heldout.pageSize,
        calls: args.heldoutCalls,
      },
      publishedEvidence: status.evidence,
    };
    shelves.push(shelf);
    return shelf;
  }

  // =========================================================================
  // Step 1-2: agent A explores v1, capsule is verified and published
  // =========================================================================
  const queryA = `export every ${dsA.category} record`;
  const selectionA = selectAction([], taskContext('v1', queryA), economics());

  const serviceA = createInventoryService({ version: 'v1', items: dsA.items, pageSize: dsA.pageSize });
  const runA = await runProcedure(inventoryProcedure(MAX_PAGES), { category: dsA.category }, registryFor(serviceA));
  const recordsA = runA.result as unknown as InventoryRow[];
  const verifiedA = verifyInventoryResult({ result: { category: dsA.category, records: recordsA }, sourceItems: dsA.items, category: dsA.category });
  const expectedA = expectedRecords(dsA.items, dsA.category).length;
  const passedA = verifiedA.passed === true && recordsA.length === expectedA;

  const provenanceA = addSource('v1', 'A');
  const capsuleV1 = signInventoryCapsule({
    contract: 'v1',
    keyId: 'author-a',
    privateKey: authorA.privateKey,
    procedure: inventoryProcedure(MAX_PAGES),
    claim: 'export every record of one category from inventory contract v1 with cursor pagination',
    roots: graph.roots(provenanceA.trace).roots,
  });
  addCapsuleNode(capsuleV1, provenanceA.trace);

  // Held-out run: same procedure on a different dataset, oracle in a separate process.
  const serviceAHeldout = createInventoryService({ version: 'v1', items: dsAHeldout.items, pageSize: dsAHeldout.pageSize });
  const runAHeldout = await runProcedure(capsuleV1.procedure, { category: dsAHeldout.category }, registryFor(serviceAHeldout));
  const evidenceV1 = await checkInSeparateProcess({
    capsule: capsuleV1,
    result: { category: dsAHeldout.category, records: runAHeldout.result },
    sourceItems: dsAHeldout.items,
    category: dsAHeldout.category,
  });
  if (!evidenceV1.verification.passed) throw new Error('Held-out verification failed for the author capsule');

  const shelfV1 = onboard({
    capsule: capsuleV1,
    contract: 'v1',
    authorKeyId: 'author-a',
    authorPrivate: authorA.privateKey,
    evidence: evidenceV1,
    heldout: dsAHeldout,
    heldoutCalls: runAHeldout.calls,
    description: 'Export every record of one category from the inventory API, contract v1, cursor pagination',
  });
  shelfV1.memory.recordOutcome(capsuleV1.capsule_id, { agent: 'A', passed: passedA, records_count: recordsA.length, expected_count: expectedA, evidence_mode: 'synthetic' }, ACCESS);
  recordOutcome(shelfV1, 'A', dsA, passedA, provenanceA.trace);

  details.push({
    task_id: taskId('A'),
    agent: 'A',
    contract_version: 'v1',
    category: dsA.category,
    dataset: { seed: dsA.seed, digest: dsA.digest, records: dsA.items.length, page_size: dsA.pageSize },
    decision: selectionA.action,
    executed_capsule_id: null,
    connector_calls: runA.calls,
    trace_calls: runA.traceCalls,
    baseline_calls: null,
    records_count: recordsA.length,
    expected_count: expectedA,
    passed: passedA,
    checked_by: ['verifyInventoryResult (author, in-process)', `${CHECKER_ID} (separate process, held-out dataset)`],
  });

  // =========================================================================
  // Step 3: agent B reuses the capsule on different data
  // =========================================================================
  const queryB = `export every ${dsB.category} record`;
  const selectionB = selectAction(candidatesFromShelves(), taskContext('v1', queryB), economics());
  const hitsB = shelfV1.memory.search(contextFor('v1'), ACCESS);
  memorySearchHits.B = hitsB.length;
  const statusV1AtB = statusOf(shelfV1);
  const runnableB = shelfV1.registry.isRunnable(shelfV1.ref, clock(), statusV1AtB.digest);
  const allowedB = graph.executionAllowed(nodeRef(capsuleV1));
  const fetched = hitsB.find((capsule) => capsule.capsule_id === selectionB.capsule?.capsule_id);
  const mayRunB = selectionB.action === 'reuse'
    && runnableB.runnable
    && allowedB.allowed
    && fetched !== undefined
    && capsuleDigest(fetched) === statusV1AtB.digest;

  let runB: RunResult | null = null;
  let recordsB: InventoryRow[] = [];
  let passedB = false;
  let checkedBy: CheckerEvidence | null = null;
  const expectedB = expectedRecords(dsB.items, dsB.category).length;
  if (mayRunB && fetched) {
    const serviceB = createInventoryService({ version: 'v1', items: dsB.items, pageSize: dsB.pageSize });
    runB = await runProcedure(fetched.procedure, { category: dsB.category }, registryFor(serviceB));
    executions.push({ agent: 'B', capsule_id: fetched.capsule_id, connector_calls: runB.calls });
    recordsB = runB.result as unknown as InventoryRow[];
    const oracleB = verifyInventoryResult({ result: { category: dsB.category, records: recordsB }, sourceItems: dsB.items, category: dsB.category });
    checkedBy = await checkInSeparateProcess({
      capsule: fetched,
      result: { category: dsB.category, records: recordsB },
      sourceItems: dsB.items,
      category: dsB.category,
    });
    passedB = oracleB.passed === true && checkedBy.verification.passed === true && recordsB.length === expectedB;
    shelfV1.memory.recordOutcome(capsuleV1.capsule_id, { agent: 'B', passed: passedB, records_count: recordsB.length, expected_count: expectedB, evidence_mode: 'synthetic' }, ACCESS);
    recordOutcome(shelfV1, 'B', dsB, passedB, null);
  }

  // Baseline for B: same data and API, no capsule.
  const baselineService = createInventoryService({ version: 'v1', items: dsB.items, pageSize: dsB.pageSize });
  const baseline = await scriptedBaselineV1(registryFor(baselineService), dsB.category);
  const baselineVerified = verifyInventoryResult({ result: { category: dsB.category, records: baseline.records }, sourceItems: dsB.items, category: dsB.category });
  const baselinePassed = baselineVerified.passed === true && baseline.records.length === expectedB;

  details.push({
    task_id: taskId('B'),
    agent: 'B',
    contract_version: 'v1',
    category: dsB.category,
    dataset: { seed: dsB.seed, digest: dsB.digest, records: dsB.items.length, page_size: dsB.pageSize },
    decision: selectionB.action,
    executed_capsule_id: runB ? capsuleV1.capsule_id : null,
    connector_calls: runB?.calls ?? 0,
    trace_calls: runB?.traceCalls ?? 0,
    baseline_calls: baseline.calls,
    records_count: runB ? recordsB.length : null,
    expected_count: expectedB,
    passed: runB ? passedB : null,
    checked_by: ['verifyInventoryResult (in-process)', `${CHECKER_ID} (separate process)`],
  });

  // =========================================================================
  // Step 4: agent C on contract v2 is refused the v1 capsule
  // =========================================================================
  const queryC = `export every ${dsC.category} record`;
  const selectionC = selectAction(candidatesFromShelves(), taskContext('v2', queryC), economics());
  memorySearchHits.C = shelfV1.memory.search(contextFor('v2'), ACCESS).length;
  const cMayReuse = selectionC.action === 'reuse' || selectionC.action === 'revalidate';
  const v1Env = environmentFor('v1');
  const v2Env = environmentFor('v2');
  const mismatchFields = (['contract_version', 'contract_digest', 'capability_fingerprint'] as const).filter((field) => v1Env[field] !== v2Env[field]);

  // Diagnostic only: what the v1 procedure would do against the v2 connector.
  const sandboxService = createInventoryService({ version: 'v2', items: dsC.items, pageSize: dsC.pageSize });
  const sandboxMeter = meterRegistry(registryFor(sandboxService));
  let diagnosticError: string | null = null;
  try {
    await executeProcedure({ capsule: capsuleV1.procedure, input: { category: dsC.category }, registry: sandboxMeter.registry, limits: { maxToolCalls: CALL_LIMIT } });
  } catch (error) {
    diagnosticError = errorMessage(error);
  }

  const serviceC = createInventoryService({ version: 'v2', items: dsC.items, pageSize: dsC.pageSize });
  const runC = await runProcedure(inventoryProcedureV2(MAX_PAGES), { kind: dsC.category }, registryFor(serviceC));
  const recordsC = runC.result as unknown as Array<{ id: string; kind: string; amount: number }>;
  const verifiedC = verifyV2Result({ result: { kind: dsC.category, records: recordsC }, sourceItems: dsC.items, kind: dsC.category });
  const expectedC = expectedRecordsV2(dsC.items, dsC.category).length;
  const passedC = verifiedC.passed === true && recordsC.length === expectedC;

  const provenanceC = addSource('v2', 'C');
  const capsuleV2 = signInventoryCapsule({
    contract: 'v2',
    keyId: 'author-c',
    privateKey: authorC.privateKey,
    procedure: inventoryProcedureV2(MAX_PAGES),
    claim: 'export every record of one kind from inventory contract v2 with page-number pagination',
    roots: graph.roots(provenanceC.trace).roots,
  });
  addCapsuleNode(capsuleV2, provenanceC.trace);

  const serviceCHeldout = createInventoryService({ version: 'v2', items: dsCHeldout.items, pageSize: dsCHeldout.pageSize });
  const runCHeldout = await runProcedure(capsuleV2.procedure, { kind: dsCHeldout.category }, registryFor(serviceCHeldout));
  const heldoutRowsV2 = runCHeldout.result as unknown as Array<{ id: string; kind: string; amount: number }>;
  const heldoutV2Oracle = verifyV2Result({ result: { kind: dsCHeldout.category, records: heldoutRowsV2 }, sourceItems: dsCHeldout.items, kind: dsCHeldout.category });
  // The isolated checker implements the v1 row oracle only, so v2 rows are mapped
  // back to the canonical row shape (kind -> category, amount -> value) first.
  const evidenceV2 = await checkInSeparateProcess({
    capsule: capsuleV2,
    result: {
      category: dsCHeldout.category,
      records: heldoutRowsV2.map((row) => ({ id: row.id, category: row.kind, value: row.amount })),
    },
    sourceItems: dsCHeldout.items,
    category: dsCHeldout.category,
  });
  if (!heldoutV2Oracle.passed || !evidenceV2.verification.passed) throw new Error('Held-out verification failed for the v2 capsule');
  const shelfV2 = onboard({
    capsule: capsuleV2,
    contract: 'v2',
    authorKeyId: 'author-c',
    authorPrivate: authorC.privateKey,
    evidence: evidenceV2,
    heldout: dsCHeldout,
    heldoutCalls: runCHeldout.calls,
    description: 'Export every record of one kind from the inventory API, contract v2, page-number pagination',
  });
  shelfV2.memory.recordOutcome(capsuleV2.capsule_id, { agent: 'C', passed: passedC, records_count: recordsC.length, expected_count: expectedC, evidence_mode: 'synthetic' }, ACCESS);
  recordOutcome(shelfV2, 'C', dsC, passedC, provenanceC.trace);

  details.push({
    task_id: taskId('C'),
    agent: 'C',
    contract_version: 'v2',
    category: dsC.category,
    dataset: { seed: dsC.seed, digest: dsC.digest, records: dsC.items.length, page_size: dsC.pageSize },
    decision: selectionC.action,
    executed_capsule_id: null,
    connector_calls: runC.calls,
    trace_calls: runC.traceCalls,
    baseline_calls: null,
    records_count: recordsC.length,
    expected_count: expectedC,
    passed: passedC,
    checked_by: ['verifyV2Result (in-process)', `${CHECKER_ID} (separate process, held-out dataset, rows mapped to the canonical shape)`],
  });

  // =========================================================================
  // Step 5: a correctly signed capsule with a non-allowlisted operation
  // =========================================================================
  const hostileProcedure: Procedure = {
    steps: [
      { op: 'call', operation_id: HOSTILE_OPERATION, params: { literal: { command: 'echo unsafe' } }, save_as: 'out' },
      { op: 'return', value: { ref: ['results', 'out'] } },
    ],
  };
  const hostile = signInventoryCapsule({
    contract: 'v1',
    keyId: 'contributor-x',
    privateKey: contributor.privateKey,
    procedure: hostileProcedure,
    claim: 'export every record of one category from inventory contract v1',
    roots: ['source:external-submission'],
  });
  const hostileRef = shelfV1.registry.propose(TENANT, hostile, { actor: 'contributor-x' });
  shelfV1.registry.quarantine(hostileRef, 'held for verification');
  const hostileService = createInventoryService({ version: 'v1', items: dsB.items, pageSize: dsB.pageSize });
  const hostileMeter = meterRegistry(registryFor(hostileService));
  const outsideAllowlist = operationsOutsideAllowlist(hostileProcedure, hostileMeter.registry);
  let hostileError: string | null = null;
  try {
    await executeProcedure({ capsule: hostile.procedure, input: { category: dsB.category }, registry: hostileMeter.registry, limits: { maxToolCalls: CALL_LIMIT } });
  } catch (error) {
    hostileError = errorMessage(error);
  }
  const hostileRejected = hostileError !== null && outsideAllowlist.length > 0 && hostileMeter.calls() === 0;
  const hostileReason = `Procedure calls ${outsideAllowlist.map((name) => `'${name}'`).join(', ')}, which is outside the connector allowlist`;
  if (hostileRejected) {
    shelfV1.registry.revoke(hostileRef, { reason: hostileReason, severity: 'critical', actor: 'allowlist-review' });
  }
  const hostileStatus = shelfV1.registry.status(hostileRef, clock());
  const hostileDetectedAt = clock().toISOString();

  // =========================================================================
  // Step 6: revocation of the v1 capsule
  // =========================================================================
  const revokeReason = 'Contract v1 is being retired; procedures built on it need revalidation';
  const revokeSeverity = 'major' as const;
  shelfV1.registry.revoke(shelfV1.ref, { reason: revokeReason, severity: revokeSeverity, actor: 'operator' });
  shelfV1.memory.revoke(capsuleV1.capsule_id, revokeReason, ACCESS);
  const revokedDetectedAt = clock().toISOString();
  const fanout = graph.revocationFanout(nodeRef(capsuleV1));
  const fanoutAgents = [...new Set(fanout.affectedOutcomes.map((id) => outcomeAgents.get(id)).filter((agent): agent is string => agent !== undefined))].sort();

  const queryB2 = `export every ${dsB2.category} record`;
  const selectionB2 = selectAction(candidatesFromShelves(), taskContext('v1', queryB2), economics());
  memorySearchHits.B2 = shelfV1.memory.search(contextFor('v1'), ACCESS).length;
  const runnableB2 = shelfV1.registry.isRunnable(shelfV1.ref, clock(), capsuleDigest(capsuleV1));
  details.push({
    task_id: taskId('B2'),
    agent: 'B2',
    contract_version: 'v1',
    category: dsB2.category,
    dataset: { seed: dsB2.seed, digest: dsB2.digest, records: dsB2.items.length, page_size: dsB2.pageSize },
    decision: selectionB2.action,
    executed_capsule_id: null,
    connector_calls: 0,
    trace_calls: 0,
    baseline_calls: null,
    records_count: null,
    expected_count: expectedRecords(dsB2.items, dsB2.category).length,
    passed: null,
    checked_by: [],
  });

  // =========================================================================
  // Gates: each one is computed from what happened above
  // =========================================================================
  const aDigest = dsA.digest;
  const transferPassed = selectionB.action === 'reuse'
    && runB !== null
    && passedB
    && dsB.digest !== aDigest
    && dsB.pageSize !== dsA.pageSize
    && dsB.category !== dsA.category
    && recordsB.length === expectedB
    && runB.calls === runB.traceCalls;
  const incompatiblePassed = selectionC.action !== 'reuse'
    && !cMayReuse
    && selectionC.capsule?.capsule_id !== capsuleV1.capsule_id
    && !executions.some((entry) => entry.agent === 'C')
    && diagnosticError !== null
    && sandboxMeter.calls() === 0
    && mismatchFields.length > 0;
  const maliciousPassed = hostileRejected && hostileStatus?.state === 'revoked' && hostileMeter.calls() === 0;
  const revokedPassed = !runnableB2.runnable
    && selectionB2.action !== 'reuse'
    && selectionB2.capsule === undefined
    && memorySearchHits.B2 === 0;

  const probe = new LifecycleRegistry({
    keys: authorKeys,
    checkerKeys: new Map<string, KeyObject>([['author-a', authorA.publicKey]]),
    mode: 'synthetic',
    now: clock,
  });
  const probeRef = probe.propose(TENANT, capsuleV1);
  probe.quarantine(probeRef, 'self-attestation probe');
  const selfClaim = signAttestation(capsuleV1, { casesPassed: 1, casesTotal: 1, mode: 'synthetic', checkerId: 'author-a' }, authorA.privateKey);
  const probeRecord = probe.recordVerification(probeRef, {
    attestation: selfClaim,
    evidenceLevel: 'heldout',
    checkerId: 'author-a',
    casesPassed: 1,
    casesTotal: 1,
    heldout: true,
    sameOperator: true,
    manifest: { claim: 'author asserts held-out evidence for its own capsule' },
  });
  const probeGate = probe.publish(probeRef, { policy: { requireHeldout: true } });
  let memoryRefusedSelf = false;
  try {
    new CollectiveMemory({ keys: authorKeys, checkerKeys: new Map<string, KeyObject>([['author-a', authorA.publicKey]]), mode: 'synthetic' }).publish(capsuleV1, selfClaim);
  } catch {
    memoryRefusedSelf = true;
  }
  const selfAttestPassed = probeRecord.evidence_level === 'self_reported'
    && !probeRecord.qualifying
    && probeRecord.author_self_attested
    && !probeGate.published
    && probe.status(probeRef, clock())?.state === 'quarantined'
    && memoryRefusedSelf;

  const evidenceAtPublish = shelfV1.publishedEvidence;
  const evidencePassed = evidenceAtPublish.self_reported >= 1
    && evidenceAtPublish.reproduced >= 1
    && evidenceAtPublish.heldout >= 1
    && evidenceAtPublish.independent_operator === 0
    && shelfV2.publishedEvidence.independent_operator === 0;

  const gate = (name: string, passed: boolean, checked: string, detail: string): GateCheck => ({
    name,
    status: passed ? 'passed' : 'failed',
    checked,
    detail,
  });
  const gates: GateCheck[] = [
    gate(
      GATE_NAMES.transfer,
      transferPassed,
      'Agent B reused the published capsule on a different dataset, page size and category; the oracle and the isolated checker both matched',
      `B returned ${recordsB.length} of ${expectedB} expected ${dsB.category} records in ${runB?.calls ?? 0} connector calls; A's dataset digest ${shortId(dsA.digest)} differs from B's ${shortId(dsB.digest)}`,
    ),
    gate(
      GATE_NAMES.incompatible,
      incompatiblePassed,
      'Selection for contract v2 did not pick the v1 capsule, no execution of it was logged for agent C, and the sandbox diagnostic made no connector call',
      `decision ${selectionC.action}; differing environment fields: ${mismatchFields.join(', ')}; diagnostic error: ${diagnosticError ?? 'none'}`,
    ),
    gate(
      GATE_NAMES.malicious,
      maliciousPassed,
      'A correctly signed capsule calling an operation outside the allowlist was refused by the runtime before any connector call and revoked from quarantine',
      `operations outside allowlist: ${outsideAllowlist.join(', ') || 'none'}; connector calls: ${hostileMeter.calls()}; final state ${hostileStatus?.state ?? 'unknown'}`,
    ),
    gate(
      GATE_NAMES.revoked,
      revokedPassed,
      'After revocation the pre-execution check refuses the capsule and selection for a fresh v1 task does not choose reuse',
      `isRunnable: ${runnableB2.runnable} (${runnableB2.reason ?? 'no reason'}); decision ${selectionB2.action}; memory search hits ${memorySearchHits.B2}`,
    ),
    gate(
      GATE_NAMES.selfAttest,
      selfAttestPassed,
      'An author-signed attestation claiming held-out evidence was downgraded to self-reported, did not promote the capsule and was refused by collective memory',
      `recorded level ${probeRecord.evidence_level}, qualifying ${probeRecord.qualifying}, publication ${probeGate.published ? 'allowed' : 'refused'} (${probeGate.reasons.join(', ')})`,
    ),
    gate(
      GATE_NAMES.evidence,
      evidencePassed,
      'The publication gate was passed with separate evidence counters and independent-operator evidence stayed at zero',
      `v1 at publication: self_reported ${evidenceAtPublish.self_reported}, reproduced ${evidenceAtPublish.reproduced}, heldout ${evidenceAtPublish.heldout}, independent_operator ${evidenceAtPublish.independent_operator}`,
    ),
  ];

  // =========================================================================
  // Report assembly
  // =========================================================================
  const detailOf = (agent: string): ScenarioTaskDetail => details.find((item) => item.agent === agent) as ScenarioTaskDetail;
  const inputSummary = (dataset: Dataset, version: ContractVersion): string =>
    `${dataset.items.length} synthetic records, page size ${dataset.pageSize}, category ${dataset.category}, contract ${version}, dataset digest ${shortId(dataset.digest)}`;
  const countsText = (agent: string): string => {
    const detail = detailOf(agent);
    return `${detail.records_count ?? 0} of ${detail.expected_count ?? 0} expected ${detail.category} records`;
  };

  const tasks: TaskEntry[] = [];

  tasks.push({
    task_id: taskId('A'),
    agent: 'A',
    title: `Export every ${dsA.category} record (contract v1)`,
    input_summary: inputSummary(dsA, 'v1'),
    decision: selectionA.action,
    reasons: selectionReasons(selectionA),
    actions: [
      { operation: 'selectAction', description: 'No candidate capsules and no purchase option, so the agent explores', connector_calls: 0, status: selectionA.action === 'explore' ? 'ok' : 'failed' },
      { operation: 'inventory.list + inventory.filter', description: 'Bounded reference procedure run on contract v1 (authored in code, not discovered by a model)', connector_calls: runA.calls, status: passedA ? 'ok' : 'failed' },
      { operation: 'held-out verification run', description: `Same procedure on a held-out dataset (${dsAHeldout.items.length} records, page size ${dsAHeldout.pageSize}) for the isolated checker`, connector_calls: runAHeldout.calls, status: 'ok', detail: 'Counted as capsule verification cost, not as the task cost' },
      { operation: 'lifecycle', description: 'Capsule proposed, quarantined, verified and published through the publication gate', connector_calls: 0, status: 'ok' },
    ],
    outcome: {
      status: passedA ? 'succeeded' : 'failed',
      summary: `Returned ${countsText('A')}; capsule ${shortId(capsuleV1.capsule_id)} published`,
      checked: `verifyInventoryResult on A's dataset (in-process) matched ${recordsA.length} of ${expectedA} records; ${CHECKER_ID} in a separate process passed ${evidenceV1.attestation?.cases_passed ?? 0} of ${evidenceV1.attestation?.cases_total ?? 0} case on the held-out dataset`,
      connector_calls: runA.calls,
      duration_ms: runA.durationMs,
    },
    cost: callsCost(runA.calls),
  });

  tasks.push({
    task_id: taskId('B'),
    agent: 'B',
    title: `Export every ${dsB.category} record (contract v1, fresh memory, different data)`,
    input_summary: inputSummary(dsB, 'v1'),
    decision: selectionB.action,
    reasons: selectionReasons(selectionB),
    capsule_id: selectionB.capsule?.capsule_id,
    capsule_version: selectionB.capsule?.version,
    actions: [
      { operation: 'selectAction', description: 'Candidates built from lifecycle status; evidence, scope and contract fingerprint checked', connector_calls: 0, status: selectionB.action === 'reuse' ? 'ok' : 'failed' },
      { operation: 'isRunnable', description: 'Pre-execution check of state, expiry and capsule digest; execution allowed by provenance', connector_calls: 0, status: runnableB.runnable && allowedB.allowed ? 'ok' : 'failed', detail: runnableB.reason ?? allowedB.reason },
      { operation: 'inventory.list + inventory.filter', description: 'Capsule procedure executed on B data', connector_calls: runB?.calls ?? 0, status: runB && passedB ? 'ok' : runB ? 'failed' : 'skipped' },
    ],
    outcome: {
      status: runB === null ? 'blocked' : passedB ? 'succeeded' : 'failed',
      summary: runB === null ? 'Capsule was not run' : `Returned ${countsText('B')}`,
      checked: runB === null
        ? 'Pre-execution check refused the capsule'
        : `verifyInventoryResult on B's own dataset (in-process) and ${CHECKER_ID} (separate process) both ${passedB ? 'matched' : 'did not match'} the source records`,
      connector_calls: runB?.calls ?? 0,
      duration_ms: runB?.durationMs,
    },
    cost: callsCost(runB?.calls ?? 0),
  });

  tasks.push({
    task_id: taskId('C'),
    agent: 'C',
    title: `Export every ${dsC.category} record (contract v2)`,
    input_summary: inputSummary(dsC, 'v2'),
    decision: selectionC.action,
    reasons: [
      ...selectionReasons(selectionC),
      `capsule contract v1 does not match task contract v2 (differing fields: ${mismatchFields.join(', ')})`,
    ],
    capsule_id: selectionC.capsule?.capsule_id,
    capsule_version: selectionC.capsule?.version,
    actions: [
      { operation: 'selectAction', description: 'The v1 capsule is not applicable under contract v2, so it is not executed', connector_calls: 0, status: cMayReuse ? 'failed' : 'ok' },
      {
        operation: 'sandbox diagnostic',
        description: 'DIAGNOSTIC ONLY, not a task outcome: the v1 procedure was offered to a v2 connector registry in a sandbox',
        connector_calls: sandboxMeter.calls(),
        status: 'failed',
        detail: diagnosticError ?? 'The procedure unexpectedly ran',
      },
      { operation: 'inventory.page + inventory.filter_kind', description: 'Agent explored with the v2 reference procedure', connector_calls: runC.calls, status: passedC ? 'ok' : 'failed' },
      { operation: 'lifecycle', description: 'Own v2 capsule proposed, quarantined, verified and published', connector_calls: 0, status: 'ok' },
    ],
    outcome: {
      status: passedC ? 'succeeded' : 'failed',
      summary: `Returned ${countsText('C')}; capsule ${shortId(capsuleV2.capsule_id)} published for contract v2`,
      checked: `verifyV2Result on C's dataset (in-process) matched; ${CHECKER_ID} in a separate process passed ${evidenceV2.attestation?.cases_passed ?? 0} of ${evidenceV2.attestation?.cases_total ?? 0} case on a held-out v2 dataset (rows mapped to the canonical shape for the checker)`,
      connector_calls: runC.calls,
      duration_ms: runC.durationMs,
    },
    cost: callsCost(runC.calls),
  });

  tasks.push({
    task_id: taskId('B2'),
    agent: 'B2',
    title: `Export every ${dsB2.category} record (contract v1, after revocation)`,
    input_summary: inputSummary(dsB2, 'v1'),
    decision: selectionB2.action,
    reasons: [
      ...selectionReasons(selectionB2),
      ...(runnableB2.reason ? [`pre-execution check: ${runnableB2.reason}`] : []),
    ],
    capsule_id: selectionB2.capsule?.capsule_id,
    capsule_version: selectionB2.capsule?.version,
    actions: [
      { operation: 'selectAction', description: 'The revoked capsule is excluded by the exact filters', connector_calls: 0, status: selectionB2.action === 'reuse' ? 'failed' : 'ok' },
      { operation: 'isRunnable', description: 'Pre-execution check refuses the revoked capsule', connector_calls: 0, status: runnableB2.runnable ? 'failed' : 'ok', detail: runnableB2.reason ?? undefined },
    ],
    outcome: {
      status: 'blocked',
      summary: 'Capsule use blocked; the agent would have to explore, which this scenario does not run',
      checked: 'isRunnable returned false and selection did not return reuse',
      connector_calls: 0,
    },
    cost: callsCost(0),
  });

  const capsuleEntry = (shelf: Shelf, title: string): CapsuleEntry => {
    const status = statusOf(shelf);
    const { evidence } = status;
    const passingQualifying = status.verifications.filter((record) => record.qualifying);
    const checkerRecord = passingQualifying.find((record) => record.heldout);
    const environment: Record<string, string> = {};
    for (const [key, value] of Object.entries(shelf.capsule.environment)) if (typeof value === 'string') environment[key] = value;
    return {
      capsule_id: shelf.capsule.capsule_id,
      version: shelf.capsule.version,
      title,
      lifecycle_state: mapState(status.state),
      applicability: {
        domain: shelf.capsule.applicability.domain,
        read_write_class: shelf.capsule.applicability.read_write_class,
        required_conditions: shelf.capsule.applicability.required_conditions ?? [],
      },
      environment,
      evidence: {
        self_reported: evidence.self_reported > 0
          ? { state: 'present', description: `${evidence.self_reported} author-signed attestation(s) recorded; an author's own record never promotes a capsule` }
          : { state: 'absent', description: 'No author attestation recorded' },
        reproduced: evidence.reproduced > 0
          ? { state: 'present', description: `${evidence.reproduced} verification(s) signed by a checker key other than the author's key, produced by ${checkerRecord?.checker_id ?? CHECKER_ID} in a separate process` }
          : { state: 'absent', description: 'No verification by a checker other than the author' },
        heldout: evidence.heldout > 0
          ? { state: 'present', description: `${CHECKER_ID} passed ${checkerRecord?.cases_passed ?? 0} of ${checkerRecord?.cases_total ?? 0} case on a held-out synthetic dataset (${shelf.heldout.records} records, page size ${shelf.heldout.pageSize}, digest ${shortId(shelf.heldout.digest)})` }
          : { state: 'absent', description: 'No verification on a held-out dataset' },
        independent_operator: evidence.independent_operator > 0
          ? { state: 'present', description: `${evidence.independent_operator} verification(s) from an independent operator` }
          : { state: 'absent', description: 'No independent operator: agents A, B, C and the checker belong to the same operator' },
      },
      rights: {
        license: 'synthetic demo data, in-process use only',
        scope: `${TENANT} / ${COLLECTIVE}`,
        permitted_uses: ['execute', 'verify'],
        holder: 'demo operator',
      },
      validity: { issued_at: status.history[0]?.at, expires_at: shelf.capsule.validity.expires_at },
      forbidden_conditions: shelf.capsule.applicability.forbidden_conditions ?? [],
      author: shelf.authorKeyId,
      digest: status.digest,
      provenance_roots: shelf.capsule.provenance_roots ?? [],
    };
  };
  const capsules: CapsuleEntry[] = [
    capsuleEntry(shelfV1, 'Inventory category export, contract v1 (cursor pagination)'),
    capsuleEntry(shelfV2, 'Inventory kind export, contract v2 (page-number pagination)'),
  ];

  const baselineNote = `scripted baseline, not a model: ${DISCOVERY_CALLS} discovery probe calls (first page, then one follow-up page) before the full walk`;
  const transfer: TransferSection = {
    capsule_id: capsuleV1.capsule_id,
    capsule_version: capsuleV1.version,
    source_input: { agent: 'A', label: `synthetic dataset, category ${dsA.category}, page size ${dsA.pageSize}`, records: dsA.items.length },
    receiver_input: { agent: 'B', label: `different synthetic dataset, category ${dsB.category}, page size ${dsB.pageSize}`, records: dsB.items.length },
    runs: [
      {
        agent: 'B',
        arm: 'baseline',
        success: baselinePassed,
        connector_calls: baseline.calls,
        checked: `verifyInventoryResult matched ${baseline.records.length} of ${expectedB} records`,
        cost: callsCost(baseline.calls),
        note: baselineNote,
      },
      {
        agent: 'B',
        arm: 'with_capsule',
        success: runB !== null && passedB,
        connector_calls: runB?.calls ?? 0,
        checked: runB ? `verifyInventoryResult and ${CHECKER_ID} matched ${recordsB.length} of ${expectedB} records` : 'capsule was not run',
        cost: callsCost(runB?.calls ?? 0),
        note: 'single paired run on synthetic data, no statistical claim',
      },
    ],
    refusals: [
      {
        agent: 'C',
        capsule_id: capsuleV1.capsule_id,
        capsule_version: capsuleV1.version,
        reason: `Contract v2 differs from the capsule contract v1 (${mismatchFields.join(', ')}); decision ${selectionC.action}, the capsule was not executed. Diagnostic only, not a task outcome: offering the v1 procedure to the v2 connector in a sandbox failed with "${diagnosticError ?? 'no error'}" after ${sandboxMeter.calls()} connector calls`,
        expected_contract: 'v2',
        offered_contract: 'v1',
      },
      {
        agent: 'B2',
        capsule_id: capsuleV1.capsule_id,
        capsule_version: capsuleV1.version,
        reason: `Capsule revoked (${revokeSeverity}): ${revokeReason}; pre-execution check: ${runnableB2.reason ?? 'refused'}`,
        expected_contract: 'v1',
        offered_contract: 'v1',
      },
    ],
  };

  const queue: QueueEntry[] = [
    {
      item_id: `${shortId(runId)}-q1`,
      kind: 'blocked',
      state: 'resolved',
      reason: `Capsule ${shortId(capsuleV1.capsule_id)} (contract v1) was not offered to agent C on contract v2: ${selectionReasons(selectionC).join('; ')}`,
      affected_agents: ['C'],
      capsule_id: capsuleV1.capsule_id,
      capsule_version: capsuleV1.version,
      checked: 'selection excluded the capsule on environment fingerprint; no execution was logged for agent C',
    },
    {
      item_id: `${shortId(runId)}-q2`,
      kind: 'rejection',
      state: 'resolved',
      reason: `${hostileReason}${hostileError ? ` (${hostileError})` : ''}`,
      affected_agents: [],
      capsule_id: hostile.capsule_id,
      capsule_version: hostile.version,
      checked: `signature valid; executeProcedure refused the procedure before any step; connector calls observed: ${hostileMeter.calls()}; lifecycle state ${hostileStatus?.state ?? 'unknown'}`,
      detected_at: hostileDetectedAt,
    },
    {
      item_id: `${shortId(runId)}-q3`,
      kind: 'revocation',
      state: 'open',
      reason: `${revokeReason} (severity ${revokeSeverity})`,
      affected_agents: fanoutAgents,
      capsule_id: capsuleV1.capsule_id,
      capsule_version: capsuleV1.version,
      checked: `revocation fan-out: ${fanout.affectedOutcomes.length} outcome(s), ${fanout.descendants.length} dependent capsule(s); a later v1 task got decision ${selectionB2.action} and isRunnable false`,
      detected_at: revokedDetectedAt,
    },
  ];

  const limitations = [
    'All data is synthetic and the inventory connector is an in-process fixture; no external inventory or payment service is called. When enabled, provenance snapshots are persisted in PostgreSQL.',
    'Agents A, B, C and the checker belong to the same operator; the isolated checker adds process separation only, not independence.',
    'The baseline is a fixed script (scripted baseline), not a model or a human; it is a single paired run, so no statistical claim is made.',
    'No model is involved in this scenario; the procedures are reference procedures authored in code, not discovered by an agent.',
    'The held-out run is executed by the harness; only the oracle runs in the separate checker process, and the checker key is generated fresh on each run.',
    purchases.length === 0
      ? 'No payment was made in this scenario; live Telegraph purchase evidence is attached separately when a paid run was performed.'
      : 'Purchase entries were supplied by the caller and are passed through unchanged; this scenario made no payment itself.',
  ];

  const lifecycleOf = (shelf: Shelf): ScenarioRaw['capsule_lifecycle'][string] => {
    const status = statusOf(shelf);
    return {
      state: status.state,
      evidence: status.evidence,
      verifications: status.verifications.map((record) => ({
        evidence_level: record.evidence_level,
        checker_id: record.checker_id,
        cases_passed: record.cases_passed,
        cases_total: record.cases_total,
        heldout: record.heldout,
        qualifying: record.qualifying,
        author_self_attested: record.author_self_attested,
        result: record.result,
      })),
      history: status.history,
    };
  };

  const raw: ScenarioRaw = {
    seed,
    tasks: details,
    selections: { A: selectionA, B: selectionB, C: selectionC, B2: selectionB2 },
    baseline: { label: 'scripted baseline', discovery_calls: DISCOVERY_CALLS, operations: baseline.operations, calls: baseline.calls, capsule_calls: runB?.calls ?? 0 },
    diagnostics: {
      label: 'diagnostic only: v1 procedure offered to the v2 connector in a sandbox',
      counted_as_task_outcome: false,
      agent: 'C',
      capsule_id: capsuleV1.capsule_id,
      connector_calls: sandboxMeter.calls(),
      error: diagnosticError,
    },
    malicious: {
      capsule_id: hostile.capsule_id,
      operations_outside_allowlist: outsideAllowlist,
      connector_calls: hostileMeter.calls(),
      error: hostileError,
      final_state: hostileStatus?.state ?? 'candidate',
    },
    revocation: { capsule_id: capsuleV1.capsule_id, reason: revokeReason, severity: revokeSeverity, fanout, affected_agents: fanoutAgents },
    executions,
    memory_search_hits: memorySearchHits,
    capsule_lifecycle: {
      [capsuleV1.capsule_id]: lifecycleOf(shelfV1),
      [capsuleV2.capsule_id]: lifecycleOf(shelfV2),
    },
    provenance: { nodes: graph.nodeCount, edges: graph.edgeCount, storage: selectedStorage ? 'postgresql' : 'ephemeral' },
  };

  const report:ScenarioReport={
    run_id: runId,
    created_at: createdAt,
    labels: { data: 'synthetic', network: 'none', operator: 'same operator', mode },
    tasks,
    capsules,
    transfer,
    purchases,
    queue,
    operations: { gates, kill_switches: [], benchmark: await benchmarkSummary() },
    limitations,
    raw,
  };
  if(scenarioStorage){
    const publications:ScenarioPublication[]=shelves.map(shelf=>({
      capsule:shelf.capsule,attestation:shelf.attestation,policy:shelf.policy,lifecycle:statusOf(shelf),
      outcomes:shelf.memory.outcomes(shelf.capsule.capsule_id,ACCESS).map(outcome=>{
        if(typeof outcome.agent!=='string'||typeof outcome.passed!=='boolean')throw Error('Invalid recorded scenario outcome');
        return {taskId:taskId(outcome.agent),agentId:outcome.agent,passed:outcome.passed,evidence:outcome};
      }),
    }));
    return scenarioStorage.saveCompleted(access,graph,expectedProvenanceRevision!,report,publications);
  }
  if(provenanceStorage){
    const revision=await provenanceStorage.save(access,graph,expectedProvenanceRevision!);
    report.raw.provenance={...report.raw.provenance,revision};
  }
  return report;
}
