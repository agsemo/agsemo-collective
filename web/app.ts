import { SAMPLE_REPORT } from './fixture.js';
import { deploymentMode, capabilitiesForMode } from './mode.js';
import {
  adaptDemoReport,
  adaptAutonomousReport,
  isAutonomousReport,
  parseAutonomousBundle,
  parseConsoleReport,
  type AccountingState,
  type BenchmarkMetric,
  type CapsuleEntry,
  type ConsoleReport,
  type EvidenceLevel,
  type EvidenceState,
  type LifecycleState,
  type Money,
  type OperationState,
  type OutcomeStatus,
  type PaymentState,
  type PurchaseEntry,
  type QueueEntry,
  type TaskEntry,
  type TransferRun,
} from './report.js';

type Tone = 'ok' | 'bad' | 'warn' | 'info' | 'muted';
type Cell = string | Node;

/* ---------- DOM helpers (text only, never innerHTML) ---------- */

function byId(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error('Missing element ' + id);
  return element;
}

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  content?: string | Node | Array<string | Node>,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) {
    const parts = Array.isArray(content) ? content : [content];
    node.append(...parts);
  }
  return node;
}

function badge(label: string, tone: Tone): HTMLElement {
  return h('span', `badge tone-${tone}`, label);
}

function paragraph(label: string, className = ''): HTMLElement {
  return h('p', className, label);
}

function unavailable(section: string): HTMLElement {
  const box = h('div', 'placeholder');
  box.append(
    h('strong', undefined, 'Not available in this run'),
    h('p', undefined, `The report does not include ${section}. Nothing is inferred for it.`),
  );
  return box;
}

function empty(message: string): HTMLElement {
  return h('p', 'placeholder', message);
}

function list(items: string[], className = 'plain'): HTMLElement {
  const ul = h('ul', className);
  for (const item of items) ul.append(h('li', undefined, item));
  return ul;
}

function table(caption: string, headers: string[], rows: Cell[][]): HTMLElement {
  const wrap = h('div', 'scroll');
  wrap.tabIndex = 0;
  wrap.setAttribute('role', 'region');
  wrap.setAttribute('aria-label', caption);
  const t = h('table');
  t.append(h('caption', 'sr-only', caption));
  const head = h('tr');
  for (const title of headers) {
    const th = h('th', undefined, title);
    th.scope = 'col';
    head.append(th);
  }
  t.append(h('thead', undefined, head));
  const body = h('tbody');
  for (const row of rows) {
    const tr = h('tr');
    for (const cell of row) tr.append(h('td', undefined, cell));
    body.append(tr);
  }
  t.append(body);
  wrap.append(t);
  return wrap;
}

function facts(entries: Array<[string, Cell]>): HTMLElement {
  const dl = h('dl', 'facts');
  for (const [term, value] of entries) {
    dl.append(h('dt', undefined, term), h('dd', undefined, value));
  }
  return dl;
}

function tile(label: string, value: string, tone: Tone = 'muted'): HTMLElement {
  return h('div', `tile tone-${tone}`, [h('span', 'tile-value', value), h('span', 'tile-label', label)]);
}

function when(value: string | undefined): string {
  if (!value) return 'not stated';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

/* ---------- Vocabulary: every state says what it means ---------- */

const OUTCOME: Record<OutcomeStatus, [string, Tone]> = {
  succeeded: ['Succeeded', 'ok'],
  failed: ['Failed', 'bad'],
  refused: ['Refused', 'warn'],
  blocked: ['Blocked', 'bad'],
  pending: ['Pending', 'warn'],
};

const LIFECYCLE: Record<LifecycleState, [string, Tone]> = {
  candidate: ['Candidate, not yet usable', 'info'],
  active: ['Active', 'ok'],
  revalidating: ['Revalidating', 'warn'],
  blocked: ['Blocked', 'bad'],
  revoked: ['Revoked', 'bad'],
  expired: ['Expired', 'warn'],
};

const EVIDENCE_LEVEL: Record<EvidenceLevel, string> = {
  self_reported: 'Self-reported',
  reproduced: 'Reproduced by a separate runner',
  heldout: 'Held-out data',
  independent_operator: 'Independent operator',
};

const EVIDENCE_STATE: Record<EvidenceState, [string, Tone]> = {
  present: ['present', 'info'],
  absent: ['absent', 'muted'],
  pending: ['pending', 'warn'],
};

const OPERATION: Record<OperationState, [string, Tone]> = {
  requested: ['requested', 'muted'],
  policy_checked: ['policy checked', 'muted'],
  reserved: ['budget reserved', 'info'],
  dispatched: ['dispatched, no response yet', 'warn'],
  unknown: ['outcome unknown', 'warn'],
  reconciling: ['reconciling', 'warn'],
  delivered: ['response delivered', 'info'],
  accepted: ['response accepted', 'ok'],
  rejected: ['response rejected', 'bad'],
  failed: ['failed', 'bad'],
  manual_review: ['manual review needed', 'warn'],
};

const PAYMENT: Record<PaymentState, [string, Tone]> = {
  not_authorized: ['payment not authorized', 'muted'],
  authorized: ['payment authorized', 'info'],
  submitted: ['payment submitted, confirmation pending', 'warn'],
  confirmed: ['payment confirmed', 'ok'],
  credited: ['payment credited', 'ok'],
  unknown: ['payment state unknown', 'warn'],
};

const ACCOUNTING: Record<AccountingState, [string, Tone]> = {
  none: ['no accounting evidence', 'muted'],
  receipt_observed: ['receipt observed, not settled', 'info'],
  node_verified: ['node verified, not settled', 'info'],
  epoch_pending: ['settlement epoch pending', 'warn'],
  settlement_verified: ['settlement verified', 'ok'],
};

const GATE: Record<string, [string, Tone]> = {
  passed: ['Passed', 'ok'],
  failed: ['Failed', 'bad'],
  pending: ['Pending', 'warn'],
  skipped: ['Not run', 'muted'],
};

const QUEUE_KIND: Record<string, string> = {
  conflict: 'Conflict',
  revocation: 'Revocation',
  blocked: 'Blocked',
  rejection: 'Rejected on intake',
};

const KILL_SWITCH: Record<string, [string, Tone]> = {
  inactive: ['Inactive', 'muted'],
  engaged: ['Engaged', 'warn'],
  unknown: ['State unknown', 'warn'],
};

const VIEWS = [
  { key: 'timeline', label: 'Task timeline' },
  { key: 'capsules', label: 'Capsules' },
  { key: 'transfer', label: 'Transfer' },
  { key: 'budget', label: 'Budget & evidence' },
  { key: 'queue', label: 'Conflicts & revocation' },
  { key: 'operations', label: 'Operations' },
] as const;

type ViewKey = (typeof VIEWS)[number]['key'];

function badgeFrom(map: Record<string, [string, Tone]>, key: string): HTMLElement {
  const entry = map[key] ?? [key, 'muted' as Tone];
  return badge(entry[0], entry[1]);
}

/* ---------- Money: test units are never shown as real USD ---------- */

function moneyCell(value: Money | undefined, missing: string): Cell {
  if (!value) return missing;
  const box = h('span', 'money');
  box.append(`${value.amount} ${value.unit} `);
  box.append(
    value.environment === 'production'
      ? badge('real currency', 'info')
      : badge(`test units (${value.environment})`, 'muted'),
  );
  return box;
}

function addDecimal(a: string, b: string): string {
  const [ai, af = ''] = a.split('.');
  const [bi, bf = ''] = b.split('.');
  const scale = Math.max(af.length, bf.length);
  const total = BigInt(ai + af.padEnd(scale, '0')) + BigInt(bi + bf.padEnd(scale, '0'));
  const digits = total.toString().padStart(scale + 1, '0');
  return scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function totals(values: Array<Money | undefined>): Cell[] {
  const sums = new Map<string, Money>();
  for (const value of values) {
    if (!value) continue;
    const key = `${value.unit}|${value.environment}`;
    const known = sums.get(key);
    sums.set(key, known ? { ...known, amount: addDecimal(known.amount, value.amount) } : value);
  }
  return [...sums.values()].map((sum) => moneyCell(sum, ''));
}

/* ---------- View 1: task timeline ---------- */

// A "Label: value. Label: value" line is shown as a list; any other wording stays one sentence.
function checkedFacts(checked: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const part of checked.replace(/\.$/, '').split(/\.\s+/)) {
    const match = /^([A-Z][^:.]{0,40}):\s+(\S.*)$/.exec(part);
    if (!match) return [['Checked', checked]];
    pairs.push([match[1], match[2]]);
  }
  return pairs;
}

function isIdentifier(value: string): boolean {
  return /^[0-9a-f-]{16,}$/i.test(value);
}

function renderTask(task: TaskEntry, index: number): HTMLElement {
  const [outcomeLabel, outcomeTone] = OUTCOME[task.outcome.status];
  // A provider acquisition only reports delivery; "succeeded" would read as a settled purchase.
  const statusLabel = task.task_id.endsWith('-acquisition') && task.outcome.status === 'succeeded' ? 'delivered' : outcomeLabel.toLowerCase();
  const card = h('article', `card outcome-${task.outcome.status}`);
  card.append(
    h('header', 'card-head', [
      h('h3', undefined, [h('span', 'task-agent', task.agent.length <= 2 ? `Agent ${task.agent}` : task.agent), ` ${task.title}`]),
      h('span', `task-status tone-${outcomeTone}`, [h('span', 'sr-only', 'Decision and outcome: '), `${task.decision} · ${statusLabel}`]),
    ]),
    h('p', 'task-summary', task.outcome.summary),
  );
  const rows: Array<[string, Cell]> = [];
  if (task.input_summary) rows.push(['Input', task.input_summary]);
  if (task.capsule_id) {
    rows.push(['Capsule', h('span', undefined, [h('span', 'code', task.capsule_id), ` version ${task.capsule_version ?? 'not stated'}`])]);
  }
  rows.push(...checkedFacts(task.outcome.checked));
  if (task.cost) rows.push(['Cost', moneyCell(task.cost, '')]);
  const factList = h('dl', 'task-facts');
  for (const [term, value] of rows) {
    factList.append(h('dt', undefined, term), h('dd', typeof value === 'string' && isIdentifier(value) ? 'code' : undefined, value));
  }
  const reasons = h('div', 'col', [h('h4', undefined, 'Why this decision'), list(task.reasons)]);
  const actions = h('div', 'col', [h('h4', undefined, 'Actions executed')]);
  if (task.actions.length === 0) {
    actions.append(empty('No action was executed.'));
  } else {
    actions.append(
      table(
        `Actions of task ${task.task_id}`,
        ['Operation', 'What', 'Connector calls', 'Status'],
        task.actions.map((a) => [
          a.operation,
          a.detail ? `${a.description} (${a.detail})` : a.description,
          String(a.connector_calls),
          badge(a.status === 'ok' ? 'executed' : a.status, a.status === 'ok' ? 'info' : a.status === 'failed' ? 'bad' : 'muted'),
        ]),
      ),
    );
  }
  const details = h('details', 'task-details');
  details.append(h('summary', undefined, 'View steps and checks'), h('div', 'cols', [reasons, actions]));
  const foot = h('div', 'task-foot', details);
  const meta: string[] = [];
  if (task.outcome.connector_calls !== undefined) meta.push(`${task.outcome.connector_calls} connector calls`);
  if (task.outcome.duration_ms !== undefined) meta.push(`${task.outcome.duration_ms} ms`);
  if (meta.length > 0) foot.append(h('span', 'task-meta', meta.join(' · ')));
  card.append(factList, foot);
  const rail = h('div', 'step-rail', h('span', `lamp tone-${outcomeTone}`));
  rail.setAttribute('aria-hidden', 'true');
  return h('li', `step d${Math.min(index, 5)}`, [rail, card]);
}

let timelineObserver: IntersectionObserver | null = null;

// The steps appear in order once the list scrolls into view; without motion they are simply there.
function armTimeline(list: HTMLElement): void {
  timelineObserver?.disconnect();
  timelineObserver = null;
  if (!('IntersectionObserver' in window) || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  list.classList.add('armed');
  const box = list.getBoundingClientRect();
  if (box.width > 0 && box.top < window.innerHeight * 0.9 && box.bottom > 0) {
    list.classList.add('reveal');
    return;
  }
  timelineObserver = new IntersectionObserver((entries, observer) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    list.classList.add('reveal');
    observer.disconnect();
  }, { rootMargin: '0px 0px -10% 0px' });
  timelineObserver.observe(list);
}

function renderTimeline(root: HTMLElement, report: ConsoleReport): void {
  root.replaceChildren(h('h2', undefined, 'Task timeline'), paragraph('Follow each agent’s decision and result, open a card to inspect the steps', 'view-intro muted'));
  if (!report.tasks) {
    root.append(unavailable('tasks'));
    return;
  }
  if (report.tasks.length === 0) {
    root.append(empty('No task was handled in this run.'));
    return;
  }
  const counts = new Map<OutcomeStatus, number>();
  for (const task of report.tasks) counts.set(task.outcome.status, (counts.get(task.outcome.status) ?? 0) + 1);
  const tiles = h('div', 'tiles');
  tiles.append(tile('tasks', String(report.tasks.length)));
  for (const [status, [label, tone]] of Object.entries(OUTCOME) as Array<[OutcomeStatus, [string, Tone]]>) {
    const n = counts.get(status);
    if (n) tiles.append(tile(label.toLowerCase(), String(n), tone === 'ok' ? 'muted' : tone));
  }
  const list = h('ol', 'timeline', report.tasks.map(renderTask));
  root.append(tiles, list);
  armTimeline(list);
}

/* ---------- View 2: capsule cards ---------- */

function expiryBadge(capsule: CapsuleEntry): HTMLElement | undefined {
  const expires = capsule.validity.expires_at;
  if (!expires) return undefined;
  return Date.parse(expires) < Date.now()
    ? badge('validity period has ended', 'warn')
    : badge('inside validity period', 'info');
}

function renderCapsule(capsule: CapsuleEntry): HTMLElement {
  const [stateLabel, stateTone] = LIFECYCLE[capsule.lifecycle_state];
  const card = h('article', `card lifecycle-${capsule.lifecycle_state}`);
  card.append(
    h('header', 'card-head', [
      h('h3', undefined, `${capsule.title} (${capsule.capsule_id}, version ${capsule.version})`),
      h('div', 'badges', [badge(`Lifecycle: ${stateLabel}`, stateTone)]),
    ]),
  );

  const evidence = h('ul', 'evidence');
  for (const level of Object.keys(EVIDENCE_LEVEL) as EvidenceLevel[]) {
    const item = capsule.evidence[level];
    const [label, tone] = EVIDENCE_STATE[item.state];
    evidence.append(
      h('li', undefined, [
        h('div', 'evidence-head', [h('strong', undefined, EVIDENCE_LEVEL[level]), badge(label, tone)]),
        h('span', 'muted', item.description),
      ]),
    );
  }

  const fingerprint = Object.entries(capsule.environment);
  const expiry = expiryBadge(capsule);
  const validity = h('span', undefined, [`expires ${when(capsule.validity.expires_at)}`, ...(expiry ? [' ', expiry] : [])]);

  card.append(
    h('div', 'cols', [
      h('div', 'col', [
        h('h4', undefined, 'Applicability'),
        facts([
          ['Domain', capsule.applicability.domain],
          ['Access class', capsule.applicability.read_write_class ?? 'not stated'],
          ['Required conditions', capsule.applicability.required_conditions.length ? list(capsule.applicability.required_conditions) : 'none stated'],
        ]),
        h('h4', undefined, 'Environment fingerprint'),
        fingerprint.length
          ? facts(fingerprint.map(([key, value]): [string, Cell] => [key, h('code', undefined, value)]))
          : empty('No fingerprint stated.'),
      ]),
      h('div', 'col', [h('h4', undefined, 'Evidence levels (kept separate)'), evidence]),
    ]),
    h('div', 'cols', [
      h('div', 'col', [
        h('h4', undefined, 'Rights'),
        facts([
          ['License', capsule.rights.license],
          ['Scope', capsule.rights.scope],
          ['Holder', capsule.rights.holder ?? 'not stated'],
          ['Permitted uses', capsule.rights.permitted_uses.length ? list(capsule.rights.permitted_uses) : 'none granted'],
        ]),
      ]),
      h('div', 'col', [
        h('h4', undefined, 'Validity'),
        facts([
          ['Issued', when(capsule.validity.issued_at)],
          ['Expiry', validity],
          ['Revalidate after', when(capsule.validity.revalidate_after)],
        ]),
        h('h4', undefined, 'Forbidden conditions'),
        capsule.forbidden_conditions.length ? list(capsule.forbidden_conditions) : empty('None stated.'),
      ]),
    ]),
  );
  const provenance: Array<[string, Cell]> = [];
  if (capsule.author) provenance.push(['Author', capsule.author]);
  if (capsule.digest) provenance.push(['Digest', h('code', undefined, capsule.digest)]);
  if (capsule.provenance_roots?.length) provenance.push(['Provenance roots', capsule.provenance_roots.join(', ')]);
  if (provenance.length > 0) card.append(facts(provenance));
  return card;
}

function renderCapsules(root: HTMLElement, report: ConsoleReport): void {
  root.replaceChildren(h('h2', undefined, 'Capsule cards'), paragraph('A capsule is a procedure with its conditions, evidence and sharing permissions', 'view-intro muted'));
  if (!report.capsules) {
    root.append(unavailable('capsules'));
    return;
  }
  if (report.capsules.length === 0) {
    root.append(empty('No capsule exists in this run.'));
    return;
  }
  root.append(...report.capsules.map(renderCapsule));
}

/* ---------- View 3: transfer ---------- */

function describeDelta(runs: TransferRun[]): HTMLElement[] {
  const lines: HTMLElement[] = [];
  const agents = [...new Set(runs.map((run) => run.agent))];
  for (const agent of agents) {
    const base = runs.find((run) => run.agent === agent && run.arm === 'baseline');
    const withCapsule = runs.find((run) => run.agent === agent && run.arm === 'with_capsule');
    if (!base || !withCapsule) continue;
    const diff = withCapsule.connector_calls - base.connector_calls;
    const callText = diff === 0 ? 'same number of connector calls' : `${Math.abs(diff)} ${diff < 0 ? 'fewer' : 'more'} connector calls`;
    if (base.success && !withCapsule.success) {
      lines.push(h('p', 'alert tone-bad', `Negative transfer for agent ${agent}: the baseline succeeded and the run with the capsule failed (${callText}).`));
    } else {
      const result =
        base.success === withCapsule.success
          ? withCapsule.success ? 'both passed' : 'both failed'
          : 'baseline failed, run with capsule passed';
      lines.push(h('p', 'alert', `Agent ${agent}: ${result}; ${callText} with the capsule (${base.connector_calls} to ${withCapsule.connector_calls}).`));
    }
  }
  if (lines.length === 0) {
    lines.push(h('p', 'alert tone-warn', 'No baseline run is paired with a run using the capsule, so this run shows no measured benefit.'));
  }
  return lines;
}

function renderTransfer(root: HTMLElement, report: ConsoleReport): void {
  root.replaceChildren(h('h2', undefined, 'Transfer: A to capsule to B'), paragraph('Compare reuse with a run without the procedure, then inspect refused transfers', 'view-intro muted'));
  const transfer = report.transfer;
  if (!transfer) {
    root.append(unavailable('a transfer section'));
    return;
  }
  const records = (n: number | undefined) => (n === undefined ? '' : `, ${n} records`);
  root.append(
    h('div', 'flow', [
      h('div', 'node', [h('strong', undefined, `Agent ${transfer.source_input.agent}`), h('span', undefined, `${transfer.source_input.label}${records(transfer.source_input.records)}`)]),
      h('span', 'arrow', '→'),
      h('div', 'node node-capsule', [h('strong', undefined, 'Capsule'), h('span', undefined, `${transfer.capsule_id}, version ${transfer.capsule_version}`)]),
      h('span', 'arrow', '→'),
      h('div', 'node', [h('strong', undefined, `Agent ${transfer.receiver_input.agent}`), h('span', undefined, `${transfer.receiver_input.label}${records(transfer.receiver_input.records)}`)]),
    ]),
  );
  root.append(h('h3', undefined, 'Baseline and run with the capsule'));
  if (transfer.runs.length === 0) {
    root.append(empty('No run was recorded.'));
  } else {
    root.append(
      table(
        'Baseline and with-capsule runs',
        ['Agent', 'Arm', 'Result', 'Connector calls', 'What was checked', 'Cost'],
        transfer.runs.map((run) => [
          run.agent,
          run.arm === 'baseline' ? 'baseline (no capsule)' : 'with capsule',
          badge(run.success ? 'Passed' : 'Failed', run.success ? 'ok' : 'bad'),
          String(run.connector_calls),
          run.note ? `${run.checked} (${run.note})` : run.checked,
          moneyCell(run.cost, 'not stated'),
        ]),
      ),
      ...describeDelta(transfer.runs),
    );
  }
  root.append(h('h3', undefined, 'Refused transfers'));
  if (transfer.refusals.length === 0) {
    root.append(empty('No incompatible agent tried the capsule in this run.'));
  }
  for (const refusal of transfer.refusals) {
    const version = refusal.capsule_version ? ` version ${refusal.capsule_version}` : '';
    root.append(
      h('article', 'card outcome-refused', [
        h('header', 'card-head', [
          h('h3', undefined, `Agent ${refusal.agent} refused ${refusal.capsule_id}${version}`),
          h('div', 'badges', [badge('Not executed', 'warn')]),
        ]),
        paragraph(refusal.reason),
        facts([
          ['Expected contract', refusal.expected_contract ?? 'not stated'],
          ['Offered contract', refusal.offered_contract ?? 'not stated'],
        ]),
      ]),
    );
  }
}

/* ---------- View 4: budget and evidence ---------- */

const UNRESOLVED_OPERATION: OperationState[] = ['unknown', 'reconciling', 'manual_review'];

function isUnresolved(purchase: PurchaseEntry): boolean {
  return UNRESOLVED_OPERATION.includes(purchase.operation_state) || purchase.payment_state === 'unknown';
}

function isAwaitingPayment(purchase: PurchaseEntry): boolean {
  return !isUnresolved(purchase) && purchase.payment_state !== 'confirmed' && purchase.payment_state !== 'credited';
}

function renderBudget(root: HTMLElement, report: ConsoleReport): void {
  root.replaceChildren(h('h2', undefined, 'Budget & evidence'));
  const purchases = report.purchases;
  if (!purchases) {
    root.append(unavailable('purchases or budget data'));
    return;
  }
  if (purchases.length === 0) {
    root.append(empty('No purchase was attempted in this run.'));
    return;
  }
  const unresolved = purchases.filter(isUnresolved).length;
  const awaiting = purchases.filter(isAwaitingPayment).length;
  root.append(
    h('div', 'tiles', [
      tile('purchase operations', String(purchases.length)),
      tile('outcome or payment unknown', String(unresolved), unresolved > 0 ? 'warn' : 'muted'),
      tile('awaiting payment confirmation', String(awaiting), awaiting > 0 ? 'warn' : 'muted'),
    ]),
  );
  const reserved = totals(purchases.map((p) => p.reservation));
  const actual = totals(purchases.map((p) => p.actual_cost));
  root.append(
    facts([
      ['Reserved in total', reserved.length ? h('span', 'stack', reserved) : 'nothing reserved'],
      ['Actual cost recorded', actual.length ? h('span', 'stack', actual) : 'no actual cost recorded'],
    ]),
    paragraph('Reservations of unknown operations stay held until reconciliation. Test units keep their own unit and are never converted to USD.', 'muted'),
  );
  root.append(
    table(
      'Purchase operations',
      ['Operation', 'Reservation', 'Actual cost', 'Operation state', 'Payment state', 'Accounting evidence'],
      purchases.map((p) => {
        const label = h('div', 'stack');
        label.append(h('strong', undefined, p.operation_id), p.description);
        if (p.provider) label.append(h('span', 'muted', p.provider));
        if (p.note) label.append(h('span', 'muted', p.note));
        const unknownCost = p.operation_state === 'unknown' || p.operation_state === 'reconciling';
        return [
          label,
          moneyCell(p.reservation, 'none'),
          moneyCell(p.actual_cost, unknownCost ? 'unknown' : 'not recorded'),
          badgeFrom(OPERATION, p.operation_state),
          badgeFrom(PAYMENT, p.payment_state),
          badgeFrom(ACCOUNTING, p.accounting_evidence),
        ];
      }),
    ),
  );
}

/* ---------- View 5: conflict and revocation queue ---------- */

function renderQueueItem(item: QueueEntry): HTMLElement {
  const target = item.capsule_id ? `${item.capsule_id}${item.capsule_version ? ` version ${item.capsule_version}` : ''}` : 'no stored capsule';
  const agents = item.affected_agents.length
    ? item.affected_agents.map((agent) => `Agent ${agent}`).join(', ')
    : 'none: the capsule never reached an agent';
  return h('article', `card queue-${item.state}`, [
    h('header', 'card-head', [
      h('h3', undefined, `${QUEUE_KIND[item.kind] ?? item.kind}: ${target}`),
      h('div', 'badges', [item.state === 'open' ? badge('Open', 'bad') : badge('Resolved', 'muted')]),
    ]),
    paragraph(item.reason),
    facts([
      ['Affected agents', agents],
      ['Checked', item.checked ?? 'not stated'],
      ['Detected', when(item.detected_at)],
    ]),
  ]);
}

function renderQueue(root: HTMLElement, report: ConsoleReport): void {
  root.replaceChildren(h('h2', undefined, 'Conflict and revocation queue'));
  if (!report.queue) {
    root.append(unavailable('a conflict or revocation queue'));
    return;
  }
  if (report.queue.length === 0) {
    root.append(empty('The queue is empty: no capsule was blocked or revoked in this run.'));
    return;
  }
  const open = report.queue.filter((item) => item.state === 'open').length;
  root.append(h('div', 'tiles', [tile('items', String(report.queue.length)), tile('open', String(open), open > 0 ? 'bad' : 'muted')]));
  root.append(...report.queue.map(renderQueueItem));
}

/* ---------- View 6: operations ---------- */

function formatMetric(metric: BenchmarkMetric, value: number | null | undefined): Cell {
  if (value === null || value === undefined) return metric.status === 'insufficient_evidence' ? '—' : 'not stated';
  if (metric.unit === 'ratio') return `${(value * 100).toFixed(0)}%`;
  return metric.unit ? `${value} ${metric.unit}` : String(value);
}

function renderOperations(root: HTMLElement, report: ConsoleReport, onExport: () => void, recordedClaims = false): void {
  root.replaceChildren(h('h2', undefined, 'Operations'), paragraph('Inspect recorded checks and export the complete report', 'view-intro muted'));
  const ops = report.operations;

  root.append(h('h3', undefined, 'Gate checks'), paragraph(
    recordedClaims
      ? 'Recorded gate outcomes are claims from this report; the viewer has not rerun or independently verified them.'
      : 'Gate outcomes below were produced by the current local scenario run.',
    'view-intro muted',
  ));
  if (!ops?.gates) {
    root.append(unavailable('gate checks'));
  } else if (ops.gates.length === 0) {
    root.append(empty('No gate was evaluated in this run.'));
  } else {
    root.append(
      table(
        'Gate checks',
        ['Gate', 'Status', 'What was checked'],
        ops.gates.map((gate) => {
          const [label, tone] = GATE[gate.status] ?? [gate.status, 'muted'];
          return [gate.name, badge(recordedClaims ? `Recorded: ${label.toLowerCase()}` : label, tone), gate.detail ? `${gate.checked}. ${gate.detail}` : gate.checked];
        }),
      ),
    );
  }

  root.append(h('h3', undefined, 'Kill switches'));
  if (!ops?.kill_switches) {
    root.append(unavailable('kill switch state'));
  } else if (ops.kill_switches.length === 0) {
    root.append(empty('No kill switch is defined.'));
  } else {
    root.append(
      table(
        'Kill switches',
        ['Switch', 'Scope', 'State', 'Effect'],
        ops.kill_switches.map((ks) => [ks.name, ks.scope, badgeFrom(KILL_SWITCH, ks.state), ks.effect]),
      ),
    );
  }

  root.append(h('h3', undefined, 'Benchmark'));
  if (!ops?.benchmark) {
    root.append(unavailable('a benchmark'));
  } else {
    const benchmark = ops.benchmark;
    root.append(paragraph(`${benchmark.comparison}. Sample: ${benchmark.sample_size} paired cases.`, 'muted'));
    if (benchmark.metrics.length === 0) {
      root.append(empty('No metric was computed.'));
    } else {
      root.append(
        table(
          'Benchmark metrics',
          ['Metric', 'With capsule', 'Baseline', 'Sample', 'Status'],
          benchmark.metrics.map((metric) => {
            const status = h('div', 'stack');
            status.append(metric.status === 'measured' ? badge('measured', 'info') : badge('insufficient evidence', 'warn'));
            if (metric.note) status.append(h('span', 'muted', metric.note));
            const sample = metric.minimum_sample_size ? `${metric.sample_size} (minimum ${metric.minimum_sample_size})` : String(metric.sample_size);
            return [metric.label ?? metric.name, formatMetric(metric, metric.value), formatMetric(metric, metric.baseline_value), sample, status];
          }),
        ),
      );
    }
  }

  root.append(h('h3', undefined, 'Evidence bundle'));
  const exportButton = h('button', undefined, 'Download evidence bundle (JSON)');
  exportButton.type = 'button';
  exportButton.addEventListener('click', onExport);
  root.append(
    paragraph('The bundle holds this report exactly as shown, with its labels and limitations. The console adds and removes nothing; the backend keeps keys and private data out of the report.', 'muted'),
    exportButton,
  );
}

/* ---------- Header, banner, limitations ---------- */

function renderLabels(report: ConsoleReport): void {
  const l = report.labels;
  const labels: Array<[string, Tone, string]> = [
    [l.data === 'synthetic' ? 'synthetic data' : 'live data', l.data === 'synthetic' ? 'info' : 'warn', 'Whether the inputs are invented or real'],
    [l.network === 'none' ? 'no network' : l.network, l.network === 'mainnet' ? 'warn' : 'info', 'Payment network used by this run'],
    [l.operator === 'same operator' ? 'same operator' : `operator: ${l.operator}`, l.operator === 'same operator' ? 'info' : 'muted', 'Who runs the agents; the same operator gives no independent confirmation'],
    [l.mode, l.mode === 'live' ? 'warn' : 'info', 'Recorded results versus a real current call'],
  ];
  byId('labels').replaceChildren(
    ...labels.map(([text, tone, title]) => {
      const item = h('li', undefined, badge(text, tone));
      item.title = title;
      return item;
    }),
  );
}

function renderBanner(report: ConsoleReport, isSample: boolean, imported = false): void {
  const banner = byId('banner');
  banner.hidden = false;
  banner.className = 'banner';
  banner.replaceChildren();
  if (imported) {
    banner.classList.add('banner-imported');
    banner.append(h('strong', undefined, 'Imported file: unverified claims'), ' Signatures, outcomes and payments are claims in the file, not checks performed here');
    if (isSample) banner.append(' This is an invented example, not a real run');
  } else if (isSample) {
    banner.classList.add('banner-sample');
    banner.replaceChildren(h('strong', undefined, 'Sample data'), ' Invented data to explore the interface, no agents ran and no payment was made');
  } else if (report.labels.data === 'synthetic') {
    banner.replaceChildren(h('strong', undefined, 'Synthetic data'), ` Run ${report.run_id}, created ${when(report.created_at)}. Inputs are invented, so this is not production evidence.`);
  } else {
    banner.replaceChildren(h('strong', undefined, 'Live data'), ` Run ${report.run_id}, created ${when(report.created_at)}.`);
  }
}

function renderLimitations(report: ConsoleReport): void {
  const root = byId('limitations');
  root.replaceChildren();
  if (report.limitations.length === 0) {
    root.append(h('li', undefined, 'The report lists no limitations. That does not mean there are none.'));
    return;
  }
  for (const limit of report.limitations) root.append(h('li', undefined, limit));
}

/* ---------- Tabs ---------- */

let activeView: ViewKey = 'timeline';

function buildTabs(): void {
  const tabs = byId('tabs');
  tabs.replaceChildren(
    ...VIEWS.map((view, index) => {
      const tab = h('button', 'tab');
      tab.type = 'button';
      tab.id = `tab-${view.key}`;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', `view-${view.key}`);
      tab.append(h('span', 'tab-index', String(index + 1)), h('span', 'tab-name', view.label), h('span', 'tab-count'));
      tab.addEventListener('click', () => selectTab(view.key, false));
      return tab;
    }),
  );
  tabs.addEventListener('keydown', (event) => {
    const keys = VIEWS.map((view) => view.key);
    const at = keys.indexOf(activeView);
    let next = -1;
    if ((event.key === 'ArrowRight' || event.key === 'ArrowDown')) next = (at + 1) % keys.length;
    else if ((event.key === 'ArrowLeft' || event.key === 'ArrowUp')) next = (at - 1 + keys.length) % keys.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = keys.length - 1;
    if (next < 0) return;
    event.preventDefault();
    selectTab(keys[next], true);
  });
}

function selectTab(key: ViewKey, focus: boolean): void {
  activeView = key;
  for (const view of VIEWS) {
    const selected = view.key === key;
    const tab = byId(`tab-${view.key}`);
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    byId(`view-${view.key}`).hidden = !selected;
    if (selected && focus) tab.focus();
  }
  try {
    history.replaceState(null, '', `#${key}`);
  } catch {
    // The address bar is a convenience only.
  }
}

function setTabCount(key: ViewKey, label: string): void {
  byId(`tab-${key}`).querySelector('.tab-count')?.replaceChildren(label);
}

/* ---------- State, loading and export ---------- */

function stagedScenario(): { report: ConsoleReport; source: unknown; purchaseEvidence: unknown; sourceHashes: { run_sha256: string; purchase_sha256: string } | null } | null {
  const element = document.getElementById('recorded-scenario-report');
  if (!element) return null;
  const parsed: unknown = JSON.parse(element.textContent ?? '');
  if (!parsed || typeof parsed !== 'object' || !('source_report' in parsed)) throw new Error('Invalid staged evidence bundle');
  const source: unknown = parsed.source_report;
  const report = isAutonomousReport(source) ? adaptAutonomousReport(source) : parseConsoleReport(source);
  const rawHashes = 'source_hashes' in parsed ? parsed.source_hashes : null;
  const sourceHashes = rawHashes && typeof rawHashes === 'object' && 'run_sha256' in rawHashes && 'purchase_sha256' in rawHashes
    && typeof rawHashes.run_sha256 === 'string' && typeof rawHashes.purchase_sha256 === 'string'
    ? { run_sha256: rawHashes.run_sha256, purchase_sha256: rawHashes.purchase_sha256 }
    : null;
  return { report, source, purchaseEvidence: 'purchase_evidence' in parsed ? parsed.purchase_evidence : null, sourceHashes };
}

const staged = stagedScenario();
let currentPurchaseEvidence: unknown = staged?.purchaseEvidence ?? null;
let currentSourceHashes: { run_sha256: string; purchase_sha256: string } | null = staged?.sourceHashes ?? null;
let current: ConsoleReport = staged?.report ?? SAMPLE_REPORT;
let currentIsSample = staged === null;
let currentIsImported = false;
let sourceReport:unknown = staged?.source ?? SAMPLE_REPORT;
// Every new user action invalidates pending responses from earlier actions.
let actionGeneration = 0;
const capabilities = capabilitiesForMode(deploymentMode());

function updateRunAvailability(): void {
  const button = byId('run') as HTMLButtonElement;
  button.hidden = !capabilities.canRunScenario;
  button.disabled = !capabilities.canRunScenario;
  const recordedButton = document.getElementById('open-recorded');
  if (recordedButton) recordedButton.hidden = staged === null;
  const runHelp = document.getElementById('run-help');
  if (runHelp) runHelp.hidden = !capabilities.canRunScenario;
  const notice = document.getElementById('mode-notice');
  if (notice) notice.hidden = capabilities.canRunScenario;
  button.title = capabilities.runDisabledReason ?? '';
  const relay = document.getElementById('relay');
  if (relay) relay.hidden = staged === null;
  const preview = document.getElementById('mode-preview');
  if (preview) preview.hidden = staged !== null;
  const importButton = document.getElementById('open-import');
  if (importButton) importButton.hidden = staged !== null || capabilities.canRunScenario;
  if (staged) {
    const runId = document.getElementById('relay-run');
    if (runId) runId.textContent = staged.report.run_id;
    const created = document.getElementById('relay-created');
    if (created) created.textContent = when(staged.report.created_at);
  } else {
    const local = deploymentMode() === 'local';
    const noticeText = document.getElementById('mode-notice-text');
    if (noticeText) noticeText.textContent = 'The viewer opens reports on your device and makes no network request after it loads.';
    const eyebrow = document.querySelector<HTMLElement>('.intro .eyebrow');
    const title = document.getElementById('intro-title');
    const copy = document.getElementById('intro-copy');
    const previewTitle = document.querySelector<HTMLElement>('.preview-title');
    if (eyebrow) eyebrow.textContent = local ? 'Local mode · synthetic scenario' : 'Evidence viewer · no recorded report bundled';
    if (title) title.textContent = local ? 'Run a synthetic scenario on your machine' : 'Open an evidence report to inspect';
    if (copy) copy.textContent = local
      ? 'Run the built-in A → B → C scenario with synthetic data. It does not repeat the recorded purchase.'
      : 'Import a report to inspect its saved evidence. This deployment has no recorded run embedded.';
    if (previewTitle) previewTitle.textContent = local ? 'Local scenario · synthetic data' : 'Inspect imported report evidence';
    const steps = document.querySelectorAll<HTMLElement>('.pathway li');
    const localSteps = [
      ['Agent A runs a built-in procedure', 'Synthetic input; no provider purchase'],
      ['Local checks run', 'The scenario checks its procedure and result'],
      ['Agents B and C continue', 'Built-in procedures on synthetic data'],
    ];
    const importSteps = [
      ['Open a saved report', 'Import JSON from your device'],
      ['Inspect its evidence', 'Claims remain labelled by their source'],
      ['Export or replace it', 'No agents run in viewer mode'],
    ];
    steps.forEach((step, index) => {
      const [heading, description] = (local ? localSteps : importSteps)[index];
      const strong = step.querySelector('strong');
      const text = step.querySelector('p');
      if (strong) strong.textContent = heading;
      if (text) text.textContent = description;
    });
    const previewNote = document.querySelector<HTMLElement>('.preview-note');
    if (previewNote) previewNote.textContent = local ? 'This local scenario uses synthetic data and does not repeat the recorded provider purchase' : 'The viewer inspects reports locally and does not execute agents';
  }
}

function beginAction(): number {
  actionGeneration += 1;
  const runButton = byId('run') as HTMLButtonElement;
  runButton.disabled = !capabilities.canRunScenario;
  runButton.setAttribute('aria-busy', 'false');
  return actionGeneration;
}

function isCurrentAction(generation: number): boolean {
  return generation === actionGeneration;
}

function render(report: ConsoleReport, isSample: boolean, imported=false): void {
  currentIsImported=imported;
  current = report;
  currentIsSample = isSample;
  renderLabels(report);
  renderBanner(report, isSample, imported);
  const origin = document.getElementById('report-source');
  if (origin) origin.textContent = imported ? (isSample ? 'Imported example · unverified' : 'Imported file · unverified') : isSample ? 'Example report' : staged ? 'Recorded synthetic task execution' : 'Current scenario report';
  const importName = document.getElementById('import-name');
  if (importName && !imported) importName.textContent = '';
  const reset = document.getElementById('reset-example');
  if (reset) reset.hidden = isSample && !imported;
  const resetRecorded = document.getElementById('reset-recorded');
  if (resetRecorded) resetRecorded.hidden = staged === null || (!imported && report === staged.report);
  const purchaseButton = document.getElementById('download-purchase-record') as HTMLButtonElement | null;
  if (purchaseButton) purchaseButton.hidden = !currentPurchaseEvidence || imported;
  const sourceHashes = document.getElementById('recorded-source-hashes');
  if (sourceHashes) {
    sourceHashes.hidden = !currentSourceHashes || imported || report !== staged?.report;
    if (currentSourceHashes) {
      sourceHashes.replaceChildren(
        h('dt', undefined, 'Run file SHA-256'),
        h('dd', undefined, currentSourceHashes.run_sha256),
        h('dt', undefined, 'Purchase export SHA-256'),
        h('dd', undefined, currentSourceHashes.purchase_sha256),
      );
    }
  }
  renderTimeline(byId('view-timeline'), report);
  renderCapsules(byId('view-capsules'), report);
  renderTransfer(byId('view-transfer'), report);
  renderBudget(byId('view-budget'), report);
  renderQueue(byId('view-queue'), report);
  renderOperations(byId('view-operations'), report, exportBundle, imported || isSample || report === staged?.report);
  renderLimitations(report);
  setTabCount('timeline', report.tasks ? String(report.tasks.length) : '');
  setTabCount('capsules', report.capsules ? String(report.capsules.length) : '');
  const unsettled = report.purchases?.filter((p) => isUnresolved(p) || isAwaitingPayment(p)).length ?? 0;
  setTabCount('budget', unsettled > 0 ? `${unsettled} open` : '');
  const open = report.queue?.filter((item) => item.state === 'open').length ?? 0;
  setTabCount('queue', open > 0 ? `${open} open` : '');
}

function setStatus(message: string, isError = false): void {
  const status = byId('status');
  status.textContent = message;
  status.classList.toggle('error', isError);
}

// Accepts the console report, or the legacy demo report which gets adapted.
export function parseReportResponse(value: unknown): { report: ConsoleReport; adapted: boolean } {
  if (isAutonomousReport(value)) return { report: adaptAutonomousReport(value), adapted: true };
  if (typeof value === 'object' && value !== null && 'labels' in value) {
    return { report: parseConsoleReport(value), adapted: false };
  }
  return { report: adaptDemoReport(value), adapted: true };
}

async function post(path: string): Promise<Response> {
  return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
}

async function runScenario(): Promise<void> {
  if (!capabilities.canRunScenario) {
    setStatus(capabilities.runDisabledReason ?? 'Scenario execution is unavailable');
    return;
  }
  const generation = beginAction();
  const button = byId('run') as HTMLButtonElement;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  setStatus('Running the scenario and checking its results');
  try {
    let source = '/api/scenario';
    let response = await post(source);
    if (response.status === 404) {
      source = '/api/demo';
      response = await post(source);
    }
    if (!response.ok) throw new Error(`The run failed (${source} answered ${response.status}). The previous report is still shown.`);
    const raw:unknown=await response.json();
    if (!isCurrentAction(generation)) return;
    const { report, adapted } = parseReportResponse(raw);
    sourceReport=raw;
    render(report, false);
    setStatus(
      adapted
        ? `Loaded run ${report.run_id} from the legacy ${source} report. Sections it cannot fill are marked not available.`
        : `Loaded run ${report.run_id} from ${source}.`,
    );
  } catch (error) {
    if (!isCurrentAction(generation)) return;
    setStatus(error instanceof Error ? error.message : 'The run failed', true);
  } finally {
    if (isCurrentAction(generation)) {
      button.disabled = !capabilities.canRunScenario;
      button.setAttribute('aria-busy', 'false');
    }
  }
}

function exportBundle(): void {
  const bundle = {
    bundle_format: 'agsemo-console-evidence/1',
    exported_at: new Date().toISOString(),
    is_sample_fixture: currentIsSample,
    is_imported_report: currentIsImported,
    source_report: sourceReport,
    ...(currentPurchaseEvidence ? { purchase_evidence: currentPurchaseEvidence } : {}),
    ...(currentSourceHashes ? { source_hashes: currentSourceHashes } : {}),
    labels: current.labels,
    limitations: current.limitations,
    report: current,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `evidence-${current.run_id}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  setStatus(`Evidence bundle for ${current.run_id} downloaded${currentIsSample ? ' (sample data, not a real run)' : ''}.`);
}

function downloadPurchaseRecord(): void {
  if (!currentPurchaseEvidence || currentIsImported) return;
  const operation = typeof currentPurchaseEvidence === 'object' && currentPurchaseEvidence !== null && 'operation_id' in currentPurchaseEvidence
    && typeof currentPurchaseEvidence.operation_id === 'string' ? currentPurchaseEvidence.operation_id : 'recorded';
  const url = URL.createObjectURL(new Blob([JSON.stringify(currentPurchaseEvidence, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `telegraph-purchase-${operation}.json`;
  document.body.append(link); link.click(); link.remove(); URL.revokeObjectURL(url);
  setStatus(`Downloaded the recorded purchase export for ${operation}; provider cost and settlement remain unverified`);
}

function downloadExample(): void {
  const bundle = {
    bundle_format: 'agsemo-console-evidence/1',
    exported_at: new Date().toISOString(),
    is_sample_fixture: true,
    is_imported_report: false,
    example_notice: 'Invented example data for exploring the console. Nothing was run.',
    source_report: SAMPLE_REPORT,
    labels: SAMPLE_REPORT.labels,
    limitations: SAMPLE_REPORT.limitations,
    report: SAMPLE_REPORT,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `example-evidence-${SAMPLE_REPORT.run_id}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  setStatus('Example JSON downloaded, choose Import report and select that file to try it');
}

function resetExample(view: ViewKey = 'timeline'): void {
  beginAction();
  sourceReport = SAMPLE_REPORT;
  currentPurchaseEvidence = null;
  currentSourceHashes = null;
  render(SAMPLE_REPORT, true);
  selectTab(view, false);
  setStatus('Showing invented example data, no run was executed');
}

function resetRecorded(view: ViewKey = 'timeline'): void {
  if (!staged) return;
  beginAction();
  sourceReport = staged.source;
  currentPurchaseEvidence = staged.purchaseEvidence;
  currentSourceHashes = staged.sourceHashes;
  render(staged.report, false);
  selectTab(view, false);
  setStatus('Showing the recorded purchase and its synthetic execution. The testnet label is operator-supplied; cost is unknown, settlement is unverified, and this viewer makes no current network request.');
}

function initialView(): ViewKey {
  const wanted = location.hash.slice(1);
  return VIEWS.find((view) => view.key === wanted)?.key ?? 'timeline';
}

buildTabs();
render(current, currentIsSample);
selectTab(initialView(), false);
setStatus(staged ? 'Showing the recorded purchase and its synthetic execution. The testnet label is operator-supplied; cost is unknown, settlement is unverified, and this viewer makes no current network request.' : '');
updateRunAvailability();
window.addEventListener('hashchange', () => {
  const wanted = initialView();
  if (wanted !== activeView) selectTab(wanted, false);
});
byId('run').addEventListener('click', () => {
  void runScenario();
});

function scrollBehavior(): ScrollBehavior {
  return matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
}

/* ---------- Hero relay: replay and count-up of the recorded figures ---------- */

function initRelay(): void {
  const relay = document.getElementById('relay');
  const replay = document.getElementById('relay-replay');
  if (!relay || !replay) return;
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const running = new Map<HTMLElement, { frame: number; timer: number }>();
  const finish = (counter: HTMLElement): void => {
    const state = running.get(counter);
    if (!state) return;
    cancelAnimationFrame(state.frame);
    clearTimeout(state.timer);
    running.delete(counter);
    counter.textContent = counter.dataset.total ?? counter.textContent;
  };
  const settle = (): void => {
    for (const counter of [...running.keys()]) finish(counter);
  };
  // Each figure counts up when its own entrance starts, so the numbers stay in step with the relay.
  relay.addEventListener('animationstart', (event) => {
    if (event.animationName !== 'rise' || !(event.target instanceof HTMLElement)) return;
    const counter = event.target.querySelector<HTMLElement>('.relay-count');
    const total = Number(counter?.dataset.total);
    if (!counter || !Number.isInteger(total) || total <= 0) return;
    const duration = 400 + total * 35;
    const startedAt = performance.now();
    finish(counter);
    const state = { frame: 0, timer: 0 };
    const tick = (now: number): void => {
      const progress = Math.min(1, (now - startedAt) / duration);
      counter.textContent = String(Math.round(total * (1 - (1 - progress) ** 3)));
      if (progress < 1) state.frame = requestAnimationFrame(tick);
      else finish(counter);
    };
    running.set(counter, state);
    counter.textContent = '0';
    state.frame = requestAnimationFrame(tick);
    // A throttled page may skip frames; the recorded figure must never stay on a partial value.
    state.timer = window.setTimeout(() => finish(counter), duration + 150);
  });
  const syncReplay = (): void => {
    replay.hidden = still.matches;
    if (still.matches) settle();
  };
  syncReplay();
  still.addEventListener('change', syncReplay);
  replay.addEventListener('click', () => {
    settle();
    relay.classList.add('still');
    void relay.offsetWidth;
    relay.classList.remove('still');
  });
}

initRelay();
document.getElementById('open-recorded')?.addEventListener('click', () => {
  resetRecorded('timeline');
  document.querySelector('.report-context')?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
});
document.getElementById('open-import')?.addEventListener('click', () => byId('import').click());
document.getElementById('show-limits')?.addEventListener('click', () => {
  const details = document.getElementById('limits-details');
  if (!(details instanceof HTMLDetailsElement)) return;
  details.open = true;
  details.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
  details.querySelector('summary')?.focus({ preventScroll: true });
});
document.getElementById('reset-example')?.addEventListener('click', () => resetExample());
document.getElementById('reset-recorded')?.addEventListener('click', () => resetRecorded());
document.getElementById('download-example')?.addEventListener('click', downloadExample);
document.getElementById('export-report')?.addEventListener('click', exportBundle);
document.getElementById('download-purchase-record')?.addEventListener('click', downloadPurchaseRecord);

byId('import').addEventListener('change',async event=>{
 const input=event.currentTarget;if(!(input instanceof HTMLInputElement))return;
 const file=input.files?.[0];if(!file)return;
 const generation=beginAction();
 try {
  if(file.size>2*1024*1024)throw Error('Evidence file exceeds 2 MB');
  const parsed:unknown=JSON.parse(await file.text());
  if(!isCurrentAction(generation))return;
  if(typeof parsed==='object'&&parsed!==null&&'bundle_format' in parsed&&parsed.bundle_format==='agsemo-autonomous-evidence/1'){
   const autonomous=parseAutonomousBundle(parsed);
   sourceReport=autonomous.source;
   currentPurchaseEvidence=null;currentSourceHashes=null;
   render(autonomous.report,false,true);
   const importName=document.getElementById('import-name');
   if(importName)importName.textContent=`${file.name} · imported, unverified`;
   setStatus(`Opened ${file.name} locally`);
   if(isCurrentAction(generation))input.value='';
   return;
  }
  const isBundle=typeof parsed==='object'&&parsed!==null&&'bundle_format' in parsed&&parsed.bundle_format==='agsemo-console-evidence/1';
  const source=isBundle?('source_report' in parsed?parsed.source_report:('report' in parsed?parsed.report:parsed)):parsed;
  const loaded=parseReportResponse(source);
  sourceReport=source;
  currentPurchaseEvidence=isBundle&&'purchase_evidence' in parsed?parsed.purchase_evidence:null;
  currentSourceHashes=isBundle&&'source_hashes' in parsed&&parsed.source_hashes&&typeof parsed.source_hashes==='object'&&'run_sha256' in parsed.source_hashes&&'purchase_sha256' in parsed.source_hashes&&typeof parsed.source_hashes.run_sha256==='string'&&typeof parsed.source_hashes.purchase_sha256==='string'
    ?{run_sha256:parsed.source_hashes.run_sha256,purchase_sha256:parsed.source_hashes.purchase_sha256}:null;
  const isSample=isBundle&&'is_sample_fixture' in parsed&&parsed.is_sample_fixture===true;
  render(loaded.report,isSample,true);
  const importName=document.getElementById('import-name');
  if(importName)importName.textContent=`${file.name} · imported, unverified`;
  setStatus(`Opened ${file.name} locally${isSample?' · invented example':''}`);
 }catch(error){if(isCurrentAction(generation))setStatus(error instanceof Error?error.message:'Import failed',true);}
 if(isCurrentAction(generation))input.value='';
});

const revision = document.querySelector<HTMLMetaElement>('meta[name="collective-revision"]')?.content;
const release = document.querySelector<HTMLMetaElement>('meta[name="collective-release"]')?.content;
if (revision && /^[0-9a-f]{40}$/.test(revision)) {
  const link = h('a', undefined, `${release || 'Deployed build'} · ${revision.slice(0, 7)}`);
  link.href = `https://github.com/agsemo/agsemo-collective/commit/${revision}`;
  link.target = '_blank'; link.rel = 'noopener noreferrer';
  byId('deployment-version').replaceChildren(link);
}
