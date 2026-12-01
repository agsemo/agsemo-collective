import { generateKeyPairSync } from 'node:crypto';
import type { Serializable } from 'node:child_process';
import type { Capsule, Attestation } from './memory.mts';
import { verifyInventoryResult, type InventoryRow } from './runtime.mts';
import { signAttestation } from './memory.mts';

interface WorkerInput { capsule: Capsule; result: { category: string; records: InventoryRow[] }; sourceItems: InventoryRow[]; category: string }
interface WorkerOutput { verification?: { passed: boolean; [key: string]: unknown }; attestation?: Attestation; publicKey?: string; error?: string }
function isWorkerInput(value: unknown): value is WorkerInput {
  if (!value || typeof value !== 'object') return false;
  const x = value as Record<string, unknown>;
  return !!x.capsule && typeof x.capsule === 'object' && !!x.result && typeof x.result === 'object' && Array.isArray(x.sourceItems) && typeof x.category === 'string';
}
function send(output: WorkerOutput): void { if (process.send) process.send(output as Serializable, () => process.disconnect?.()); }
process.once('message', (raw: unknown) => {
  try {
    if (!isWorkerInput(raw)) throw new Error('Invalid checker input');
    const { capsule, result, sourceItems, category } = raw;
    const verification = verifyInventoryResult({ result, sourceItems, category });
    if (!verification.passed) { send({ verification }); return; }
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const attestation = signAttestation(capsule, { casesPassed: 1, casesTotal: 1, mode: 'synthetic', checkerId: 'isolated-checker' }, privateKey);
    send({ verification, attestation, publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() });
  } catch { send({ error: 'Checker rejected input' }); }
});
