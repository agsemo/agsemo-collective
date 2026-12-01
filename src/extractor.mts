import { jsonDigest } from './runtime.mts';
import type { Json, Procedure, Step } from './runtime.mts';
import type { Capsule } from './memory.mts';
import { cloneJson, normalizeProcedure, procedureDigest, verifyTrace } from './trace.mts';
import type { RunTrace } from './trace.mts';

export const CAPSULE_SCHEMA_VERSION = 'capsule/0.1';

export type OperationClass = 'read' | 'write';

// Classification comes from the connector registry's metadata, never from the trace or the capsule text.
export const DEFAULT_OPERATION_CLASSES: Readonly<Record<string, OperationClass>> = Object.freeze({
  'inventory.list': 'read',
  'inventory.filter': 'read'
});

export interface Producer {
  agent_ref: string;
  operator_ref: string;
}

export interface TaskOutcome {
  // Result of the independent check the caller ran for this task, not the agent's own opinion.
  passed: boolean;
  goal: string;
  result_count?: number;
  // Free text from the producing agent. Stored only as untrusted commentary.
  commentary?: string;
}

export interface ExistingCapsule {
  capsule_id: string;
  version: number;
  scope: { tenant: string; collective: string; [key: string]: unknown };
  environment: Capsule['environment'];
  procedure: Procedure;
  claim?: { goal?: unknown; [key: string]: unknown };
}

export interface Rights {
  usage: string;
  sharing: string;
  derivatives: string;
  model_training: string;
  public_release: string;
}

export interface CapsuleRef {
  capsule_id: string;
  version: number;
  procedure_digest: string;
}

export interface EvidenceRef {
  kind: 'trace';
  run_id: string;
  trace_digest: string;
  inputs_digest: string;
  result_digest: string | null;
  procedure_digest: string;
  calls: number;
  steps: number;
  evidence_level: 'self_reported';
}

export interface CandidatePayload extends Omit<Capsule, 'integrity'> {
  schema_version: typeof CAPSULE_SCHEMA_VERSION;
  producer: Producer;
  claim: {
    goal: string;
    summary: string;
    observed: { operations_called: string[]; calls: number; steps: number; loop_iterations: number; result_digest: string; result_count: number | null };
    does_not_promise: string[];
    untrusted_commentary: string;
  };
  applicability: Capsule['applicability'] & { required_capabilities: string[]; input_types: Record<string, string>; forbidden_conditions: string[] };
  evidence_level: 'self_reported';
  evidence_refs: EvidenceRef[];
  lineage: { derivation: 'new' | 'refinement'; derived_from: CapsuleRef | null; supersedes: null };
  rights: Rights;
  validity: { observed_at: string; review_after: string; expires_at: string };
}

export interface DiagnosticObservation {
  type: 'diagnostic_observation';
  // A counterexample has no procedure, no integrity block and cannot be published or run.
  runnable: false;
  observation_id: string;
  producer: Producer;
  scope: Capsule['scope'];
  environment: Capsule['environment'];
  goal: string;
  procedure_digest: string;
  operations_called: string[];
  failure: { error: string; failed_step: { op: string; path: number[] } | null; kind: 'run_error' | 'check_failed' };
  related_to: CapsuleRef | null;
  evidence_level: 'self_reported';
  evidence_refs: EvidenceRef[];
  untrusted_commentary: string;
  observed_at: string;
}

export type ExtractionResult =
  | { kind: 'duplicate'; of: CapsuleRef }
  | { kind: 'candidate'; derivation: 'new' | 'refinement'; derived_from: CapsuleRef | null; payload: CandidatePayload }
  | { kind: 'counterexample'; observation: DiagnosticObservation };

export const DEFAULT_RIGHTS: Readonly<Rights> = Object.freeze({
  usage: 'collective_internal',
  sharing: 'collective_only',
  derivatives: 'not_granted',
  model_training: 'not_granted',
  public_release: 'not_granted'
});

const MAX_GOAL = 200;
const MAX_COMMENTARY = 1000;
const MAX_LITERAL_BYTES = 512;
const MIN_LEAK_LENGTH = 4;
const ENV_FIELDS = ['domain', 'contract_digest', 'contract_version', 'runner_fingerprint', 'capability_fingerprint'] as const;
const NOT_PROMISED = [
  'Correctness on any other contract version, schema digest or runner.',
  'Independent verification: the evidence is self-reported by the producing agent.',
  'Consistency of data that changes while pages are being read.'
];

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const normalizeGoal = (goal: string): string => goal.trim().toLowerCase().replace(/\s+/g, ' ');

function requireText(value: unknown, field: string, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`Invalid ${field}`);
  return value;
}

function checkEnvironment(environment: unknown): Capsule['environment'] {
  if (!isRecord(environment)) throw new Error('environment required');
  for (const field of ENV_FIELDS) requireText(environment[field], `environment.${field}`);
  return cloneJson(environment) as Capsule['environment'];
}

function checkScope(scope: unknown): Capsule['scope'] {
  if (!isRecord(scope)) throw new Error('scope required');
  requireText(scope.tenant, 'scope.tenant');
  requireText(scope.collective, 'scope.collective');
  return cloneJson(scope) as Capsule['scope'];
}

function checkProducer(producer: unknown): Producer {
  if (!isRecord(producer)) throw new Error('producer required');
  return { agent_ref: requireText(producer.agent_ref, 'producer.agent_ref'), operator_ref: requireText(producer.operator_ref, 'producer.operator_ref') };
}

function checkValidity(validity: unknown, observedFallback: string): CandidatePayload['validity'] {
  if (!isRecord(validity)) throw new Error('validity required');
  const observed = typeof validity.observed_at === 'string' ? validity.observed_at : observedFallback;
  const expires = requireText(validity.expires_at, 'validity.expires_at');
  const review = typeof validity.review_after === 'string' ? validity.review_after : expires;
  const [o, r, e] = [observed, review, expires].map(Date.parse);
  if (![o, r, e].every(Number.isFinite) || !(o! <= r! && r! <= e!)) throw new Error('validity must satisfy observed_at <= review_after <= expires_at');
  return { observed_at: observed, review_after: review, expires_at: expires };
}

function checkOutcome(outcome: unknown): TaskOutcome {
  if (!isRecord(outcome) || typeof outcome.passed !== 'boolean') throw new Error('outcome.passed required');
  const goal = requireText(outcome.goal, 'outcome.goal', MAX_GOAL);
  if (/[\u0000-\u001f]/.test(goal)) throw new Error('Invalid outcome.goal');
  const count = outcome.result_count;
  if (count !== undefined && (!Number.isSafeInteger(count) || (count as number) < 0)) throw new Error('Invalid outcome.result_count');
  const commentary = outcome.commentary === undefined ? undefined : String(outcome.commentary).slice(0, MAX_COMMENTARY);
  return { passed: outcome.passed, goal, ...(count !== undefined ? { result_count: count as number } : {}), ...(commentary !== undefined ? { commentary } : {}) };
}

function typeName(value: Json): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

function stringLeaves(value: Json, into: Set<string>): void {
  if (typeof value === 'string') {
    if (value.length >= MIN_LEAK_LENGTH) into.add(value);
  } else if (Array.isArray(value)) value.forEach(v => stringLeaves(v, into));
  else if (value !== null && typeof value === 'object') Object.values(value).forEach(v => stringLeaves(v, into));
}

// Walks expression trees and collects every `literal` payload.
function literalsOf(expression: Json | undefined, into: Json[]): void {
  if (Array.isArray(expression)) expression.forEach(e => literalsOf(e, into));
  else if (isRecord(expression)) {
    if (Object.hasOwn(expression, 'literal')) into.push(expression.literal as Json);
    else Object.values(expression).forEach(e => literalsOf(e as Json, into));
  }
}

function procedureLiterals(steps: Step[], into: Json[]): void {
  for (const step of steps) {
    for (const field of [step.value, step.params, step.until, step.test]) literalsOf(field, into);
    if (step.steps) procedureLiterals(step.steps, into);
  }
}

// A capsule must not smuggle the private input into its procedure as literals.
function assertNoEmbeddedInput(procedure: Procedure, input: Json | null): void {
  const literals: Json[] = [];
  procedureLiterals(procedure.steps, literals);
  const leaks = new Set<string>();
  if (input !== null) stringLeaves(input, leaks);
  for (const literal of literals) {
    if (Buffer.byteLength(JSON.stringify(literal)) > MAX_LITERAL_BYTES) throw new Error('Procedure literal too large');
    const seen = new Set<string>();
    stringLeaves(literal, seen);
    for (const text of seen) if (leaks.has(text)) throw new Error('Procedure embeds recorded input');
  }
}

function operationsCalled(trace: RunTrace): string[] {
  return [...new Set(trace.responses.map(r => r.operation_id))].sort();
}

function classify(operations: string[], classes: Readonly<Record<string, OperationClass>>): string {
  const kinds = operations.map(op => (Object.hasOwn(classes, op) ? classes[op] : undefined));
  if (kinds.some(k => k === undefined)) return 'unclassified';
  return kinds.every(k => k === 'read') ? 'read-only' : 'read-write';
}

function maxLoopIterations(trace: RunTrace): number {
  return trace.events.reduce((max, e) => (e.type === 'loop' ? Math.max(max, e.iterations) : max), 0);
}

function refOf(item: ExistingCapsule): CapsuleRef {
  return { capsule_id: item.capsule_id, version: item.version, procedure_digest: procedureDigest(item.procedure) };
}

function evidenceOf(trace: RunTrace): EvidenceRef {
  return {
    kind: 'trace',
    run_id: trace.meta.run_id,
    trace_digest: trace.trace_digest,
    inputs_digest: trace.inputs_digest,
    result_digest: trace.outcome.ok ? trace.outcome.result_digest : null,
    procedure_digest: trace.procedure_digest,
    calls: trace.totals.calls,
    steps: trace.totals.steps,
    evidence_level: 'self_reported'
  };
}

function sameEnvironment(a: Capsule['environment'], b: Capsule['environment']): boolean {
  return ENV_FIELDS.every(field => a[field] === b[field]);
}

function failedStep(trace: RunTrace): { op: string; path: number[] } | null {
  for (let i = trace.events.length - 1; i >= 0; i--) {
    const event = trace.events[i]!;
    if (event.type === 'step_started') return { op: event.op, path: [...event.path] };
  }
  return null;
}

export function extractCandidate(args: {
  trace: RunTrace;
  procedure: Procedure;
  outcome: TaskOutcome;
  existing?: ExistingCapsule[];
  producer: Producer;
  scope: Capsule['scope'];
  environment: Capsule['environment'];
  validity: { expires_at: string; review_after?: string; observed_at?: string };
  observed_conditions?: string[];
  operation_classes?: Readonly<Record<string, OperationClass>>;
  rights?: Partial<Rights>;
}): ExtractionResult {
  if (!isRecord(args)) throw new Error('extractCandidate arguments required');
  const { trace } = args;
  if (!isRecord(trace) || !verifyTrace(trace)) throw new Error('Trace integrity check failed');
  if (!isRecord(args.procedure)) throw new Error('procedure required');
  if (procedureDigest(args.procedure) !== trace.procedure_digest) throw new Error('Trace does not match procedure');
  if (args.existing !== undefined && !Array.isArray(args.existing)) throw new Error('existing must be an array');
  const outcome = checkOutcome(args.outcome);
  const producer = checkProducer(args.producer);
  const scope = checkScope(args.scope);
  const environment = checkEnvironment(args.environment);
  const goalKey = normalizeGoal(outcome.goal);
  const digest = trace.procedure_digest;
  const operations = operationsCalled(trace);
  const commentary = outcome.commentary ?? '';
  const classes = args.operation_classes ?? DEFAULT_OPERATION_CLASSES;

  // Only same-tenant, same-collective capsules are compared, so the answer never reveals foreign capsules.
  const comparable: Array<{ item: ExistingCapsule; digest: string }> = [];
  for (const item of args.existing ?? []) {
    try {
      if (item.scope.tenant !== scope.tenant || item.scope.collective !== scope.collective) continue;
      if (!sameEnvironment(item.environment, environment)) continue;
      comparable.push({ item, digest: procedureDigest(item.procedure) });
    } catch {
      continue;
    }
  }

  if (!outcome.passed || !trace.outcome.ok) {
    if (outcome.passed && !trace.outcome.ok) throw new Error('Outcome claims success for a failed run');
    const same = comparable.find(c => c.digest === digest);
    const observation: Omit<DiagnosticObservation, 'observation_id'> = {
      type: 'diagnostic_observation',
      runnable: false,
      producer,
      scope,
      environment,
      goal: outcome.goal,
      procedure_digest: digest,
      operations_called: operations,
      failure: trace.outcome.ok
        ? { error: 'Result failed the independent check', failed_step: null, kind: 'check_failed' }
        : { error: trace.outcome.error, failed_step: failedStep(trace), kind: 'run_error' },
      related_to: same ? refOf(same.item) : null,
      evidence_level: 'self_reported',
      evidence_refs: [evidenceOf(trace)],
      untrusted_commentary: commentary,
      observed_at: trace.recorded_at
    };
    return { kind: 'counterexample', observation: { observation_id: `obs-${jsonDigest(observation as unknown as Json).slice(0, 24)}`, ...observation } };
  }

  const duplicate = comparable.find(c => c.digest === digest);
  if (duplicate) return { kind: 'duplicate', of: refOf(duplicate.item) };

  assertNoEmbeddedInput(args.procedure, trace.input);
  const validity = checkValidity(args.validity, trace.recorded_at);
  const sameGoal = comparable
    .filter(c => typeof c.item.claim?.goal === 'string' && normalizeGoal(c.item.claim.goal) === goalKey)
    .sort((a, b) => b.item.version - a.item.version)[0];
  const derivedFrom = sameGoal ? refOf(sameGoal.item) : null;
  const derivation = derivedFrom ? 'refinement' : 'new';

  const conditions = args.observed_conditions ?? [];
  if (!Array.isArray(conditions) || !conditions.every(c => typeof c === 'string' && c.length > 0 && c.length <= 128)) throw new Error('Invalid observed_conditions');
  const inputTypes: Record<string, string> = {};
  if (isRecord(trace.input)) for (const key of Object.keys(trace.input).sort()) Object.defineProperty(inputTypes, key, { value: typeName((trace.input as Record<string, Json>)[key]!), enumerable: true, writable: true, configurable: true });

  const rights: Rights = { ...DEFAULT_RIGHTS, ...args.rights };
  for (const value of Object.values(rights)) requireText(value, 'rights');
  const iterations = maxLoopIterations(trace);
  const resultDigest = trace.outcome.result_digest;
  const payload: CandidatePayload = {
    schema_version: CAPSULE_SCHEMA_VERSION,
    kind: 'procedure',
    capsule_id: `cand-${jsonDigest({ scope, environment, digest, goal: goalKey } as unknown as Json).slice(0, 24)}`,
    version: 1,
    producer,
    scope,
    claim: {
      goal: outcome.goal,
      summary: `Procedure made ${trace.totals.calls} connector call(s) in ${trace.totals.steps} step(s) and passed the caller's check once.`,
      observed: { operations_called: operations, calls: trace.totals.calls, steps: trace.totals.steps, loop_iterations: iterations, result_digest: resultDigest, result_count: outcome.result_count ?? null },
      does_not_promise: [...NOT_PROMISED],
      untrusted_commentary: commentary
    },
    environment,
    applicability: {
      domain: environment.domain,
      read_write_class: classify(operations, classes),
      required_conditions: [...conditions],
      forbidden_conditions: [],
      required_capabilities: operations,
      input_types: inputTypes
    },
    procedure: normalizeProcedure(args.procedure) as unknown as Procedure,
    evidence_level: 'self_reported',
    evidence_refs: [evidenceOf(trace)],
    provenance_roots: [`trace:${trace.meta.run_id}:${trace.trace_digest.slice(0, 16)}`],
    lineage: { derivation, derived_from: derivedFrom, supersedes: null },
    rights,
    validity
  };
  return { kind: 'candidate', derivation, derived_from: derivedFrom, payload };
}
