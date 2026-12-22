import fs from 'node:fs';
import { tokenize, tokenCounts, eventText, makeSnippet } from './text.js';
import {
  listWeaveFiles,
  listSpineFiles,
  listLogPruneFiles,
  spineInfo,
  iterateFileEvents,
  sessionFromFileName,
  readWeaveEvents,
  readSpineText,
  readLogPruneEvents,
  parseRef,
} from './sources.js';

const K1 = 1.2;
const FIELD = { title: { weight: 2, b: 0.5 }, text: { weight: 1, b: 0.75 } };
const MAX_QUERIES = 8;
const MAX_DOC_CHARS = 200000;
const DAY_MS = 86400000;
const HOT_DAYS = 7;
const WARM_DAYS = 30;
export const MAX_QUERY_COUNT = MAX_QUERIES;

function numericTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function archiveTemperature(ts, now = Date.now()) {
  if (ts === null || ts === undefined || !Number.isFinite(Number(ts))) return 'unknown';
  const ageDays = Math.max(0, (now - Number(ts)) / DAY_MS);
  if (ageDays <= HOT_DAYS) return 'hot';
  if (ageDays <= WARM_DAYS) return 'warm';
  return 'cold';
}

function sessionKey(value) {
  return String(value ?? '').toLowerCase().replace(/^session-/, '');
}

function eventKeyOf(session, seq) {
  return `${sessionKey(session)}#${seq}`;
}

export function evidenceFor(source) {
  if (source === 'session') return { level: 'direct', confidence: 0.95 };
  if (source === 'weave' || source === 'logprune') return { level: 'archive', confidence: 0.85 };
  return { level: 'shadow', confidence: 0.8 };
}

function matchesSession(filter, ...values) {
  const wanted = String(filter ?? '').trim().toLowerCase().replace(/^session-/, '');
  if (wanted === '') return true;
  return values.some((value) => String(value ?? '').toLowerCase().replace(/^session-/, '').includes(wanted));
}

async function* iterateDocs(ctx) {
  const { paths, source, session, currentEvents, currentSessionId, errors, maxDocChars } = ctx;
  if (source === 'all' || source === 'session') {
    if (Array.isArray(currentEvents) && currentEvents.length > 0 && matchesSession(session, currentSessionId)) {
      for (const event of currentEvents) {
        yield {
          ref: `session:${event.seq}`,
          source: 'session',
          session: currentSessionId,
          title: `session seq ${event.seq} · ${event.type ?? 'event'}`,
          time: event.time ?? null,
          mtime: null,
          eventKey: eventKeyOf(currentSessionId, event.seq),
          text: eventText(event, maxDocChars),
        };
      }
    }
  }
  if (source === 'all' || source === 'weave') {
    for (const info of listWeaveFiles(paths)) {
      if (session && !matchesSession(session, info.sessionId, info.sdir)) continue;
      try {
        for await (const event of iterateFileEvents(info.abs, false)) {
          yield {
            ref: `weave:${info.sdir}/${info.file}#${event.seq}`,
            source: 'weave',
            session: info.sessionId || info.sdir,
            title: `${info.meta?.compactionId ?? info.file} · ${event.type ?? 'event'}`,
            time: event.time ?? null,
            mtime: info.mtime ?? null,
            eventKey: eventKeyOf(info.sessionId || info.sdir, event.seq),
            text: eventText(event, maxDocChars),
          };
        }
      } catch (error) {
        errors.push(`weave ${info.file}: ${String(error?.message ?? error)}`);
      }
    }
  }
  if (source === 'all' || source === 'spine') {
    for (const info of listSpineFiles(paths)) {
      if (session && !matchesSession(session, info.sdir)) continue;
      try {
        const meta = spineInfo(paths, info.sdir, info.file);
        const text = await fs.promises.readFile(info.abs, 'utf8');
        yield {
          ref: `spine:${info.sdir}/${info.file}`,
          source: 'spine',
          session: info.sdir,
          title: meta.title,
          time: null,
          mtime: info.mtime ?? null,
          eventKey: `spine:${info.sdir}/${info.file}`,
          text: text.slice(0, maxDocChars),
        };
      } catch (error) {
        errors.push(`spine ${info.sdir}/${info.file}: ${String(error?.message ?? error)}`);
      }
    }
  }
  if (source === 'all' || source === 'logprune') {
    for (const info of listLogPruneFiles(paths)) {
      const sid = sessionFromFileName(info.file);
      if (session && !matchesSession(session, sid, info.file)) continue;
      try {
        for await (const event of iterateFileEvents(info.abs, info.compressed)) {
          yield {
            ref: `logprune:${info.file}#${event.seq}`,
            source: 'logprune',
            session: sid || info.file,
            title: `${info.file} · ${event.type ?? 'event'}`,
            time: event.time ?? null,
            mtime: info.mtime ?? null,
            eventKey: eventKeyOf(sid || info.file, event.seq),
            text: eventText(event, maxDocChars),
          };
        }
      } catch (error) {
        errors.push(`logprune ${info.file}: ${String(error?.message ?? error)}`);
      }
    }
  }
}

async function hydrateTexts(paths, refs, currentEvents) {
  const texts = new Map();
  const weaveGroups = new Map();
  const logGroups = new Map();
  const sessionBySeq = new Map(currentEvents.map((event) => [event.seq, event]));
  for (const ref of refs) {
    const parsed = parseRef(ref);
    if (!parsed) continue;
    if (parsed.source === 'weave') {
      const key = `${parsed.sdir}/${parsed.file}`;
      let seqs = weaveGroups.get(key);
      if (!seqs) weaveGroups.set(key, (seqs = new Set()));
      seqs.add(parsed.seq);
    } else if (parsed.source === 'logprune') {
      let seqs = logGroups.get(parsed.file);
      if (!seqs) logGroups.set(parsed.file, (seqs = new Set()));
      seqs.add(parsed.seq);
    } else if (parsed.source === 'spine') {
      try { texts.set(ref, await readSpineText(paths, parsed.sdir, parsed.file)); } catch { /* ignore */ }
    } else if (parsed.source === 'session') {
      const parts = [];
      for (let seq = parsed.from; seq <= parsed.to; seq++) {
        const event = sessionBySeq.get(seq);
        if (event) parts.push(eventText(event));
      }
      texts.set(ref, parts.join('\n'));
    }
  }
  for (const [key, seqs] of weaveGroups) {
    const [sdir, file] = key.split('/');
    try {
      const events = await readWeaveEvents(paths, sdir, file, seqs);
      for (const [seq, event] of events) texts.set(`weave:${key}#${seq}`, eventText(event));
    } catch { /* ignore */ }
  }
  for (const [file, seqs] of logGroups) {
    try {
      const events = await readLogPruneEvents(paths, file, seqs);
      for (const [seq, event] of events) texts.set(`logprune:${file}#${seq}`, eventText(event));
    } catch { /* ignore */ }
  }
  return texts;
}

function asIso(time) {
  return typeof time === 'number' && Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/**
 * BM25F batch search. One streaming pass computes document frequencies and keeps
 * only sparse matches; top hits are hydrated afterwards for snippets.
 */
export async function runSearch({ paths, queries, source = 'all', session = '', limit = 5, snippetChars = 160, currentEvents = [], currentSessionId = '', maxDocChars = MAX_DOC_CHARS, maxTotalChars = 6000, errors = [], now: nowArg = Date.now() }) {
  const now = Number.isFinite(Number(nowArg)) ? Number(nowArg) : Date.now();
  const list = (Array.isArray(queries) ? queries : [queries])
    .map((q) => String(q ?? '').trim())
    .filter((q) => q !== '')
    .slice(0, MAX_QUERIES);
  if (list.length === 0) return { ok: false, message: 'queries 不能为空（给 1–8 个要搜的关键词）' };

  const infos = list.map((query) => {
    const stats = tokenCounts(query);
    return { query, terms: [...stats.map.keys()], weights: stats.map, lower: query.toLowerCase() };
  });
  const allTerms = new Set();
  for (const info of infos) for (const term of info.terms) allTerms.add(term);
  if (allTerms.size === 0) return { ok: false, message: 'query 里没有可检索的文字' };

  const df = new Map();
  const sumLen = { title: 0, text: 0 };
  let docsScanned = 0;
  const candidates = [];

  for await (const doc of iterateDocs({ paths, source, session, currentEvents, currentSessionId, errors, maxDocChars })) {
    docsScanned++;
    const titleStats = tokenCounts(doc.title);
    const textStats = tokenCounts(doc.text);
    sumLen.title += titleStats.length;
    sumLen.text += textStats.length;
    const titleCounts = titleStats.map;
    const textCounts = textStats.map;
    const counts = new Map();
    for (const term of allTerms) {
      const titleCount = titleCounts.get(term) ?? 0;
      const textCount = textCounts.get(term) ?? 0;
      if (titleCount || textCount) counts.set(term, [titleCount, textCount]);
    }
    if (counts.size === 0) continue;
    for (const term of counts.keys()) df.set(term, (df.get(term) ?? 0) + 1);
    const lowerTitle = doc.title.toLowerCase();
    const lowerText = doc.text.toLowerCase();
    let phraseBits = 0;
    for (let i = 0; i < infos.length; i++) {
      const lower = infos[i].lower;
      if (lower && (lowerTitle.includes(lower) || lowerText.includes(lower))) phraseBits |= 1 << i;
    }
    candidates.push({
      ref: doc.ref,
      source: doc.source,
      session: doc.session,
      title: doc.title,
      time: doc.time,
      ts: numericTime(doc.time) ?? numericTime(doc.mtime),
      counts,
      lenTitle: titleStats.length,
      lenText: textStats.length,
      phraseBits,
      eventKey: doc.eventKey || doc.ref,
    });
  }

  // 同一条原文（session+seq）出现在多个来源里，来源越多越可靠。
  const eventSources = new Map();
  for (const candidate of candidates) {
    let set = eventSources.get(candidate.eventKey);
    if (!set) eventSources.set(candidate.eventKey, (set = new Set()));
    set.add(candidate.source);
  }

  const total = Math.max(1, docsScanned);
  const avgTitle = sumLen.title / total || 1;
  const avgText = sumLen.text / total || 1;
  const idf = new Map();
  for (const term of allTerms) {
    const d = df.get(term) ?? 0;
    idf.set(term, Math.log(1 + (total - d + 0.5) / (d + 0.5)));
  }

  const ranked = infos.map((info, qi) => {
    const scored = [];
    for (const candidate of candidates) {
      let score = 0;
      let matched = 0;
      for (const term of info.terms) {
        const pair = candidate.counts.get(term);
        if (!pair) continue;
        matched++;
        const titleNorm = pair[0] / (1 - FIELD.title.b + FIELD.title.b * (candidate.lenTitle / avgTitle));
        const textNorm = pair[1] / (1 - FIELD.text.b + FIELD.text.b * (candidate.lenText / avgText));
        const tf = FIELD.title.weight * titleNorm + FIELD.text.weight * textNorm;
        const weight = info.weights.get(term) ?? 1;
        score += weight * (idf.get(term) ?? 0) * (tf / (K1 + tf));
      }
      if (matched === 0) continue;
      if (candidate.phraseBits & (1 << qi)) score += 1.5;
      const sourceCount = eventSources.get(candidate.eventKey)?.size ?? 1;
      let weighted = score;
      if (candidate.ts !== null) {
        // 新的优先：30 天半衰的温和加权（0.85–1.15），避免压过词面相关性。
        const ageDays = Math.max(0, (now - candidate.ts) / DAY_MS);
        weighted *= 0.85 + 0.30 * Math.exp(-ageDays / 30);
      }
      weighted *= 1 + 0.08 * Math.min(3, sourceCount - 1);
      scored.push({ candidate, score: weighted, sourceCount });
    }
    scored.sort((a, b) => b.score - a.score || (b.candidate.time ?? 0) - (a.candidate.time ?? 0));
    return scored;
  });

  const maxHits = Math.max(1, Math.min(50, Math.trunc(limit) || 5));
  let deduped = 0;
  const chosen = ranked.map((group) => {
    const out = [];
    const seen = new Set();
    for (const item of group) {
      const key = item.candidate.eventKey || item.candidate.ref;
      if (seen.has(key)) { deduped++; continue; }
      if (out.length >= maxHits) continue;
      seen.add(key);
      out.push(item);
    }
    return out;
  });
  const refs = new Set();
  for (const group of chosen) for (const item of group) refs.add(item.candidate.ref);
  const texts = await hydrateTexts(paths, refs, currentEvents);

  const budget = Math.max(500, Math.min(20000, Math.trunc(Number(maxTotalChars)) || 6000));
  let usedChars = 0;
  let droppedByBudget = 0;
  const results = infos.map((info, qi) => {
    const hits = [];
    for (const { candidate, score, sourceCount } of chosen[qi]) {
      const snippet = makeSnippet(texts.get(candidate.ref) ?? '', info.query, Math.max(20, Math.floor(snippetChars / 2)));
      const cost = candidate.title.length + candidate.ref.length + snippet.length + 40;
      if (usedChars > 0 && usedChars + cost > budget) { droppedByBudget++; continue; }
      usedChars += cost;
      const evidence = evidenceFor(candidate.source);
      hits.push({
        ref: candidate.ref,
        source: candidate.source,
        session: candidate.session,
        title: candidate.title,
        time: asIso(candidate.time),
        score: Math.round(score * 1000) / 1000,
        sourceCount,
        sources: [...(eventSources.get(candidate.eventKey) ?? new Set([candidate.source]))].sort(),
        temperature: archiveTemperature(candidate.ts, now),
        evidence: evidence.level,
        confidence: evidence.confidence,
        snippet,
      });
    }
    return {
      query: info.query,
      total: ranked[qi].length,
      evidence: hits.length > 0 ? 'found' : 'none',
      hits,
    };
  });

  return {
    ok: true,
    source,
    limit,
    docsScanned,
    deduped,
    budget: { maxChars: budget, usedChars, dropped: droppedByBudget },
    errors: errors.slice(0, 8),
    results,
  };
}

export { matchesSession, MAX_DOC_CHARS };
