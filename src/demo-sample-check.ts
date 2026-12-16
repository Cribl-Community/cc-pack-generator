/**
 * Pure format checks for the demo sample popup (spec 296 Part A): is this the
 * sourcetype picked, which variant of a multi-format source is it, and does the
 * XSIAM CEF requirement block it. No AI, no network: the caller supplies the
 * detected sourcetype (the wizard's detection) and the helper judges it.
 */
import { describeSampleFormat, sampleFormatMatchesVariant } from './sample-format';
import { getMultiFormatSpec } from './pack-builder';
import { getRequiredXsiamSampleFormat } from './xsiam-cef-samples';
import { classifyXsiamSampleFormat, xsiamFormatsMatch, xsiamRequiredFormatMessage } from './xsiam-builder';

export interface DemoSampleCheck {
  /** Set when the detected sourcetype differs from the pick. Keeping the pick stays allowed. */
  mismatch: { detected: string; picked: string } | null;
  /** The variant of a multi-format source the sample matches, if the pick has variants. */
  variant: { id: string; label: string } | null;
  /** Set when XSIAM requires a format the sample is not: Save is blocked with this message. */
  block: { message: string; required: string; detected: string | null } | null;
  formatLabel: string;
}

export type DemoSampleTarget =
  | { kind: 'picked'; sourcetype: string }
  | { kind: 'proposed'; sourcetype: string }
  | { kind: 'unknown' };

export function demoSampleTarget(picked: string | null | undefined, detected: string | null | undefined): DemoSampleTarget {
  const p = (picked || '').trim();
  if (p) return { kind: 'picked', sourcetype: p };
  const d = (detected || '').trim();
  if (d) return { kind: 'proposed', sourcetype: d };
  return { kind: 'unknown' };
}

export function checkDemoSample(input: {
  sourcetype: string;
  events: string[];
  /** The sourcetype the wizard's detection named for these events ('' when none). */
  detectedSourcetype?: string | null;
  destFormats: readonly string[];
}): DemoSampleCheck {
  const { sourcetype, events } = input;
  const desc = describeSampleFormat(events);
  if (!(sourcetype || '').trim()) return { mismatch: null, variant: null, block: null, formatLabel: desc.label };
  const detected = (input.detectedSourcetype || '').trim();
  const mismatch = detected && detected.toLowerCase() !== sourcetype.trim().toLowerCase()
    ? { detected, picked: sourcetype } : null;

  let variant: DemoSampleCheck['variant'] = null;
  const spec = events.length ? getMultiFormatSpec(sourcetype) : null;
  if (spec) {
    const hit = spec.formats.find(f => sampleFormatMatchesVariant(desc, f.id));
    if (hit) variant = { id: hit.id, label: hit.label };
  }

  let block: DemoSampleCheck['block'] = null;
  const required = events.length ? getRequiredXsiamSampleFormat(sourcetype, input.destFormats) : undefined;
  if (required) {
    const seen = classifyXsiamSampleFormat(events.join('\n'));
    if (!seen || !xsiamFormatsMatch(required, seen)) {
      block = { message: xsiamRequiredFormatMessage(required, seen), required, detected: seen };
    }
  }
  return { mismatch, variant, block, formatLabel: desc.label };
}
