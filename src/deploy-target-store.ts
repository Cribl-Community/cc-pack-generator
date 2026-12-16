/** The last worker group / fleet a pack was deployed to (browser storage, never throws). */
import { safeGetItem, safeSetItem } from './safe-storage';

const KEY = 'pg-last-deploy-target';

export function loadLastDeployTarget(): string {
  try { return safeGetItem(KEY) || ''; } catch { return ''; }
}

export function saveLastDeployTarget(id: string): void {
  try { safeSetItem(KEY, id); } catch { /* best effort */ }
}
