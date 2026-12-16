import { LITE } from './build-flavor';

/**
 * Features 360 Workbench Lite (free license tier) shows greyed out instead of running: they need
 * an app proxy to a host outside Cribl, or a Backend Function, and that tier allows neither.
 */
export type LiteFeature = 'goatpedia' | 'batch' | 'logo' | 'goldens';
export const LITE_OFF_TITLE = 'Not available on the free license tier';
export const LITE_OFF_REASON: Record<LiteFeature, string> = {
  goatpedia: 'The Goatpedia library is read from its public website, and the free license tier allows no app connections outside Cribl. Open https://wvdlinde-cribl.github.io/goatpedia/ in your browser instead.',
  batch: 'Building many packs runs in a Cribl background function, which the free license tier does not include. Build the packs one at a time instead.',
  logo: 'Logo search reads Wikidata, and the free license tier allows no app connections outside Cribl. Upload the logo as an image instead.',
  goldens: 'The shared golden pool lives on GitHub, and the free license tier allows no app connections outside Cribl. The goldens bundled with this version still work.',
};
/** The message for a Lite-off feature, or null when the feature is on (every non-Lite build). */
export function liteOffReason(feature: LiteFeature | undefined, lite: boolean = LITE): string | null {
  return lite && feature ? `${LITE_OFF_TITLE}. ${LITE_OFF_REASON[feature]}` : null;
}

// The wizard's modes and step sequences, in one place: the left rail, the home
// cards and the step pills all read from here, so a mode's pills can never
// disagree with the screens it actually walks through. Pure data, no React.

export type WizardMode = 'add-pipeline' | 'batch' | 'demo' | 'experiment' | 'post-process' | 'flow' | 'goatpedia';

export interface WizardModeInfo {
  id: WizardMode;
  icon: string;
  /** Short name for the left rail. */
  name: string;
  /** Full title on the home card. */
  title: string;
  desc: string;
  badge?: string;
  /** Kept working (startMode, resume, breadcrumbs) but not offered on the rail or home cards. */
  hidden?: boolean;
}

export const WIZARD_MODES: WizardModeInfo[] = [
  // Replaced on the menu by Build pack flow; the mode itself still works.
  { id: 'experiment', icon: '✦', name: 'Create new pack', title: 'Create new pack', hidden: true,
    desc: 'Build and check extraction, destination mapping, and output shaping. Extraction and mapping can reuse golden knowledge.' },
  { id: 'flow', icon: '⇶', name: 'Build pack flow', title: 'Build pack flow (including post-processing)',
    desc: 'Build a pack with a visual destination flow. Extraction and mapping can reuse golden knowledge. When OCSF is a destination, also builds the post-processing packs that reshape it for other SIEMs, in one run.' },
  { id: 'add-pipeline', icon: '＋', name: 'Modify existing pack', title: 'Modify existing pack',
    desc: 'Add a new pipeline or improve an existing pipeline in a pack already deployed in your environment.' },
  { id: 'batch', icon: '☰', name: 'Batch create', title: 'Batch create',
    desc: 'Upload a CSV or JSON file of up to 200 pipelines and build them in one go.' },
  // A library to look a source up in, not a wizard: no steps. "Build a pack" on an
  // article starts Build pack flow (src/GoatpediaPage.tsx).
  { id: 'goatpedia', icon: '🐐', name: 'Goatpedia library', title: 'Start from the Goatpedia library',
    desc: 'Look up a log source: how the device works, the logs it produces, samples, detections and savings. Then build its pack in one click.' },
  // Off the menu since build 951: customers build packs, and Cribl and partner teams start a
  // demo from Tools › Whiteboards & demos (a board's Deploy demo, or New demo by hand).
  { id: 'demo', icon: '◎', name: 'Demo environment', title: 'Create/Clean demo environment', hidden: true,
    desc: 'Stand up a ready customer demo (live datagen, packs per destination format, isolated routing) — or clean up an earlier demo.' },
  // Off the menu for now (Build pack flow builds post-processing packs); the mode still works.
  { id: 'post-process', icon: '⟲', name: 'Post-processing', title: 'Create a post-processing pipeline', hidden: true,
    desc: 'Transform data you already normalized (OCSF) into a SIEM standard format on the way out. Deploys a self-contained pack you attach as a destination post-processing pipeline.' },
];

/** The modes offered on the home cards. The rail groups the same modes into journeys. */
export const MENU_MODES: WizardModeInfo[] = WIZARD_MODES.filter(m => !m.hidden);

/** What a rail action starts. `improve` pre-selects Add vs Improve on that screen. */
export type RailAction =
  | { kind: 'mode'; mode: WizardMode; improve?: 'add' | 'optimize' }
  | { kind: 'tool'; area: 'samples'; tab: 'sanitize' }
  // newIn: start a new board straight away, open on that view (Draw an architecture).
  | { kind: 'tool'; area: 'whiteboards'; tab: 'boards'; newIn?: 'arch' };

export interface RailJourneyAction {
  id: string;
  label: string;
  /** A few words under the label on the home card; omitted where the label says it all. */
  hint?: string;
  action: RailAction;
  /** Shown greyed out in 360 Workbench Lite: the free license tier cannot run it. */
  liteOff?: LiteFeature;
}

export interface RailJourney {
  id: 'learn' | 'build' | 'improve' | 'show';
  /** Label on the accordion row and the home card title. */
  name: string;
  /** A short example of what someone might say, quoted on the home card. */
  example: string;
  icon: string;
  actions: RailJourneyAction[];
}

/**
 * The left rail and the home cards, one journey at a time. Draw & demo is
 * omitted when Settings › Menu has whiteboards off.
 */
export const RAIL_JOURNEYS: RailJourney[] = [
  { id: 'learn', name: 'Learn a source', example: 'What does a Palo Alto TRAFFIC log contain?', icon: '🐐', actions: [
    { id: 'lookup', label: 'Look up a source', hint: 'How it works, its logs, sample events', action: { kind: 'mode', mode: 'goatpedia' }, liteOff: 'goatpedia' },
    { id: 'anonymize', label: 'Anonymize my sample', hint: 'Strip secrets before you share it', action: { kind: 'tool', area: 'samples', tab: 'sanitize' } },
  ] },
  { id: 'build', name: 'Build packs', example: 'Send FortiGate logs to Splunk CIM and Sentinel.', icon: '⇶', actions: [
    { id: 'one', label: 'Build a pack', hint: 'One source, one or more destinations', action: { kind: 'mode', mode: 'flow' } },
    { id: 'many', label: 'Build many packs', hint: 'From a CSV or JSON list', action: { kind: 'mode', mode: 'batch' }, liteOff: 'batch' },
  ] },
  { id: 'improve', name: 'Improve a pack', example: 'My Okta pack scores 64. Make it better.', icon: '↗', actions: [
    { id: 'score', label: "Raise a pack's score", hint: 'Repair what is lost', action: { kind: 'mode', mode: 'add-pipeline', improve: 'optimize' } },
    { id: 'dest', label: 'Add a destination or pipeline', hint: 'To a deployed pack', action: { kind: 'mode', mode: 'add-pipeline', improve: 'add' } },
  ] },
  { id: 'show', name: 'Draw & demo', example: "Map Acme's estate and demo it tomorrow.", icon: '✎', actions: [
    { id: 'board', label: 'Draw a whiteboard', action: { kind: 'tool', area: 'whiteboards', tab: 'boards' } },
    { id: 'arch', label: 'Draw an architecture', action: { kind: 'tool', area: 'whiteboards', tab: 'boards', newIn: 'arch' } },
    { id: 'demo', label: 'Run a demo', action: { kind: 'mode', mode: 'demo' } },
  ] },
];

/**
 * The start-screen header: the workbench's tools as five labels (not buttons;
 * the actions live in the cards and the menu). Architect and Demo belong to
 * Draw & demo, so they hide when Settings › Menu has whiteboards off.
 */
export interface HeroStep { id: string; label: string; icon: string; whiteboard?: boolean; liteOff?: LiteFeature }
export const HERO_FLOW: HeroStep[] = [
  { id: 'architect', label: 'Architect', icon: '⬡', whiteboard: true },
  { id: 'goatpedia', label: 'Goatpedia', icon: '🐐', liteOff: 'goatpedia' },
  { id: 'sanitize', label: 'Sanitize', icon: '🛡' },
  { id: 'build', label: 'Build', icon: '⇶' },
  { id: 'demo', label: 'Demo', icon: '▶', whiteboard: true },
];

export interface WizardStepContext {
  addImproveAction: 'add' | 'optimize' | null;
  optimizeSample: boolean;
  batchBackground: boolean;
  /** Demo: the clean-up path (scan → remove) instead of create. */
  demoCleanup: boolean;
  /** Build pack flow: "Optimize, but stay parser-safe" is on → the "What reads this data?" step. */
  usageReads?: boolean;
}

/** [step id, pill label]. Step ids are App.tsx's `Step` values. */
export type WizardStep = readonly [string, string];

export function wizardSteps(mode: WizardMode, ctx: WizardStepContext): WizardStep[] {
  switch (mode) {
    case 'experiment':
      return [['select-group', 'Group'], ['name', 'Name'], ['source', 'Source'], ['destination', 'Destinations'],
        ['experiment-setup', 'Build plan'], ['experiment-running', 'Build'], ['experiment-done', 'Results']];
    case 'flow':
      // No Name step (the pack is named on the Flow screen) and no Review step
      // (the Build screen opens with a short summary). No Group step either: the
      // deploy target is chosen last, on the Flow screen (spec 362).
      return [['source', 'Source'], ['destination', 'Flow'],
        ...(ctx.usageReads ? [['usage-reads', 'What reads this data?'] as const] : []),
        ['experiment-running', 'Build'], ['experiment-done', 'Results']];
    case 'add-pipeline':
      if (ctx.addImproveAction === 'optimize') {
        return [['select-group', 'Group'], ['select-pack', 'Pack'], ['select-action', 'Action'], ['select-pipeline', 'Pipeline'],
          ['optimize-goals', 'Goals'], ...(ctx.optimizeSample ? [['optimize-sample', 'Sample'] as const] : []),
          ['optimize-running', 'Improve'], ['optimize-done', 'Done']];
      }
      return [['select-group', 'Group'], ['select-pack', 'Pack'], ['select-action', 'Action'], ['source', 'Source'],
        ['destination', 'Destination'], ['ai-analysis', 'AI analysis'], ['options', 'Options'], ['review', 'Review'],
        ['deploying', 'Deploy'], ['done', 'Done']];
    case 'batch':
      return ctx.batchBackground
        ? [['batch-upload', 'Upload'], ['batch-preflight', 'Pre-flight'], ['select-group', 'Group'], ['batch-bg-running', 'Background run']]
        : [['batch-upload', 'Upload'], ['batch-preflight', 'Pre-flight'], ['select-group', 'Group'], ['batch-running', 'Deploy'], ['batch-done', 'Done']];
    case 'demo':
      return ctx.demoCleanup
        ? [['demo-group', 'Group'], ['demo-sources', 'Sources'], ['demo-cleanup', 'Clean up'], ['demo-cleanup-done', 'Done']]
        : [['demo-group', 'Group'], ['demo-sources', 'Sources'], ['demo-destinations', 'Destinations'], ['demo-routing', 'Routing'],
          ['demo-deploying', 'Build'], ['demo-done', 'Live']];
    case 'post-process':
      return [['select-group', 'Group'], ['name', 'Name'], ['pp-formats', 'Formats'], ['deploying', 'Deploy'], ['done', 'Done']];
    case 'goatpedia':
      return [];
  }
}

/**
 * The step a mode opens on (startMode). Build pack flow opens on Source: its
 * deploy target is picked last. Every other mode keeps its own first screen.
 */
export function firstStep(mode: WizardMode): string {
  switch (mode) {
    case 'flow': return 'source';
    case 'batch': return 'batch-upload';
    case 'demo': return 'demo-group';
    case 'goatpedia': return 'goatpedia';
    case 'add-pipeline':
    case 'experiment':
    case 'post-process':
    default:
      return 'select-group';
  }
}

/** Steps that do work (a build, deploy or scan in flight): no jumping away from them. */
const BUSY = new Set(['experiment-running', 'optimize-running', 'deploying', 'batch-running', 'batch-bg-running', 'demo-deploying']);

export function isBusyStep(step: string): boolean {
  return BUSY.has(step);
}

/**
 * A pill is clickable only to go BACK to an earlier form step, never forward
 * (the Next buttons own the checks), never into or out of a step doing work,
 * and never from a result screen (that run is over; start again from the rail).
 */
export function canJumpToStep(steps: WizardStep[], current: string, target: string): boolean {
  const ci = steps.findIndex(s => s[0] === current);
  const ti = steps.findIndex(s => s[0] === target);
  if (ci < 0 || ti < 0 || ti >= ci) return false;
  if (isBusyStep(current) || isBusyStep(target)) return false;
  if (steps.slice(ti, ci + 1).some(s => isBusyStep(s[0]))) return false;
  return true;
}
