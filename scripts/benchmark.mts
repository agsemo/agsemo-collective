// Usage: node scripts/benchmark.mts [--seed N] [--tasks N] [--budget N] [--json out.json]
import { writeFile } from 'node:fs/promises';
import { ARMS, FAMILIES, runBenchmark } from '../src/benchmark.mts';
import type { ArmReport, BenchmarkReport } from '../src/benchmark.mts';

function parseArgs(argv: string[]): { seed?: number; tasks?: number; budget?: number; json?: string } {
  const parsed: { seed?: number; tasks?: number; budget?: number; json?: string } = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw Error(`Missing value for ${flag}`);
    if (flag === '--json') parsed.json = value;
    else if (flag === '--seed' || flag === '--tasks' || flag === '--budget') {
      const number = Number(value);
      if (!Number.isSafeInteger(number)) throw Error(`Invalid value for ${flag}`);
      if (flag === '--seed') parsed.seed = number;
      else if (flag === '--tasks') parsed.tasks = number;
      else parsed.budget = number;
    } else throw Error(`Unknown option ${flag}`);
  }
  return parsed;
}

const fmt = (value: number | null, digits = 2): string => (value === null ? 'n/a' : value.toFixed(digits));
const pad = (text: string, width: number): string => text.padEnd(width);

function printReport(report: BenchmarkReport): void {
  const { config, sample } = report;
  console.log(`Paired benchmark (kind=${report.kind}, modelClaims=${report.modelClaims}): scripted solvers on synthetic data, no model`);
  console.log(`seed ${config.seed}, ${sample.paired_tasks} paired hidden tasks (${config.tasksPerFamily} per family), budget ${config.callBudget} connector calls per task`);
  const cm = config.costModel;
  console.log(`cost model (connector calls): authoring ${cm.authoringCalls} (${config.costModelSources.authoringCalls}), verification ${cm.verificationCalls} (${config.costModelSources.verificationCalls}), acquisition ${cm.acquisitionCost}, amortized over ${cm.amortizationReuse} reuses`);
  console.log('');
  const header = `${pad('arm', 24)}${pad('success', 9)}${pad('calls', 7)}${pad('warm/succ', 11)}${pad('cold/succ', 11)}${pad('amort/succ', 12)}${pad('neg.tr', 8)}${pad('stale', 7)}${pad('abstain', 9)}${pad('evid.cov', 10)}break-even`;
  console.log(header);
  for (const arm of ARMS) {
    const a: ArmReport = report.arms[arm];
    const cost = a.cost_per_verified_success;
    console.log(`${pad(arm, 24)}${pad(fmt(a.task_success_rate), 9)}${pad(String(a.connector_calls), 7)}${pad(fmt(cost.warm), 11)}${pad(fmt(cost.cold_start), 11)}${pad(fmt(cost.amortized), 12)}${pad(fmt(a.negative_transfer_rate), 8)}${pad(fmt(a.stale_execution_rate), 7)}${pad(String(a.abstentions), 9)}${pad(fmt(a.evidence_coverage), 10)}${a.break_even_reuse_count === null ? (arm === 'no-memory' ? '-' : 'never') : a.break_even_reuse_count}`);
  }
  console.log('');
  console.log('per family (successes/tasks, connector calls, abstentions, stale executions):');
  for (const family of FAMILIES) {
    const cells = ARMS.map(arm => {
      const f = report.arms[arm].by_family[family];
      return `${arm} ${f.successes}/${f.tasks} ${f.connector_calls}c ${f.abstentions}ab ${f.stale_executions}st`;
    });
    console.log(`  ${pad(family, 19)}${cells.join(' | ')}`);
  }
  console.log('');
  console.log('transfer gain versus no-memory (paired):');
  for (const arm of ARMS.slice(1)) {
    const g = report.arms[arm].transfer_gain;
    if (!g) continue;
    const ci = g.success_delta_ci95 ? `[${fmt(g.success_delta_ci95.lo)}, ${fmt(g.success_delta_ci95.hi)}]` : 'n/a';
    const p = g.sign_test.p_two_sided === null ? 'n/a' : fmt(g.sign_test.p_two_sided, 3);
    console.log(`  ${pad(arm, 24)}success ${fmt(g.success_delta, 3)} ci95 ${ci}, calls saved/task ${fmt(g.calls_saved_per_task)}, sign test wins ${g.sign_test.wins} losses ${g.sign_test.losses} p ${p}`);
  }
  const c = report.arms['verified-capsule'];
  if (c.without_acquisition) console.log(`arm D view (verified-capsule without acquisition): break-even ${c.without_acquisition.break_even_reuse_count ?? 'never'} reuses`);
  console.log('');
  for (const note of sample.notes) console.log(`sample: ${note}`);
  for (const note of report.arms['verified-capsule'].transfer_gain?.notes ?? []) console.log(`note: ${note}`);
  console.log('');
  console.log('limitations:');
  for (const limitation of report.limitations) console.log(`  - ${limitation}`);
}

const args = parseArgs(process.argv.slice(2));
const report = await runBenchmark({ seed: args.seed, tasksPerFamily: args.tasks, callBudget: args.budget });
printReport(report);
if (args.json) {
  await writeFile(args.json, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`\nJSON report written to ${args.json}`);
}
