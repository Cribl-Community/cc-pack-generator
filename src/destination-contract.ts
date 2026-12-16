// Shared shape for "a destination's own parsing rule is the checker". Imports nothing.

export type DestinationContractKind = 'splunk_ta' | 'ngsiem_parser';

export interface DestinationContract {
  kind: DestinationContractKind;
  label: string;
  inputShape: 'raw_line' | 'json' | 'csv' | 'kvp';
  extract(raw: string): { fields: Record<string, string | string[]>; unsupported: string[] };
}

function sameValue(a: string | string[] | undefined, b: string | string[] | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => x === b[i]);
  }
  return a === b;
}

export function contractAgreement(
  c: DestinationContract,
  before: string[],
  after: string[],
): { compared: number; agreeing: number; lost: { field: string; events: number }[] } {
  if (before.length !== after.length) {
    throw new Error(`contractAgreement: before has ${before.length} events, after has ${after.length}`);
  }
  let compared = 0;
  let agreeing = 0;
  const lostCount = new Map<string, number>();
  for (let i = 0; i < before.length; i++) {
    const b = c.extract(before[i]).fields;
    const a = c.extract(after[i]).fields;
    for (const field of Object.keys(b)) {
      compared++;
      if (sameValue(b[field], a[field])) agreeing++;
      else lostCount.set(field, (lostCount.get(field) ?? 0) + 1);
    }
  }
  const lost = [...lostCount.entries()]
    .map(([field, events]) => ({ field, events }))
    .sort((x, y) => (x.field < y.field ? -1 : x.field > y.field ? 1 : 0));
  return { compared, agreeing, lost };
}
