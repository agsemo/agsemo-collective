// Provenance graph for collective memory.
//
// The graph exists so that copies of one source are not counted as independent
// confirmations, and so that a revoked capsule can be traced to everything that
// depends on it. It is in memory and tenant scoped; `toNodeRows` / `toEdgeRows`
// produce plain rows for a PostgreSQL `provenance_edges` table (no DB code here).
//
// Edge direction: `from` -> `to` reads "from <kind> to".
//   derived_from: `from` was built from `to` (so `to` is an ancestor of `from`)
//   supports / contradicts: `from` is evidence for / against the capsule `to`
//   supersedes: capsule `from` replaces capsule `to`
//
// Every traversal is iterative and bounded by depth and node count. Exceeding a
// bound is reported as an incomplete result, never silently truncated, so the
// caller can route the item to review.

export type NodeKind = 'source' | 'trace' | 'capsule' | 'outcome';
export type EdgeKind = 'derived_from' | 'supports' | 'contradicts' | 'supersedes';
export type OutcomeResult = 'positive' | 'negative';
export type CapsuleRef = string | { capsuleId: string; version: number };

export const INSUFFICIENT_EVIDENCE = 'insufficient evidence';

export interface TraversalLimits {
  maxDepth: number;
  maxNodes: number;
}

export interface CapsuleApplicability {
  domain?: string;
  read_write_class?: string;
  required_conditions?: string[];
  forbidden_conditions?: string[];
}

export interface CapsuleValidity {
  valid_from?: string;
  expires_at?: string;
}

export type EnvironmentValue = string | number | boolean;

export interface NodeInput {
  id?: string;
  kind: NodeKind;
  tenant?: string;
  // Capsule nodes: the id is derived as `capsule:<capsuleId>@<version>` when omitted.
  capsuleId?: string;
  version?: number;
  operator?: string;
  model?: string;
  taskFamily?: string;
  // Outcome nodes only.
  inputDigest?: string;
  result?: OutcomeResult;
  // Capsule nodes only: declared fields used to explain conflicts.
  environment?: Record<string, EnvironmentValue>;
  applicability?: CapsuleApplicability;
  validity?: CapsuleValidity;
}

export interface ProvenanceNode {
  readonly id: string;
  readonly kind: NodeKind;
  readonly tenant: string;
  readonly capsuleId?: string;
  readonly version?: number;
  readonly operator?: string;
  readonly model?: string;
  readonly taskFamily?: string;
  readonly inputDigest?: string;
  readonly result?: OutcomeResult;
  readonly environment?: Readonly<Record<string, EnvironmentValue>>;
  readonly applicability?: Readonly<CapsuleApplicability>;
  readonly validity?: Readonly<CapsuleValidity>;
}

export interface EdgeInput {
  kind: EdgeKind;
  from: CapsuleRef;
  to: CapsuleRef;
  tenant?: string;
}

export interface ProvenanceEdge {
  readonly kind: EdgeKind;
  readonly from: string;
  readonly to: string;
}

export interface GraphOptions {
  limits?: Partial<TraversalLimits>;
  maxGraphNodes?: number;
  maxGraphEdges?: number;
  minObservations?: number;
}

export interface AncestryResult {
  start: string;
  complete: boolean;
  reason?: 'limit-exceeded';
  limit?: 'depth' | 'nodes';
  nodes: { id: string; depth: number }[];
}

export interface RootsResult {
  roots: string[];
  complete: boolean;
  reason?: 'limit-exceeded';
}

export interface EvidenceLine {
  roots: string[];
  operators: string[];
  supportingNodes: string[];
  // Observations after collapsing same-operator, same-input outcomes.
  observations: number;
  // True when the line depends on a root the capsule itself depends on: it is a
  // copy of the capsule's own origin, not a confirmation of it.
  sharesSubjectRoot: boolean;
  // True when lineage could not be traced within limits; never counted as independent.
  lineageIncomplete: boolean;
}

export interface IndependentLines {
  capsule: string;
  lines: EvidenceLine[];
  independentCount: number;
  sameOperatorOnly: boolean;
  operators: string[];
  complete: boolean;
  reason?: 'limit-exceeded';
}

export type ConflictStatus = 'explained_by_environment' | 'unresolved';

export interface ConflictDifference {
  field: string;
  a: string;
  b: string;
}

export interface Conflict {
  capsule: string;
  other: string;
  status: ConflictStatus;
  differences: ConflictDifference[];
  reason: string;
}

export interface ExecutionDecision {
  allowed: boolean;
  mode: 'normal' | 'sandbox-only' | 'review-required';
  reason: string;
}

export interface FanoutDescendant {
  id: string;
  capsuleId: string;
  version: number;
  depth: number;
}

export interface RevocationFanout {
  target: string;
  descendants: FanoutDescendant[];
  affectedOutcomes: string[];
  affectedOperators: string[];
  truncated: boolean;
}

export interface SummarySegment {
  taskFamily: string;
  version: number;
  operator: string;
  model: string;
  positive: number;
  negative: number;
  observations: number;
  rawOutcomes: number;
  flakyObservations: number;
  rate: number | typeof INSUFFICIENT_EVIDENCE;
}

export interface DimensionSegment {
  key: string | number;
  positive: number;
  negative: number;
  observations: number;
  rawOutcomes: number;
  flakyObservations: number;
  rate: number | typeof INSUFFICIENT_EVIDENCE;
}

export interface EvidenceSummary {
  capsuleId: string;
  minObservations: number;
  totals: { positive: number; negative: number; observations: number; rawOutcomes: number };
  segments: SummarySegment[];
  byDimension: {
    taskFamily: DimensionSegment[];
    version: DimensionSegment[];
    operator: DimensionSegment[];
    model: DimensionSegment[];
  };
}

export interface NodeRow {
  tenant_id: string;
  node_id: string;
  kind: NodeKind;
  attrs: Record<string, unknown>;
}

export interface EdgeRow {
  tenant_id: string;
  edge_kind: EdgeKind;
  from_id: string;
  from_kind: NodeKind;
  to_id: string;
  to_kind: NodeKind;
}

const NODE_KINDS: readonly NodeKind[] = ['source', 'trace', 'capsule', 'outcome'];
const EDGE_KINDS: readonly EdgeKind[] = ['derived_from', 'supports', 'contradicts', 'supersedes'];
const EVIDENCE_SOURCES: readonly NodeKind[] = ['trace', 'capsule', 'outcome'];
const EDGE_RULES: Record<EdgeKind, { from: readonly NodeKind[]; to: readonly NodeKind[] }> = {
  derived_from: { from: EVIDENCE_SOURCES, to: NODE_KINDS },
  supports: { from: EVIDENCE_SOURCES, to: ['capsule'] },
  contradicts: { from: EVIDENCE_SOURCES, to: ['capsule'] },
  supersedes: { from: ['capsule'], to: ['capsule'] },
};
// Edge kinds that must stay acyclic.
const ACYCLIC: readonly EdgeKind[] = ['derived_from', 'supersedes'];

const DEFAULT_LIMITS: TraversalLimits = { maxDepth: 32, maxNodes: 1000 };
const DEFAULT_MAX_GRAPH_NODES = 100_000;
const DEFAULT_MAX_GRAPH_EDGES = 500_000;
const DEFAULT_MIN_OBSERVATIONS = 3;
const DEFAULT_MAX_SUPPORTERS = 10_000;
const MAX_ID_LENGTH = 256;
const UNKNOWN = 'unknown';

export function capsuleNodeId(capsuleId: string, version: number): string {
  assertText(capsuleId, 'invalid capsule id');
  assertVersion(version);
  return `capsule:${capsuleId}@${version}`;
}

function assertText(value: unknown, message: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_LENGTH) {
    throw new Error(message);
  }
}

function assertVersion(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('invalid capsule version');
  }
}

function assertPositiveInt(value: unknown, message: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(message);
  }
}

function mergeLimits(base: TraversalLimits, override?: Partial<TraversalLimits>): TraversalLimits {
  const maxDepth = override?.maxDepth ?? base.maxDepth;
  const maxNodes = override?.maxNodes ?? base.maxNodes;
  assertPositiveInt(maxDepth, 'invalid limits');
  assertPositiveInt(maxNodes, 'invalid limits');
  return { maxDepth, maxNodes };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function optionalText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  assertText(value, 'invalid node attributes');
  return value;
}

function textList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64) throw new Error('invalid node attributes');
  for (const item of value) assertText(item, 'invalid node attributes');
  return [...value];
}

function cleanEnvironment(value: unknown): Record<string, EnvironmentValue> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new Error('invalid node attributes');
  const entries = Object.entries(value);
  if (entries.length > 64) throw new Error('invalid node attributes');
  const out: Record<string, EnvironmentValue> = {};
  for (const [key, item] of entries) {
    assertText(key, 'invalid node attributes');
    const ok = typeof item === 'string' || typeof item === 'boolean'
      || (typeof item === 'number' && Number.isFinite(item));
    if (!ok) throw new Error('invalid node attributes');
    out[key] = item as EnvironmentValue;
  }
  return out;
}

function cleanApplicability(value: unknown): CapsuleApplicability | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new Error('invalid node attributes');
  const out: CapsuleApplicability = {};
  const domain = optionalText(value.domain);
  const rw = optionalText(value.read_write_class);
  const required = textList(value.required_conditions);
  const forbidden = textList(value.forbidden_conditions);
  if (domain !== undefined) out.domain = domain;
  if (rw !== undefined) out.read_write_class = rw;
  if (required !== undefined) out.required_conditions = required;
  if (forbidden !== undefined) out.forbidden_conditions = forbidden;
  return out;
}

function cleanValidity(value: unknown): CapsuleValidity | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new Error('invalid node attributes');
  const out: CapsuleValidity = {};
  for (const key of ['valid_from', 'expires_at'] as const) {
    const item = value[key];
    if (item === undefined) continue;
    assertText(item, 'invalid node attributes');
    if (Number.isNaN(Date.parse(item))) throw new Error('invalid node attributes');
    out[key] = item;
  }
  return out;
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = sortedUnique(a);
  const right = sortedUnique(b);
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

class UnionFind {
  private readonly parent = new Map<string, string>();

  find(item: string): string {
    let current = item;
    if (!this.parent.has(current)) this.parent.set(current, current);
    while (this.parent.get(current) !== current) {
      const up = this.parent.get(current) as string;
      const grand = this.parent.get(up) as string;
      this.parent.set(current, grand);
      current = grand;
    }
    return current;
  }

  union(a: string, b: string): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA !== rootB) this.parent.set(rootB, rootA);
  }
}

interface Walk {
  visited: Map<string, number>;
  truncated?: 'depth' | 'nodes';
}

export class ProvenanceGraph {
  readonly tenant: string;
  private readonly limits: TraversalLimits;
  private readonly maxGraphNodes: number;
  private readonly maxGraphEdges: number;
  private readonly minObservations: number;
  private readonly nodes = new Map<string, ProvenanceNode>();
  private readonly outEdges = new Map<string, ProvenanceEdge[]>();
  private readonly inEdges = new Map<string, ProvenanceEdge[]>();
  private readonly edgeKeys = new Set<string>();
  private readonly capsulesById = new Map<string, string[]>();

  constructor(tenant: string, options: GraphOptions = {}) {
    assertText(tenant, 'invalid tenant');
    this.tenant = tenant;
    this.limits = mergeLimits(DEFAULT_LIMITS, options.limits);
    this.maxGraphNodes = options.maxGraphNodes ?? DEFAULT_MAX_GRAPH_NODES;
    this.maxGraphEdges = options.maxGraphEdges ?? DEFAULT_MAX_GRAPH_EDGES;
    this.minObservations = options.minObservations ?? DEFAULT_MIN_OBSERVATIONS;
    assertPositiveInt(this.maxGraphNodes, 'invalid limits');
    assertPositiveInt(this.maxGraphEdges, 'invalid limits');
    assertPositiveInt(this.minObservations, 'invalid limits');
  }

  get nodeCount(): number {
    return this.nodes.size;
  }

  get edgeCount(): number {
    return this.edgeKeys.size;
  }

  addNode(input: NodeInput): string {
    if (!isPlainObject(input)) throw new Error('invalid node');
    if (!NODE_KINDS.includes(input.kind)) throw new Error('invalid node kind');
    const tenant = input.tenant ?? this.tenant;
    if (tenant !== this.tenant) throw new Error('cross-tenant node');

    let id = input.id;
    let capsuleId: string | undefined;
    let version: number | undefined;
    if (input.kind === 'capsule') {
      assertText(input.capsuleId, 'invalid capsule id');
      assertVersion(input.version);
      capsuleId = input.capsuleId;
      version = input.version;
      const derived = capsuleNodeId(capsuleId, version);
      if (id !== undefined && id !== derived) throw new Error('invalid node id');
      id = derived;
    } else if (input.capsuleId !== undefined || input.version !== undefined
      || input.environment !== undefined || input.applicability !== undefined
      || input.validity !== undefined) {
      throw new Error('invalid node attributes');
    }
    assertText(id, 'invalid node id');

    let inputDigest: string | undefined;
    let result: OutcomeResult | undefined;
    if (input.kind === 'outcome') {
      if (input.result !== 'positive' && input.result !== 'negative') {
        throw new Error('invalid outcome result');
      }
      result = input.result;
      inputDigest = optionalText(input.inputDigest);
    } else if (input.result !== undefined || input.inputDigest !== undefined) {
      throw new Error('invalid node attributes');
    }

    if (this.nodes.has(id)) throw new Error('duplicate node');
    if (this.nodes.size >= this.maxGraphNodes) throw new Error('graph too large');

    const node: ProvenanceNode = {
      id,
      kind: input.kind,
      tenant,
      ...(capsuleId !== undefined ? { capsuleId } : {}),
      ...(version !== undefined ? { version } : {}),
      ...pick('operator', optionalText(input.operator)),
      ...pick('model', optionalText(input.model)),
      ...pick('taskFamily', optionalText(input.taskFamily)),
      ...pick('inputDigest', inputDigest),
      ...pick('result', result),
      ...pick('environment', cleanEnvironment(input.environment)),
      ...pick('applicability', cleanApplicability(input.applicability)),
      ...pick('validity', cleanValidity(input.validity)),
    };
    this.nodes.set(id, node);
    if (capsuleId !== undefined) {
      const list = this.capsulesById.get(capsuleId) ?? [];
      list.push(id);
      this.capsulesById.set(capsuleId, list);
    }
    return id;
  }

  getNode(ref: CapsuleRef): ProvenanceNode | undefined {
    return this.nodes.get(this.refToId(ref));
  }

  addEdge(input: EdgeInput): void {
    if (!isPlainObject(input)) throw new Error('invalid edge');
    if (!EDGE_KINDS.includes(input.kind)) throw new Error('invalid edge kind');
    if ((input.tenant ?? this.tenant) !== this.tenant) throw new Error('cross-tenant edge');
    const fromId = this.refToId(input.from);
    const toId = this.refToId(input.to);
    const from = this.requireNode(fromId);
    const to = this.requireNode(toId);
    if (from.tenant !== this.tenant || to.tenant !== this.tenant) throw new Error('cross-tenant edge');
    if (fromId === toId) throw new Error('self-loop');

    const rule = EDGE_RULES[input.kind];
    if (!rule.from.includes(from.kind) || !rule.to.includes(to.kind)) {
      throw new Error('invalid edge endpoints');
    }
    if (input.kind === 'supports' && from.kind === 'outcome' && from.result !== 'positive') {
      throw new Error('outcome result mismatch');
    }
    if (input.kind === 'contradicts' && from.kind === 'outcome' && from.result !== 'negative') {
      throw new Error('outcome result mismatch');
    }

    const key = `${input.kind}\u0000${fromId}\u0000${toId}`;
    if (this.edgeKeys.has(key)) return;
    if (this.edgeKeys.size >= this.maxGraphEdges) throw new Error('graph too large');
    // A cycle needs a path into `from`; without one the search can be skipped.
    const hasIncoming = (this.inEdges.get(fromId) ?? []).some(edge => edge.kind === input.kind);
    if (ACYCLIC.includes(input.kind) && hasIncoming && this.reaches(toId, fromId, input.kind)) {
      throw new Error('cycle');
    }

    const edge: ProvenanceEdge = { kind: input.kind, from: fromId, to: toId };
    this.edgeKeys.add(key);
    pushTo(this.outEdges, fromId, edge);
    pushTo(this.inEdges, toId, edge);
  }

  // Bounded breadth-first walk over `derived_from` towards the origins.
  ancestry(ref: CapsuleRef, limits?: Partial<TraversalLimits>): AncestryResult {
    const start = this.refToId(ref);
    this.requireNode(start);
    const walk = this.walk(start, 'up', mergeLimits(this.limits, limits));
    return this.ancestryFromWalk(start, walk);
  }

  // Origins an item ultimately depends on: ancestors that derive from nothing
  // (the item itself when it has no ancestors).
  roots(ref: CapsuleRef, limits?: Partial<TraversalLimits>): RootsResult {
    const start = this.refToId(ref);
    this.requireNode(start);
    return this.rootsOf(start, mergeLimits(this.limits, limits));
  }

  independentLines(
    ref: CapsuleRef,
    options: Partial<TraversalLimits> & { maxSupporters?: number } = {},
  ): IndependentLines {
    const capsuleId = this.requireCapsule(ref);
    const limits = mergeLimits(this.limits, options);
    const maxSupporters = options.maxSupporters ?? DEFAULT_MAX_SUPPORTERS;
    assertPositiveInt(maxSupporters, 'invalid limits');

    let complete = true;
    const supporterIds = sortedUnique(
      (this.inEdges.get(capsuleId) ?? []).filter(edge => edge.kind === 'supports').map(edge => edge.from),
    );
    let limited = supporterIds;
    if (supporterIds.length > maxSupporters) {
      limited = supporterIds.slice(0, maxSupporters);
      complete = false;
    }

    const subject = this.rootsOf(capsuleId, limits);
    if (!subject.complete) complete = false;
    const subjectRoots = new Set(subject.roots);

    // Collapse outcomes of one operator on identical inputs into one observation.
    interface Observation {
      nodes: string[];
      roots: Set<string>;
      operator: string;
      incomplete: boolean;
    }
    const observations = new Map<string, Observation>();
    for (const id of limited) {
      const node = this.requireNode(id);
      const operator = node.operator ?? UNKNOWN;
      const key = node.kind === 'outcome' && node.inputDigest !== undefined && node.operator !== undefined
        ? `obs\u0000${node.operator}\u0000${node.inputDigest}`
        : `node\u0000${id}`;
      const found = this.rootsOf(id, limits);
      let observation = observations.get(key);
      if (observation === undefined) {
        observation = { nodes: [], roots: new Set(), operator, incomplete: false };
        observations.set(key, observation);
      }
      observation.nodes.push(id);
      for (const root of found.roots) observation.roots.add(root);
      if (!found.complete) observation.incomplete = true;
    }

    // Observations that share any root belong to the same line (transitively).
    const union = new UnionFind();
    const incompleteNodes: Observation[] = [];
    const tracked: Observation[] = [];
    for (const observation of observations.values()) {
      if (observation.incomplete) {
        incompleteNodes.push(observation);
        continue;
      }
      tracked.push(observation);
      const roots = [...observation.roots];
      union.find(roots[0] as string);
      for (const root of roots) union.union(roots[0] as string, root);
    }

    const grouped = new Map<string, Observation[]>();
    for (const observation of tracked) {
      const first = [...observation.roots][0] as string;
      const key = union.find(first);
      const list = grouped.get(key) ?? [];
      list.push(observation);
      grouped.set(key, list);
    }

    const lines: EvidenceLine[] = [];
    for (const group of grouped.values()) {
      const roots = sortedUnique(group.flatMap(item => [...item.roots]));
      lines.push({
        roots,
        operators: sortedUnique(group.map(item => item.operator)),
        supportingNodes: sortedUnique(group.flatMap(item => item.nodes)),
        observations: group.length,
        sharesSubjectRoot: roots.some(root => subjectRoots.has(root)),
        lineageIncomplete: false,
      });
    }
    if (incompleteNodes.length > 0) {
      complete = false;
      lines.push({
        roots: [],
        operators: sortedUnique(incompleteNodes.map(item => item.operator)),
        supportingNodes: sortedUnique(incompleteNodes.flatMap(item => item.nodes)),
        observations: incompleteNodes.length,
        sharesSubjectRoot: false,
        lineageIncomplete: true,
      });
    }
    lines.sort((a, b) => (a.supportingNodes[0] as string).localeCompare(b.supportingNodes[0] as string));

    const operators = sortedUnique(limited.map(id => this.requireNode(id).operator ?? UNKNOWN));
    // Without a traceable subject lineage independence cannot be claimed at all.
    const counted = subject.complete
      ? lines.filter(line => !line.sharesSubjectRoot && !line.lineageIncomplete)
      : [];
    const result: IndependentLines = {
      capsule: capsuleId,
      lines,
      independentCount: counted.length,
      sameOperatorOnly: limited.length > 0 && operators.length === 1 && operators[0] !== UNKNOWN,
      operators,
      complete,
    };
    if (!complete) result.reason = 'limit-exceeded';
    return result;
  }

  // Capsules connected to this one by `contradicts` (either direction), each
  // classified by whether their declared environment/validity differ.
  conflicts(ref: CapsuleRef): Conflict[] {
    const capsuleId = this.requireCapsule(ref);
    const others = new Set<string>();
    for (const edge of this.outEdges.get(capsuleId) ?? []) {
      if (edge.kind === 'contradicts' && this.requireNode(edge.to).kind === 'capsule') others.add(edge.to);
    }
    for (const edge of this.inEdges.get(capsuleId) ?? []) {
      if (edge.kind === 'contradicts' && this.requireNode(edge.from).kind === 'capsule') others.add(edge.from);
    }
    return [...others].sort().map(other => this.classifyConflict(capsuleId, other));
  }

  executionAllowed(ref: CapsuleRef): ExecutionDecision {
    const capsuleId = this.requireCapsule(ref);
    const unresolved = this.conflicts(capsuleId).filter(conflict => conflict.status === 'unresolved');
    if (unresolved.length > 0) {
      const names = unresolved.map(conflict => conflict.other).join(', ');
      return {
        allowed: false,
        mode: 'sandbox-only',
        reason: `unresolved conflict with ${names}`,
      };
    }
    if (!this.ancestryFromWalk(capsuleId, this.walk(capsuleId, 'up', this.limits)).complete) {
      return {
        allowed: false,
        mode: 'review-required',
        reason: 'lineage exceeds traversal limits',
      };
    }
    return { allowed: true, mode: 'normal', reason: 'no unresolved conflicts' };
  }

  // Everything that must be reviewed if this exact capsule version is revoked.
  revocationFanout(ref: CapsuleRef, limits?: Partial<TraversalLimits>): RevocationFanout {
    const target = this.requireCapsule(ref);
    const bounds = mergeLimits(this.limits, limits);
    const walk = this.walk(target, 'down', bounds);
    let truncated = walk.truncated !== undefined;

    const descendants: FanoutDescendant[] = [];
    const operators = new Set<string>();
    for (const [id, depth] of walk.visited) {
      if (id === target) continue;
      const node = this.requireNode(id);
      if (node.operator !== undefined) operators.add(node.operator);
      if (node.kind !== 'capsule') continue;
      descendants.push({
        id,
        capsuleId: node.capsuleId as string,
        version: node.version as number,
        depth,
      });
    }
    descendants.sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id));

    // Outcomes and runs recorded against this exact version.
    const outcomes = new Set<string>();
    for (const edge of this.inEdges.get(target) ?? []) {
      if (edge.kind === 'supersedes') continue;
      const node = this.requireNode(edge.from);
      if (node.kind !== 'outcome') continue;
      if (outcomes.size >= bounds.maxNodes) {
        truncated = true;
        break;
      }
      outcomes.add(node.id);
      if (node.operator !== undefined) operators.add(node.operator);
    }

    return {
      target,
      descendants,
      affectedOutcomes: [...outcomes].sort(),
      affectedOperators: [...operators].sort(),
      truncated,
    };
  }

  // Counts per segment. A rate is shown only when a segment has enough
  // independent observations; there is deliberately no overall score.
  summary(ref: CapsuleRef, options: { minObservations?: number } = {}): EvidenceSummary {
    const anchor = this.requireNode(this.refToId(ref));
    if (anchor.kind !== 'capsule') throw new Error('not a capsule');
    const minObservations = options.minObservations ?? this.minObservations;
    assertPositiveInt(minObservations, 'invalid limits');

    interface Observation {
      taskFamily: string;
      version: number;
      operator: string;
      model: string;
      negative: boolean;
      raw: number;
      flaky: boolean;
      sawPositive: boolean;
    }
    const observations = new Map<string, Observation>();
    const seen = new Set<string>();
    for (const versionId of this.capsulesById.get(anchor.capsuleId as string) ?? []) {
      const capsule = this.requireNode(versionId);
      for (const edge of this.inEdges.get(versionId) ?? []) {
        if (edge.kind !== 'supports' && edge.kind !== 'contradicts') continue;
        const outcome = this.requireNode(edge.from);
        if (outcome.kind !== 'outcome') continue;
        const once = `${outcome.id}\u0000${versionId}`;
        if (seen.has(once)) continue;
        seen.add(once);

        const segment = {
          taskFamily: outcome.taskFamily ?? UNKNOWN,
          version: capsule.version as number,
          operator: outcome.operator ?? UNKNOWN,
          model: outcome.model ?? UNKNOWN,
        };
        const base = [segment.version, segment.taskFamily, segment.operator, segment.model].join('\u0000');
        // Same operator and input in the same segment is one trial, not several.
        const key = outcome.inputDigest !== undefined && outcome.operator !== undefined
          ? `${base}\u0000in\u0000${outcome.inputDigest}`
          : `${base}\u0000id\u0000${outcome.id}`;
        const negative = outcome.result === 'negative';
        const existing = observations.get(key);
        if (existing === undefined) {
          observations.set(key, { ...segment, negative, raw: 1, flaky: false, sawPositive: !negative });
        } else {
          existing.raw += 1;
          if (negative && existing.sawPositive) existing.flaky = true;
          if (!negative && existing.negative) existing.flaky = true;
          if (!negative) existing.sawPositive = true;
          // A disagreement between repeats of one trial is reported as a failure.
          if (negative) existing.negative = true;
        }
      }
    }

    const tally = (items: Observation[]) => {
      let negative = 0;
      let raw = 0;
      let flaky = 0;
      for (const item of items) {
        if (item.negative) negative += 1;
        raw += item.raw;
        if (item.flaky) flaky += 1;
      }
      const positive = items.length - negative;
      return {
        positive,
        negative,
        observations: items.length,
        rawOutcomes: raw,
        flakyObservations: flaky,
        rate: items.length < minObservations ? INSUFFICIENT_EVIDENCE : positive / items.length,
      } as const;
    };

    const all = [...observations.values()];
    const groupBy = <K extends string | number>(pickKey: (item: Observation) => K): Map<K, Observation[]> => {
      const groups = new Map<K, Observation[]>();
      for (const item of all) {
        const list = groups.get(pickKey(item)) ?? [];
        list.push(item);
        groups.set(pickKey(item), list);
      }
      return groups;
    };
    const dimension = <K extends string | number>(pickKey: (item: Observation) => K): DimensionSegment[] =>
      [...groupBy(pickKey).entries()]
        .map(([key, items]) => ({ key, ...tally(items) }))
        .sort((a, b) => compareKeys(a.key, b.key));

    const segments = [...groupBy(item =>
      JSON.stringify([item.taskFamily, item.version, item.operator, item.model])).values()]
      .map(items => {
        const first = items[0] as Observation;
        return {
          taskFamily: first.taskFamily,
          version: first.version,
          operator: first.operator,
          model: first.model,
          ...tally(items),
        };
      })
      .sort((a, b) =>
        a.taskFamily.localeCompare(b.taskFamily)
        || a.version - b.version
        || a.operator.localeCompare(b.operator)
        || a.model.localeCompare(b.model));

    const totals = tally(all);
    return {
      capsuleId: anchor.capsuleId as string,
      minObservations,
      totals: {
        positive: totals.positive,
        negative: totals.negative,
        observations: totals.observations,
        rawOutcomes: totals.rawOutcomes,
      },
      segments,
      byDimension: {
        taskFamily: dimension(item => item.taskFamily),
        version: dimension(item => item.version),
        operator: dimension(item => item.operator),
        model: dimension(item => item.model),
      },
    };
  }

  toNodeRows(): NodeRow[] {
    return [...this.nodes.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(node => {
        const attrs: Record<string, unknown> = {};
        if (node.capsuleId !== undefined) attrs.capsule_id = node.capsuleId;
        if (node.version !== undefined) attrs.version = node.version;
        if (node.operator !== undefined) attrs.operator = node.operator;
        if (node.model !== undefined) attrs.model = node.model;
        if (node.taskFamily !== undefined) attrs.task_family = node.taskFamily;
        if (node.inputDigest !== undefined) attrs.input_digest = node.inputDigest;
        if (node.result !== undefined) attrs.result = node.result;
        if (node.environment !== undefined) attrs.environment = { ...node.environment };
        if (node.applicability !== undefined) attrs.applicability = structuredClone(node.applicability);
        if (node.validity !== undefined) attrs.validity = { ...node.validity };
        return { tenant_id: node.tenant, node_id: node.id, kind: node.kind, attrs };
      });
  }

  toEdgeRows(): EdgeRow[] {
    return [...this.outEdges.values()]
      .flat()
      .sort((a, b) =>
        a.kind.localeCompare(b.kind) || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
      .map(edge => ({
        tenant_id: this.tenant,
        edge_kind: edge.kind,
        from_id: edge.from,
        from_kind: this.requireNode(edge.from).kind,
        to_id: edge.to,
        to_kind: this.requireNode(edge.to).kind,
      }));
  }

  // Rebuilds a graph through the same validation as live inserts, so a corrupt
  // or cross-tenant row cannot smuggle in a cycle or an invalid edge.
  static fromEdgeRows(
    tenant: string,
    edgeRows: readonly EdgeRow[],
    nodeRows: readonly NodeRow[],
    options: GraphOptions = {},
  ): ProvenanceGraph {
    const graph = new ProvenanceGraph(tenant, options);
    if (!Array.isArray(nodeRows) || !Array.isArray(edgeRows)) throw new Error('invalid row');
    for (const row of nodeRows) {
      if (typeof row !== 'object' || row === null || !isPlainObject(row.attrs)) throw new Error('invalid row');
      if (row.tenant_id !== tenant) throw new Error('cross-tenant node');
      const attrs = row.attrs;
      const node: NodeInput = { id: row.node_id, kind: row.kind, tenant: row.tenant_id };
      if (attrs.capsule_id !== undefined) node.capsuleId = attrs.capsule_id as string;
      if (attrs.version !== undefined) node.version = attrs.version as number;
      if (attrs.operator !== undefined) node.operator = attrs.operator as string;
      if (attrs.model !== undefined) node.model = attrs.model as string;
      if (attrs.task_family !== undefined) node.taskFamily = attrs.task_family as string;
      if (attrs.input_digest !== undefined) node.inputDigest = attrs.input_digest as string;
      if (attrs.result !== undefined) node.result = attrs.result as OutcomeResult;
      if (attrs.environment !== undefined) node.environment = attrs.environment as Record<string, EnvironmentValue>;
      if (attrs.applicability !== undefined) node.applicability = attrs.applicability as CapsuleApplicability;
      if (attrs.validity !== undefined) node.validity = attrs.validity as CapsuleValidity;
      graph.addNode(node);
    }
    for (const row of edgeRows) {
      if (typeof row !== 'object' || row === null) throw new Error('invalid row');
      if (row.tenant_id !== tenant) throw new Error('cross-tenant edge');
      if (graph.nodes.get(row.from_id)?.kind !== row.from_kind
        || graph.nodes.get(row.to_id)?.kind !== row.to_kind) {
        throw new Error('invalid row');
      }
      graph.addEdge({ kind: row.edge_kind, from: row.from_id, to: row.to_id, tenant: row.tenant_id });
    }
    return graph;
  }

  private refToId(ref: CapsuleRef): string {
    if (typeof ref === 'string') {
      assertText(ref, 'invalid node id');
      return ref;
    }
    if (!isPlainObject(ref)) throw new Error('invalid node id');
    return capsuleNodeId(ref.capsuleId, ref.version);
  }

  private requireNode(id: string): ProvenanceNode {
    const node = this.nodes.get(id);
    if (node === undefined) throw new Error('unknown node');
    return node;
  }

  private requireCapsule(ref: CapsuleRef): string {
    const id = this.refToId(ref);
    if (this.requireNode(id).kind !== 'capsule') throw new Error('not a capsule');
    return id;
  }

  // True when `target` can be reached from `start` over edges of one kind.
  private reaches(start: string, target: string, kind: EdgeKind): boolean {
    const stack = [start];
    const seen = new Set<string>([start]);
    while (stack.length > 0) {
      const id = stack.pop() as string;
      if (id === target) return true;
      for (const edge of this.outEdges.get(id) ?? []) {
        if (edge.kind !== kind || seen.has(edge.to)) continue;
        seen.add(edge.to);
        stack.push(edge.to);
      }
    }
    return false;
  }

  private walk(start: string, direction: 'up' | 'down', limits: TraversalLimits): Walk {
    const visited = new Map<string, number>([[start, 0]]);
    const queue = [start];
    let truncated: Walk['truncated'];
    for (let head = 0; head < queue.length; head += 1) {
      const id = queue[head] as string;
      const depth = visited.get(id) as number;
      const edges = (direction === 'up' ? this.outEdges : this.inEdges).get(id) ?? [];
      for (const edge of edges) {
        if (edge.kind !== 'derived_from') continue;
        const next = direction === 'up' ? edge.to : edge.from;
        if (visited.has(next)) continue;
        if (depth >= limits.maxDepth) {
          truncated ??= 'depth';
          continue;
        }
        if (visited.size - 1 >= limits.maxNodes) {
          return { visited, truncated: 'nodes' };
        }
        visited.set(next, depth + 1);
        queue.push(next);
      }
    }
    return truncated === undefined ? { visited } : { visited, truncated };
  }

  private ancestryFromWalk(start: string, walk: Walk): AncestryResult {
    const nodes = [...walk.visited.entries()]
      .filter(([id]) => id !== start)
      .map(([id, depth]) => ({ id, depth }));
    const result: AncestryResult = { start, complete: walk.truncated === undefined, nodes };
    if (walk.truncated !== undefined) {
      result.reason = 'limit-exceeded';
      result.limit = walk.truncated;
    }
    return result;
  }

  private rootsOf(start: string, limits: TraversalLimits): RootsResult {
    const walk = this.walk(start, 'up', limits);
    const roots: string[] = [];
    for (const id of walk.visited.keys()) {
      const hasParent = (this.outEdges.get(id) ?? []).some(edge => edge.kind === 'derived_from');
      if (!hasParent) roots.push(id);
    }
    // When the walk was cut short, frontier nodes that still have parents are
    // not roots; only true origins found so far are listed.
    const result: RootsResult = { roots: roots.sort(), complete: walk.truncated === undefined };
    if (walk.truncated !== undefined) result.reason = 'limit-exceeded';
    return result;
  }

  private classifyConflict(capsuleId: string, otherId: string): Conflict {
    const a = this.requireNode(capsuleId);
    const b = this.requireNode(otherId);
    const differences = compareCapsules(a, b);
    if (differences.length > 0) {
      return {
        capsule: capsuleId,
        other: otherId,
        status: 'explained_by_environment',
        differences,
        reason: `declared applicability differs in ${differences.map(item => item.field).join(', ')}`,
      };
    }
    const comparable = hasComparableFields(a) && hasComparableFields(b);
    return {
      capsule: capsuleId,
      other: otherId,
      status: 'unresolved',
      differences,
      reason: comparable
        ? 'same declared environment and validity; a distinguishing experiment is needed'
        : 'no comparable environment or validity fields declared',
    };
  }
}

function pick<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return value === undefined ? {} : ({ [key]: value } as { [P in K]?: V });
}

function pushTo(map: Map<string, ProvenanceEdge[]>, key: string, edge: ProvenanceEdge): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [edge]);
  else list.push(edge);
}

function compareKeys(a: string | number, b: string | number): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b));
}

function hasComparableFields(node: ProvenanceNode): boolean {
  return node.environment !== undefined || node.applicability !== undefined || node.validity !== undefined;
}

function compareCapsules(a: ProvenanceNode, b: ProvenanceNode): ConflictDifference[] {
  const differences: ConflictDifference[] = [];
  const envA = a.environment ?? {};
  const envB = b.environment ?? {};
  for (const key of sortedUnique([...Object.keys(envA), ...Object.keys(envB)])) {
    const left = envA[key];
    const right = envB[key];
    // A field declared by only one side says nothing about the other.
    if (left === undefined || right === undefined || left === right) continue;
    differences.push({ field: `environment.${key}`, a: String(left), b: String(right) });
  }

  const appA = a.applicability;
  const appB = b.applicability;
  for (const key of ['domain', 'read_write_class'] as const) {
    const left = appA?.[key];
    const right = appB?.[key];
    if (left !== undefined && right !== undefined && left !== right) {
      differences.push({ field: `applicability.${key}`, a: left, b: right });
    }
  }
  for (const key of ['required_conditions', 'forbidden_conditions'] as const) {
    const left = appA?.[key];
    const right = appB?.[key];
    if (left !== undefined && right !== undefined && !sameSet(left, right)) {
      differences.push({
        field: `applicability.${key}`,
        a: sortedUnique(left).join(','),
        b: sortedUnique(right).join(','),
      });
    }
  }

  if (a.validity !== undefined && b.validity !== undefined && windowsDisjoint(a.validity, b.validity)) {
    differences.push({ field: 'validity', a: describeWindow(a.validity), b: describeWindow(b.validity) });
  }
  return differences;
}

function windowsDisjoint(a: CapsuleValidity, b: CapsuleValidity): boolean {
  const aStart = a.valid_from === undefined ? -Infinity : Date.parse(a.valid_from);
  const aEnd = a.expires_at === undefined ? Infinity : Date.parse(a.expires_at);
  const bStart = b.valid_from === undefined ? -Infinity : Date.parse(b.valid_from);
  const bEnd = b.expires_at === undefined ? Infinity : Date.parse(b.expires_at);
  return aEnd < bStart || bEnd < aStart;
}

function describeWindow(window: CapsuleValidity): string {
  return `${window.valid_from ?? '-'}..${window.expires_at ?? '-'}`;
}
