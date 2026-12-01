import { fork, type ChildProcess } from 'node:child_process';
import { createPublicKey, type KeyObject } from 'node:crypto';
import type { Capsule, Attestation } from './memory.mts';
import type { InventoryRow, verifyInventoryResult } from './runtime.mts';

export interface CheckerInput { capsule: Capsule; result: unknown; sourceItems: InventoryRow[]; category: string }
interface WorkerResponse { error?: string; verification?: ReturnType<typeof verifyInventoryResult>; attestation?: Attestation; publicKey?: string | Buffer }
export interface CheckerEvidence { verification: NonNullable<WorkerResponse['verification']>; attestation?: Attestation; publicKey: KeyObject | null }
function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function parseResponse(value: unknown): WorkerResponse {
  if (!isRecord(value)) throw new Error('Checker returned invalid evidence');
  if (typeof value.error === 'string') return { error: value.error };
  if (!isRecord(value.verification) || typeof value.verification.passed !== 'boolean') throw new Error('Checker returned invalid verification');
  if (value.attestation !== undefined && !isRecord(value.attestation)) throw new Error('Checker returned invalid attestation');
  if (value.publicKey !== undefined && typeof value.publicKey !== 'string' && !Buffer.isBuffer(value.publicKey)) throw new Error('Checker returned invalid public key');
  return value as unknown as WorkerResponse;
}
export function checkInSeparateProcess(input: CheckerInput): Promise<CheckerEvidence> {
  return new Promise((resolve, reject) => {
    const worker: ChildProcess = fork(new URL('./checker-worker.mts', import.meta.url), [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [], env: {} });
    let settled = false;
    const finish = (error: Error | null, result?: CheckerEvidence): void => { if (settled) return; settled = true; clearTimeout(timer); worker.kill(); if (error) reject(error); else if (result) resolve(result); };
    const timer = setTimeout(() => finish(Error('Checker timeout')), 5000);
    worker.once('error', error => finish(error));
    worker.once('exit', () => { if (!settled) finish(Error('Checker exited without evidence')); });
    worker.once('message', raw => {
      try {
        const message = parseResponse(raw);
        if (message.error) return finish(Error(message.error));
        if (!message.verification) return finish(Error('Checker returned no verification'));
        const publicKey = message.publicKey ? createPublicKey(message.publicKey) : null;
        finish(null, { verification: message.verification, attestation: message.attestation, publicKey });
      } catch (error) { finish(error instanceof Error ? error : Error('Invalid checker evidence')); }
    });
    worker.send(input);
  });
}
