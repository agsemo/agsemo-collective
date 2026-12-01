import { createHash } from 'node:crypto';
import type { ScenarioReport } from './scenario.mts';

export interface ScenarioManifest {
  schema_version: 1;
  artifact: 'agsemo-collective-scenario';
  created_at: string;
  command: string;
  runtime: { name: 'node'; version: string };
  source_revision: string | null;
  source_worktree_clean: boolean | null;
  seed: number | string;
  reproducibility: string;
  required_environment: string[];
  labels: { data: 'synthetic'; execution: 'scripted'; operator: 'same-operator'; purchase: 'none' };
  files: { 'report.json': { sha256: string; bytes: number } };
}
export function createScenarioManifest(report: ScenarioReport, reportJson: string, revision: string | null, runtimeVersion: string, command: string, createdAt = new Date().toISOString(), sourceClean: boolean | null = null): ScenarioManifest {
  if (report.labels.data !== 'synthetic' || report.labels.operator !== 'same operator' || (report.purchases?.length ?? 0) !== 0) throw new Error('Scenario does not match no-purchase synthetic export labels');
  if (!command.startsWith('node scripts/export-scenario.mts ')) throw new Error('Invalid reproduction command');
  if (!/^node scripts\/export-scenario\.mts [a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(command)) throw new Error('Reproduction command contains local path');
  return {
    schema_version: 1,
    artifact: 'agsemo-collective-scenario',
    created_at: createdAt,
    command,
    runtime: { name: 'node', version: runtimeVersion },
    source_revision: revision,
    source_worktree_clean: sourceClean,
    seed: report.raw.seed,
    reproducibility: 'The seed reproduces datasets and decisions; timestamps, fresh keys and signatures differ between runs',
    required_environment: report.raw.provenance.storage==='postgresql'?['SCENARIO_DATABASE_URL','MEMORY_TENANT','MEMORY_COLLECTIVE']:[],
    labels: { data: 'synthetic', execution: 'scripted', operator: 'same-operator', purchase: 'none' },
    files: { 'report.json': { sha256: createHash('sha256').update(reportJson).digest('hex'), bytes: Buffer.byteLength(reportJson) } },
  };
}
