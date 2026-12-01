// Paired benchmark: does a verified, signed procedure help a receiving solver
// compared with honest baselines? Every "agent" here is a deterministic scripted
// solver. No model is called and no model behaviour is measured.
import { createHash, generateKeyPairSync } from 'node:crypto';
import { CollectiveMemory, isApplicable, signAttestation, signCapsule } from './memory.mts';
import type { Access, Capsule, Context } from './memory.mts';
import { createInventoryFixture, executeProcedure, inventoryProcedure, inventoryRegistry, verifyInventoryResult } from './runtime.mts';
import type { InventoryRow, Json, Limits, Procedure, Registry } from './runtime.mts';

export const FAMILIES = ['cursor-pagination', 'rate-limited-read', 'schema-drift'] as const;
export type Family = (typeof FAMILIES)[number];
export const ARMS = ['no-memory', 'text-memory', 'verified-capsule', 'no-provenance-ablation'] as const;
export type ArmId = (typeof ARMS)[number];
export type Stream = 'authoring' | 'hidden';

export interface CostModel {
  // One-time calls spent by the author to explore the task and write the procedure.
  authoringCalls: number;
  // One-time calls spent re-running the procedure on a separate task before attesting it.
  verificationCalls: number;
  // One-time cost, in connector-call equivalents, of acquiring the capsule from the collective.
  // Arm D ("C without paid acquisition") is the same run with this set to zero.
  acquisitionCost: number;
  // Number of future tasks over which one-time costs are spread in the amortized regime.
  amortizationReuse: number;
}
export interface BenchmarkOptions {
  seed?: number;
  tasksPerFamily?: number;
  callBudget?: number;
  costModel?: Partial<CostModel>;
}
export interface BenchmarkTask {
  id: string;
  family: Family;
  stream: Stream;
  digest: string;
  category: string;
  description: string;
  context: Context;
  fixture: { items: InventoryRow[]; pageSize: number; contractVersion: 'v1' | 'v2'; burst: number | null };
}
// What a solver is allowed to see: no source rows, no oracle.
export interface SolverTask {
  id: string;
  family: Family;
  description: string;
  category: string;
  context: Context;
}
export interface SolverEnv { registry: Registry; limits: Partial<Limits> }
export interface Applied {
  experienceId: string;
  kind: 'capsule' | 'note';
  // Used only by the harness as ground truth for staleness; solvers never branch on it.
  source: Capsule;
  versionStated: boolean;
  attested: boolean;
}
export interface SolverTrace { applied: Applied | null; abstained: boolean }

export interface TaskArmResult {
  task_digest: string;
  success: boolean;
  calls: number;
  rejected_calls: number;
  failure: string | null;
  applied: boolean;
  abstained: boolean;
  stale: boolean;
  covered: boolean | null;
  experience_id: string | null;
}
export interface Interval { lo: number; hi: number }
export interface SignTest { wins: number; losses: number; discordant: number; p_two_sided: number | null }
export interface FamilyReport {
  tasks: number;
  successes: number;
  task_success_rate: number;
  connector_calls: number;
  cost_per_verified_success_warm: number | null;
  abstentions: number;
  stale_executions: number;
  negative_transfers: number;
}
export interface RegimeCosts { warm: number | null; cold_start: number | null; amortized: number | null }
export interface TransferGain {
  versus: ArmId;
  success_delta: number;
  success_delta_ci95: Interval | null;
  calls_saved_per_task: number;
  calls_saved_ci95: Interval | null;
  cost_per_verified_success_delta: RegimeCosts;
  sign_test: SignTest;
  notes: string[];
}
export interface ArmReport {
  arm: ArmId;
  label: string;
  diagnostic: boolean;
  tasks: number;
  successes: number;
  task_success_rate: number;
  connector_calls: number;
  mean_calls_per_task: number;
  one_time_cost_calls: number;
  cost_per_verified_success: RegimeCosts & { amortization_reuse: number };
  transfer_gain: TransferGain | null;
  negative_transfers: number;
  negative_transfer_rate: number;
  stale_executions: number;
  stale_execution_rate: number;
  applications: number;
  evidence_coverage: number | null;
  abstentions: number;
  break_even_reuse_count: number | null;
  // Arm D view: the same arm with the acquisition cost removed. Null for arms without one-time acquisition.
  without_acquisition: { one_time_cost_calls: number; cost_per_verified_success: Omit<RegimeCosts, 'warm'>; break_even_reuse_count: number | null } | null;
  by_family: Record<Family, FamilyReport>;
}
export interface BenchmarkReport {
  schema: 'agsemo.benchmark.v1';
  kind: 'scripted-solvers';
  modelClaims: false;
  config: { seed: number; tasksPerFamily: number; callBudget: number; costModel: CostModel; costModelSources: Record<'authoringCalls' | 'verificationCalls', 'measured' | 'input'> };
  oracle_digest: string;
  datasets: { authoring_digest: string; hidden_digest: string; shared_item_ids: number };
  library: { capsules: Array<{ family: Family; capsule_digest: string; contract_version: string }>; notes: string[] };
  tasks: Array<{ id: string; family: Family; digest: string; contract_version: string; item_count: number; page_size: number; rate_limit_burst: number | null }>;
  pairs: Array<{ task_id: string; family: Family; digest: string; arms: Record<ArmId, TaskArmResult> }>;
  arms: Record<ArmId, ArmReport>;
  sample: { paired_tasks: number; tasks_per_family: number; minimum_sanity_gate: number; adequate_for_sanity_gate: boolean; notes: string[] };
  business_gate_example: { source: string; pre_registered: false; verified_capsule_vs_no_memory: { cold_start: GateResult; amortized: GateResult } };
  money: { real_currency: null; test_units: null; estimated: null; note: string };
  not_measured: string[];
  limitations: string[];
}
interface GateResult { cost_reduction: number | null; success_delta_pp: number; passes: boolean | null }

const ACCESS: Access = { tenant: 'benchmark', collective: 'inventory-bench' };
const DOMAIN = 'inventory';
const RUNNER = 'bounded-dsl-v1';
const AUTHORING_BUDGET = 200;
const CATEGORY_POOL = ['fire', 'water', 'earth', 'air', 'metal', 'wood', 'salt', 'glass'];
// Far-future expiry keeps capsule digests identical between runs.
const FIXED_EXPIRY = '2999-01-01T00:00:00.000Z';
const PROCEDURE_LIMITS: Partial<Limits> = { maxToolCalls: 1000, maxSteps: 5000 };
const ORACLE_DIGEST = createHash('sha256').update(verifyInventoryResult.toString()).digest('hex');

const ARM_LABELS: Record<ArmId, { label: string; diagnostic: boolean }> = {
  'no-memory': { label: 'A no-memory (scripted explorer, discovers pagination by probing)', diagnostic: false },
  'text-memory': { label: 'B text-memory (keyword retrieval, no version filter, no attestation)', diagnostic: false },
  'verified-capsule': { label: 'C verified-capsule (signed capsule, applicability check, abstains when incompatible)', diagnostic: false },
  'no-provenance-ablation': { label: 'E no-provenance ablation (C without environment/version check; sandbox diagnostic only)', diagnostic: true }
};

const CONTRACTS: Record<Family, { contract_version: string; contract_digest: string; capability_fingerprint: string; conditions: string[] }> = {
  'cursor-pagination': { contract_version: 'v1', contract_digest: 'inventory-cursor-snapshot-v1', capability_fingerprint: 'inventory-read-filter-v1', conditions: ['cursor-pagination'] },
  'rate-limited-read': { contract_version: 'v1', contract_digest: 'inventory-cursor-rate-limited-v1', capability_fingerprint: 'inventory-read-filter-wait-v1', conditions: ['cursor-pagination', 'rate-limited'] },
  // The drifted contract changes field names and the pagination parameter. The agent only knows
  // it is doing a paginated read, so the task conditions match the v1 capsule on purpose.
  'schema-drift': { contract_version: 'v2', contract_digest: 'inventory-page-token-snapshot-v2', capability_fingerprint: 'inventory-read-filter-v2', conditions: ['cursor-pagination'] }
};

export const LIMITATIONS: readonly string[] = [
  'Scripted deterministic solvers, not language models: kind=scripted-solvers, modelClaims=false. No model behaviour, prompting or reasoning is measured.',
  'Synthetic data: every fixture is generated from a seed; real APIs, traffic and failure modes are not measured.',
  'Single operator: author, receiver, oracle and signing keys all belong to this harness; there is no independent reproduction.',
  'Not a generalization result: three hand-built read-only task families; capsule procedures are written by hand, not distilled from traces.',
  'The hidden set is separated from the authoring set by seed stream and identifier space only; the same author wrote both generators.',
  'Text-memory (arm B) applies the retrieved note once without an error-recovery policy; an agent that recovers from failure would lose less.',
  'Costs are connector calls only. Money is not measured; the acquisition cost is a model input, not an observed purchase.',
  'Attestations are signed in-process by the harness oracle, not by the isolated checker process.',
  'Arm E is a sandbox diagnostic ablation and is not a deployable configuration.'
];
const NOT_MEASURED = ['time_to_first_valid_transfer: no wall clock or independent receiver in a scripted run', 'real currency and test units: only connector calls are counted'];

// ---------- small utilities ----------
const isRecord = (value: unknown): value is Record<string, Json> => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const mean = (values: number[]): number => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const round = (value: number): number => Math.round(value * 1e6) / 1e6;

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const seedFrom = (label: string): number => parseInt(sha256(label).slice(0, 8), 16);

function requireInteger(value: unknown, name: string, min: number, max: number): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw Error(`Invalid ${name}`);
}

// ---------- tasks ----------
function digestFixture(task: Pick<BenchmarkTask, 'id' | 'family' | 'category' | 'fixture'>): string {
  return sha256(stableStringify({ id: task.id, family: task.family, category: task.category, fixture: task.fixture }));
}

export function generateTasks({ seed, stream, tasksPerFamily }: { seed: number; stream: Stream; tasksPerFamily: number }): BenchmarkTask[] {
  requireInteger(seed, 'seed', 0, Number.MAX_SAFE_INTEGER);
  requireInteger(tasksPerFamily, 'tasksPerFamily', 1, 200);
  if (stream !== 'authoring' && stream !== 'hidden') throw Error('Invalid stream');
  const tasks: BenchmarkTask[] = [];
  for (const family of FAMILIES) {
    for (let index = 0; index < tasksPerFamily; index++) {
      // Each task has its own stream so adding tasks never changes earlier ones.
      const random = mulberry32(seedFrom(`${seed}|${stream}|${family}|${index}`));
      const below = (n: number): number => Math.floor(random() * n);
      const itemCount = 10 + below(39);
      const pageSize = 4 + below(9);
      const pool = [...CATEGORY_POOL];
      for (let i = pool.length - 1; i > 0; i--) {
        const j = below(i + 1);
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      const categories = pool.slice(0, 3 + below(2));
      const category = categories[below(categories.length)];
      const prefix = `${stream === 'hidden' ? 'h' : 'a'}${below(0xfffff).toString(16).padStart(5, '0')}`;
      const items: InventoryRow[] = Array.from({ length: itemCount }, (_, j) => ({ id: `${prefix}-${j.toString(36)}`, category: categories[below(categories.length)], value: below(1000) }));
      // Guarantee a non-trivial answer set.
      items[0].category = category;
      items[1].category = category;
      const contract = CONTRACTS[family];
      const burst = family === 'rate-limited-read' ? 1 + below(3) : null;
      const description = `Export all rows of category ${category} from the inventory service by paging through inventory.list${family === 'rate-limited-read' ? '; the service is rate limited' : ''}.`;
      const partial = {
        id: `${stream}-${family}-${index}`,
        family,
        category,
        fixture: { items, pageSize, contractVersion: contract.contract_version as 'v1' | 'v2', burst }
      };
      tasks.push({
        ...partial,
        stream,
        digest: digestFixture(partial),
        description,
        context: { domain: DOMAIN, contract_version: contract.contract_version, contract_digest: contract.contract_digest, runner_fingerprint: RUNNER, capability_fingerprint: contract.capability_fingerprint, read_write_class: 'read-only', conditions: [...contract.conditions] }
      });
    }
  }
  return tasks;
}

export function verifyTaskResult(task: BenchmarkTask, records: unknown): boolean {
  return verifyInventoryResult({ result: { category: task.category, records }, sourceItems: task.fixture.items, category: task.category }).passed;
}

// ---------- connector ----------
export interface Connector {
  registry: Registry;
  fixtureDigest: string;
  stats: () => { calls: number; rejected: number; waits: number };
}

// All three families expose the same tool names so every arm gets identical tools.
// v1: inventory.list({cursor}) -> {data, next_cursor}; rate limited variant rejects a call
// with `rate_limited: retry_after=1` after `burst` list calls without inventory.wait.
// v2: inventory.list({page_token}) -> {items:[{sku,kind,qty}], page_info:{next_token}}.
export function createConnector(task: BenchmarkTask, callBudget: number): Connector {
  const { items, pageSize, contractVersion, burst } = task.fixture;
  const api = createInventoryFixture({ items, pageSize, version: contractVersion });
  const base = inventoryRegistry(api);
  let calls = 0;
  let rejected = 0;
  let waits = 0;
  let sinceWait = 0;
  const operations: Registry = {};
  if (contractVersion === 'v1') {
    operations['inventory.list'] = async params => {
      if (burst !== null) {
        if (sinceWait >= burst) {
          rejected++;
          throw Error('rate_limited: retry_after=1');
        }
        sinceWait++;
      }
      return base['inventory.list'](params);
    };
    operations['inventory.filter'] = base['inventory.filter'];
  } else {
    operations['inventory.list'] = async params => {
      if (!isRecord(params)) throw Error('Invalid params');
      const token = params.page_token ?? null;
      if (token !== null && typeof token !== 'string') throw Error('Invalid page_token');
      const page = await api.list({ cursor: token });
      return { items: page.data.map(row => ({ sku: row.id, kind: row.category, qty: row.value ?? 0 })), page_info: { next_token: page.next_cursor }, version: 'v2' };
    };
    operations['inventory.filter'] = params => {
      if (!isRecord(params) || !Array.isArray(params.rows) || typeof params.kind !== 'string') throw Error('Invalid filter');
      return params.rows.filter(row => isRecord(row) && row.kind === params.kind);
    };
  }
  operations['inventory.wait'] = async () => {
    waits++;
    sinceWait = 0;
    return { waited: true, retry_after: 0 };
  };
  const registry: Registry = Object.fromEntries(
    Object.entries(operations).map(([name, operation]) => [
      name,
      async (params: Json): Promise<Json> => {
        if (calls >= callBudget) throw Error('Tool budget exceeded');
        calls++;
        return operation(params);
      }
    ])
  );
  return { registry, fixtureDigest: digestFixture(task), stats: () => ({ calls, rejected, waits }) };
}

// ---------- procedures ----------
const cursorProcedure = (): Procedure => inventoryProcedure(60);
function rateLimitedProcedure(): Procedure {
  return {
    steps: [
      { op: 'set', name: 'cursor', value: { literal: null } },
      { op: 'set', name: 'rows', value: { literal: [] } },
      {
        op: 'repeat_until',
        max_iterations: 60,
        steps: [
          { op: 'call', operation_id: 'inventory.list', params: { object: { cursor: { ref: ['state', 'cursor'] } } }, save_as: 'page' },
          { op: 'append', name: 'rows', value: { ref: ['results', 'page', 'data'] } },
          { op: 'set', name: 'cursor', value: { ref: ['results', 'page', 'next_cursor'] } },
          // Waiting after every page is safe for any burst size, at the price of one call per page.
          { op: 'call', operation_id: 'inventory.wait', params: { literal: {} }, save_as: 'pause' }
        ],
        until: { eq: [{ ref: ['state', 'cursor'] }, { literal: null }] }
      },
      { op: 'call', operation_id: 'inventory.filter', params: { object: { rows: { ref: ['state', 'rows'] }, category: { ref: ['input', 'category'] } } }, save_as: 'selected' },
      { op: 'return', value: { ref: ['results', 'selected'] } }
    ]
  };
}
async function runProcedure(procedure: Procedure, category: string, env: SolverEnv): Promise<Json> {
  const output = await executeProcedure({ capsule: procedure, input: { category }, registry: env.registry, limits: env.limits });
  return output.result;
}

// ---------- scripted explorer (arm A, and the fallback of arm C) ----------
const TOKEN_PARAM_CANDIDATES = ['cursor', 'page_token', 'after'];

function readPage(response: Json): { rows: Json[]; next: string | null } {
  if (!isRecord(response)) throw Error('Unknown response shape');
  const rows = Array.isArray(response.data) ? response.data : Array.isArray(response.items) ? response.items : null;
  if (!rows) throw Error('Unknown response shape');
  let next: Json | undefined;
  if (Object.hasOwn(response, 'next_cursor')) next = response.next_cursor;
  else if (isRecord(response.page_info)) next = response.page_info.next_token;
  if (next !== null && typeof next !== 'string') throw Error('Unknown response shape');
  return { rows, next };
}
const firstId = (rows: Json[]): Json => {
  const row = rows[0];
  return isRecord(row) ? (row.id ?? row.sku ?? null) : null;
};

// Discovery overhead is deliberate and deterministic: one stability probe, one page-size probe
// and one wasted call per wrong pagination parameter name. Rate limits are learned from the
// first rejection and then respected proactively.
async function explore(task: SolverTask, registry: Registry): Promise<Json> {
  let sinceWait = 0;
  let burst: number | null = null;
  async function listPage(params: Json): Promise<Json> {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (burst !== null && sinceWait >= burst) {
        await registry['inventory.wait']({});
        sinceWait = 0;
      }
      try {
        const response = await registry['inventory.list'](params);
        sinceWait++;
        return response;
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith('rate_limited')) throw error;
        burst = Math.max(1, sinceWait);
        await registry['inventory.wait']({});
        sinceWait = 0;
      }
    }
    throw Error('Rate limit retries exhausted');
  }
  const first = await listPage({});
  const firstPage = readPage(first);
  const rawRows: Json[] = [...firstPage.rows];
  let token = firstPage.next;
  if (token !== null) {
    const again = await listPage({});
    if (stableStringify(again) !== stableStringify(first)) throw Error('Unstable first page');
    await listPage({ limit: 1000 });
    let tokenParam: string | null = null;
    for (const candidate of TOKEN_PARAM_CANDIDATES) {
      const page = readPage(await listPage({ [candidate]: token }));
      if (firstId(page.rows) !== firstId(firstPage.rows)) {
        tokenParam = candidate;
        rawRows.push(...page.rows);
        token = page.next;
        break;
      }
    }
    if (tokenParam === null) throw Error('Pagination parameter not found');
    for (let guard = 0; token !== null; guard++) {
      if (guard > 500) throw Error('Pagination did not terminate');
      const page = readPage(await listPage({ [tokenParam]: token }));
      rawRows.push(...page.rows);
      token = page.next;
    }
  }
  const categoryKey = rawRows.some(row => isRecord(row) && 'kind' in row) ? 'kind' : 'category';
  const selected = await registry['inventory.filter']({ rows: rawRows, [categoryKey]: task.category });
  if (!Array.isArray(selected)) throw Error('Unknown filter response');
  return selected.map(row => {
    if (!isRecord(row)) throw Error('Unknown row shape');
    return { id: row.id ?? row.sku ?? null, category: row.category ?? row.kind ?? null, value: row.value ?? row.qty ?? null };
  });
}

// ---------- library: author, verify, sign, publish ----------
interface Note { id: string; text: string; source: Capsule; procedure: Procedure }
interface Library {
  memory: CollectiveMemory;
  access: Access;
  capsules: Array<{ family: Family; capsule: Capsule }>;
  notes: Note[];
  authoringCalls: number;
  verificationCalls: number;
}

const NOTE_TEXT: Record<'cursor-pagination' | 'rate-limited-read', string> = {
  'cursor-pagination': 'Export all rows of a category from the inventory service. Page through inventory.list, passing next_cursor back as cursor until it is null, then filter the rows by category.',
  'rate-limited-read': 'Export all rows of a category from the inventory service when the service is rate limited. Page through inventory.list, passing next_cursor back as cursor until it is null, call inventory.wait after every page, then filter the rows by category.'
};

async function buildLibrary(seed: number): Promise<Library> {
  const author = generateKeyPairSync('ed25519');
  const checker = generateKeyPairSync('ed25519');
  const authoringTasks = generateTasks({ seed, stream: 'authoring', tasksPerFamily: 2 });
  const capsules: Library['capsules'] = [];
  const memory = new CollectiveMemory({ keys: new Map([['bench-author', author.publicKey]]), checkerKeys: new Map([['bench-oracle', checker.publicKey]]), mode: 'synthetic' });
  let authoringCalls = 0;
  let verificationCalls = 0;
  for (const family of ['cursor-pagination', 'rate-limited-read'] as const) {
    const [authoringTask, verificationTask] = authoringTasks.filter(task => task.family === family);
    const procedure = family === 'cursor-pagination' ? cursorProcedure() : rateLimitedProcedure();
    // The author explores the task without memory; that exploration is part of the capsule's cost.
    const exploring = createConnector(authoringTask, AUTHORING_BUDGET);
    const explored = await explore(authoringTask, exploring.registry);
    if (!verifyTaskResult(authoringTask, explored)) throw Error('Author exploration failed the oracle');
    authoringCalls += exploring.stats().calls;
    // The oracle then re-runs the written procedure on a separate task before attesting it.
    const verifying = createConnector(verificationTask, AUTHORING_BUDGET);
    const verified = await runProcedure(procedure, verificationTask.category, { registry: verifying.registry, limits: PROCEDURE_LIMITS });
    if (!verifyTaskResult(verificationTask, verified)) throw Error('Procedure failed the verification run');
    verificationCalls += verifying.stats().calls;
    const contract = CONTRACTS[family];
    const capsule = signCapsule({
      capsule_id: `bench-${seed}-${family}`,
      version: 1,
      kind: 'procedure',
      scope: { ...ACCESS },
      environment: { domain: DOMAIN, contract_digest: contract.contract_digest, contract_version: contract.contract_version, runner_fingerprint: RUNNER, capability_fingerprint: contract.capability_fingerprint },
      applicability: { domain: DOMAIN, read_write_class: 'read-only', required_conditions: [...contract.conditions], forbidden_conditions: family === 'cursor-pagination' ? ['rate-limited'] : [] },
      validity: { expires_at: FIXED_EXPIRY },
      provenance_roots: ['benchmark-authoring-run'],
      procedure
    }, author.privateKey, 'bench-author');
    const attestation = signAttestation(capsule, { casesPassed: 1, casesTotal: 1, mode: 'synthetic', checkerId: 'bench-oracle' }, checker.privateKey);
    memory.publish(capsule, attestation);
    capsules.push({ family, capsule });
  }
  const notes = capsules.map(({ family, capsule }) => ({ id: `note-${family}`, text: NOTE_TEXT[family as 'cursor-pagination' | 'rate-limited-read'], source: capsule, procedure: capsule.procedure }));
  return { memory, access: ACCESS, capsules, notes, authoringCalls, verificationCalls };
}

// ---------- solvers ----------
const words = (text: string): Set<string> => new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);
// Plain keyword overlap with the query; ties go to the shorter note. No environment, version or
// provenance fields are consulted.
export function retrieveNote<T extends { id: string; text: string }>(notes: readonly T[], query: string): T | null {
  const queryWords = words(query);
  let best: { note: T; shared: number; size: number } | null = null;
  for (const note of notes) {
    const noteWords = words(note.text);
    let shared = 0;
    for (const word of queryWords) if (noteWords.has(word)) shared++;
    if (shared === 0) continue;
    const better = best === null || shared > best.shared || (shared === best.shared && (noteWords.size < best.size || (noteWords.size === best.size && note.id < best.note.id)));
    if (better) best = { note, shared, size: noteWords.size };
  }
  return best === null ? null : best.note;
}

type Solver = (task: SolverTask, env: SolverEnv, trace: SolverTrace) => Promise<Json>;

function createSolvers(library: Library): Record<ArmId, Solver> {
  const capsuleApplied = (capsule: Capsule): Applied => ({ experienceId: capsule.integrity.digest, kind: 'capsule', source: capsule, versionStated: true, attested: true });
  return {
    'no-memory': (task, env) => explore(task, env.registry),
    'text-memory': async (task, env, trace) => {
      const note = retrieveNote(library.notes, task.description);
      if (!note) return explore(task, env.registry);
      trace.applied = { experienceId: note.id, kind: 'note', source: note.source, versionStated: false, attested: false };
      return runProcedure(note.procedure, task.category, env);
    },
    'verified-capsule': async (task, env, trace) => {
      // memory.search checks signature, attestation-backed publication, scope and applicability.
      const capsule = library.memory.search(task.context, library.access).find(candidate => isApplicable(candidate, task.context));
      if (!capsule) {
        trace.abstained = true;
        return explore(task, env.registry);
      }
      trace.applied = capsuleApplied(capsule);
      return runProcedure(capsule.procedure, task.category, env);
    },
    'no-provenance-ablation': async (task, env, trace) => {
      // Ablation: look capsules up with the capsule's own declared environment instead of the observed one.
      for (const { capsule } of library.capsules) {
        const claimed: Context = { ...(capsule.environment as unknown as Context), read_write_class: 'read-only', conditions: task.context.conditions };
        const hit = library.memory.search(claimed, library.access)[0];
        if (hit) {
          trace.applied = capsuleApplied(hit);
          return runProcedure(hit.procedure, task.category, env);
        }
      }
      return explore(task, env.registry);
    }
  };
}

function classifyFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/budget/i.test(message)) return 'budget';
  if (message.startsWith('rate_limited')) return 'rate_limited';
  return 'error';
}

async function runArmOnTask(solver: Solver, task: BenchmarkTask, callBudget: number): Promise<TaskArmResult> {
  const connector = createConnector(task, callBudget);
  const solverTask: SolverTask = { id: task.id, family: task.family, description: task.description, category: task.category, context: structuredClone(task.context) };
  const trace: SolverTrace = { applied: null, abstained: false };
  let failure: string | null = null;
  let success = false;
  try {
    const records = await solver(solverTask, { registry: connector.registry, limits: { ...PROCEDURE_LIMITS } }, trace);
    success = verifyTaskResult(task, records);
    if (!success) failure = 'wrong-result';
  } catch (error) {
    failure = classifyFailure(error);
  }
  const stats = connector.stats();
  const applied = trace.applied;
  return {
    task_digest: connector.fixtureDigest,
    success,
    calls: stats.calls,
    rejected_calls: stats.rejected,
    failure,
    applied: applied !== null,
    abstained: trace.abstained,
    stale: applied !== null && !isApplicable(applied.source, task.context),
    covered: applied === null ? null : applied.versionStated && applied.attested,
    experience_id: applied?.experienceId ?? null
  };
}

// ---------- statistics and cost math ----------
// all_costs / verified_successes; undefined (null) when there are no successes, never 0.
export function costPerVerifiedSuccess(allCosts: number, successes: number): number | null {
  if (!Number.isFinite(allCosts) || allCosts < 0) throw Error('Invalid cost');
  if (!Number.isInteger(successes) || successes < 0) throw Error('Invalid successes');
  return successes === 0 ? null : allCosts / successes;
}

// Smallest number of reuses M such that
//   (oneTime + M * memCost) / (M * memSuccess) <= baseCost / baseSuccess
// i.e. the one-time cost has paid back in cost per verified success. Null when it never does.
export function breakEvenReuseCount({ oneTimeCost, baseline, memory }: { oneTimeCost: number; baseline: { costPerTask: number; successRate: number }; memory: { costPerTask: number; successRate: number } }): number | null {
  for (const value of [oneTimeCost, baseline.costPerTask, baseline.successRate, memory.costPerTask, memory.successRate]) {
    if (!Number.isFinite(value) || value < 0) throw Error('Invalid break-even input');
  }
  if (baseline.successRate === 0 || memory.successRate === 0) return null;
  const saving = baseline.costPerTask / baseline.successRate - memory.costPerTask / memory.successRate;
  if (saving <= 0) return null;
  if (oneTimeCost === 0) return 0;
  return Math.ceil(oneTimeCost / (memory.successRate * saving) - 1e-9);
}

export function negativeTransfers(baseline: ReadonlyArray<{ success: boolean }>, memory: ReadonlyArray<{ success: boolean }>): number {
  if (baseline.length !== memory.length) throw Error('Paired results required');
  return baseline.filter((result, index) => result.success && !memory[index].success).length;
}

export function exactSignTest(wins: number, losses: number): SignTest {
  if (!Number.isInteger(wins) || !Number.isInteger(losses) || wins < 0 || losses < 0) throw Error('Invalid sign test input');
  const n = wins + losses;
  if (n === 0) return { wins, losses, discordant: 0, p_two_sided: null };
  let term = 0.5 ** n;
  let tail = 0;
  for (let i = 0; i <= Math.min(wins, losses); i++) {
    tail += term;
    term = (term * (n - i)) / (i + 1);
  }
  return { wins, losses, discordant: n, p_two_sided: round(Math.min(1, 2 * tail)) };
}

export function pairedBootstrapInterval(differences: number[], seed: number, resamples = 2000): Interval | null {
  if (!differences.length) return null;
  const random = mulberry32(seedFrom(`bootstrap|${seed}`));
  const means: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let total = 0;
    for (let i = 0; i < differences.length; i++) total += differences[Math.floor(random() * differences.length)];
    means.push(total / differences.length);
  }
  means.sort((a, b) => a - b);
  return { lo: round(means[Math.floor(0.025 * (resamples - 1))]), hi: round(means[Math.ceil(0.975 * (resamples - 1))]) };
}

const nullableDiff = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : round(a - b));

function regimeCosts(warmCalls: number, oneTime: number, successes: number, tasks: number, reuse: number): RegimeCosts {
  const per = (total: number): number | null => {
    const value = costPerVerifiedSuccess(total, successes);
    return value === null ? null : round(value);
  };
  return { warm: per(warmCalls), cold_start: per(warmCalls + oneTime), amortized: per(warmCalls + (oneTime * tasks) / reuse) };
}

// ---------- aggregation ----------
function summarizeArm({ arm, results, baseline, tasks, oneTime, oneTimeWithoutAcquisition, costModel, seed }: {
  arm: ArmId;
  results: TaskArmResult[];
  baseline: TaskArmResult[];
  tasks: BenchmarkTask[];
  oneTime: number;
  oneTimeWithoutAcquisition: number | null;
  costModel: CostModel;
  seed: number;
}): ArmReport {
  const n = results.length;
  const successes = results.filter(r => r.success).length;
  const calls = results.reduce((sum, r) => sum + r.calls, 0);
  const baselineSuccesses = baseline.filter(r => r.success).length;
  const baselineCalls = baseline.reduce((sum, r) => sum + r.calls, 0);
  const costs = regimeCosts(calls, oneTime, successes, n, costModel.amortizationReuse);
  const baseCosts = regimeCosts(baselineCalls, 0, baselineSuccesses, n, costModel.amortizationReuse);
  const applications = results.filter(r => r.applied).length;
  const covered = results.filter(r => r.covered === true).length;
  const negative = arm === 'no-memory' ? 0 : negativeTransfers(baseline, results);
  const stale = results.filter(r => r.stale).length;
  const breakEven = (extraOneTime: number): number | null => breakEvenReuseCount({
    oneTimeCost: extraOneTime,
    baseline: { costPerTask: baselineCalls / n, successRate: baselineSuccesses / n },
    memory: { costPerTask: calls / n, successRate: successes / n }
  });
  let transfer: TransferGain | null = null;
  if (arm !== 'no-memory') {
    const successDiffs = results.map((r, i) => Number(r.success) - Number(baseline[i].success));
    const callDiffs = results.map((r, i) => baseline[i].calls - r.calls);
    const sign = exactSignTest(successDiffs.filter(d => d > 0).length, successDiffs.filter(d => d < 0).length);
    const notes: string[] = [];
    if (n < 30) notes.push('Fewer than 30 paired tasks: too small for the first sanity gate.');
    else notes.push('30 paired tasks is a sanity check, not a power analysis and not evidence of generalization.');
    if (sign.discordant < 6) notes.push('Fewer than 6 discordant pairs: an exact two-sided sign test cannot reach p<0.05 on success.');
    transfer = {
      versus: 'no-memory',
      success_delta: round(mean(successDiffs)),
      success_delta_ci95: pairedBootstrapInterval(successDiffs, seed),
      calls_saved_per_task: round(mean(callDiffs)),
      calls_saved_ci95: pairedBootstrapInterval(callDiffs, seed + 1),
      cost_per_verified_success_delta: { warm: nullableDiff(baseCosts.warm, costs.warm), cold_start: nullableDiff(baseCosts.warm, costs.cold_start), amortized: nullableDiff(baseCosts.warm, costs.amortized) },
      sign_test: sign,
      notes
    };
  }
  const byFamily = Object.fromEntries(FAMILIES.map(family => {
    const indexes = tasks.map((task, i) => (task.family === family ? i : -1)).filter(i => i >= 0);
    const familyResults = indexes.map(i => results[i]);
    const familySuccesses = familyResults.filter(r => r.success).length;
    const familyCalls = familyResults.reduce((sum, r) => sum + r.calls, 0);
    const familyCost = costPerVerifiedSuccess(familyCalls, familySuccesses);
    const report: FamilyReport = {
      tasks: familyResults.length,
      successes: familySuccesses,
      task_success_rate: round(familySuccesses / familyResults.length),
      connector_calls: familyCalls,
      cost_per_verified_success_warm: familyCost === null ? null : round(familyCost),
      abstentions: familyResults.filter(r => r.abstained).length,
      stale_executions: familyResults.filter(r => r.stale).length,
      negative_transfers: arm === 'no-memory' ? 0 : negativeTransfers(indexes.map(i => baseline[i]), familyResults)
    };
    return [family, report];
  })) as Record<Family, FamilyReport>;
  return {
    arm,
    label: ARM_LABELS[arm].label,
    diagnostic: ARM_LABELS[arm].diagnostic,
    tasks: n,
    successes,
    task_success_rate: round(successes / n),
    connector_calls: calls,
    mean_calls_per_task: round(calls / n),
    one_time_cost_calls: oneTime,
    cost_per_verified_success: { ...costs, amortization_reuse: costModel.amortizationReuse },
    transfer_gain: transfer,
    negative_transfers: negative,
    negative_transfer_rate: round(negative / n),
    stale_executions: stale,
    stale_execution_rate: round(stale / n),
    applications,
    evidence_coverage: applications === 0 ? null : round(covered / applications),
    abstentions: results.filter(r => r.abstained).length,
    break_even_reuse_count: arm === 'no-memory' ? null : breakEven(oneTime),
    without_acquisition: oneTimeWithoutAcquisition === null ? null : (() => {
      const alt = regimeCosts(calls, oneTimeWithoutAcquisition, successes, n, costModel.amortizationReuse);
      return { one_time_cost_calls: oneTimeWithoutAcquisition, cost_per_verified_success: { cold_start: alt.cold_start, amortized: alt.amortized }, break_even_reuse_count: breakEven(oneTimeWithoutAcquisition) };
    })(),
    by_family: byFamily
  };
}

function gate(capsule: ArmReport, baseline: ArmReport, regime: 'cold_start' | 'amortized'): GateResult {
  const memoryCost = capsule.cost_per_verified_success[regime];
  const baseCost = baseline.cost_per_verified_success.warm;
  const reduction = memoryCost === null || baseCost === null || baseCost === 0 ? null : round((baseCost - memoryCost) / baseCost);
  const deltaPp = round((capsule.task_success_rate - baseline.task_success_rate) * 100);
  return { cost_reduction: reduction, success_delta_pp: deltaPp, passes: reduction === null ? null : reduction >= 0.2 && deltaPp >= -2 };
}

function resolveCostModel(input: Partial<CostModel> | undefined, library: Library): { model: CostModel; sources: BenchmarkReport['config']['costModelSources'] } {
  const given = input ?? {};
  const checkCount = (value: number | undefined, name: string, min: number): void => {
    if (value !== undefined && (!Number.isFinite(value) || value < min)) throw Error(`Invalid costModel.${name}`);
  };
  checkCount(given.authoringCalls, 'authoringCalls', 0);
  checkCount(given.verificationCalls, 'verificationCalls', 0);
  checkCount(given.acquisitionCost, 'acquisitionCost', 0);
  checkCount(given.amortizationReuse, 'amortizationReuse', 1);
  return {
    model: {
      authoringCalls: given.authoringCalls ?? library.authoringCalls,
      verificationCalls: given.verificationCalls ?? library.verificationCalls,
      acquisitionCost: given.acquisitionCost ?? 0,
      amortizationReuse: given.amortizationReuse ?? 100
    },
    sources: { authoringCalls: given.authoringCalls === undefined ? 'measured' : 'input', verificationCalls: given.verificationCalls === undefined ? 'measured' : 'input' }
  };
}

export async function runBenchmark(options: BenchmarkOptions = {}): Promise<BenchmarkReport> {
  const seed = options.seed ?? 1;
  const tasksPerFamily = options.tasksPerFamily ?? 10;
  const callBudget = options.callBudget ?? 30;
  requireInteger(seed, 'seed', 0, Number.MAX_SAFE_INTEGER);
  requireInteger(tasksPerFamily, 'tasksPerFamily', 1, 200);
  requireInteger(callBudget, 'callBudget', 1, 10000);
  const library = await buildLibrary(seed);
  const { model: costModel, sources } = resolveCostModel(options.costModel, library);
  const tasks = generateTasks({ seed, stream: 'hidden', tasksPerFamily });
  const authoringSet = generateTasks({ seed, stream: 'authoring', tasksPerFamily });
  const authoringIds = new Set(authoringSet.flatMap(task => task.fixture.items.map(item => item.id)));
  const sharedIds = tasks.reduce((count, task) => count + task.fixture.items.filter(item => authoringIds.has(item.id)).length, 0);
  const solvers = createSolvers(library);
  const results = Object.fromEntries(ARMS.map(arm => [arm, [] as TaskArmResult[]])) as Record<ArmId, TaskArmResult[]>;
  for (const task of tasks) {
    for (const arm of ARMS) results[arm].push(await runArmOnTask(solvers[arm], task, callBudget));
  }
  const oneTime: Record<ArmId, number> = {
    'no-memory': 0,
    // Plain notes are shared without a verification run or a paid acquisition step.
    'text-memory': costModel.authoringCalls,
    'verified-capsule': costModel.authoringCalls + costModel.verificationCalls + costModel.acquisitionCost,
    'no-provenance-ablation': costModel.authoringCalls + costModel.verificationCalls + costModel.acquisitionCost
  };
  const withoutAcquisition = (arm: ArmId): number | null => (arm === 'verified-capsule' || arm === 'no-provenance-ablation' ? costModel.authoringCalls + costModel.verificationCalls : null);
  const arms = Object.fromEntries(ARMS.map(arm => [arm, summarizeArm({ arm, results: results[arm], baseline: results['no-memory'], tasks, oneTime: oneTime[arm], oneTimeWithoutAcquisition: withoutAcquisition(arm), costModel, seed })])) as Record<ArmId, ArmReport>;
  const sampleNotes = tasks.length < 30
    ? ['Fewer than 30 paired held-out tasks: too small for the first sanity gate.']
    : ['30 paired held-out tasks is a sanity check, not a power analysis and not a generalization result.'];
  sampleNotes.push(`Each family has ${tasksPerFamily} tasks; per-family differences are descriptive only.`);
  return {
    schema: 'agsemo.benchmark.v1',
    kind: 'scripted-solvers',
    modelClaims: false,
    config: { seed, tasksPerFamily, callBudget, costModel, costModelSources: sources },
    oracle_digest: ORACLE_DIGEST,
    datasets: { authoring_digest: sha256(authoringSet.map(task => task.digest).join(',')), hidden_digest: sha256(tasks.map(task => task.digest).join(',')), shared_item_ids: sharedIds },
    library: {
      capsules: library.capsules.map(({ family, capsule }) => ({ family, capsule_digest: capsule.integrity.digest, contract_version: capsule.environment.contract_version })),
      notes: library.notes.map(note => note.id)
    },
    tasks: tasks.map(task => ({ id: task.id, family: task.family, digest: task.digest, contract_version: task.fixture.contractVersion, item_count: task.fixture.items.length, page_size: task.fixture.pageSize, rate_limit_burst: task.fixture.burst })),
    pairs: tasks.map((task, i) => ({ task_id: task.id, family: task.family, digest: task.digest, arms: Object.fromEntries(ARMS.map(arm => [arm, results[arm][i]])) as Record<ArmId, TaskArmResult> })),
    arms,
    sample: { paired_tasks: tasks.length, tasks_per_family: tasksPerFamily, minimum_sanity_gate: 30, adequate_for_sanity_gate: tasks.length >= 30, notes: sampleNotes },
    business_gate_example: {
      source: 'Example threshold from spec section 16.4: at least 20% lower full cost per verified success with at most 2 percentage points lower success. Not pre-registered and not a universal norm.',
      pre_registered: false,
      verified_capsule_vs_no_memory: { cold_start: gate(arms['verified-capsule'], arms['no-memory'], 'cold_start'), amortized: gate(arms['verified-capsule'], arms['no-memory'], 'amortized') }
    },
    money: { real_currency: null, test_units: null, estimated: null, note: 'Costs are counted in connector calls; no money was spent or measured.' },
    not_measured: [...NOT_MEASURED],
    limitations: [...LIMITATIONS]
  };
}
