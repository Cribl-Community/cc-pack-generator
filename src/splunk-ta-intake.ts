// Splunk TA intake: .tgz reader and loose-file / paste-box helpers. Browser-safe, no node:* imports.
import { isTaPathRead, type TaFile } from './splunk-ta';

export const TA_ARCHIVE_MAX_BYTES = 25 * 1024 * 1024;
export const TA_ENTRY_MAX_BYTES = 5 * 1024 * 1024;

export type TaArchive = { appId: string; files: TaFile[]; ignored: string[] };

async function gunzip(bytes: Uint8Array, max = TA_ARCHIVE_MAX_BYTES, opts: { allowTrailing?: boolean } = {}): Promise<Uint8Array> {
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  writer.write(bytes as unknown as BufferSource).catch(() => {});
  writer.close().catch(() => {});
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let step: ReadableStreamReadResult<Uint8Array>;
    try {
      step = await reader.read();
    } catch (err) {
      // bsdtar (and some exporters) pad the gzip stream with zero blocks; the stream rejects
      // that as trailing junk after it already produced the whole archive.
      if (opts.allowTrailing && total > 0 && /trailing|junk/i.test(String((err as Error)?.message ?? err))) break;
      throw err;
    }
    const { done, value } = step;
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new Error(max === TA_ARCHIVE_MAX_BYTES
        ? `The archive is over the TA_ARCHIVE_MAX_BYTES limit (${TA_ARCHIVE_MAX_BYTES} bytes, 25 MiB) once unpacked.`
        : `The archive is over the ${max}-byte limit once unpacked.`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

function cstr(b: Uint8Array, start: number, len: number): string {
  let end = start;
  const max = start + len;
  while (end < max && b[end] !== 0) end++;
  return new TextDecoder().decode(b.subarray(start, end));
}

function octal(b: Uint8Array, start: number, len: number): number {
  const s = cstr(b, start, len).trim();
  return s ? parseInt(s, 8) || 0 : 0;
}

export async function readTaArchive(bytes: Uint8Array): Promise<TaArchive> {
  if (bytes.length > TA_ARCHIVE_MAX_BYTES) {
    throw new Error(`The archive is over the TA_ARCHIVE_MAX_BYTES limit (${TA_ARCHIVE_MAX_BYTES} bytes, 25 MiB).`);
  }
  const tar = await gunzip(bytes);
  const dec = new TextDecoder('utf-8');
  const entries: { name: string; data: Uint8Array }[] = [];
  let longName: string | null = null;
  let pos = 0;
  while (pos + 512 <= tar.length) {
    const h = tar.subarray(pos, pos + 512);
    if (h.every(x => x === 0)) break;
    let name = cstr(h, 0, 100);
    const size = octal(h, 124, 12);
    const type = String.fromCharCode(h[156] || 48);
    const magic = cstr(h, 257, 5);
    if (magic === 'ustar') {
      const prefix = cstr(h, 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    if (size > TA_ENTRY_MAX_BYTES) {
      throw new Error(`The entry ${name} is over the TA_ENTRY_MAX_BYTES limit (${TA_ENTRY_MAX_BYTES} bytes, 5 MiB).`);
    }
    const dataStart = pos + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    pos = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = cstr(data, 0, data.length); continue; }
    if (type === 'x' || type === 'g' || type === 'K') continue;
    if (longName !== null) { name = longName; longName = null; }
    if (type === '0') entries.push({ name, data });
  }

  const clean = entries.map(e => ({ ...e, name: e.name.replace(/^\.\//, '').replace(/\\/g, '/') })).filter(e => e.name);
  const firstSegs = new Set(clean.map(e => (e.name.includes('/') ? e.name.split('/')[0] : '')));
  let appId = '';
  if (firstSegs.size === 1 && !firstSegs.has('')) appId = [...firstSegs][0];
  const files: TaFile[] = [];
  const ignored: string[] = [];
  for (const e of clean) {
    const path = appId ? e.name.slice(appId.length + 1) : e.name;
    if (!path) continue;
    if (isTaPathRead(path)) files.push({ path, text: dec.decode(e.data) });
    else ignored.push(path);
  }
  return { appId, files, ignored };
}

/* ── Reading the TA back out of a deployed pack (rebuild / upgrade) ── */

/** A pack export (.crbl) is bigger than a TA: samples, lookups. Unpacked ceiling for the read-back. */
export const PACK_ARCHIVE_MAX_BYTES = 100 * 1024 * 1024;
const PACK_TA_DIR = 'data/destination-formats/splunk-ta/';

/**
 * The files a pack archive (.crbl: gzipped or plain tar) keeps under
 * `data/destination-formats/splunk-ta/`, as pack-relative entries for `taFromPackEntries`.
 * Any leading folder the export adds (`./`, `<pack-id>/`) is dropped. Entries outside the
 * TA folder are skipped without being decoded, whatever their size; a TA entry over
 * TA_ENTRY_MAX_BYTES is skipped too. An empty list means the pack holds no TA.
 */
export async function taEntriesFromPackArchive(bytes: Uint8Array): Promise<TaFile[]> {
  const gz = bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  const tar = gz ? await gunzip(bytes, PACK_ARCHIVE_MAX_BYTES, { allowTrailing: true }) : bytes;
  const dec = new TextDecoder('utf-8');
  const out: TaFile[] = [];
  let longName: string | null = null;
  let pos = 0;
  while (pos + 512 <= tar.length) {
    const h = tar.subarray(pos, pos + 512);
    if (h.every(x => x === 0)) break;
    let name = cstr(h, 0, 100);
    const size = octal(h, 124, 12);
    const type = String.fromCharCode(h[156] || 48);
    if (cstr(h, 257, 5) === 'ustar') {
      const prefix = cstr(h, 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    const dataStart = pos + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    pos = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = cstr(data, 0, data.length); continue; }
    if (type === 'x' || type === 'g' || type === 'K') continue;
    if (longName !== null) { name = longName; longName = null; }
    if (type !== '0') continue;
    const norm = name.replace(/\\/g, '/');
    // 0 = at the root; otherwise just past the `/` that precedes the TA folder; 0 with no match = skip.
    const at = norm.startsWith(PACK_TA_DIR) ? 0 : norm.indexOf(`/${PACK_TA_DIR}`) + 1;
    if (at === 0 && !norm.startsWith(PACK_TA_DIR)) continue;
    if (size > TA_ENTRY_MAX_BYTES) continue;
    const path = norm.slice(at);
    if (path.split('/').includes('..')) continue;
    out.push({ path, text: dec.decode(data) });
  }
  return out;
}

const LOOSE_CONFS = ['props.conf', 'transforms.conf', 'eventtypes.conf', 'tags.conf', 'app.conf'];

/** Map a dropped loose file or folder entry (relative path) to a TaFile path, or null when it is not a TA file. */
export function looseTaPath(name: string): string | null {
  const parts = name.replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length) return null;
  const base = parts[parts.length - 1];
  const dir = parts.slice(0, -1);
  for (let i = dir.length - 1; i >= 0; i--) {
    if ((dir[i] === 'default' || dir[i] === 'local') && LOOSE_CONFS.includes(base.toLowerCase())) {
      return `${dir[i]}/${base.toLowerCase()}`;
    }
    if (dir[i] === 'lookups' && /\.csv$/i.test(base)) return `lookups/${base}`;
  }
  if (LOOSE_CONFS.includes(base.toLowerCase()) && !dir.length) return `default/${base.toLowerCase()}`;
  if (/\.csv$/i.test(base)) return `lookups/${base}`;
  return null;
}

/** The file half of a browser drop entry (structural, so tests can fake it without a DOM). */
export interface DropFileLike { name: string; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> }
/** The subset of the browser's FileSystemEntry a drop walk needs. */
export interface DropEntry {
  isFile: boolean; isDirectory: boolean; name: string;
  file?(ok: (f: DropFileLike) => void, err?: (e: unknown) => void): void;
  createReader?(): { readEntries(ok: (es: DropEntry[]) => void, err?: (e: unknown) => void): void };
}
export interface DroppedFile { path: string; file: DropFileLike }

/**
 * Walk dropped entries into files with their path relative to the drop (`Splunk_TA_x/default/props.conf`),
 * descending into folders. A dropped folder arrives in `dataTransfer.files` as one unreadable File and
 * `webkitRelativePath` is empty on drag-and-drop, so the entry API is the only way to keep default/ vs local/.
 * `readEntries` returns batches: read until it returns an empty one. Stops at `maxFiles`.
 */
export async function walkDropEntries(entries: DropEntry[], maxFiles = 5000): Promise<DroppedFile[]> {
  const out: DroppedFile[] = [];
  const visit = async (e: DropEntry, prefix: string): Promise<void> => {
    if (out.length >= maxFiles) return;
    const path = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isFile && e.file) {
      const f = await new Promise<DropFileLike>((ok, err) => e.file!(ok, err));
      out.push({ path, file: f });
    } else if (e.isDirectory && e.createReader) {
      const reader = e.createReader();
      for (;;) {
        const batch = await new Promise<DropEntry[]>((ok, err) => reader.readEntries(ok, err));
        if (!batch.length) break;
        for (const c of batch) await visit(c, path);
      }
    }
  };
  for (const e of entries) await visit(e, '');
  return out;
}

export function looseTaFiles(items: { name: string; text: string }[]): TaFile[] {
  const out: TaFile[] = [];
  for (const it of items) {
    const path = looseTaPath(it.name);
    if (path) out.push({ path, text: it.text });
  }
  return out;
}

export type TaPasteKind = 'props' | 'transforms' | 'eventtypes' | 'tags' | 'app' | 'lookup';

/** Build the TaFile for a paste box: default/ unless local is ticked; a lookup becomes lookups/<name>.csv. */
export function taPasteFile(kind: TaPasteKind, text: string, opts: { local?: boolean; name?: string } = {}): TaFile {
  if (kind === 'lookup') {
    const n = (opts.name || 'lookup').trim().replace(/\.csv$/i, '').replace(/[^\w.-]+/g, '_') || 'lookup';
    return { path: `lookups/${n}.csv`, text };
  }
  return { path: `${opts.local ? 'local' : 'default'}/${kind}.conf`, text };
}

/** Merge incoming files into existing ones (same path replaces); `replaced` lists the paths overwritten. */
export function mergeTaFiles(existing: TaFile[], incoming: TaFile[]): { files: TaFile[]; replaced: string[] } {
  const files = existing.slice();
  const replaced: string[] = [];
  for (const f of incoming) {
    const i = files.findIndex(x => x.path === f.path);
    if (i >= 0) { files[i] = f; replaced.push(f.path); } else files.push(f);
  }
  return { files, replaced };
}
