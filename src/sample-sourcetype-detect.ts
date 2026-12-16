/**
 * The ONE sample → sourcetype detector, shared by the wizard's paste box
 * (`App.tsx` detectSourcetype, on blur / upload / capture / pick) and the demo
 * sample popup (`DemoSampleModal`). Never re-fork it: the popup once ran a
 * reduced copy (CEF header + the AI only) and missed every offline tier below.
 *
 * Tier order is load-bearing:
 *   0  CEF header (format first — the vendor is READ, never guessed)
 *   1  datatype parser match (offline, high bar)
 *   1b JSON key signature (offline)
 *   1b' Windows Event XML channel (offline)
 *   1c distinctive golden raw signature (offline)
 *   2  the model — only for data that is allowed to reach it
 *
 * Returns a decision; the caller owns its UI state (adopting, keeping a user pick).
 */
import { recognizeCefSource, matchDatatypeParserBySample, matchJsonSignature, matchWindowsEventXml, matchGoldenSourceBySample, recognizeSourcetype } from './pack-builder';
import { describeSampleFormat } from './sample-library';
import { detectSourcetypeApi } from './api';
import { loadQualitySettings } from './settings-store';
import { sampleNeedsSanitising } from './sample-sanitise';

export interface SampleSourcetypeDetection {
  /** '' when nothing was recognised. */
  sourcetype: string;
  /** 'high' | 'medium' | 'low' when recognised; 'none' when the AI gate refused; '' otherwise. */
  confidence: string;
  reason: string;
  /** True when an offline tier answered (no data left the browser). */
  local: boolean;
}

export interface DetectSampleOptions {
  sourceMode: string;
  sanitised: boolean;
  /** Defaults to the "Require sanitised samples" quality setting. */
  requireSanitised?: boolean;
  /** Injected in tests; defaults to the real detector endpoint. */
  detectApi?: (events: string) => Promise<{ sourcetype?: string; confidence?: string; reason?: string }>;
}

export const AI_GATE_REFUSED_REASON = 'Not recognised locally, and these are real events from your estate — so they were NOT sent to the AI provider for identification. Sanitise the sample below (it happens in your browser), then press “Detect sourcetype”. You can also just type or pick the sourcetype.';

export async function detectSourcetypeFromSample(events: string, opts: DetectSampleOptions): Promise<SampleSourcetypeDetection> {
  const local = (sourcetype: string, confidence: string, reason: string): SampleSourcetypeDetection =>
    ({ sourcetype, confidence, reason, local: true });

  // Tier 0 — format first. A CEF sample (bare or syslog-framed) names its own
  // source in the header, so the vendor is READ, never guessed from extension
  // keys by a vendor datatype regex (framed Infoblox CEF used to match the
  // VMware NSX syslog parser at 100%). `recognizeCefSource` adopts the vendor's
  // sourcetype only where its parser reads CEF (FortiGate, Check Point); every
  // other vendor builds as generic `cef`.
  try {
    const cefSource = recognizeCefSource(events);
    if (cefSource) return local(cefSource.sourcetype, 'high', `Recognised locally: ${cefSource.reason}`);
  } catch { /* a local recogniser fault must not stop the AI path below */ }

  // Tier 1 — offline. `matchDatatypeParserBySample` only answers above a high bar, so a
  // result here is a parser that clearly fits this content rather than a best guess.
  try {
    const match = matchDatatypeParserBySample(events);
    if (match) {
      const rec = recognizeSourcetype(match.parserKey);
      const name = rec.canonical || match.parserKey;
      const fmt = describeSampleFormat(events);
      return local(name,
        match.confidence >= 0.9 ? 'high' : match.confidence >= 0.75 ? 'medium' : 'low',
        `Recognised locally: the ${fmt.label} content matches the ${match.parserKey} parser (${match.method} match, ${Math.round(match.confidence * 100)}%). No data left your browser.`);
    }
  } catch { /* a local recogniser fault must not stop the AI path below */ }

  // Tier 1b — offline JSON key signature. Every JSON datatype parser is a bare
  // `json` serde declaring only fields:["_raw"], so Tier 1's field-overlap signal
  // can never name a SPECIFIC JSON source: an O365 Unified Audit Log fell through
  // to the AI gate below and, for real estate events, stopped at "not recognised".
  // This names well-known JSON feeds from their top-level keys, still 100% offline.
  try {
    const sig = matchJsonSignature(events);
    if (sig) {
      const rec = recognizeSourcetype(sig.sourcetype);
      return local(rec.canonical || sig.sourcetype, 'high',
        `Recognised locally: ${sig.description} — identified by its JSON key signature (${sig.matched.join(', ')}). No data left your browser.`);
    }
  } catch { /* a local recogniser fault must not stop the AI path below */ }

  // Tier 1b' — offline Windows Event XML. Its attributes fingerprint as kvp keys
  // that are the same on every channel, so Tier 1 cannot name it; the `<Channel>`
  // can. Without this a worker-group Windows sample waited 3-4 s on the AI.
  try {
    const win = matchWindowsEventXml(events);
    if (win) {
      return local(win.sourcetype, win.share >= 0.8 ? 'high' : 'medium',
        `Recognised locally: ${win.description} (${Math.round(win.share * 100)}% of the events). No data left your browser.`);
    }
  } catch { /* a local recogniser fault must not stop the AI path below */ }

  // Tier 1c — offline distinctive-signature match. Some golden sources
  // fingerprint as keyless `unstructured` (so Tier 1's field/regex-parser
  // signals can't name them) yet carry a raw marker unique enough to identify
  // on sight — the SAP SAL binary TLV export is the case: its file is usually
  // named only by a numeric timestamp, so it reached the AI gate and stopped
  // at "not recognised". Adopts only on an unambiguous single match.
  try {
    const golden = matchGoldenSourceBySample(events);
    if (golden) {
      const rec = recognizeSourcetype(golden.sourcetype);
      return local(rec.canonical || golden.sourcetype, 'high',
        `Recognised locally: ${golden.description} — identified by its distinctive raw signature. No data left your browser.`);
    }
  } catch { /* a local recogniser fault must not stop the AI path below */ }

  // Tier 2 — the model. Only for data that is allowed to reach it.
  const requireSanitised = opts.requireSanitised ?? loadQualitySettings().requireSanitisedSamples;
  if (requireSanitised && sampleNeedsSanitising(opts.sourceMode) && events.trim() && !opts.sanitised) {
    return { sourcetype: '', confidence: 'none', reason: AI_GATE_REFUSED_REASON, local: false };
  }

  try {
    const data = opts.detectApi ? await opts.detectApi(events) : await detectSourcetypeApi(events);
    if (data.sourcetype) return { sourcetype: data.sourcetype, confidence: data.confidence || 'medium', reason: data.reason || '', local: false };
    // No sourcetype came back. Distinguish "AI unavailable" (Tailscale down,
    // AI not configured, backend error) from a genuine no-match so the user
    // isn't left thinking a valid file was unrecognized. The API surfaces
    // this via confidence 'none' + a reason string.
    return { sourcetype: '', confidence: '', reason: data.reason || 'Sourcetype could not be auto-detected.', local: false };
  } catch (err) {
    // Don't swallow — show why so an AI-unreachable moment isn't mistaken for
    // an unrecognized file.
    return { sourcetype: '', confidence: '', reason: `Detection failed: ${err instanceof Error ? err.message : 'unknown error'}`, local: false };
  }
}
