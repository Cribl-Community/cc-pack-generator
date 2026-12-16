// Spec 292 — sourcetype override confirmation (pure core).
//
// Typing a sourcetype in the "Not right?" box is a DRAFT. Only a commit (Use this /
// Enter) makes it the active sourcetype, and the card then shows the committed name
// marked "your choice". This module holds the decisions; App.tsx only renders them.
// Pure: no React, AI or network imports.

import { canonicalizeSourcetype } from './source-recognition';

export interface SourcetypeOverrideCommit {
  /** The trimmed name the SE typed. */
  name: string;
  /** canonicalizeSourcetype(name). */
  canonical: string;
  /** True when canonicalisation changed more than letter case (an alias). */
  aliased: boolean;
  /** True when the commit names the detected sourcetype (a revert, not an override). */
  isDetected: boolean;
}

export interface SourcetypeCardViewInput {
  detected: string;
  confidence: string;
  reason: string;
  active: string;
  draft: string;
}

export interface SourcetypeCardView {
  overridden: boolean;
  heading: string;
  name: string;
  badge: { text: string; kind: 'confidence' | 'user' };
  note: string;
  pendingDraft: boolean;
}

/** Commit a typed draft. Blank → null. Names outside the catalog are accepted. */
export function commitSourcetypeOverride(draft: string, detected: string): SourcetypeOverrideCommit | null {
  const name = (draft || '').trim();
  if (!name) return null;
  const canonical = canonicalizeSourcetype(name);
  return {
    name,
    canonical,
    aliased: canonical !== name.toLowerCase(),
    isDetected: canonical === canonicalizeSourcetype(detected || ''),
  };
}

/** What the detected-sourcetype card shows, derived from the names alone. */
export function sourcetypeCardView(input: SourcetypeCardViewInput): SourcetypeCardView {
  const detected = input.detected || '';
  const confidence = (input.confidence || '').trim();
  const reason = input.reason || '';
  const active = (input.active || '').trim();
  const draft = (input.draft || '').trim();

  const activeCanonical = canonicalizeSourcetype(active);
  const overridden = active !== '' && activeCanonical !== canonicalizeSourcetype(detected);
  const pendingDraft = draft !== '' && canonicalizeSourcetype(draft) !== activeCanonical;

  if (!overridden) {
    return {
      overridden: false,
      heading: 'Detected sourcetype',
      name: detected,
      badge: { text: `${confidence} confidence`, kind: 'confidence' },
      note: reason,
      pendingDraft,
    };
  }
  const conf = confidence ? ` (${confidence} confidence)` : '';
  return {
    overridden: true,
    heading: 'Sourcetype',
    name: active,
    badge: { text: 'your choice', kind: 'user' },
    note: `Detected "${detected}"${conf} — using your sourcetype "${active}" instead.`,
    pendingDraft,
  };
}
