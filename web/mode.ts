export type CollectiveMode = 'viewer' | 'local' | 'live';

export interface ModeCapabilities {
  canRunScenario: boolean;
  runDisabledReason: string | null;
}

const VIEWER_MESSAGE = 'This deployment can inspect evidence; it does not execute agents';

/** Read the declared mode, treating absent and unknown values as read-only viewer. */
export function resolveCollectiveMode(value: string | null | undefined): CollectiveMode {
  if (value === 'local' || value === 'live') return value;
  return 'viewer';
}

export function capabilitiesForMode(mode: CollectiveMode): ModeCapabilities {
  if (mode === 'viewer') return { canRunScenario: false, runDisabledReason: VIEWER_MESSAGE };
  return { canRunScenario: true, runDisabledReason: null };
}

export function deploymentMode(documentValue: Pick<Document, 'querySelector'> = document): CollectiveMode {
  return resolveCollectiveMode(documentValue.querySelector<HTMLMetaElement>('meta[name="collective-mode"]')?.content);
}
