import { executeProcedure, jsonDigest, assertProcedure } from './runtime.mts';
import type { Json, Limits, Procedure, Registry, RunEvent, Step } from './runtime.mts';

export const TRACE_FORMAT = 'trace/1';
export const DSL_VERSION = 'dsl/0.1';

export interface RunMeta {
  run_id: string;
  agent: string;
  task: string;
  environment: Record<string, Json>;
  runtime_version: string;
  policy_ref: string;
}

export interface RecordingLimits {
  maxEvents: number;
  maxResponseBytes: number;
  maxInputBytes: number;
}

// Call event as stored in a trace: the response body lives in `responses`, not in the event.
export type StoredEvent = Exclude<RunEvent, { type: 'call' }> | (Omit<Extract<RunEvent, { type: 'call' }>, 'result'> & { call_index: number });

export interface RecordedResponse {
  call_index: number;
  seq: number;
  operation_id: string;
  params_digest: string;
  ok: boolean;
  result_digest: string | null;
  result_size: number;
  // null when the body exceeded the recording budget or the call failed; such a trace cannot be replayed.
  result: Json | null;
  truncated: boolean;
  error: string | null;
}

export interface RunTrace {
  trace_format: typeof TRACE_FORMAT;
  versions: { trace_format: string; dsl: string; runtime: string; node: string };
  meta: RunMeta;
  recorded_at: string;
  procedure_digest: string;
  limits: Limits;
  inputs_digest: string;
  // Private to the tenant that ran the task. Never copied into a capsule.
  input: Json | null;
  input_truncated: boolean;
  events: StoredEvent[];
  events_truncated: boolean;
  responses: RecordedResponse[];
  outcome: { ok: true; result_digest: string } | { ok: false; error: string };
  totals: { calls: number; steps: number; duration_ms: number; response_bytes: number; events_total: number; events_recorded: number };
  trace_digest: string;
}

export type RecordedRun = { ok: true; result: Json; trace: RunTrace } | { ok: false; error: string; trace: RunTrace };

export interface Divergence {
  kind: 'integrity' | 'not_replayable' | 'operation' | 'params' | 'extra_call' | 'missing_call' | 'response' | 'result' | 'outcome' | 'events';
  call_index: number | null;
  expected: string | null;
  actual: string | null;
}

export interface ReplayReport {
  match: boolean;
  replayable: boolean;
  // Replay only ever reads recorded responses; this is always 0 and is reported for the audit trail.
  real_connector_calls: 0;
  replayed_calls: number;
  recorded_result_digest: string | null;
  replayed_result_digest: string | null;
  procedure_changed: boolean;
  divergences: Divergence[];
}

const DEFAULT_RECORDING: RecordingLimits = { maxEvents: 5000, maxResponseBytes: 262144, maxInputBytes: 65536 };
const DEFAULT_LIMITS: Limits = { maxToolCalls: 1000, maxSteps: 1000, maxItems: 1000, maxBytes: 1048576, maxDepth: 8 };
const MAX_META_TEXT = 256;
const MAX_META_ENV_BYTES = 4096;
const STEP_KEYS = ['op', 'name', 'value', 'operation_id', 'params', 'save_as', 'max_items', 'max_iterations', 'steps', 'until', 'test'] as const;

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

// Returns a deep copy of plain, finite JSON or throws; nothing else may enter a trace.
export function cloneJson(value: unknown, depth = 0): Json {
  if (depth > 32) throw new Error('JSON nesting limit exceeded');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(item => cloneJson(item, depth + 1));
  if (isRecord(value) && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, Json> = {};
    for (const [key, child] of Object.entries(value)) {
      Object.defineProperty(out, key, { value: cloneJson(child, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  throw new Error('Value must be plain JSON');
}

// Human commentary (`message`) is dropped so wording changes do not create a "new" procedure.
export function normalizeProcedure(procedure: Procedure): Json {
  const steps = (list: Step[]): Json[] => list.map(step => {
    const out: Record<string, Json> = {};
    for (const key of STEP_KEYS) {
      const field = (step as unknown as Record<string, unknown>)[key];
      if (field === undefined) continue;
      out[key] = key === 'steps' ? steps(field as Step[]) : cloneJson(field);
    }
    return out;
  });
  return { steps: steps(procedure.steps) };
}

export function procedureDigest(procedure: Procedure): string {
  assertProcedure(procedure);
  return jsonDigest(normalizeProcedure(procedure));
}

// Operation ids a procedure refers to, in first-use order, including nested loop bodies.
export function operationsOf(procedure: Procedure): string[] {
  const seen = new Set<string>();
  const visit = (steps: Step[]): void => {
    for (const step of steps) {
      if (step.op === 'call' && typeof step.operation_id === 'string') seen.add(step.operation_id);
      if (step.op === 'repeat_until' && Array.isArray(step.steps)) visit(step.steps);
    }
  };
  visit(procedure.steps);
  return [...seen];
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value || value.length > MAX_META_TEXT) throw new Error(`Invalid meta.${field}`);
  return value;
}

function checkMeta(meta: unknown): RunMeta {
  if (!isRecord(meta)) throw new Error('meta required');
  const environment = cloneJson(meta.environment);
  if (!isRecord(environment) || Buffer.byteLength(JSON.stringify(environment)) > MAX_META_ENV_BYTES) throw new Error('Invalid meta.environment');
  return {
    run_id: text(meta.run_id, 'run_id'),
    agent: text(meta.agent, 'agent'),
    task: text(meta.task, 'task'),
    environment: environment as Record<string, Json>,
    runtime_version: text(meta.runtime_version, 'runtime_version'),
    policy_ref: text(meta.policy_ref, 'policy_ref')
  };
}

function sealTrace(trace: Omit<RunTrace, 'trace_digest'>): RunTrace {
  return { ...trace, trace_digest: jsonDigest(trace as unknown as Json) };
}

export function verifyTrace(trace: RunTrace): boolean {
  try {
    const { trace_digest, ...rest } = trace;
    return typeof trace_digest === 'string' && trace_digest === jsonDigest(rest as unknown as Json);
  } catch {
    return false;
  }
}

export async function recordRun(args: {
  procedure: unknown;
  input?: Json;
  registry: Registry;
  limits?: Partial<Limits>;
  meta: RunMeta;
  recording?: Partial<RecordingLimits>;
}): Promise<RecordedRun> {
  if (!isRecord(args)) throw new Error('recordRun arguments required');
  const meta = checkMeta(args.meta);
  const budget: RecordingLimits = { ...DEFAULT_RECORDING, ...args.recording };
  for (const value of Object.values(budget)) if (!Number.isSafeInteger(value) || value < 1) throw new Error('Recording limits must be positive integers');
  const input = cloneJson(args.input ?? {});
  const inputBytes = Buffer.byteLength(JSON.stringify(input));
  const events: StoredEvent[] = [];
  const responses: RecordedResponse[] = [];
  let eventsTotal = 0;
  let eventsTruncated = false;
  let responseBytes = 0;
  let durationMs = 0;
  let calls = 0;
  let steps = 0;
  let outcome: RunTrace['outcome'] | undefined;

  const store = (event: StoredEvent): void => {
    if (events.length < budget.maxEvents) events.push(event);
    else eventsTruncated = true;
  };
  const onEvent = (event: RunEvent): void => {
    eventsTotal++;
    if (event.type === 'step_started') steps++;
    if (event.type === 'call' || event.type === 'call_failed') durationMs += event.duration_ms;
    if (event.type === 'call') {
      const { result, ...rest } = event;
      const fits = responseBytes + event.result_size <= budget.maxResponseBytes;
      if (fits) responseBytes += event.result_size;
      const callIndex = calls++;
      responses.push({
        call_index: callIndex, seq: event.seq, operation_id: event.operation_id, params_digest: event.params_digest, ok: true,
        result_digest: event.result_digest, result_size: event.result_size, result: fits ? result : null, truncated: !fits, error: null
      });
      store({ ...rest, call_index: callIndex });
      return;
    }
    if (event.type === 'call_failed') {
      const callIndex = calls++;
      responses.push({
        call_index: callIndex, seq: event.seq, operation_id: event.operation_id, params_digest: event.params_digest, ok: false,
        result_digest: null, result_size: 0, result: null, truncated: false, error: event.error
      });
    }
    if (event.type === 'outcome') outcome = event.ok ? { ok: true, result_digest: event.result_digest } : { ok: false, error: event.error };
    store(event);
  };

  const limits: Limits = { ...DEFAULT_LIMITS, ...args.limits };
  let result: Json | undefined;
  let failure: string | undefined;
  try {
    const out = await executeProcedure({ capsule: args.procedure, input, registry: args.registry, limits: args.limits, onEvent });
    result = out.result;
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  const procedure = args.procedure as Procedure;
  const trace = sealTrace({
    trace_format: TRACE_FORMAT,
    versions: { trace_format: TRACE_FORMAT, dsl: DSL_VERSION, runtime: meta.runtime_version, node: process.version },
    meta,
    recorded_at: new Date().toISOString(),
    procedure_digest: safeProcedureDigest(procedure),
    limits,
    inputs_digest: jsonDigest(input),
    input: inputBytes <= budget.maxInputBytes ? input : null,
    input_truncated: inputBytes > budget.maxInputBytes,
    events,
    events_truncated: eventsTruncated,
    responses,
    outcome: outcome ?? { ok: false, error: (failure ?? 'No outcome recorded').slice(0, 300) },
    totals: { calls, steps, duration_ms: Math.round(durationMs * 1000) / 1000, response_bytes: responseBytes, events_total: eventsTotal, events_recorded: events.length }
  });
  if (failure === undefined && result !== undefined) return { ok: true, result, trace };
  return { ok: false, error: failure ?? 'Run failed', trace };
}

function safeProcedureDigest(procedure: Procedure): string {
  try {
    return procedureDigest(procedure);
  } catch {
    // An invalid procedure is hashed as given so the diagnostic trace still identifies it.
    try {
      return jsonDigest(cloneJson(procedure));
    } catch {
      return jsonDigest(null);
    }
  }
}

// Events compared during replay: what happened and in which order, without timings or response bodies.
function fingerprint(event: StoredEvent | RunEvent): string {
  switch (event.type) {
    case 'step_started': return `step:${event.op}:${event.path.join('.')}:${event.iteration}`;
    case 'call': return `call:${event.path.join('.')}:${event.operation_id}:${event.params_digest}:${event.result_digest}`;
    case 'call_failed': return `call_failed:${event.path.join('.')}:${event.operation_id}:${event.params_digest}:${event.error}`;
    case 'assertion': return `assert:${event.path.join('.')}:${event.passed}`;
    case 'loop': return `loop:${event.path.join('.')}:${event.iterations}:${event.exhausted}`;
    case 'outcome': return event.ok ? `outcome:ok:${event.result_digest}` : `outcome:error:${event.error}`;
  }
}

export async function replay(trace: RunTrace, procedure: Procedure): Promise<ReplayReport> {
  const report: ReplayReport = {
    match: false, replayable: false, real_connector_calls: 0, replayed_calls: 0,
    recorded_result_digest: null, replayed_result_digest: null, procedure_changed: false, divergences: []
  };
  const diverge = (d: Divergence): void => { report.divergences.push(d); };
  if (!isRecord(trace) || trace.trace_format !== TRACE_FORMAT || !verifyTrace(trace)) {
    diverge({ kind: 'integrity', call_index: null, expected: null, actual: null });
    return report;
  }
  report.recorded_result_digest = trace.outcome.ok ? trace.outcome.result_digest : null;
  const unavailable = trace.events_truncated || trace.input_truncated || trace.input === null || trace.responses.some(r => r.truncated);
  if (unavailable) {
    diverge({ kind: 'not_replayable', call_index: null, expected: 'complete trace', actual: 'trace was truncated at recording time' });
    return report;
  }
  report.replayable = true;
  report.procedure_changed = safeProcedureDigest(procedure) !== trace.procedure_digest;

  // The only connector available to the replayed procedure: it answers from the recording.
  const registry: Registry = Object.create(null);
  const replayed: RunEvent[] = [];
  let cursor = 0;
  const answer = (operation: string) => (params: Json): Json => {
    const index = cursor++;
    report.replayed_calls = cursor;
    const recorded = trace.responses[index];
    if (!recorded) {
      diverge({ kind: 'extra_call', call_index: index, expected: null, actual: operation });
      throw new Error('Replay diverged');
    }
    if (recorded.operation_id !== operation) {
      diverge({ kind: 'operation', call_index: index, expected: recorded.operation_id, actual: operation });
      throw new Error('Replay diverged');
    }
    const digest = jsonDigest(params);
    if (recorded.params_digest !== digest) {
      diverge({ kind: 'params', call_index: index, expected: recorded.params_digest, actual: digest });
      throw new Error('Replay diverged');
    }
    if (!recorded.ok) throw new Error(recorded.error ?? 'Recorded call failed');
    return structuredClone(recorded.result) as Json;
  };
  const names = new Set<string>([...operationsOf(procedure), ...trace.responses.map(r => r.operation_id)]);
  for (const name of names) Object.defineProperty(registry, name, { value: answer(name), enumerable: true, writable: false, configurable: false });

  let error: string | null = null;
  try {
    const out = await executeProcedure({ capsule: procedure, input: trace.input, registry, limits: trace.limits, onEvent: event => { replayed.push(event); } });
    report.replayed_result_digest = jsonDigest(out.result);
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }

  if (!report.divergences.length && cursor < trace.responses.length) {
    diverge({ kind: 'missing_call', call_index: cursor, expected: trace.responses[cursor]!.operation_id, actual: null });
  }
  if (!report.divergences.length) {
    if (trace.outcome.ok) {
      if (error !== null) diverge({ kind: 'outcome', call_index: null, expected: 'success', actual: error.slice(0, 300) });
      else if (report.replayed_result_digest !== trace.outcome.result_digest) diverge({ kind: 'result', call_index: null, expected: trace.outcome.result_digest, actual: report.replayed_result_digest });
    } else if (error === null) {
      diverge({ kind: 'outcome', call_index: null, expected: trace.outcome.error, actual: 'success' });
    } else if (error.slice(0, 300) !== trace.outcome.error) {
      diverge({ kind: 'outcome', call_index: null, expected: trace.outcome.error, actual: error.slice(0, 300) });
    }
  }
  if (!report.divergences.length) {
    const want = trace.events.map(fingerprint);
    const got = replayed.map(fingerprint);
    const at = want.findIndex((entry, i) => entry !== got[i]);
    if (at !== -1 || want.length !== got.length) {
      diverge({ kind: 'events', call_index: null, expected: want[at === -1 ? got.length : at] ?? null, actual: got[at === -1 ? want.length : at] ?? null });
    }
  }
  report.match = report.divergences.length === 0;
  return report;
}
