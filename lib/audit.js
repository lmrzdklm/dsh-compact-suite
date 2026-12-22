import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { eventText } from './text.js';
import {
  listWeaveFiles,
  listSpineFiles,
  listLogPruneFiles,
  iterateFileEvents,
  sessionFromFileName,
} from './sources.js';

function stripSession(value) {
  return String(value ?? '').toLowerCase().replace(/^session-/, '');
}

const DAY_MS = 86400000;
const HOT_DAYS = 7;
const WARM_DAYS = 30;

function temperatureOf(mtimeMs, now) {
  if (!Number.isFinite(Number(mtimeMs))) return 'unknown';
  const ageDays = Math.max(0, (now - Number(mtimeMs)) / DAY_MS);
  if (ageDays <= HOT_DAYS) return 'hot';
  if (ageDays <= WARM_DAYS) return 'warm';
  return 'cold';
}

/** 归档冷热：按最后修改时间统计，只作提示，不删除任何原文。 */
export function archiveTemperatureSummary(paths, now = Date.now()) {
  const sources = {
    weave: listWeaveFiles(paths).map((info) => info.mtime),
    spine: listSpineFiles(paths).map((info) => info.mtime),
    logprune: listLogPruneFiles(paths).map((info) => info.mtime),
  };
  const totals = { hot: 0, warm: 0, cold: 0, unknown: 0 };
  const perSource = {};
  for (const [name, times] of Object.entries(sources)) {
    const counts = { hot: 0, warm: 0, cold: 0, unknown: 0 };
    for (const mtime of times) {
      const temp = temperatureOf(mtime, now);
      counts[temp]++;
      totals[temp]++;
    }
    perSource[name] = counts;
  }
  return {
    thresholdsDays: { hot: HOT_DAYS, warm: WARM_DAYS },
    totals,
    sources: perSource,
    cleanableCandidates: totals.cold,
    note: '冷归档仅为可清理候选提示，工具只读，不会删除原文。',
  };
}

function tailLines(file, limit) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split('\n').filter((line) => line.trim() !== '');
    return { total: lines.length, lines: lines.slice(-limit) };
  } catch {
    return { total: 0, lines: [] };
  }
}

/** Pair compaction lifecycle events in one session log and check their originals. */
export function scanCompactionEvents(events) {
  const starts = new Map();
  const ends = new Map();
  const summaries = [];
  const prunes = [];
  const seqSet = new Set(events.map((event) => event.seq));
  for (const event of events) {
    const data = event?.data ?? {};
    if (event.type === 'compaction/start') {
      if (typeof data.compactionId === 'string') starts.set(data.compactionId, { seq: event.seq, time: event.time, turn: data.turn });
    } else if (event.type === 'compaction/end') {
      if (typeof data.compactionId === 'string') ends.set(data.compactionId, { seq: event.seq, error: data.error ?? null });
    } else if (event.type === 'compaction/summary') {
      const range = data.shadowedRange;
      const seqs = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs : [];
      const missing = seqs.filter((seq) => !seqSet.has(seq));
      summaries.push({
        compactionId: data.compactionId ?? null,
        seq: event.seq,
        time: event.time ?? null,
        range: range && typeof range.start === 'number' && typeof range.end === 'number' ? [range.start, range.end] : null,
        shadowedSeqs: seqs.length,
        shadowedTokens: Number(data.shadowedTokenCount) || 0,
        model: data.model ?? '',
        provider: data.provider ?? '',
        preview: eventText(event, 300).replace(/\s+/g, ' ').slice(0, 240),
        missingFromLog: missing.length,
        missingSeqs: missing.slice(0, 10),
        summaryHash: createHash('sha1').update(JSON.stringify([data.summary ?? null, range ?? null])).digest('hex').slice(0, 12),
      });
    } else if (event.type === 'compaction/prune') {
      const range = data.shadowedRange;
      const seqs = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs : [];
      const missing = seqs.filter((seq) => !seqSet.has(seq));
      prunes.push({
        seq: event.seq,
        time: event.time ?? null,
        range: range && typeof range.start === 'number' && typeof range.end === 'number' ? [range.start, range.end] : null,
        shadowedSeqs: seqs.length,
        shadowedTokens: Number(data.shadowedTokenCount) || 0,
        missingFromLog: missing.length,
      });
    }
  }
  for (const item of summaries) {
    const start = starts.get(item.compactionId);
    const end = ends.get(item.compactionId);
    item.startSeq = start?.seq ?? null;
    item.endSeq = end?.seq ?? null;
    item.error = end?.error ?? null;
  }
  const ordered = [...summaries].sort((a, b) => a.seq - b.seq);
  for (let i = 0; i < ordered.length; i++) {
    const earlier = ordered[i];
    if (!earlier.range) continue;
    for (let j = i + 1; j < ordered.length; j++) {
      const later = ordered[j];
      if (!later.range) continue;
      if (later.range[0] <= earlier.range[1] && earlier.range[0] <= later.range[1]) {
        earlier.supersededBy = later.seq;
        earlier.supersededReason = 'overlap';
        break;
      }
    }
  }
  return { summaries, prunes };
}

export async function weaveManifest(paths, { limit = 20 } = {}) {
  const files = listWeaveFiles(paths);
  const items = [];
  let totalEntries = 0;
  let mismatched = 0;
  for (const info of files) {
    let entries = 0;
    let minSeq = null;
    let maxSeq = null;
    try {
      for await (const event of iterateFileEvents(info.abs, false)) {
        entries++;
        if (minSeq === null || event.seq < minSeq) minSeq = event.seq;
        if (maxSeq === null || event.seq > maxSeq) maxSeq = event.seq;
      }
    } catch { /* keep what we counted */ }
    totalEntries += entries;
    const expected = typeof info.meta?.entries === 'number' ? info.meta.entries : null;
    const ok = expected === null || expected === entries;
    if (!ok) mismatched++;
    items.push({
      file: `${info.sdir}/${info.file}`,
      compactionId: info.meta?.compactionId ?? null,
      sessionId: info.sessionId || info.sdir,
      entries,
      expectedEntries: expected,
      bytes: info.meta?.bytes ?? info.size,
      time: info.meta?.at ?? null,
      seqRange: minSeq === null ? null : [minSeq, maxSeq],
      ok,
    });
  }
  items.sort((a, b) => String(b.time ?? '').localeCompare(String(a.time ?? '')));
  return { totalFiles: items.length, totalEntries, mismatched, items: items.slice(0, limit), allItems: items };
}

export function spineManifest(paths, { limit = 20 } = {}) {
  const files = listSpineFiles(paths);
  const byPrefix = {};
  for (const info of files) {
    const prefix = info.file.split('-')[0];
    byPrefix[prefix] = (byPrefix[prefix] ?? 0) + 1;
  }
  const cutsFile = path.join(paths.spineDir, 'spine-cuts.jsonl');
  const cuts = [];
  const totals = { saved: 0, sessions: new Map() };
  try {
    for (const line of fs.readFileSync(cutsFile, 'utf8').split('\n')) {
      if (line.trim() === '') continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const saved = Number(record.saved) || 0;
      totals.saved += saved;
      const sid = String(record.sid ?? 'unknown');
      const stat = totals.sessions.get(sid) ?? { cuts: 0, saved: 0, tokens: 0 };
      stat.cuts++;
      stat.saved += saved;
      stat.tokens = Math.max(stat.tokens, Number(record.tokens) || 0);
      totals.sessions.set(sid, stat);
      cuts.push({
        ts: record.ts ?? null,
        sid,
        kind: record.kind ?? null,
        pass: record.pass ?? null,
        saved,
        total: record.total ?? null,
        tokens: record.tokens ?? null,
        trigger: record.trigger ?? null,
      });
    }
  } catch { /* no cut log yet */ }
  return {
    shadowFiles: files.length,
    byPrefix,
    cutRecords: cuts.length,
    savedTokens: totals.saved,
    sessions: totals.sessions.size,
    recentCuts: cuts.slice(-limit),
    perSession: [...totals.sessions.entries()].map(([sid, stat]) => ({ sid, ...stat })).slice(0, limit),
  };
}

export function logPruneManifest(paths, { limit = 20 } = {}) {
  const files = listLogPruneFiles(paths);
  const items = [];
  let totalRanges = 0;
  let totalEvents = 0;
  for (const info of files) {
    let ranges = null;
    let complete = null;
    try {
      const seqs = JSON.parse(fs.readFileSync(info.abs + '.seqs.json', 'utf8'));
      ranges = Array.isArray(seqs.ranges) ? seqs.ranges : null;
      complete = seqs.complete ?? null;
    } catch { /* no sidecar */ }
    let events = 0;
    if (ranges) {
      totalRanges += ranges.length;
      events = ranges.reduce((sum, range) => sum + (Number(range[2]) || 0), 0);
      totalEvents += events;
    }
    items.push({
      file: info.file,
      size: info.size,
      session: sessionFromFileName(info.file),
      ranges,
      complete,
      events,
    });
  }
  items.sort((a, b) => String(b.file).localeCompare(String(a.file)));
  return { totalFiles: items.length, totalRanges, totalEvents, items: items.slice(0, limit), allItems: items };
}

function covers(ranges, range) {
  if (!Array.isArray(range)) return false;
  const [start, end] = range;
  return ranges.some((item) => {
    const first = Number(item?.[0]);
    const last = Number(item?.[1]);
    return Number.isFinite(first) && Number.isFinite(last) && first <= start && last >= end;
  });
}

function rangesForSession(weaveItems, logItems, sessionId) {
  const wanted = stripSession(sessionId);
  const ranges = [];
  for (const item of weaveItems) {
    if (stripSession(item.sessionId) === wanted && item.seqRange) ranges.push(item.seqRange);
  }
  for (const item of logItems) {
    if (stripSession(item.session) === wanted && Array.isArray(item.ranges)) {
      for (const range of item.ranges) ranges.push([range[0], range[1]]);
    }
  }
  return ranges;
}

export async function buildAnchors(paths, { events = [], sessionId = '', limit = 20, now = Date.now() } = {}) {
  const { summaries, prunes } = scanCompactionEvents(events);
  const weave = await weaveManifest(paths, { limit });
  const spine = spineManifest(paths, { limit });
  const logprune = logPruneManifest(paths, { limit });
  const coverage = rangesForSession(weave.allItems, logprune.allItems, sessionId);
  const markEvidence = (item) => {
    item.archiveCovered = covers(coverage, item.range);
    if (item.missingFromLog === 0) {
      item.evidence = 'original-in-log';
      item.confidence = 0.95;
    } else if (item.archiveCovered) {
      item.evidence = 'original-in-archive';
      item.confidence = 0.85;
    } else {
      item.evidence = 'missing-original';
      item.confidence = 0.3;
    }
    item.recoverable = item.missingFromLog === 0 || Boolean(item.archiveCovered);
  };
  for (const item of summaries) markEvidence(item);
  for (const item of prunes) markEvidence(item);
  const missing = summaries.filter((s) => s.missingFromLog > 0).length + prunes.filter((p) => p.missingFromLog > 0).length;
  const rejudged = summaries.filter((s) => typeof s.supersededBy === 'number').length;
  const inLog = summaries.filter((s) => s.missingFromLog === 0).length + prunes.filter((p) => p.missingFromLog === 0).length;
  const inArchive = summaries.filter((s) => s.missingFromLog > 0 && s.archiveCovered).length + prunes.filter((p) => p.missingFromLog > 0 && p.archiveCovered).length;
  const unrecoverable = summaries.filter((s) => !s.recoverable).length + prunes.filter((p) => !p.recoverable).length;
  return {
    ok: true,
    sessionId,
    current: {
      eventCount: events.length,
      summaries: summaries.slice(-limit).reverse(),
      prunes: prunes.slice(-limit).reverse(),
    },
    archives: {
      weave: { totalFiles: weave.totalFiles, totalEntries: weave.totalEntries, mismatched: weave.mismatched, items: weave.items },
      spine: { shadowFiles: spine.shadowFiles, byPrefix: spine.byPrefix, cutRecords: spine.cutRecords, savedTokens: spine.savedTokens, sessions: spine.sessions, recentCuts: spine.recentCuts, perSession: spine.perSession },
      logprune: { totalFiles: logprune.totalFiles, totalRanges: logprune.totalRanges, totalEvents: logprune.totalEvents, items: logprune.items },
    },
    audit: {
      summaries: summaries.length,
      prunes: prunes.length,
      missingFromLog: missing,
      rejudged,
      recoverableInLog: inLog,
      recoverableInArchive: inArchive,
      unrecoverable,
      archiveCoverageRanges: coverage.length,
    },
    archiveTemperatures: archiveTemperatureSummary(paths, now),
  };
}
