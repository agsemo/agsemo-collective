// PACT: acquisition policy, budget reservation and purchase lifecycle.
//
// Everything here is in-memory, deterministic and free of network access. The
// policy engine decides, the budget book reserves, and a separate signer or
// HTTP worker (not part of this module) performs the external call. A model may
// propose a purchase; nothing in a request's free text can change a decision.
import {createHash, randomUUID} from 'node:crypto';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class PactError extends Error {
  readonly code: string;
  readonly detail: string | undefined;

  constructor(code: string, detail?: string) {
    super(code);
    this.name = 'PactError';
    this.code = code;
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// Money: atomic units as bigint inside, decimal strings on the wire
// ---------------------------------------------------------------------------

export type Environment = 'local' | 'testnet' | 'production';

export interface Unit {
  readonly network: string;
  readonly asset: string;
  readonly decimals: number;
  readonly environment: Environment;
}

/** Wire form: an integer string of atomic units plus the unit it is measured in. */
export interface Amount extends Unit {
  readonly value: string;
}

/** Internal form. Never exchanged directly because JSON cannot carry bigint. */
export interface Money extends Unit {
  readonly atomic: bigint;
}

const ENVIRONMENTS: readonly Environment[] = ['local', 'testnet', 'production'];
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const TEXT_PATTERN = /^[^\u0000-\u001f\u007f]{1,200}$/;
const ATOMIC_PATTERN = /^(0|[1-9][0-9]{0,38})$/;

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertUnit(unit: unknown): asserts unit is Unit {
  if (!isPlain(unit)) throw new PactError('INVALID_UNIT');
  if (typeof unit.network !== 'string' || !NAME_PATTERN.test(unit.network)) throw new PactError('INVALID_UNIT', 'network');
  if (typeof unit.asset !== 'string' || !NAME_PATTERN.test(unit.asset)) throw new PactError('INVALID_UNIT', 'asset');
  if (!Number.isInteger(unit.decimals) || (unit.decimals as number) < 0 || (unit.decimals as number) > 36) {
    throw new PactError('INVALID_UNIT', 'decimals');
  }
  if (!ENVIRONMENTS.includes(unit.environment as Environment)) throw new PactError('INVALID_UNIT', 'environment');
}

function unitOf(source: Unit): Unit {
  return Object.freeze({
    network: source.network,
    asset: source.asset,
    decimals: source.decimals,
    environment: source.environment,
  });
}

/** Identity of a unit for reporting and rail lookup. Decimals are compared separately. */
export function unitKey(unit: Unit): string {
  return `${unit.environment}|${unit.network}|${unit.asset}`;
}

export function sameUnit(a: Unit, b: Unit): boolean {
  return a.network === b.network && a.asset === b.asset && a.decimals === b.decimals && a.environment === b.environment;
}

/** Parses a non-negative integer string of atomic units. No sign, exponent, fraction or padding. */
export function parseAmount(value: unknown, unit: Unit): Money {
  assertUnit(unit);
  if (typeof value !== 'string' || !ATOMIC_PATTERN.test(value)) throw new PactError('INVALID_AMOUNT');
  return Object.freeze({...unitOf(unit), atomic: BigInt(value)});
}

/** Decimal string of atomic units, the only form that is exchanged. */
export function formatAmount(money: Money): string {
  if (typeof money.atomic !== 'bigint' || money.atomic < 0n) throw new PactError('INVALID_AMOUNT');
  return money.atomic.toString(10);
}

export function toWire(money: Money): Amount {
  return Object.freeze({...unitOf(money), value: formatAmount(money)});
}

export function fromWire(amount: Amount): Money {
  return parseAmount(amount.value, amount);
}

/** Human-readable rendering, for display only. Never parsed back. */
export function formatDisplay(money: Money): string {
  const digits = formatAmount(money).padStart(money.decimals + 1, '0');
  const split = digits.length - money.decimals;
  const whole = digits.slice(0, split);
  const fraction = digits.slice(split);
  return `${fraction ? `${whole}.${fraction}` : whole} ${money.asset} (${money.environment}, ${money.network})`;
}

function assertSameUnit(a: Money, b: Money): void {
  if (!sameUnit(a, b)) throw new PactError('UNIT_MISMATCH');
}

export function addMoney(a: Money, b: Money): Money {
  assertSameUnit(a, b);
  return Object.freeze({...unitOf(a), atomic: a.atomic + b.atomic});
}

export function subtractMoney(a: Money, b: Money): Money {
  assertSameUnit(a, b);
  if (b.atomic > a.atomic) throw new PactError('NEGATIVE_AMOUNT');
  return Object.freeze({...unitOf(a), atomic: a.atomic - b.atomic});
}

export function compareMoney(a: Money, b: Money): -1 | 0 | 1 {
  assertSameUnit(a, b);
  return a.atomic < b.atomic ? -1 : a.atomic > b.atomic ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Policy engine
// ---------------------------------------------------------------------------

export interface RailConfig {
  /** Pinned network, asset, decimals and environment. Decimals come from here, never from a request. */
  readonly unit: Unit;
  readonly maxPerRequest: string;
  readonly limits: BudgetLimits;
  readonly tenantLimits?: Readonly<Record<string, Partial<BudgetLimits>>>;
}

export interface PolicyConfig {
  readonly approvedIntents: readonly string[];
  readonly allowedRecipients: readonly string[];
  readonly rails: readonly Pick<RailConfig, 'unit' | 'maxPerRequest'>[];
}

/** An amount as proposed by a requester. Decimals are optional and must agree with the pinned rail. */
export interface AmountInput {
  readonly value: string;
  readonly network: string;
  readonly asset: string;
  readonly environment: Environment;
  readonly decimals?: number;
}

export interface PolicyRequest {
  readonly tenant: string;
  readonly intent: string;
  readonly recipient: string;
  readonly classification: string;
  /** null or undefined means the maximum cost is unknown. */
  readonly maxCost?: AmountInput | null;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
}

export interface PolicyContext {
  readonly now: number;
  readonly killSwitch: {readonly global: boolean; readonly tenants: readonly string[]};
}

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly reasons: readonly string[];
}

export class PolicyEngine {
  readonly #intents: ReadonlySet<string>;
  readonly #recipients: ReadonlySet<string>;
  readonly #rails: ReadonlyMap<string, {unit: Unit; maxPerRequest: bigint}>;

  constructor(config: PolicyConfig) {
    if (!isPlain(config) || !Array.isArray(config.approvedIntents) || !Array.isArray(config.allowedRecipients) || !Array.isArray(config.rails)) {
      throw new PactError('INVALID_CONFIG');
    }
    this.#intents = new Set(config.approvedIntents.map(assertText));
    this.#recipients = new Set(config.allowedRecipients.map(assertText));
    const rails = new Map<string, {unit: Unit; maxPerRequest: bigint}>();
    for (const rail of config.rails) {
      assertUnit(rail.unit);
      const key = unitKey(rail.unit);
      if (rails.has(key)) throw new PactError('INVALID_CONFIG', 'duplicate rail');
      rails.set(key, {unit: unitOf(rail.unit), maxPerRequest: parseAmount(rail.maxPerRequest, rail.unit).atomic});
    }
    if (rails.size === 0) throw new PactError('INVALID_CONFIG', 'no rails');
    this.#rails = rails;
  }

  /** Only the typed fields below are read. Extra fields, including free text, have no influence. */
  evaluate(request: PolicyRequest, context: PolicyContext): PolicyDecision {
    if (!isPlain(request) || !isPlain(context) || !isPlain(context.killSwitch)) throw new PactError('INVALID_REQUEST');
    const reasons = new Set<string>();
    const tenantOk = typeof request.tenant === 'string' && ID_PATTERN.test(request.tenant);
    if (!tenantOk) reasons.add('invalid-tenant');
    if (!Number.isFinite(context.now)) throw new PactError('INVALID_CONTEXT');

    if (context.killSwitch.global === true) reasons.add('kill-switch-global');
    if (tenantOk && Array.isArray(context.killSwitch.tenants) && context.killSwitch.tenants.includes(request.tenant)) {
      reasons.add('kill-switch-tenant');
    }
    if (typeof request.intent !== 'string' || !this.#intents.has(request.intent)) reasons.add('intent-not-approved');
    if (request.classification !== 'public-safe') reasons.add('classification-not-public-safe');
    if (typeof request.recipient !== 'string' || !this.#recipients.has(request.recipient)) reasons.add('recipient-not-allowed');

    const cost = request.maxCost;
    if (cost === null || cost === undefined) {
      reasons.add('approval-required');
    } else {
      this.#checkCost(cost, reasons);
    }

    if (typeof request.expiresAt !== 'number' || !Number.isFinite(request.expiresAt)) {
      reasons.add('invalid-expiry');
    } else if (request.expiresAt <= context.now) {
      reasons.add('expired');
    }

    const list = [...reasons];
    return Object.freeze({allowed: list.length === 0, reasons: Object.freeze(list)});
  }

  #checkCost(cost: AmountInput, reasons: Set<string>): void {
    if (!isPlain(cost) || typeof cost.network !== 'string' || typeof cost.asset !== 'string') {
      reasons.add('network-asset-mismatch');
      return;
    }
    const rail = this.#rails.get(`${cost.environment}|${cost.network}|${cost.asset}`);
    if (!rail || (cost.decimals !== undefined && cost.decimals !== rail.unit.decimals)) {
      reasons.add('network-asset-mismatch');
      return;
    }
    if (typeof cost.value !== 'string' || !ATOMIC_PATTERN.test(cost.value)) {
      reasons.add('invalid-amount');
      return;
    }
    if (BigInt(cost.value) > rail.maxPerRequest) reasons.add('exceeds-request-maximum');
  }
}

function assertText(value: unknown): string {
  if (typeof value !== 'string' || !TEXT_PATTERN.test(value)) throw new PactError('INVALID_CONFIG');
  return value;
}

// ---------------------------------------------------------------------------
// Budget book
// ---------------------------------------------------------------------------

export interface BudgetLimits {
  readonly tenantDay: string;
  readonly agentDay: string;
  readonly task: string;
  readonly purchase: string;
  readonly request: string;
}

export type BudgetLevel = 'tenant_day' | 'agent_day' | 'task' | 'purchase' | 'request';

export interface BudgetScope {
  readonly tenant: string;
  readonly agent: string;
  readonly task: string;
  readonly purchase: string;
  /** UTC calendar day, YYYY-MM-DD. */
  readonly day: string;
  readonly reservationId: string;
}

export interface BudgetUsage {
  readonly limit: bigint;
  readonly settled: bigint;
  readonly reserved: bigint;
}

interface BudgetAccount {
  settled: bigint;
  reserved: bigint;
}

interface BudgetReservation {
  readonly id: string;
  readonly keys: readonly string[];
  readonly maximum: bigint;
  state: 'active' | 'settled' | 'released';
  spent: bigint;
}

const LEVELS: readonly BudgetLevel[] = ['tenant_day', 'agent_day', 'task', 'purchase', 'request'];
const LIMIT_FIELD: Readonly<Record<BudgetLevel, keyof BudgetLimits>> = {
  tenant_day: 'tenantDay',
  agent_day: 'agentDay',
  task: 'task',
  purchase: 'purchase',
  request: 'request',
};

function accountKey(level: BudgetLevel, scope: Partial<BudgetScope>): string {
  switch (level) {
    case 'tenant_day':
      return `tenant_day|${scope.tenant}|${scope.day}`;
    case 'agent_day':
      return `agent_day|${scope.tenant}|${scope.agent}|${scope.day}`;
    case 'task':
      return `task|${scope.tenant}|${scope.task}`;
    case 'purchase':
      return `purchase|${scope.tenant}|${scope.purchase}`;
    case 'request':
      return `request|${scope.reservationId}`;
  }
}

/**
 * Reserves against every budget level or none of them. All checks and writes
 * happen inside one synchronous call, so overlapping async callers cannot
 * interleave between the check and the write.
 */
export class BudgetBook {
  readonly #unit: Unit;
  readonly #limits: Readonly<Record<BudgetLevel, bigint>>;
  readonly #overrides = new Map<string, Readonly<Record<BudgetLevel, bigint>>>();
  readonly #accounts = new Map<string, BudgetAccount>();
  readonly #reservations = new Map<string, BudgetReservation>();

  constructor(unit: Unit, limits: BudgetLimits, tenantLimits: Readonly<Record<string, Partial<BudgetLimits>>> = {}) {
    assertUnit(unit);
    this.#unit = unitOf(unit);
    this.#limits = this.#parseLimits(limits);
    for (const [tenant, partial] of Object.entries(tenantLimits)) {
      this.#overrides.set(tenant, this.#parseLimits({...limits, ...partial}));
    }
  }

  get unit(): Unit {
    return this.#unit;
  }

  reserve(scope: BudgetScope, maximum: Money): void {
    if (!isPlain(scope)) throw new PactError('INVALID_REQUEST');
    for (const field of ['tenant', 'agent', 'task', 'purchase', 'day', 'reservationId'] as const) {
      if (typeof scope[field] !== 'string' || scope[field].length === 0) throw new PactError('INVALID_REQUEST', field);
    }
    assertSameUnit({...this.#unit, atomic: 0n}, maximum);
    if (this.#reservations.has(scope.reservationId)) throw new PactError('DUPLICATE_RESERVATION');

    const limits = this.#overrides.get(scope.tenant) ?? this.#limits;
    const planned: {key: string; level: BudgetLevel}[] = [];
    for (const level of LEVELS) {
      const key = accountKey(level, scope);
      const account = this.#accounts.get(key) ?? {settled: 0n, reserved: 0n};
      if (account.settled + account.reserved + maximum.atomic > limits[level]) {
        throw new PactError('BUDGET_EXCEEDED', level);
      }
      planned.push({key, level});
    }
    // Every level passed: now write.
    for (const {key} of planned) {
      const account = this.#accounts.get(key) ?? {settled: 0n, reserved: 0n};
      account.reserved += maximum.atomic;
      this.#accounts.set(key, account);
    }
    this.#reservations.set(scope.reservationId, {
      id: scope.reservationId,
      keys: planned.map(item => item.key),
      maximum: maximum.atomic,
      state: 'active',
      spent: 0n,
    });
  }

  /** Converts the hold into spend. Only the proven unused remainder (maximum - actual) is released. */
  settle(reservationId: string, actual: Money): void {
    const reservation = this.#activeReservation(reservationId);
    assertSameUnit({...this.#unit, atomic: 0n}, actual);
    for (const key of reservation.keys) {
      const account = this.#account(key);
      account.reserved -= reservation.maximum;
      account.settled += actual.atomic;
    }
    reservation.state = 'settled';
    reservation.spent = actual.atomic;
  }

  /** Releases the whole hold. Only for proven non-use. */
  release(reservationId: string): void {
    const reservation = this.#activeReservation(reservationId);
    for (const key of reservation.keys) this.#account(key).reserved -= reservation.maximum;
    reservation.state = 'released';
  }

  /** Corrects an already settled amount when better evidence arrives. */
  adjustSettled(reservationId: string, actual: Money): void {
    const reservation = this.#reservations.get(reservationId);
    if (!reservation || reservation.state !== 'settled') throw new PactError('INVALID_TRANSITION');
    assertSameUnit({...this.#unit, atomic: 0n}, actual);
    for (const key of reservation.keys) {
      const account = this.#account(key);
      account.settled = account.settled - reservation.spent + actual.atomic;
    }
    reservation.spent = actual.atomic;
  }

  reservationState(reservationId: string): 'active' | 'settled' | 'released' | undefined {
    return this.#reservations.get(reservationId)?.state;
  }

  usage(level: BudgetLevel, scope: Partial<BudgetScope>): BudgetUsage {
    const account = this.#accounts.get(accountKey(level, scope)) ?? {settled: 0n, reserved: 0n};
    const limits = (scope.tenant !== undefined ? this.#overrides.get(scope.tenant) : undefined) ?? this.#limits;
    return Object.freeze({limit: limits[level], settled: account.settled, reserved: account.reserved});
  }

  #parseLimits(limits: BudgetLimits): Readonly<Record<BudgetLevel, bigint>> {
    const parsed = {} as Record<BudgetLevel, bigint>;
    for (const level of LEVELS) parsed[level] = parseAmount(limits[LIMIT_FIELD[level]], this.#unit).atomic;
    return Object.freeze(parsed);
  }

  #activeReservation(id: string): BudgetReservation {
    const reservation = this.#reservations.get(id);
    if (!reservation) throw new PactError('NOT_FOUND');
    if (reservation.state !== 'active') throw new PactError('INVALID_TRANSITION');
    return reservation;
  }

  #account(key: string): BudgetAccount {
    const account = this.#accounts.get(key);
    if (!account) throw new PactError('NOT_FOUND');
    return account;
  }
}

// ---------------------------------------------------------------------------
// State machines
// ---------------------------------------------------------------------------

export type OperationState =
  | 'requested'
  | 'policy_checked'
  | 'reserved'
  | 'dispatched'
  | 'delivered'
  | 'accepted'
  | 'rejected'
  | 'unknown'
  | 'reconciling'
  | 'failed'
  | 'manual_review';

export type PaymentState = 'not_authorized' | 'authorized' | 'submitted' | 'confirmed' | 'credited' | 'unknown';
export type EvidenceState = 'none' | 'receipt_observed' | 'node_verified' | 'epoch_pending' | 'settlement_verified';

// failed -> reserved and unknown/reconciling/manual_review -> reserved are only
// reachable through authorizeRetry, which reserves additional budget first.
const OPERATION_TRANSITIONS: Readonly<Record<OperationState, readonly OperationState[]>> = {
  requested: ['policy_checked', 'failed'],
  policy_checked: ['reserved', 'failed'],
  reserved: ['dispatched', 'failed'],
  dispatched: ['delivered', 'unknown'],
  unknown: ['reconciling', 'reserved'],
  reconciling: ['delivered', 'failed', 'manual_review', 'reserved'],
  manual_review: ['reconciling', 'reserved'],
  failed: ['reserved'],
  delivered: ['accepted', 'rejected'],
  accepted: [],
  rejected: [],
};

const PAYMENT_TRANSITIONS: Readonly<Record<PaymentState, readonly PaymentState[]>> = {
  not_authorized: ['authorized'],
  authorized: ['submitted', 'unknown', 'not_authorized'],
  submitted: ['confirmed', 'unknown', 'not_authorized'],
  confirmed: ['credited'],
  credited: [],
  unknown: ['submitted', 'confirmed', 'not_authorized'],
};

const EVIDENCE_ORDER: readonly EvidenceState[] = ['none', 'receipt_observed', 'node_verified', 'epoch_pending', 'settlement_verified'];
const PAYMENT_CHAIN: readonly PaymentState[] = ['not_authorized', 'authorized', 'submitted', 'confirmed', 'credited'];

// ---------------------------------------------------------------------------
// Pact
// ---------------------------------------------------------------------------

export interface PactConfig {
  readonly approvedIntents: readonly string[];
  readonly allowedRecipients: readonly string[];
  readonly rails: readonly RailConfig[];
  readonly clock?: () => number;
}

export interface PurchaseInput {
  readonly idempotencyKey: string;
  /** Business operation kind, part of the idempotency scope. */
  readonly kind: string;
  readonly agent: string;
  readonly task: string;
  readonly intent: string;
  readonly recipient: string;
  readonly classification: string;
  readonly maxCost?: AmountInput | null;
  readonly expiresAt: number;
  /** Only its hash is kept. */
  readonly payload?: unknown;
}

export interface DeliveryRecord {
  readonly fencingToken: number;
  /** Atomic units actually charged, or null when the provider did not report a cost. */
  readonly actualCost: string | null;
  readonly payment?: 'submitted' | 'confirmed' | 'credited';
  readonly accounting?: EvidenceState;
  /** Opaque. Never interpreted. */
  readonly receiptId?: string;
}

export interface ReconcileEvidence {
  readonly attemptId?: string;
  readonly outcome: 'delivered' | 'not_delivered' | 'indeterminate';
  readonly actualCost?: string;
  /** Must be literally true for not_delivered: the absence of a charge was proven, not assumed. */
  readonly noCharge?: boolean;
  readonly payment?: 'submitted' | 'confirmed' | 'credited';
  readonly accounting?: EvidenceState;
  readonly receiptId?: string;
}

export type KillScope = 'global' | {readonly tenant: string};

export type LedgerKind = 'reserve' | 'settle' | 'release' | 'correction_increase' | 'correction_decrease';

export interface LedgerEntry {
  readonly seq: number;
  readonly at: number;
  readonly tenant: string;
  readonly operationId: string;
  readonly attemptId: string | null;
  readonly reservationId: string;
  readonly kind: LedgerKind;
  readonly amount: Amount;
  readonly note: string;
  /** Sequence number of the entry this one compensates or refines. */
  readonly corrects: number | null;
}

export interface UnitReport {
  readonly network: string;
  readonly asset: string;
  readonly decimals: number;
  readonly environment: Environment;
  readonly label: string;
  /** Reserved and not yet settled or released. Counts against budgets. */
  readonly held: string;
  readonly settled: string;
}

export interface TenantSummary {
  readonly tenant: string;
  /** Environment production only. */
  readonly real: readonly UnitReport[];
  readonly testnet: readonly UnitReport[];
  /** Environment local: estimated or simulated units, never real money. */
  readonly local: readonly UnitReport[];
  readonly operations: {readonly total: number; readonly byState: Readonly<Record<string, number>>};
}

export interface AttemptView {
  readonly id: string;
  readonly fencingToken: number;
  readonly reservationId: string;
  readonly status: 'in_flight' | 'unknown' | 'delivered' | 'delivered_unpriced' | 'no_charge';
  readonly cost: Amount | null;
}

export interface OperationView {
  readonly id: string;
  readonly tenant: string;
  readonly agent: string;
  readonly task: string;
  readonly kind: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly intent: string;
  readonly recipient: string;
  readonly classification: string;
  readonly maxCost: Amount | null;
  readonly expiresAt: number;
  readonly operationState: OperationState;
  readonly paymentState: PaymentState;
  readonly accountingEvidence: EvidenceState;
  readonly retryable: boolean;
  readonly policy: PolicyDecision | null;
  readonly failureReason: string | null;
  readonly rejectionReason: string | null;
  readonly receiptId: string | null;
  readonly reservations: readonly {id: string; state: 'active' | 'settled' | 'released'; maximum: Amount; spent: Amount | null}[];
  readonly attempts: readonly AttemptView[];
  readonly history: readonly {at: number; field: 'operation' | 'payment' | 'evidence'; from: string; to: string}[];
}

interface Attempt {
  readonly id: string;
  readonly token: number;
  readonly reservationId: string;
  status: AttemptView['status'];
  cost: Money | null;
  settleSeq: number | null;
}

interface ReservationRecord {
  readonly id: string;
  readonly maximum: Money;
  readonly day: string;
}

interface Operation {
  readonly id: string;
  readonly tenant: string;
  readonly agent: string;
  readonly task: string;
  readonly kind: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly intent: string;
  readonly recipient: string;
  readonly classification: string;
  readonly maxCost: Money | null;
  readonly expiresAt: number;
  readonly rail: string | null;
  operationState: OperationState;
  paymentState: PaymentState;
  accountingEvidence: EvidenceState;
  retryable: boolean;
  policy: PolicyDecision | null;
  failureReason: string | null;
  rejectionReason: string | null;
  receiptId: string | null;
  readonly reservations: ReservationRecord[];
  pendingReservationId: string | null;
  readonly attempts: Attempt[];
  readonly history: {at: number; field: 'operation' | 'payment' | 'evidence'; from: string; to: string}[];
}

interface Rail {
  readonly config: RailConfig;
  readonly book: BudgetBook;
}

export class Pact {
  readonly #engine: PolicyEngine;
  readonly #rails = new Map<string, Rail>();
  readonly #clock: () => number;
  readonly #operations = new Map<string, Operation>();
  readonly #idempotency = new Map<string, string>();
  readonly #ledger: LedgerEntry[] = [];
  readonly #killedTenants = new Set<string>();
  #killedGlobal = false;
  #fence = 0;
  #reservationCounter = 0;

  constructor(config: PactConfig) {
    if (!isPlain(config)) throw new PactError('INVALID_CONFIG');
    this.#engine = new PolicyEngine(config);
    this.#clock = config.clock ?? Date.now;
    for (const rail of config.rails) {
      this.#rails.set(unitKey(rail.unit), {
        config: rail,
        book: new BudgetBook(rail.unit, rail.limits, rail.tenantLimits),
      });
    }
  }

  // --- kill switch ---------------------------------------------------------

  /** Blocks new external spend. Reads, reconciliation and evidence recording stay available. */
  killSwitch(scope: KillScope, on: boolean): void {
    if (typeof on !== 'boolean') throw new PactError('INVALID_REQUEST');
    if (scope === 'global') {
      this.#killedGlobal = on;
      return;
    }
    if (!isPlain(scope) || typeof scope.tenant !== 'string' || !ID_PATTERN.test(scope.tenant)) throw new PactError('INVALID_REQUEST');
    if (on) this.#killedTenants.add(scope.tenant);
    else this.#killedTenants.delete(scope.tenant);
  }

  // --- lifecycle -----------------------------------------------------------

  request(tenant: string, input: PurchaseInput): OperationView {
    assertId(tenant);
    if (!isPlain(input)) throw new PactError('INVALID_REQUEST');
    assertId(input.idempotencyKey);
    assertId(input.kind);
    assertId(input.agent);
    assertId(input.task);
    for (const field of ['intent', 'recipient', 'classification'] as const) assertText(input[field]);
    if (typeof input.expiresAt !== 'number' || !Number.isFinite(input.expiresAt)) throw new PactError('INVALID_REQUEST', 'expiresAt');

    const maxCost = this.#parseCost(input.maxCost);
    const requestHash = createHash('sha256')
      .update(
        canonical({
          agent: input.agent,
          task: input.task,
          intent: input.intent,
          recipient: input.recipient,
          classification: input.classification,
          maxCost: maxCost ? toWire(maxCost) : null,
          expiresAt: input.expiresAt,
          payload: input.payload ?? null,
        }),
      )
      .digest('hex');

    const scopeKey = `${tenant}\u0000${input.idempotencyKey}\u0000${input.kind}`;
    const existingId = this.#idempotency.get(scopeKey);
    if (existingId !== undefined) {
      const existing = this.#operations.get(existingId);
      if (!existing || existing.requestHash !== requestHash) throw new PactError('IDEMPOTENCY_CONFLICT');
      return this.#view(existing);
    }

    this.#assertSpendAllowed(tenant);
    const operation: Operation = {
      id: `op_${randomUUID()}`,
      tenant,
      agent: input.agent,
      task: input.task,
      kind: input.kind,
      idempotencyKey: input.idempotencyKey,
      requestHash,
      intent: input.intent,
      recipient: input.recipient,
      classification: input.classification,
      maxCost,
      expiresAt: input.expiresAt,
      rail: maxCost && this.#rails.has(unitKey(maxCost)) ? unitKey(maxCost) : null,
      operationState: 'requested',
      paymentState: 'not_authorized',
      accountingEvidence: 'none',
      retryable: false,
      policy: null,
      failureReason: null,
      rejectionReason: null,
      receiptId: null,
      reservations: [],
      pendingReservationId: null,
      attempts: [],
      history: [],
    };
    this.#operations.set(operation.id, operation);
    this.#idempotency.set(scopeKey, operation.id);
    return this.#view(operation);
  }

  checkPolicy(tenant: string, operationId: string): OperationView {
    const operation = this.#require(tenant, operationId);
    if (operation.operationState !== 'requested') throw new PactError('INVALID_TRANSITION');
    const decision = this.#evaluate(operation, operation.maxCost);
    operation.policy = decision;
    if (decision.allowed) {
      this.#move(operation, 'policy_checked');
    } else {
      operation.failureReason = `policy-denied:${decision.reasons.join(',')}`;
      this.#move(operation, 'failed');
    }
    return this.#view(operation);
  }

  reserve(tenant: string, operationId: string): OperationView {
    const operation = this.#require(tenant, operationId);
    if (operation.operationState !== 'policy_checked') throw new PactError('INVALID_TRANSITION');
    this.#assertSpendAllowed(tenant);
    const decision = this.#evaluate(operation, operation.maxCost);
    if (!decision.allowed) {
      operation.policy = decision;
      operation.failureReason = `policy-denied:${decision.reasons.join(',')}`;
      this.#move(operation, 'failed');
      throw new PactError('POLICY_DENIED', decision.reasons.join(','));
    }
    const maximum = operation.maxCost;
    const rail = operation.rail === null ? undefined : this.#rails.get(operation.rail);
    if (!maximum || !rail) throw new PactError('POLICY_DENIED', 'approval-required');
    try {
      this.#reserveBudget(operation, rail, maximum, 'initial');
    } catch (error) {
      if (error instanceof PactError && error.code === 'BUDGET_EXCEEDED') {
        operation.failureReason = `budget-exceeded:${error.detail}`;
        this.#move(operation, 'failed');
      }
      throw error;
    }
    this.#move(operation, 'reserved');
    return this.#view(operation);
  }

  /** Issues an attempt id and a fresh fencing token. Refused while the previous outcome is unresolved. */
  beginAttempt(tenant: string, operationId: string): {attemptId: string; fencingToken: number} {
    const operation = this.#require(tenant, operationId);
    if (operation.operationState === 'unknown' || operation.operationState === 'reconciling' || operation.operationState === 'manual_review') {
      throw new PactError('RETRY_NOT_AUTHORIZED');
    }
    if (operation.operationState !== 'reserved') throw new PactError('INVALID_TRANSITION');
    this.#assertSpendAllowed(tenant);
    const reservationId = operation.pendingReservationId;
    if (reservationId === null) throw new PactError('INVALID_TRANSITION');

    if (operation.expiresAt <= this.#clock()) {
      this.#releaseReservation(operation, reservationId, 'expired before dispatch');
      operation.pendingReservationId = null;
      operation.failureReason = 'expired';
      this.#move(operation, 'failed');
      throw new PactError('EXPIRED');
    }

    const attempt: Attempt = {
      id: `at_${randomUUID()}`,
      token: ++this.#fence,
      reservationId,
      status: 'in_flight',
      cost: null,
      settleSeq: null,
    };
    operation.attempts.push(attempt);
    operation.pendingReservationId = null;
    this.#move(operation, 'dispatched');
    if (operation.paymentState === 'not_authorized') this.#movePayment(operation, 'authorized');
    return {attemptId: attempt.id, fencingToken: attempt.token};
  }

  /** The signed payment left our process. Only the holder of the current token may say so. */
  markSubmitted(tenant: string, operationId: string, fencingToken: number): OperationView {
    const operation = this.#require(tenant, operationId);
    this.#currentInFlight(operation, fencingToken);
    if (operation.paymentState === 'authorized') this.#movePayment(operation, 'submitted');
    return this.#view(operation);
  }

  recordDelivery(tenant: string, operationId: string, record: DeliveryRecord): OperationView {
    const operation = this.#require(tenant, operationId);
    if (!isPlain(record)) throw new PactError('INVALID_REQUEST');
    const attempt = this.#currentInFlight(operation, record.fencingToken);
    if (operation.operationState !== 'dispatched') throw new PactError('INVALID_TRANSITION');
    const cost = record.actualCost === null ? null : this.#parseOperationAmount(operation, record.actualCost);
    this.#assertReceipt(record.receiptId);
    this.#assertEvidence(operation, record.payment, record.accounting);

    this.#move(operation, 'delivered');
    if (cost) {
      this.#settleAttempt(operation, attempt, cost);
      attempt.status = 'delivered';
    } else {
      // Delivered but unpriced: the full reservation stays counted until cost evidence arrives.
      attempt.status = 'delivered_unpriced';
    }
    if (record.receiptId !== undefined) operation.receiptId = record.receiptId;
    this.#applyEvidence(operation, record.payment, record.accounting, cost === null);
    return this.#view(operation);
  }

  /** The response passed our checker. Money is unaffected. */
  accept(tenant: string, operationId: string): OperationView {
    const operation = this.#require(tenant, operationId);
    this.#move(operation, 'accepted');
    return this.#view(operation);
  }

  /**
   * Application-level rejection of a delivered response. The purchase may be
   * paid, so spent amounts stay counted and the operation is never reported as
   * failed before payment.
   */
  reject(tenant: string, operationId: string, reason: string): OperationView {
    const operation = this.#require(tenant, operationId);
    assertText(reason);
    this.#move(operation, 'rejected');
    operation.rejectionReason = reason;
    return this.#view(operation);
  }

  /** Lost response or timeout. The full reservation stays held. */
  markUnknown(tenant: string, operationId: string, fencingToken?: number): OperationView {
    const operation = this.#require(tenant, operationId);
    const attempt = this.#latestAttempt(operation);
    if (operation.operationState !== 'dispatched' || !attempt || attempt.status !== 'in_flight') throw new PactError('INVALID_TRANSITION');
    if (fencingToken !== undefined && fencingToken !== attempt.token) throw new PactError('STALE_FENCING_TOKEN');
    attempt.status = 'unknown';
    this.#move(operation, 'unknown');
    this.#movePayment(operation, 'unknown');
    return this.#view(operation);
  }

  /**
   * evidence === null means no evidence yet: the operation stays as it is and
   * nothing is released. Silence is not proof of no charge.
   */
  reconcile(tenant: string, operationId: string, evidence: ReconcileEvidence | null): OperationView {
    const operation = this.#require(tenant, operationId);
    const unresolved = operation.attempts.filter(item => item.status === 'unknown' || item.status === 'delivered_unpriced');
    if (unresolved.length === 0) throw new PactError('NOTHING_TO_RECONCILE');
    if (evidence === null) return this.#view(operation);
    if (!isPlain(evidence)) throw new PactError('INVALID_EVIDENCE');

    const target = evidence.attemptId === undefined ? unresolved[unresolved.length - 1] : unresolved.find(item => item.id === evidence.attemptId);
    if (!target) throw new PactError('NOT_FOUND');
    const isLatest = target === this.#latestAttempt(operation);
    const onOperationPath = isLatest && ['unknown', 'reconciling', 'manual_review'].includes(operation.operationState);
    this.#assertReceipt(evidence.receiptId);

    switch (evidence.outcome) {
      case 'delivered': {
        if (typeof evidence.actualCost !== 'string') throw new PactError('INVALID_EVIDENCE', 'actualCost');
        const cost = this.#parseOperationAmount(operation, evidence.actualCost);
        this.#assertEvidence(operation, evidence.payment, evidence.accounting);
        if (onOperationPath) {
          if (operation.operationState !== 'reconciling') this.#move(operation, 'reconciling');
          this.#move(operation, 'delivered');
        }
        this.#settleAttempt(operation, target, cost);
        target.status = 'delivered';
        if (evidence.receiptId !== undefined) operation.receiptId = evidence.receiptId;
        this.#applyEvidence(operation, evidence.payment, evidence.accounting, false);
        break;
      }
      case 'not_delivered': {
        if (evidence.noCharge !== true || target.status !== 'unknown') throw new PactError('INVALID_EVIDENCE', 'noCharge');
        if (onOperationPath) {
          if (operation.operationState !== 'reconciling') this.#move(operation, 'reconciling');
        }
        this.#releaseReservation(operation, target.reservationId, 'proven non-delivery without charge', target.id);
        target.status = 'no_charge';
        if (onOperationPath) {
          operation.failureReason = 'not-delivered-no-charge';
          operation.retryable = true;
          this.#move(operation, 'failed');
        }
        this.#applyEvidence(operation, undefined, evidence.accounting, false, true);
        break;
      }
      case 'indeterminate': {
        if (onOperationPath && operation.operationState !== 'manual_review') {
          if (operation.operationState !== 'reconciling') this.#move(operation, 'reconciling');
          this.#move(operation, 'manual_review');
        }
        break;
      }
      default:
        throw new PactError('INVALID_EVIDENCE', 'outcome');
    }
    return this.#view(operation);
  }

  /**
   * Explicit decision to pay again. Reserves ADDITIONAL budget; whatever the
   * earlier attempt may have spent stays counted until it is reconciled.
   */
  authorizeRetry(tenant: string, operationId: string, options: {newReservation: string}): OperationView {
    const operation = this.#require(tenant, operationId);
    if (!isPlain(options)) throw new PactError('INVALID_REQUEST');
    const retryableState =
      ['unknown', 'reconciling', 'manual_review'].includes(operation.operationState) ||
      (operation.operationState === 'failed' && operation.retryable);
    if (!retryableState) throw new PactError('RETRY_NOT_ALLOWED');
    this.#assertSpendAllowed(tenant);
    if (operation.expiresAt <= this.#clock()) throw new PactError('EXPIRED');
    const rail = operation.rail === null ? undefined : this.#rails.get(operation.rail);
    if (!operation.maxCost || !rail) throw new PactError('POLICY_DENIED', 'approval-required');

    const maximum = parseAmount(options.newReservation, rail.config.unit);
    const decision = this.#evaluate(operation, maximum);
    if (!decision.allowed) throw new PactError('POLICY_DENIED', decision.reasons.join(','));
    this.#reserveBudget(operation, rail, maximum, 'retry');
    operation.retryable = false;
    operation.failureReason = null;
    this.#move(operation, 'reserved');
    return this.#view(operation);
  }

  /** Cancels an operation that has not been dispatched and frees its reservation. */
  cancel(tenant: string, operationId: string, reason: string): OperationView {
    const operation = this.#require(tenant, operationId);
    assertText(reason);
    if (!['requested', 'policy_checked', 'reserved'].includes(operation.operationState)) throw new PactError('INVALID_TRANSITION');
    if (operation.pendingReservationId !== null) {
      this.#releaseReservation(operation, operation.pendingReservationId, 'cancelled before dispatch');
      operation.pendingReservationId = null;
    }
    operation.failureReason = `cancelled:${reason}`;
    this.#move(operation, 'failed');
    return this.#view(operation);
  }

  /**
   * Better evidence about an already settled cost. Never edits history: a
   * compensating entry is appended and the budget accounts follow it.
   */
  correctSettlement(tenant: string, operationId: string, correction: {actualCost: string; reason: string; attemptId?: string}): OperationView {
    const operation = this.#require(tenant, operationId);
    if (!isPlain(correction)) throw new PactError('INVALID_REQUEST');
    assertText(correction.reason);
    const attempt = correction.attemptId === undefined
      ? [...operation.attempts].reverse().find(item => item.status === 'delivered')
      : operation.attempts.find(item => item.id === correction.attemptId && item.status === 'delivered');
    if (!attempt || !attempt.cost) throw new PactError('NOT_FOUND');
    const rail = this.#railOf(operation);
    const next = this.#parseOperationAmount(operation, correction.actualCost);
    const previous = attempt.cost;
    if (next.atomic === previous.atomic) return this.#view(operation);
    rail.book.adjustSettled(attempt.reservationId, next);
    const increase = next.atomic > previous.atomic;
    const delta: Money = {...unitOf(next), atomic: increase ? next.atomic - previous.atomic : previous.atomic - next.atomic};
    this.#append(operation, increase ? 'correction_increase' : 'correction_decrease', delta, attempt.reservationId, attempt.id, correction.reason, attempt.settleSeq);
    attempt.cost = next;
    return this.#view(operation);
  }

  // --- reads (never blocked by a kill switch) ------------------------------

  get(tenant: string, operationId: string): OperationView {
    return this.#view(this.#require(tenant, operationId));
  }

  ledger(tenant: string): LedgerEntry[] {
    assertId(tenant);
    return this.#ledger.filter(entry => entry.tenant === tenant);
  }

  summary(tenant: string): TenantSummary {
    assertId(tenant);
    const groups = new Map<string, {unit: Unit; held: bigint; settled: bigint}>();
    for (const entry of this.#ledger) {
      if (entry.tenant !== tenant) continue;
      const key = `${unitKey(entry.amount)}|${entry.amount.decimals}`;
      const group = groups.get(key) ?? {unit: unitOf(entry.amount), held: 0n, settled: 0n};
      const value = BigInt(entry.amount.value);
      switch (entry.kind) {
        case 'reserve':
          group.held += value;
          break;
        case 'settle':
          group.held -= value;
          group.settled += value;
          break;
        case 'release':
          group.held -= value;
          break;
        case 'correction_increase':
          group.settled += value;
          break;
        case 'correction_decrease':
          group.settled -= value;
          break;
      }
      groups.set(key, group);
    }
    const reports: Record<Environment, UnitReport[]> = {production: [], testnet: [], local: []};
    for (const group of groups.values()) {
      reports[group.unit.environment].push(
        Object.freeze({
          ...group.unit,
          label: ENVIRONMENT_LABEL[group.unit.environment],
          held: group.held.toString(10),
          settled: group.settled.toString(10),
        }),
      );
    }
    const byState: Record<string, number> = {};
    let total = 0;
    for (const operation of this.#operations.values()) {
      if (operation.tenant !== tenant) continue;
      total += 1;
      byState[operation.operationState] = (byState[operation.operationState] ?? 0) + 1;
    }
    return Object.freeze({
      tenant,
      real: reports.production,
      testnet: reports.testnet,
      local: reports.local,
      operations: {total, byState},
    });
  }

  // --- internals -----------------------------------------------------------

  #parseCost(input: AmountInput | null | undefined): Money | null {
    if (input === null || input === undefined) return null;
    if (!isPlain(input) || typeof input.network !== 'string' || typeof input.asset !== 'string' || !ENVIRONMENTS.includes(input.environment)) {
      throw new PactError('INVALID_AMOUNT');
    }
    // Pinned decimals win over anything the requester claims.
    const pinned = this.#rails.get(`${input.environment}|${input.network}|${input.asset}`);
    const decimals = pinned ? pinned.config.unit.decimals : Number.isInteger(input.decimals) ? (input.decimals as number) : 0;
    return parseAmount(input.value, {network: input.network, asset: input.asset, decimals, environment: input.environment});
  }

  #parseOperationAmount(operation: Operation, value: unknown): Money {
    return parseAmount(value, this.#railOf(operation).config.unit);
  }

  #railOf(operation: Operation): Rail {
    const rail = operation.rail === null ? undefined : this.#rails.get(operation.rail);
    if (!rail) throw new PactError('POLICY_DENIED', 'network-asset-mismatch');
    return rail;
  }

  #assertSpendAllowed(tenant: string): void {
    if (this.#killedGlobal) throw new PactError('KILL_SWITCH_ACTIVE', 'global');
    if (this.#killedTenants.has(tenant)) throw new PactError('KILL_SWITCH_ACTIVE', 'tenant');
  }

  #assertReceipt(receiptId: unknown): void {
    if (receiptId !== undefined && (typeof receiptId !== 'string' || !TEXT_PATTERN.test(receiptId))) throw new PactError('INVALID_EVIDENCE', 'receiptId');
  }

  #evaluate(operation: Operation, maxCost: Money | null): PolicyDecision {
    return this.#engine.evaluate(
      {
        tenant: operation.tenant,
        intent: operation.intent,
        recipient: operation.recipient,
        classification: operation.classification,
        maxCost: maxCost ? toWire(maxCost) : null,
        expiresAt: operation.expiresAt,
      },
      {now: this.#clock(), killSwitch: {global: this.#killedGlobal, tenants: [...this.#killedTenants]}},
    );
  }

  #require(tenant: string, operationId: string): Operation {
    assertId(tenant);
    const operation = typeof operationId === 'string' ? this.#operations.get(operationId) : undefined;
    // A foreign tenant's operation looks exactly like a missing one.
    if (!operation || operation.tenant !== tenant) throw new PactError('NOT_FOUND');
    return operation;
  }

  #latestAttempt(operation: Operation): Attempt | undefined {
    return operation.attempts[operation.attempts.length - 1];
  }

  /** The caller must hold the newest token of an attempt that is still in flight. */
  #currentInFlight(operation: Operation, fencingToken: number): Attempt {
    const attempt = this.#latestAttempt(operation);
    if (!attempt || attempt.status !== 'in_flight' || attempt.token !== fencingToken) throw new PactError('STALE_FENCING_TOKEN');
    return attempt;
  }

  #move(operation: Operation, to: OperationState): void {
    const from = operation.operationState;
    if (!OPERATION_TRANSITIONS[from].includes(to)) throw new PactError('INVALID_TRANSITION', `${from}->${to}`);
    operation.operationState = to;
    operation.history.push({at: this.#clock(), field: 'operation', from, to});
  }

  #stepPayment(operation: Operation, to: PaymentState): void {
    const from = operation.paymentState;
    if (from === to) return;
    if (!PAYMENT_TRANSITIONS[from].includes(to)) throw new PactError('INVALID_TRANSITION', `payment ${from}->${to}`);
    if (to === 'confirmed' && EVIDENCE_ORDER.indexOf(operation.accountingEvidence) < EVIDENCE_ORDER.indexOf('node_verified')) {
      throw new PactError('INSUFFICIENT_EVIDENCE', 'confirmed needs node_verified or later');
    }
    if (to === 'credited' && operation.accountingEvidence !== 'settlement_verified') {
      throw new PactError('INSUFFICIENT_EVIDENCE', 'credited needs settlement_verified');
    }
    operation.paymentState = to;
    operation.history.push({at: this.#clock(), field: 'payment', from, to});
  }

  /** Walks the payment chain one legal step at a time. */
  #movePayment(operation: Operation, to: PaymentState): void {
    if (operation.paymentState === to) return;
    if (to === 'unknown' || to === 'not_authorized' || PAYMENT_TRANSITIONS[operation.paymentState].includes(to)) {
      this.#stepPayment(operation, to);
      return;
    }
    const target = PAYMENT_CHAIN.indexOf(to);
    let current = PAYMENT_CHAIN.indexOf(operation.paymentState);
    if (current < 0 || target <= current) throw new PactError('INVALID_TRANSITION', `payment ${operation.paymentState}->${to}`);
    while (current < target) {
      current += 1;
      this.#stepPayment(operation, PAYMENT_CHAIN[current]);
    }
  }

  /** Checks evidence requirements before any state is changed, so a refusal leaves nothing half-applied. */
  #assertEvidence(operation: Operation, payment: string | undefined, accounting: EvidenceState | undefined): void {
    if (accounting !== undefined && !EVIDENCE_ORDER.includes(accounting)) throw new PactError('INVALID_EVIDENCE', 'accounting');
    if (payment !== undefined && !['submitted', 'confirmed', 'credited'].includes(payment)) throw new PactError('INVALID_EVIDENCE', 'payment');
    const current = EVIDENCE_ORDER.indexOf(operation.accountingEvidence);
    if (accounting !== undefined && EVIDENCE_ORDER.indexOf(accounting) < current) throw new PactError('INVALID_TRANSITION', 'evidence regression');
    const effective = Math.max(current, accounting === undefined ? 0 : EVIDENCE_ORDER.indexOf(accounting));
    if ((payment === 'confirmed' || payment === 'credited') && effective < EVIDENCE_ORDER.indexOf('node_verified')) {
      throw new PactError('INSUFFICIENT_EVIDENCE', 'confirmed needs node_verified or later');
    }
    if (payment === 'credited' && effective < EVIDENCE_ORDER.indexOf('settlement_verified')) {
      throw new PactError('INSUFFICIENT_EVIDENCE', 'credited needs settlement_verified');
    }
  }

  #advanceEvidence(operation: Operation, to: EvidenceState): void {
    const from = operation.accountingEvidence;
    if (!EVIDENCE_ORDER.includes(to)) throw new PactError('INVALID_EVIDENCE', 'accounting');
    if (from === to) return;
    if (EVIDENCE_ORDER.indexOf(to) < EVIDENCE_ORDER.indexOf(from)) throw new PactError('INVALID_TRANSITION', `evidence ${from}->${to}`);
    operation.accountingEvidence = to;
    operation.history.push({at: this.#clock(), field: 'evidence', from, to});
  }

  /**
   * Payment stays unknown while any attempt is unresolved: a possibly paid
   * earlier attempt must not be hidden by a newer one.
   */
  #applyEvidence(
    operation: Operation,
    payment: 'submitted' | 'confirmed' | 'credited' | undefined,
    accounting: EvidenceState | undefined,
    unpriced: boolean,
    noCharge = false,
  ): void {
    if (accounting !== undefined) this.#advanceEvidence(operation, accounting);
    const stillUnresolved = operation.attempts.some(item => item.status === 'unknown' || item.status === 'delivered_unpriced');
    if (stillUnresolved || unpriced) {
      if (operation.paymentState !== 'unknown') this.#movePayment(operation, 'unknown');
      return;
    }
    if (noCharge) {
      const paid = operation.attempts.some(item => item.status === 'delivered');
      this.#movePayment(operation, paid ? 'submitted' : 'not_authorized');
      return;
    }
    const wanted = payment ?? (operation.paymentState === 'unknown' || operation.paymentState === 'authorized' ? 'submitted' : operation.paymentState);
    this.#movePayment(operation, wanted);
  }

  #reserveBudget(operation: Operation, rail: Rail, maximum: Money, why: 'initial' | 'retry'): void {
    const day = new Date(this.#clock()).toISOString().slice(0, 10);
    const reservationId = `${operation.id}:r${++this.#reservationCounter}`;
    rail.book.reserve(
      {tenant: operation.tenant, agent: operation.agent, task: operation.task, purchase: operation.id, day, reservationId},
      maximum,
    );
    operation.reservations.push({id: reservationId, maximum, day});
    operation.pendingReservationId = reservationId;
    this.#append(operation, 'reserve', maximum, reservationId, null, why === 'retry' ? 'additional reservation for explicit retry' : 'initial reservation', null);
  }

  #releaseReservation(operation: Operation, reservationId: string, note: string, attemptId: string | null = null): void {
    const record = operation.reservations.find(item => item.id === reservationId);
    if (!record) throw new PactError('NOT_FOUND');
    this.#railOf(operation).book.release(reservationId);
    this.#append(operation, 'release', record.maximum, reservationId, attemptId, note, null);
  }

  /** Spend becomes real; only the proven unused remainder is released. */
  #settleAttempt(operation: Operation, attempt: Attempt, cost: Money): void {
    const record = operation.reservations.find(item => item.id === attempt.reservationId);
    if (!record) throw new PactError('NOT_FOUND');
    this.#railOf(operation).book.settle(record.id, cost);
    const held = record.maximum.atomic;
    const converted: Money = {...unitOf(cost), atomic: cost.atomic < held ? cost.atomic : held};
    const settle = this.#append(operation, 'settle', converted, record.id, attempt.id, 'settled actual cost', null);
    attempt.cost = cost;
    attempt.settleSeq = settle.seq;
    if (cost.atomic < held) {
      this.#append(operation, 'release', {...unitOf(cost), atomic: held - cost.atomic}, record.id, attempt.id, 'unused remainder proven by cost evidence', settle.seq);
    } else if (cost.atomic > held) {
      this.#append(operation, 'correction_increase', {...unitOf(cost), atomic: cost.atomic - held}, record.id, attempt.id, 'cost above reservation', settle.seq);
    }
  }

  #append(
    operation: Operation,
    kind: LedgerKind,
    amount: Money,
    reservationId: string,
    attemptId: string | null,
    note: string,
    corrects: number | null,
  ): LedgerEntry {
    const entry: LedgerEntry = Object.freeze({
      seq: this.#ledger.length + 1,
      at: this.#clock(),
      tenant: operation.tenant,
      operationId: operation.id,
      attemptId,
      reservationId,
      kind,
      amount: toWire(amount),
      note,
      corrects,
    });
    this.#ledger.push(entry);
    return entry;
  }

  #view(operation: Operation): OperationView {
    const rail = operation.rail === null ? undefined : this.#rails.get(operation.rail);
    return {
      id: operation.id,
      tenant: operation.tenant,
      agent: operation.agent,
      task: operation.task,
      kind: operation.kind,
      idempotencyKey: operation.idempotencyKey,
      requestHash: operation.requestHash,
      intent: operation.intent,
      recipient: operation.recipient,
      classification: operation.classification,
      maxCost: operation.maxCost ? toWire(operation.maxCost) : null,
      expiresAt: operation.expiresAt,
      operationState: operation.operationState,
      paymentState: operation.paymentState,
      accountingEvidence: operation.accountingEvidence,
      retryable: operation.retryable,
      policy: operation.policy,
      failureReason: operation.failureReason,
      rejectionReason: operation.rejectionReason,
      receiptId: operation.receiptId,
      reservations: operation.reservations.map(item => {
        const attempt = operation.attempts.find(candidate => candidate.reservationId === item.id);
        return {
          id: item.id,
          state: rail?.book.reservationState(item.id) ?? 'active',
          maximum: toWire(item.maximum),
          spent: attempt?.cost ? toWire(attempt.cost) : null,
        };
      }),
      attempts: operation.attempts.map(item => ({
        id: item.id,
        fencingToken: item.token,
        reservationId: item.reservationId,
        status: item.status,
        cost: item.cost ? toWire(item.cost) : null,
      })),
      history: operation.history.map(item => ({...item})),
    };
  }
}

const ENVIRONMENT_LABEL: Readonly<Record<Environment, string>> = {
  production: 'real units',
  testnet: 'testnet units, not real money',
  local: 'local estimated units, not real money',
};

function assertId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw new PactError('INVALID_REQUEST');
}

/** Stable JSON with sorted keys so equal payloads always hash equally. */
export function canonical(value: unknown, depth = 0): string {
  if (depth > 20) throw new PactError('INVALID_REQUEST', 'too deep');
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new PactError('INVALID_REQUEST', 'number');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(item => canonical(item, depth + 1)).join(',')}]`;
      if (!isPlain(value)) throw new PactError('INVALID_REQUEST', 'object');
      const keys = Object.keys(value).sort();
      return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(value[key], depth + 1)}`).join(',')}}`;
    }
    default:
      throw new PactError('INVALID_REQUEST', 'type');
  }
}
