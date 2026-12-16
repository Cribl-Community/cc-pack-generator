export type SourceMode = '' | 'upload' | 'existing' | 'ai-generate' | 'paste' | 'live-capture';
// 'sentinel' is a pseudo-format: the user picks the concrete Microsoft Sentinel
// table below (stored in WizardState.sentinelTable); the build resolves it to
// the table name (or 'commonsecuritylog' for CSL, which has a dedicated mapping).
// 'commonsecuritylog' stays a valid internal/build format but is no longer a grid card.
// `asim#<dataClass>` variants (asim#authentication, asim#dns, …) are concrete
// ASIM schemas resolved from the sourcetype/sample data class; bare `asim`
// (= NetworkSession) is concretized to one of these at build time.
// `cim#<model|dataClass>` likewise — bare `cim` is concretized to Network Traffic
// (or the selected WizardState.cimModel) at build time.
export type AsimSchemaFormat = `asim#${string}`;
export type CimSchemaFormat = `cim#${string}`;
export type OcsfSchemaFormat = `ocsf#${string}`;
export type DestFormat = 'nextgen' | 'nextgen_parser' | 'ocsf' | OcsfSchemaFormat | 'cef' | 'commonsecuritylog' | 'cim' | CimSchemaFormat | 'ecs' | 'asim' | AsimSchemaFormat | 'chronicle' | 'json' | 'xsiam' | 'passthrough' | 'raw_fields' | 'splunk_raw' | 'splunk_ta' | 'splunk_csv' | 'splunk_json' | 'elastic_raw' | 'elastic_json' | 'chronicle_raw' | 'sentinel' | 'manual';

export interface WizardState {
  packName: string;
  displayName: string;
  description?: string;
  sourceMode: SourceMode;
  sampleEvents: string;
  /**
   * The events have been pseudonymised locally and reviewed (see sample-sanitise.ts).
   *
   * Uploaded, worker-group, pasted and live-captured events are customer data, and
   * sample lines go into AI prompts. This flag is what `aiSampleSnippet` checks before
   * handing text to a model vendor, so it is cleared by `update()` the moment
   * `sampleEvents` changes — a mark granted for one sample must never cover another.
   */
  sampleSanitised?: boolean;
  destFormat: DestFormat;
  destFormats: DestFormat[];
  manualFormat: string;
  routeFilter: string;
  workerGroup: string;
  // Selected Splunk CIM data model (e.g. 'Network_Traffic') for destFormat 'cim'
  // — grounds the AI mapping on that model's exact field list. Optional.
  cimModel?: string;
  // Selected Microsoft Sentinel table (e.g. 'CommonSecurityLog') for the
  // 'sentinel' pseudo-format — resolves to the concrete build destFormat. Optional.
  sentinelTable?: string;
  // Destination config of the 'splunk_ta' format ("Splunk parses"): the chosen TA
  // sourcetype, the index (pre-filled from the TA's eventtypes when they name
  // exactly one — `eventtypeIndex` — and editable in the destination step; empty
  // = no index set) and the TA's index-time keys the pack README lists.
  // Shape = `SplunkTaDestConfig` (src/splunk-ta.ts). Optional.
  // `files`/`appId`/`mode` carry the TA itself (only files readTa reads) so the wizard
  // draft and the generated pack keep it; see `SplunkTaDraft` in src/splunk-ta.ts.
  splunkTa?: { sourcetype: string; index?: string; indexTimeKeys: string[]; files?: { path: string; text: string }[]; appId?: string; mode?: string; filesOmitted?: boolean; source?: string; sourceFromEvent?: boolean; indexTimeOff?: string[] };
  // CrowdStrike NG SIEM "Custom Parser" (`nextgen_parser`): the customer's parser.
  // The pipeline reads only its literal tag assignments (routing hints). Optional.
  ngsiemParser?: import('./ngsiem-parser').NgsiemParser | null;
  // Selected ASIM schema for the 'asim' format — a concrete build format
  // ('asim#authentication', 'asim#dns', …) or 'auto' to let the sourcetype/sample
  // data class decide. Optional (defaults to auto).
  asimSchema?: string;
  // Selected OCSF class for 'ocsf' / 'nextgen' — concrete `ocsf#network` /
  // `ocsf#endpoint` / `ocsf#cloud_audit`, or 'auto' from the data class.
  ocsfSchema?: string;
  // "Optimize, but stay parser-safe" (splunk_ta / nextgen_parser cards only). `enabled` builds the
  // extra `<base>_usage_optimized` pipeline when its plan verifies; `select` picks which one the
  // route sends to (default: the original line). Shape = see src/usage-pack.ts.
  usageOptimization?: {
    enabled: boolean;
    select?: 'original' | 'optimized';
    refs?: import('./usage-references').UsageRefs[];
    cleanup?: boolean;
    keepEmptyVals?: boolean;
    cleanupOnly?: boolean;
    shape?: 'kvp' | 'json' | 'csv' | null;
    delimiter?: string;
    /** "name consumers in the README" (default off): only then does the README show titles. */
    nameConsumers?: boolean;
    /** Optional "GB/day for this source" → the README shows GB/day saved. */
    gbPerDay?: number;
    /** "What reads this data?" raw inputs (dropped files one by one + pastes). Browser state and the
     *  wizard draft only: never AI, pools, score events or logs. `refs` is derived from these. */
    inputs?: import('./usage-reads-step').UsageInputs;
    /** "Nothing to add": no consumer content; the plan keeps what the TA / parser itself reads. */
    nothingToAdd?: boolean;
  };
}

export interface PackPayload {
  packageJson: object;
  routeYml: string;
  pipelineYml: string;
  samplesYml: string;
  sampleData: object[];
}
