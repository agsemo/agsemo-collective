import { isApplicable, type Access, type Capsule, type Context } from './memory.mts';

// Deterministic selection pipeline (spec 9.1, 9.3): authorization, exact filters,
// lexical ranking, evidence quality, cost estimation, decision. No randomness, no
// network, no clock except the optional `now` supplied by the caller.

export type CandidateState =
  | 'candidate'
  | 'quarantined'
  | 'tested'
  | 'published'
  | 'disputed'
  | 'stale'
  | 'revoked'
  | 'superseded';
export type Action = 'reuse' | 'revalidate' | 'buy' | 'explore' | 'abstain';
export type EvidenceTier = 'independent' | 'heldout' | 'reproduced' | 'unproven';
export type StageName =
  | 'authorization'
  | 'exact-filters'
  | 'lexical-ranking'
  | 'evidence-quality'
  | 'cost-estimation'
  | 'decision';

export interface EvidenceCounts {
  self_reported: number;
  reproduced: number;
  heldout: number;
  independent_operator: number;
}

export interface Candidate {
  capsule: Capsule;
  state: CandidateState;
  evidence: EvidenceCounts;
  independentLines: number;
  unresolvedConflict: boolean;
  rights: { use: boolean; share: boolean };
  description?: string;
  outcomes?: { positive: number; negative: number };
}

export interface TaskContext {
  access: Access;
  purpose: string;
  environment: Context;
  query: string;
  impact: 'low' | 'high';
  now?: Date;
}

export interface Economics {
  exploreCostEstimate: number | null;
  revalidateCostEstimate: number | null;
  purchase: { available: boolean; maxCost: number | null; payloadPublicSafe: boolean };
  budgetRemaining: number;
  killSwitch: boolean;
}

export interface StageRemoval {
  capsule_id: string;
  version: number;
  reasons: string[];
}

export interface StageTrace {
  stage: StageName;
  considered: number;
  kept: number;
  // Only authorized candidates are ever named; unauthorized ones are counted here.
  hidden: number;
  removed: StageRemoval[];
  notes: string[];
}

export interface RankedEntry {
  capsule_id: string;
  version: number;
  state: CandidateState;
  lexicalScore: number;
  evidenceTier: EvidenceTier;
  independentLines: number;
  usable: boolean;
  blockers: string[];
  outcomes?: { positive: number; negative: number };
}

export interface CostSummary {
  explore: number | null;
  revalidate: number | null;
  buy: number | null;
  budgetRemaining: number;
  affordable: { explore: boolean; revalidate: boolean; buy: boolean };
}

export interface Selection {
  action: Action;
  capsule?: { capsule_id: string; version: number };
  reasons: string[];
  stages: StageTrace[];
  // Candidates that passed every exact filter, best first.
  ranked: RankedEntry[];
  // Candidates that match the domain but need a fresh check before any use.
  revalidation: RankedEntry[];
  costs: CostSummary;
  hiddenCount: number;
}

const STATES: readonly CandidateState[] = [
  'candidate',
  'quarantined',
  'tested',
  'published',
  'disputed',
  'stale',
  'revoked',
  'superseded',
];
const TIER_WEIGHT: Record<EvidenceTier, number> = { independent: 3, heldout: 2, reproduced: 1, unproven: 0 };
const FAR_FUTURE = '9999-12-31T00:00:00.000Z';

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function validateCandidate(candidate: Candidate): void {
  const capsule = candidate?.capsule;
  if (
    !capsule ||
    !isText(capsule.capsule_id) ||
    !Number.isSafeInteger(capsule.version) ||
    capsule.version < 1 ||
    !isText(capsule.scope?.tenant) ||
    !isText(capsule.scope?.collective) ||
    !capsule.environment ||
    !capsule.applicability ||
    typeof capsule.validity?.expires_at !== 'string'
  ) {
    throw new Error('Invalid candidate');
  }
  const evidence = candidate.evidence;
  if (
    !STATES.includes(candidate.state) ||
    !evidence ||
    !isCount(evidence.self_reported) ||
    !isCount(evidence.reproduced) ||
    !isCount(evidence.heldout) ||
    !isCount(evidence.independent_operator) ||
    !isCount(candidate.independentLines) ||
    typeof candidate.unresolvedConflict !== 'boolean' ||
    typeof candidate.rights?.use !== 'boolean' ||
    typeof candidate.rights?.share !== 'boolean' ||
    (candidate.description !== undefined && typeof candidate.description !== 'string')
  ) {
    throw new Error('Invalid candidate');
  }
  const outcomes = candidate.outcomes;
  if (outcomes !== undefined && (!isCount(outcomes.positive) || !isCount(outcomes.negative))) {
    throw new Error('Invalid candidate');
  }
}

function validateTask(task: TaskContext): void {
  const env = task?.environment;
  if (
    !isText(task?.access?.tenant) ||
    !isText(task.access.collective) ||
    !isText(task.purpose) ||
    typeof task.query !== 'string' ||
    (task.impact !== 'low' && task.impact !== 'high') ||
    !env ||
    !isText(env.domain) ||
    !isText(env.contract_digest) ||
    !isText(env.contract_version) ||
    !isText(env.runner_fingerprint) ||
    !isText(env.capability_fingerprint) ||
    (task.now !== undefined && !(task.now instanceof Date && Number.isFinite(task.now.getTime())))
  ) {
    throw new Error('Invalid task');
  }
}

function validateEconomics(economics: Economics): void {
  const nullableCost = (value: unknown): boolean => value === null || isCount(value);
  if (
    !economics ||
    !nullableCost(economics.exploreCostEstimate) ||
    !nullableCost(economics.revalidateCostEstimate) ||
    !economics.purchase ||
    typeof economics.purchase.available !== 'boolean' ||
    typeof economics.purchase.payloadPublicSafe !== 'boolean' ||
    !nullableCost(economics.purchase.maxCost) ||
    !isCount(economics.budgetRemaining) ||
    typeof economics.killSwitch !== 'boolean'
  ) {
    throw new Error('Invalid economics');
  }
}

function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

function lexicalScore(query: Set<string>, candidate: Candidate): number {
  if (query.size === 0) return 0;
  const claim = (candidate.capsule as { claim?: unknown }).claim;
  const text = [candidate.description, typeof claim === 'string' ? claim : undefined].filter(Boolean).join(' ');
  const words = tokens(text);
  let hits = 0;
  for (const word of query) if (words.has(word)) hits += 1;
  return hits / query.size;
}

function evidenceTier(evidence: EvidenceCounts): EvidenceTier {
  if (evidence.independent_operator > 0) return 'independent';
  if (evidence.heldout > 0) return 'heldout';
  if (evidence.reproduced > 0) return 'reproduced';
  return 'unproven';
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function compareLexical(a: Scored, b: Scored): number {
  return (
    b.lexicalScore - a.lexicalScore ||
    compareText(a.candidate.capsule.capsule_id, b.candidate.capsule.capsule_id) ||
    a.candidate.capsule.version - b.candidate.capsule.version
  );
}

function compareFinal(a: Scored, b: Scored): number {
  return (
    TIER_WEIGHT[b.tier] - TIER_WEIGHT[a.tier] ||
    b.candidate.independentLines - a.candidate.independentLines ||
    compareLexical(a, b)
  );
}

interface Scored {
  candidate: Candidate;
  lexicalScore: number;
  tier: EvidenceTier;
  blockers: string[];
  softReasons: string[];
}

const refOf = (candidate: Candidate): { capsule_id: string; version: number } => ({
  capsule_id: candidate.capsule.capsule_id,
  version: candidate.capsule.version,
});

function entryOf(scored: Scored, usable: boolean): RankedEntry {
  const entry: RankedEntry = {
    ...refOf(scored.candidate),
    state: scored.candidate.state,
    lexicalScore: scored.lexicalScore,
    evidenceTier: scored.tier,
    independentLines: scored.candidate.independentLines,
    usable,
    blockers: [...scored.softReasons, ...scored.blockers],
  };
  if (scored.candidate.outcomes) entry.outcomes = { ...scored.candidate.outcomes };
  return entry;
}

function purposeAllowed(capsule: Capsule, purpose: string): boolean {
  // Absent list means no purpose restriction beyond the collective grant.
  const allowed = capsule.scope.allowed_purposes;
  if (allowed === undefined) return true;
  return Array.isArray(allowed) && allowed.includes(purpose);
}

interface Classified {
  hard: string[];
  soft: string[];
}

function classify(candidate: Candidate, task: TaskContext, now: number): Classified {
  const { capsule } = candidate;
  const env = task.environment;
  const hard: string[] = [];
  const soft: string[] = [];

  if (capsule.environment.domain !== env.domain || capsule.applicability.domain !== env.domain) hard.push('domain-mismatch');
  if (capsule.environment.runner_fingerprint !== env.runner_fingerprint) hard.push('runner-mismatch');
  if (capsule.environment.capability_fingerprint !== env.capability_fingerprint) hard.push('capability-mismatch');
  const rwClass = capsule.applicability.read_write_class;
  if (rwClass && rwClass !== env.read_write_class) hard.push('read-write-class-mismatch');
  const conditions = env.conditions ?? [];
  if ((capsule.applicability.forbidden_conditions ?? []).some(c => conditions.includes(c))) hard.push('forbidden-condition');
  if (!(capsule.applicability.required_conditions ?? []).every(c => conditions.includes(c))) hard.push('required-condition-missing');
  if (!candidate.rights.use) hard.push('rights-use-denied');

  switch (candidate.state) {
    case 'published':
      break;
    case 'disputed':
      soft.push('disputed');
      break;
    case 'stale':
      soft.push('stale');
      break;
    case 'revoked':
      hard.push('revoked');
      break;
    case 'superseded':
      hard.push('superseded');
      break;
    default:
      hard.push('not-published');
  }

  const expiry = Date.parse(capsule.validity.expires_at);
  if (!Number.isFinite(expiry)) hard.push('invalid-expiry');
  else if (expiry <= now) soft.push('expired');

  // Contract drift is recoverable only by revalidation, never by reuse.
  if (
    capsule.environment.contract_digest !== env.contract_digest ||
    capsule.environment.contract_version !== env.contract_version
  ) {
    soft.push('contract-mismatch');
  }

  if (hard.length === 0 && !soft.includes('contract-mismatch')) {
    // Defense in depth: the shared applicability check must agree. Expiry is judged
    // above against the task clock, so it is neutralised here.
    const neutral = { ...capsule, validity: { ...capsule.validity, expires_at: FAR_FUTURE } };
    if (!isApplicable(neutral, env)) hard.push('not-applicable');
  }
  return { hard, soft };
}

export function selectAction(candidates: Candidate[], task: TaskContext, economics: Economics): Selection {
  if (!Array.isArray(candidates)) throw new Error('Invalid candidates');
  candidates.forEach(validateCandidate);
  validateTask(task);
  validateEconomics(economics);
  const now = (task.now ?? new Date()).getTime();
  const stages: StageTrace[] = [];

  // 1. Authorization. Foreign or purpose-denied candidates are only counted.
  const authorized: Candidate[] = [];
  let hiddenCount = 0;
  for (const candidate of candidates) {
    const { scope } = candidate.capsule;
    const inScope = scope.tenant === task.access.tenant && scope.collective === task.access.collective;
    if (inScope && purposeAllowed(candidate.capsule, task.purpose)) authorized.push(candidate);
    else hiddenCount += 1;
  }
  stages.push({
    stage: 'authorization',
    considered: candidates.length,
    kept: authorized.length,
    hidden: hiddenCount,
    removed: [],
    notes: [`${hiddenCount} candidate(s) hidden by tenant, collective or purpose`],
  });

  // 2. Exact filters.
  const removedByFilters: StageRemoval[] = [];
  const exact: Candidate[] = [];
  const nearMiss: Array<{ candidate: Candidate; soft: string[] }> = [];
  for (const candidate of authorized) {
    const { hard, soft } = classify(candidate, task, now);
    if (hard.length > 0) removedByFilters.push({ ...refOf(candidate), reasons: hard });
    else if (soft.length > 0) nearMiss.push({ candidate, soft });
    else exact.push(candidate);
  }
  stages.push({
    stage: 'exact-filters',
    considered: authorized.length,
    kept: exact.length,
    hidden: 0,
    removed: removedByFilters,
    notes: [`${nearMiss.length} candidate(s) set aside for revalidation only`],
  });

  // 3. Lexical ranking, applied to each surviving pool separately so that text
  // similarity can never move a set-aside candidate into the reusable pool.
  const query = tokens(task.query);
  const score = (candidate: Candidate, softReasons: string[]): Scored => ({
    candidate,
    lexicalScore: lexicalScore(query, candidate),
    tier: evidenceTier(candidate.evidence),
    blockers: [],
    softReasons,
  });
  const exactScored = exact.map(candidate => score(candidate, [])).sort(compareLexical);
  const nearScored = nearMiss.map(item => score(item.candidate, item.soft)).sort(compareLexical);
  stages.push({
    stage: 'lexical-ranking',
    considered: exact.length,
    kept: exact.length,
    hidden: 0,
    removed: [],
    notes: exactScored.map(s => `${s.candidate.capsule.capsule_id}@${s.candidate.capsule.version}=${s.lexicalScore.toFixed(3)}`),
  });

  // 4. Evidence quality and provenance.
  const removedByEvidence: StageRemoval[] = [];
  for (const scored of [...exactScored, ...nearScored]) {
    if (scored.tier === 'unproven') scored.blockers.push('self-reported-only');
    if (scored.candidate.unresolvedConflict) scored.blockers.push('unresolved-conflict');
    if (scored.blockers.length > 0) {
      removedByEvidence.push({ ...refOf(scored.candidate), reasons: [...scored.blockers] });
    }
  }
  exactScored.sort(compareFinal);
  nearScored.sort(compareFinal);
  const reusable = exactScored.filter(s => s.blockers.length === 0);
  stages.push({
    stage: 'evidence-quality',
    considered: exactScored.length + nearScored.length,
    kept: reusable.length,
    hidden: 0,
    removed: removedByEvidence,
    notes: ['order: evidence tier, independent provenance lines, lexical score, capsule id, version'],
  });

  const ranked = exactScored.map(s => entryOf(s, s.blockers.length === 0));
  // A conflict does not discard knowledge, it demands a fresh check. Self-reported
  // evidence alone never qualifies, even for revalidation.
  const revalidationPool = [
    ...nearScored.filter(s => !s.blockers.includes('self-reported-only')),
    ...exactScored.filter(s => s.blockers.length === 1 && s.blockers[0] === 'unresolved-conflict'),
  ].sort(compareFinal);
  const revalidation = nearScored.map(s => entryOf(s, !s.blockers.includes('self-reported-only')));

  // 5. Cost estimation.
  const budget = economics.budgetRemaining;
  const fits = (cost: number | null): boolean => cost !== null && cost <= budget;
  const purchaseCost = economics.purchase.available ? economics.purchase.maxCost : null;
  const costs: CostSummary = {
    explore: economics.exploreCostEstimate,
    revalidate: economics.revalidateCostEstimate,
    buy: purchaseCost,
    budgetRemaining: budget,
    affordable: {
      explore: fits(economics.exploreCostEstimate),
      revalidate: fits(economics.revalidateCostEstimate),
      buy: fits(purchaseCost),
    },
  };
  stages.push({
    stage: 'cost-estimation',
    considered: 0,
    kept: 0,
    hidden: 0,
    removed: [],
    notes: [
      `explore=${costs.explore ?? 'unknown'}`,
      `revalidate=${costs.revalidate ?? 'unknown'}`,
      `buy=${costs.buy ?? 'unknown'}`,
      `budget=${budget}`,
    ],
  });

  // 6. Decision.
  const finish = (action: Action, reasons: string[], target?: Candidate): Selection => {
    stages.push({
      stage: 'decision',
      considered: candidates.length,
      kept: target ? 1 : 0,
      hidden: 0,
      removed: [],
      notes: [action, ...reasons],
    });
    const result: Selection = { action, reasons, stages, ranked, revalidation, costs, hiddenCount };
    if (target) result.capsule = refOf(target);
    return result;
  };

  const best = reusable[0];
  if (best) {
    return finish('reuse', ['published-applicable', `evidence-${best.tier}`], best.candidate);
  }

  const reasons: string[] = ['no-reusable-knowledge'];
  const nearBest = revalidationPool[0];
  if (nearBest) {
    const causes = [...nearBest.softReasons, ...nearBest.blockers];
    if (task.impact === 'high') {
      return finish('abstain', ['high-impact-requires-fresh-verification', ...causes]);
    }
    if (economics.revalidateCostEstimate === null || costs.affordable.revalidate) {
      return finish('revalidate', ['revalidation-required', ...causes], nearBest.candidate);
    }
    reasons.push('revalidation-over-budget');
  }

  if (economics.purchase.available) {
    if (economics.purchase.maxCost === null) return finish('abstain', [...reasons, 'approval-required']);
    if (economics.killSwitch) reasons.push('kill-switch');
    else if (!economics.purchase.payloadPublicSafe) reasons.push('payload-not-public-safe');
    else if (!costs.affordable.buy) reasons.push('purchase-over-budget');
    else return finish('buy', ['no-usable-knowledge', 'purchase-within-budget']);
  }

  if (economics.exploreCostEstimate === null) return finish('abstain', [...reasons, 'explore-cost-unknown']);
  if (!costs.affordable.explore) return finish('abstain', [...reasons, 'explore-over-budget']);
  return finish('explore', ['no-usable-knowledge', 'exploration-within-budget']);
}
