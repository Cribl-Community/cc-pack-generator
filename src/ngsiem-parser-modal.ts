// Custom Parser modal state logic (testable, no React). The UI is src/NgsiemParserModal.tsx.
import { readNgsiemParser, type NgsiemParser } from './ngsiem-parser';

export const NGSIEM_MODE_ORIGINAL = 'Original line (parser runs in Falcon)';
export const NGSIEM_MODE_OPTIMIZE = 'Optimize, but stay parser-safe';
export const NGSIEM_MODE_OPTIMIZE_NOTE = 'choose it on the CrowdStrike Custom Parser card, after Done';

export const NGSIEM_ACCEPT = '.json,.yaml,.yml';

export function isNgsiemParserFileName(name: string): boolean {
  return /\.(json|ya?ml)$/i.test(name || '');
}

export type NgsiemModalInput = { text: string; fileName?: string | null };
export type NgsiemModalState = { parser: NgsiemParser | null; error: string | null; nextEnabled: boolean };

/** Read a dropped file name + text, or pasted text. A read error keeps Next disabled. */
export function ngsiemModalState(input: NgsiemModalInput): NgsiemModalState {
  if (input.fileName && !isNgsiemParserFileName(input.fileName)) {
    return { parser: null, error: `${input.fileName} is not a .json, .yaml or .yml file.`, nextEnabled: false };
  }
  if (!input.text || !input.text.trim()) return { parser: null, error: null, nextEnabled: false };
  const r = readNgsiemParser(input.text);
  if ('error' in r) return { parser: null, error: r.error, nextEnabled: false };
  return { parser: r, error: null, nextEnabled: true };
}

/** Mode choices: original enabled and selected; optimize shown but disabled. */
export function ngsiemModes(): { label: string; enabled: boolean; selected: boolean; note?: string }[] {
  return [
    { label: NGSIEM_MODE_ORIGINAL, enabled: true, selected: true },
    { label: NGSIEM_MODE_OPTIMIZE, enabled: false, selected: false, note: NGSIEM_MODE_OPTIMIZE_NOTE },
  ];
}
