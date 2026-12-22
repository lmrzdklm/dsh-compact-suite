import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { eventText, unwrapEvent } from './text.js';

const HAS_ZSTD = typeof zlib.createZstdDecompress === 'function';
const WEAVE_FILE = /^[A-Za-z0-9._-]+\.jsonl$/;
const SPINE_TEXT = /^(?:ingress-[A-Za-z0-9._-]+\.raw|cut-[A-Za-z0-9._-]+\.txt|raw-[A-Za-z0-9._-]+\.txt|fold-[A-Za-z0-9._-]+\.(?:raw|txt))$/;
const SESSION_FILE = /^session(?:\.[A-Za-z0-9]+)?\.jsonl(?:\.zstd)?$/i;

export function safeSegment(value) {
  return typeof value === 'string' && value !== '' && value !== '.' && value !== '..' &&
    !/[\\/\0]/.test(value);
}

function readFirstLineSync(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(16384);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString('utf8');
    const at = text.indexOf('\n');
    return at >= 0 ? text.slice(0, at) : text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function readJsonSync(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export function listWeaveFiles(paths) {
  const root = path.join(paths.weaveDir, 'sessions');
  let dirs;
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const dir of dirs) {
    if (!dir.isDirectory() || !safeSegment(dir.name)) continue;
    const dirAbs = path.join(root, dir.name);
    let files;
    try { files = fs.readdirSync(dirAbs); } catch { continue; }
    for (const name of files) {
      if (!name.startsWith('weave-') || !WEAVE_FILE.test(name)) continue;
      const abs = path.join(dirAbs, name);
      let stat;
      try { stat = fs.statSync(abs); } catch { continue; }
      if (!stat.isFile()) continue;
      let meta = null;
      try { meta = JSON.parse(readFirstLineSync(abs)); } catch { /* ignore */ }
      out.push({
        abs,
        sdir: dir.name,
        file: name,
        sessionId: typeof meta?.sessionId === 'string' ? meta.sessionId : '',
        meta,
        size: stat.size,
        mtime: stat.mtimeMs,
      });
    }
  }
  return out;
}

export function listSpineFiles(paths) {
  let dirs;
  try { dirs = fs.readdirSync(paths.spineDir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const dir of dirs) {
    if (!dir.isDirectory() || !safeSegment(dir.name)) continue;
    const dirAbs = path.join(paths.spineDir, dir.name);
    let files;
    try { files = fs.readdirSync(dirAbs); } catch { continue; }
    for (const name of files) {
      if (!SPINE_TEXT.test(name)) continue;
      const abs = path.join(dirAbs, name);
      let stat;
      try { stat = fs.statSync(abs); } catch { continue; }
      if (!stat.isFile()) continue;
      out.push({ abs, sdir: dir.name, file: name, size: stat.size, mtime: stat.mtimeMs });
    }
  }
  return out;
}

/** Human title and session for a Live Compact shadow file. */
export function spineInfo(paths, sdir, file) {
  const dir = path.join(paths.spineDir, sdir);
  if (file.startsWith('ingress-') && file.endsWith('.raw')) {
    const meta = readJsonSync(path.join(dir, file.slice(0, -4) + '.json'));
    return {
      session: sdir,
      title: typeof meta?.target === 'string' ? meta.target : file,
    };
  }
  if (file.startsWith('raw-') && file.endsWith('.txt')) {
    const meta = readJsonSync(path.join(dir, file + '.meta.json'));
    if (meta) {
      const label = meta.label ? ` ${meta.label}` : '';
      return {
        session: sdir,
        title: `${typeof meta.name === 'string' ? meta.name : 'tool'}${label}`,
      };
    }
  }
  return { session: sdir, title: file };
}

export function listLogPruneFiles(paths) {
  let files;
  try { files = fs.readdirSync(paths.logpruneDir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const entry of files) {
    if (!entry.isFile() || !safeSegment(entry.name)) continue;
    const name = entry.name;
    if (name.endsWith('.frames.jsonl') || name.endsWith('.seqs.json')) continue;
    if (!(name.endsWith('.日志') || name.endsWith('.jsonl'))) continue;
    const abs = path.join(paths.logpruneDir, name);
    let stat;
    try { stat = fs.statSync(abs); } catch { continue; }
    out.push({ abs, file: name, size: stat.size, mtime: stat.mtimeMs, compressed: name.endsWith('.日志') });
  }
  return out;
}

export function listSessionFiles(paths, sessionId) {
  const root = paths.sessionsDir;
  let workspaces;
  try { workspaces = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const out = [];
  const wanted = String(sessionId ?? '');
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue;
    const wsAbs = path.join(root, workspace.name);
    let dirs;
    try { dirs = fs.readdirSync(wsAbs, { withFileTypes: true }); } catch { continue; }
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      if (wanted === '' || !(dir.name === wanted || dir.name === `session-${wanted}` || `session-${dir.name}` === wanted)) continue;
      const dirAbs = path.join(wsAbs, dir.name);
      let files;
      try { files = fs.readdirSync(dirAbs); } catch { continue; }
      for (const name of files) {
        if (!SESSION_FILE.test(name)) continue;
        const abs = path.join(dirAbs, name);
        let stat;
        try { stat = fs.statSync(abs); } catch { continue; }
        if (!stat.isFile()) continue;
        const version = Number((/\.v(\d+)\.jsonl/i.exec(name) ?? [])[1] ?? 0);
        out.push({ abs, size: stat.size, mtime: stat.mtimeMs, version });
      }
    }
  }
  out.sort((a, b) => b.version - a.version || b.mtime - a.mtime || (b.size - a.size));
  return out;
}

async function* linesFromFile(abs, compressed) {
  const raw = fs.createReadStream(abs, { flags: 'r', highWaterMark: 256 * 1024 });
  let input = raw;
  if (compressed) {
    if (!HAS_ZSTD) throw new Error('this Node build has no zstd decompressor');
    const decoder = zlib.createZstdDecompress();
    raw.on('error', (error) => decoder.destroy(error));
    input = raw.pipe(decoder);
  }
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of rl) yield line;
  } finally {
    rl.close();
    try { input.destroy(); } catch { /* ignore */ }
    try { raw.destroy(); } catch { /* ignore */ }
  }
}

async function* eventsFromFile(abs, compressed) {
  for await (const line of linesFromFile(abs, compressed)) {
    if (line.trim() === '') continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    const event = unwrapEvent(parsed);
    if (!event || typeof event !== 'object') continue;
    if (typeof event.seq === 'number' && event.seq >= 0) yield { event, wrapper: parsed };
  }
}

export async function readWeaveEvents(paths, sdir, file, wanted) {
  const abs = path.join(paths.weaveDir, 'sessions', sdir, file);
  const found = new Map();
  for await (const { event } of eventsFromFile(abs, false)) {
    if (wanted === null || wanted.has(event.seq)) found.set(event.seq, event);
    if (wanted !== null && found.size >= wanted.size) break;
  }
  return found;
}

export async function readSpineText(paths, sdir, file) {
  return fs.promises.readFile(path.join(paths.spineDir, sdir, file), 'utf8');
}

export async function readLogPruneEvents(paths, file, wanted) {
  const info = listLogPruneFiles(paths).find((item) => item.file === file);
  if (!info) return new Map();
  const found = new Map();
  for await (const { event } of eventsFromFile(info.abs, info.compressed)) {
    if (wanted === null || wanted.has(event.seq)) found.set(event.seq, event);
    if (wanted !== null && found.size >= wanted.size) break;
  }
  return found;
}

export async function readArchiveEvents(abs, compressed, wanted) {
  const found = new Map();
  for await (const { event } of eventsFromFile(abs, compressed)) {
    if (wanted === null || wanted.has(event.seq)) found.set(event.seq, event);
    if (wanted !== null && found.size >= wanted.size) break;
  }
  return found;
}

export function parseRef(ref) {
  const text = String(ref ?? '').trim();
  const colon = text.indexOf(':');
  if (colon < 0) return null;
  const source = text.slice(0, colon);
  const rest = text.slice(colon + 1);
  if (source === 'weave') {
    const hash = rest.lastIndexOf('#');
    if (hash < 0) return null;
    const parts = rest.slice(0, hash).split('/');
    const seq = Number(rest.slice(hash + 1));
    if (parts.length !== 2 || !safeSegment(parts[0]) || !safeSegment(parts[1]) || !Number.isFinite(seq)) return null;
    if (!WEAVE_FILE.test(parts[1])) return null;
    return { source, sdir: parts[0], file: parts[1], seq };
  }
  if (source === 'spine') {
    const parts = rest.split('/');
    if (parts.length !== 2 || !safeSegment(parts[0]) || !safeSegment(parts[1])) return null;
    if (!SPINE_TEXT.test(parts[1])) return null;
    return { source, sdir: parts[0], file: parts[1] };
  }
  if (source === 'logprune') {
    const hash = rest.lastIndexOf('#');
    if (hash < 0) return null;
    const file = rest.slice(0, hash);
    const seq = Number(rest.slice(hash + 1));
    if (!safeSegment(file) || !Number.isFinite(seq)) return null;
    return { source, file, seq };
  }
  if (source === 'session') {
    const match = /^(\d+)(?:-(\d+))?$/.exec(rest);
    if (!match) return null;
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from || to - from > 5000) return null;
    return { source, from, to };
  }
  return null;
}

/** Extract current-session events from the live session object, falling back to disk. */
export function memoryEvents(session) {
  let events = [];
  try {
    const snapshot = session?.snapshotEvents?.();
    if (Array.isArray(snapshot)) events = snapshot.filter((e) => e && typeof e.seq === 'number' && e.seq >= 0);
  } catch {
    return [];
  }
  events.sort((a, b) => a.seq - b.seq);
  return events;
}

export function sessionIdOf(session) {
  try {
    if (typeof session?.id === 'string' && session.id !== '') return session.id;
    if (typeof session?.header?.id === 'string') return session.header.id;
  } catch { /* ignore */ }
  return '';
}

export async function resolveCurrentEvents(exec, paths) {
  let session = null;
  try { session = exec?.agent?.session ?? null; } catch { session = null; }
  const events = memoryEvents(session);
  const sessionId = sessionIdOf(session) || (events.length ? '' : '');
  let expected = 0;
  try { if (typeof session?.seq === 'number') expected = session.seq; } catch { /* ignore */ }
  if (events.length > 0 && events.length >= expected) {
    return { ok: true, source: 'memory', sessionId, events };
  }
  const files = sessionId === '' ? [] : listSessionFiles(paths, sessionId);
  if (files.length > 0) {
    try {
      const stored = [];
      for await (const { event } of eventsFromFile(files[0].abs, files[0].abs.endsWith('.zstd'))) {
        stored.push(event);
      }
      if (stored.length > 0) {
        return { ok: true, source: 'disk', sessionId: sessionId || events[0]?.sessionId || '', events: stored };
      }
    } catch { /* fall through */ }
  }
  if (events.length > 0) return { ok: true, source: 'memory-partial', sessionId, events };
  return { ok: false, source: 'none', sessionId, events: [] };
}

/** Read one ref into plain text. `currentEvents` is used for session refs. */
export async function readRef(paths, ref, currentEvents = []) {
  const parsed = parseRef(ref);
  if (!parsed) return { ok: false, message: `无效的 ref：${ref}` };
  const bySeq = new Map(currentEvents.map((event) => [event.seq, event]));
  if (parsed.source === 'weave') {
    const found = await readWeaveEvents(paths, parsed.sdir, parsed.file, new Set([parsed.seq]));
    const event = found.get(parsed.seq);
    if (!event) return { ok: false, message: `weave 归档里找不到 seq ${parsed.seq}` };
    return {
      ok: true,
      source: 'weave',
      ref,
      title: `${parsed.sdir}/${parsed.file} · seq ${parsed.seq} · ${event.type ?? 'event'}`,
      time: event.time ?? null,
      text: eventText(event),
    };
  }
  if (parsed.source === 'spine') {
    const info = spineInfo(paths, parsed.sdir, parsed.file);
    const text = await readSpineText(paths, parsed.sdir, parsed.file);
    return { ok: true, source: 'spine', ref, title: info.title, time: null, text };
  }
  if (parsed.source === 'logprune') {
    const found = await readLogPruneEvents(paths, parsed.file, new Set([parsed.seq]));
    const event = found.get(parsed.seq);
    if (!event) return { ok: false, message: `log-prune 归档里找不到 seq ${parsed.seq}` };
    return {
      ok: true,
      source: 'logprune',
      ref,
      title: `${parsed.file} · seq ${parsed.seq} · ${event.type ?? 'event'}`,
      time: event.time ?? null,
      text: eventText(event),
    };
  }
  if (parsed.source === 'session') {
    if (bySeq.size === 0) return { ok: false, message: '拿不到当前会话事件流' };
    const parts = [];
    let missing = 0;
    for (let seq = parsed.from; seq <= parsed.to; seq++) {
      const event = bySeq.get(seq);
      if (!event) { missing++; continue; }
      parts.push(`--- seq ${seq} · ${event.type ?? 'event'} ---\n${eventText(event)}`);
    }
    if (parts.length === 0) return { ok: false, message: `会话里找不到 seq ${parsed.from}-${parsed.to}` };
    return {
      ok: true,
      source: 'session',
      ref,
      title: `当前会话 seq ${parsed.from}-${parsed.to}${missing ? `（缺 ${missing} 条）` : ''}`,
      time: null,
      text: parts.join('\n'),
      missing,
    };
  }
  return { ok: false, message: `未知 ref：${ref}` };
}

export function sessionFromFileName(name) {
  const match = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(String(name ?? ''));
  return match ? match[1] : '';
}

export async function* iterateFileEvents(abs, compressed) {
  for await (const { event } of eventsFromFile(abs, compressed)) yield event;
}
