// Epoch-milliseconds expression, shared by pack-builder and the Splunk TA index-time
// translator (which must not import the builder). Moved unchanged from src/pack-builder.ts.
// Apache/NCSA CLF `30/Sep/2026:01:14:22 +0000` is not Date-parseable; reorder it
// to `Sep 30 2026 01:14:22 +0000` (which V8 parses). Non-CLF strings are untouched.
const CLF_TIME_RE = '/^(\\d{1,2})\\/([A-Za-z]{3})\\/(\\d{4}):(\\d{2}:\\d{2}:\\d{2})\\s*([+-]\\d{4})?$/';
// RFC 3164 syslog has no year (`Sep 30 03:14:27`): V8 reads that as 2001, which
// put a third of the packtester timestamps 25 years back (audit 2026-10-12). Use
// the current year, or the previous one when that lands more than a day ahead
// (a December event read in January).
const SYSLOG_NOYEAR_RE = '/^([A-Za-z]{3})\\s+(\\d{1,2})\\s+(\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?)$/';
export function epochMsExprSource(srcExpr: string): string {
  const s = `String(${srcExpr})`;
  const inYear = (y: string) => `new Date(${s}.replace(${SYSLOG_NOYEAR_RE}, '$1 $2 ' + (${y}) + ' $3')).getTime()`;
  const thisYear = 'new Date().getFullYear()';
  const noYear = `(${inYear(thisYear)} > new Date().getTime() + 86400000 ? ${inYear(`${thisYear} - 1`)} : ${inYear(thisYear)})`;
  return `(/^\\d{13}$/.test(${s}) ? Number(${srcExpr}) : /^\\d{10}$/.test(${s}) ? Number(${srcExpr}) * 1000 : /^\\d{13}\\.\\d+$/.test(${s}) ? Number(${srcExpr}) : /^\\d{10}\\.\\d+$/.test(${s}) ? Number(${srcExpr}) * 1000 : ${SYSLOG_NOYEAR_RE}.test(${s}) ? ${noYear} : new Date(${s}.replace(${CLF_TIME_RE}, '$2 $1 $3 $4 $5')).getTime())`;
}
