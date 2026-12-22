import { resolvePaths } from './paths.js';
import { runSearch, evidenceFor } from './search.js';
import { readRef, resolveCurrentEvents } from './sources.js';
import { buildAnchors, archiveTemperatureSummary } from './audit.js';
import { listWeaveFiles, listSpineFiles, listLogPruneFiles } from './sources.js';

export const name = 'dsh-compact-suite';
export const inject = ['tools'];
export const VERSION = '0.4.0';

const SOURCES = ['all', 'weave', 'spine', 'logprune', 'session'];
const OUTPUT_CAP = 12000;

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function capText(text, cap = OUTPUT_CAP) {
  return text.length <= cap ? text : text.slice(0, cap) + '\n…（输出已截断）';
}

function readWindow(text, args, maxChars) {
  const query = typeof args?.query === 'string' ? args.query.trim() : '';
  if (query !== '') {
    const index = text.toLowerCase().indexOf(query.toLowerCase());
    if (index >= 0) {
      let start = Math.max(0, index - Math.floor(maxChars / 2));
      const end = Math.min(text.length, start + maxChars);
      if (end - start < maxChars) start = Math.max(0, end - maxChars);
      const nl = text.lastIndexOf('\n', start);
      if (nl >= 0 && start - nl < 200) start = nl + 1;
      return { text: text.slice(start, end), offset: start + 1, truncated: start > 0 || end < text.length };
    }
  }
  const lines = text.split('\n');
  const offset = Math.max(1, Math.trunc(Number(args?.offset) || 1));
  const limit = Math.max(1, Math.min(1000, Math.trunc(Number(args?.limit) || 120)));
  const out = [];
  let used = 0;
  let truncated = false;
  for (let i = offset - 1; i < lines.length && out.length < limit; i++) {
    const line = lines[i];
    if (out.length > 0 && used + line.length + 1 > maxChars) { truncated = true; break; }
    out.push(line);
    used += line.length + 1;
  }
  if (offset - 1 + out.length < lines.length) truncated = true;
  return { text: out.join('\n'), offset, truncated };
}

const EVIDENCE_LABEL = {
  direct: '当前会话原文',
  archive: '归档原文',
  shadow: '影子归档原文',
  found: '有原文',
  none: '没有证据',
  'original-in-log': '日志原文',
  'original-in-archive': '归档原文',
  'missing-original': '原文缺失（把握低）',
};

const TEMP_LABEL = { hot: '热归档', warm: '温归档', cold: '冷归档' };

function renderSearch(value) {
  if (!value?.ok) return `搜索失败：${value?.message ?? '未知原因'}`;
  const lines = [`来源：${value.source} · 扫描 ${value.docsScanned} 条归档/事件 · 去重 ${value.deduped ?? 0} 条`];
  for (const result of value.results ?? []) {
    if (result.total === 0) {
      lines.push(`\n「${result.query}」：没有找到证据（不知道）`);
      continue;
    }
    if (result.hits.length === 0) {
      lines.push(`\n「${result.query}」：命中 ${result.total} 条，但输出预算已用完（未返回）`);
      continue;
    }
    lines.push(`\n「${result.query}」：命中 ${result.total} 条，返回 ${result.hits.length} 条`);
    for (const hit of result.hits) {
      const label = EVIDENCE_LABEL[hit.evidence] ?? hit.evidence ?? '未知';
      const extra = [];
      if (hit.sourceCount > 1) extra.push(`来源×${hit.sourceCount}`);
      if (hit.temperature && TEMP_LABEL[hit.temperature]) extra.push(TEMP_LABEL[hit.temperature]);
      const meta = extra.length ? ` · ${extra.join(' · ')}` : '';
      lines.push(`- [${hit.source}${hit.time ? ` · ${hit.time}` : ''}] ${hit.title}（${hit.score}）${meta} · 证据：${label} · 把握 ${hit.confidence ?? '?'}`);
      lines.push(`  ref: ${hit.ref}`);
      if (hit.snippet) lines.push(`  ${hit.snippet}`);
    }
  }
  if (value.budget?.dropped > 0) lines.push(`\n输出预算：已用 ${value.budget.usedChars}/${value.budget.maxChars} 字符，丢弃 ${value.budget.dropped} 条（可调 maxTotalChars）`);
  if (value.sessionNote) lines.push(`\n注意：${value.sessionNote}`);
  if (value.errors?.length) lines.push(`\n有 ${value.errors.length} 个来源读取失败：${value.errors[0]}`);
  return capText(lines.join('\n'));
}

function renderRead(value) {
  if (!value?.ok) return `读取失败：${value?.message ?? '未知原因'}`;
  const label = EVIDENCE_LABEL[value.evidence] ?? value.evidence ?? '未知';
  return capText(`[${value.source}] ${value.title}\nref: ${value.ref}\n证据：${label} · 把握 ${value.confidence ?? '?'}\n\n${value.text}`);
}

function renderAnchors(value) {
  if (!value?.ok) return `审计失败：${value?.message ?? '未知原因'}`;
  const out = [];
  const { current, archives, audit } = value;
  out.push(`压缩锚点审计（当前会话 ${value.sessionId || '未知'}，事件 ${current.eventCount}）`);
  out.push(`摘要 ${audit.summaries} 个 · 纯裁剪 ${audit.prunes} 个 · 缺原文 ${audit.missingFromLog} 个 · 改判 ${audit.rejudged ?? 0} 个 · 不可恢复 ${audit.unrecoverable ?? 0} 个 · 归档覆盖区间 ${audit.archiveCoverageRanges} 个`);
  if (current.summaries.length > 0) {
    out.push('\n摘要锚点：');
    for (const item of current.summaries) {
      const range = item.range ? `seq ${item.range[0]}-${item.range[1]}` : '无区间';
      out.push(`- #${item.seq} ${item.compactionId ?? ''} ${range} · 折叠 ${item.shadowedSeqs} 条 / ${item.shadowedTokens} token · 证据：${EVIDENCE_LABEL[item.evidence] ?? item.evidence} · 把握 ${item.confidence ?? '?'}${item.model ? ` · ${item.model}` : ''}`);
      if (item.supersededBy) out.push(`  ↳ 被后来摘要 #${item.supersededBy} 覆盖（改判留痕）`);
      if (item.preview) out.push(`  ${item.preview}`);
    }
  }
  if (current.prunes.length > 0) {
    out.push('\n裁剪锚点：');
    for (const item of current.prunes) {
      const range = item.range ? `seq ${item.range[0]}-${item.range[1]}` : '无区间';
      out.push(`- #${item.seq} ${range} · ${item.shadowedSeqs} 条 / ${item.shadowedTokens} token · 证据：${EVIDENCE_LABEL[item.evidence] ?? item.evidence} · 把握 ${item.confidence ?? '?'}`);
    }
  }
  const { weave, spine, logprune } = archives;
  out.push('\n归档清单：');
  out.push(`- weave：${weave.totalFiles} 个文件 / ${weave.totalEntries} 条事件 / 数量不符 ${weave.mismatched}`);
  out.push(`- Live Compact：${spine.shadowFiles} 个影子文件（${Object.entries(spine.byPrefix).map(([k, v]) => `${k}×${v}`).join(' ')}）· cut 记录 ${spine.cutRecords} · 省 ${spine.savedTokens} token`);
  out.push(`- log-prune：${logprune.totalFiles} 个文件 / ${logprune.totalRanges} 个区间 / ${logprune.totalEvents} 条事件`);
  if (spine.recentCuts.length > 0) {
    out.push('\n最近切分：');
    for (const cut of spine.recentCuts.slice(-8)) {
      out.push(`- ${cut.ts ?? ''} ${cut.sid ?? ''} ${cut.kind ?? ''} 省 ${cut.saved ?? 0} token（总计 ${cut.total ?? 0}）`);
    }
  }
  return capText(out.join('\n'));
}

function renderStatus(value) {
  if (!value?.ok) return `状态读取失败：${value?.message ?? '未知原因'}`;
  const out = [
    `压缩套件 ${value.version} 状态：`,
    `- 归档根：${value.paths.home}`,
    `- weave：${value.counts.weaveFiles} 个文件`,
    `- Live Compact：${value.counts.spineFiles} 个影子文件`,
    `- log-prune：${value.counts.logpruneFiles} 个归档文件`,
    `- 当前会话：${value.session.id || '未知'}，事件 ${value.session.events}（${value.session.source}）`,
  ];
  if (value.temperatures?.totals) {
    const t = value.temperatures.totals;
    out.push(`- 归档冷热：热 ${t.hot} / 温 ${t.warm} / 冷 ${t.cold}（冷=${value.temperatures.cleanableCandidates} 个可清理候选，仅提示，不删原文）`);
  }
  return capText(out.join('\n'));
}

export function apply(ctx, options = {}) {
  const paths = resolvePaths(options);
  const defaultMaxChars = clampInt(options.maxReadChars, 200, 20000, 4000);
  const disposers = [];
  const warn = (message) => {
    try { ctx?.logger?.warn?.(`dsh-compact-suite: ${message}`); } catch { /* ignore */ }
  };
  const add = (definition) => {
    try { disposers.push(ctx.tools.register(definition)); } catch (error) { warn(`注册 ${definition.name} 失败：${String(error?.message ?? error)}`); }
  };

  add({
    name: 'compact_search',
    host: 'independent',
    description: 'Search compacted history across all local archives and the current session in one call. Batch up to 8 queries. Sources: weave (compaction-weave original events), spine (Live Compact shadow items), logprune (log-prune archives), session (current session full event log), or all. Deduplicates the same session+seq across sources, labels evidence level/confidence, weighs recent hits and events present in multiple sources slightly higher, labels archive heat (hot/warm/cold), and enforces a maxTotalChars budget. Returns ranked hits with an opaque ref for compact_read. Read-only, no network, no index files.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        queries: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8, description: 'Keywords or questions to search for; results are returned per query.' },
        source: { type: 'string', enum: SOURCES, description: 'Which archive to search (default all).' },
        session: { type: 'string', description: 'Optional substring of a session id to filter archive hits.' },
        limit: { type: 'number', description: 'Maximum hits per query (default 5, max 50).' },
        snippetChars: { type: 'number', description: 'Snippet width in characters (default 160, max 400).' },
        maxTotalChars: { type: 'number', description: 'Approximate total output budget across all queries (default 6000, max 20000); low-priority hits are dropped when exhausted.' },
      },
      required: ['queries'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true, required: ['ok'], properties: { ok: { type: 'boolean' } } },
      render: (_args, value) => [{ type: 'text', text: renderSearch(value) }],
    },
    async execute(args, exec) {
      try {
        const queries = Array.isArray(args?.queries) ? args.queries : [];
        const source = SOURCES.includes(args?.source) ? args.source : 'all';
        const limit = clampInt(args?.limit, 1, 50, 5);
        const snippetChars = clampInt(args?.snippetChars, 40, 400, 160);
        const maxTotalChars = clampInt(args?.maxTotalChars, 500, 20000, 6000);
        let current = { ok: false, source: 'none', sessionId: '', events: [] };
        if (source === 'all' || source === 'session') current = await resolveCurrentEvents(exec, paths);
        const errors = [];
        const value = await runSearch({
          paths,
          queries,
          source,
          session: typeof args?.session === 'string' ? args.session : '',
          limit,
          snippetChars,
          maxTotalChars,
          currentEvents: current.events,
          currentSessionId: current.sessionId,
          errors,
        });
        if (value.ok && (source === 'all' || source === 'session') && current.events.length === 0) {
          value.sessionNote = '当前会话事件流不可用（只能搜归档）';
        }
        return value;
      } catch (error) {
        return { ok: false, message: String(error?.message ?? error) };
      }
    },
    presentCall() { return { card: 'generic', title: 'compact_search', kind: 'read' }; },
  });

  add({
    name: 'compact_read',
    host: 'independent',
    description: "Read exact text back from a ref returned by compact_search (weave/spine/logprune/session). ref='session:A-B' reads a seq range of the current session's full event log, including events hidden by compaction. Optional query centers on the first match; otherwise offset/limit are 1-based lines. Read-only.",
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: { type: 'string', description: "Opaque ref from compact_search, or 'session:<seq>' / 'session:<from>-<to>'." },
        query: { type: 'string', description: 'Optional keyword to center the returned window on.' },
        offset: { type: 'number', description: '1-based line offset (ignored when query matches).' },
        limit: { type: 'number', description: 'Maximum lines to return (default 120, max 1000).' },
        maxChars: { type: 'number', description: 'Maximum characters to return (default 4000, max 20000).' },
      },
      required: ['ref'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true, required: ['ok'], properties: { ok: { type: 'boolean' } } },
      render: (_args, value) => [{ type: 'text', text: renderRead(value) }],
    },
    async execute(args, exec) {
      try {
        const ref = typeof args?.ref === 'string' ? args.ref.trim() : '';
        if (ref === '') return { ok: false, message: 'ref 不能为空' };
        let currentEvents = [];
        if (ref.startsWith('session:')) {
          const current = await resolveCurrentEvents(exec, paths);
          if (!current.ok) return { ok: false, message: '拿不到当前会话事件流，无法读取 session ref' };
          currentEvents = current.events;
        }
        const value = await readRef(paths, ref, currentEvents);
        if (!value.ok) return value;
        const maxChars = clampInt(args?.maxChars, 200, 20000, defaultMaxChars);
        const window = readWindow(value.text, args, maxChars);
        const evidence = evidenceFor(value.source);
        return {
          ...value,
          evidence: evidence.level,
          confidence: evidence.confidence,
          text: window.text,
          totalChars: value.text.length,
          truncated: window.truncated,
          offset: window.offset,
        };
      } catch (error) {
        return { ok: false, message: String(error?.message ?? error) };
      }
    },
    presentCall() { return { card: 'generic', title: 'compact_read', kind: 'read' }; },
  });

  add({
    name: 'compact_audit',
    host: 'independent',
    description: "Audit compaction anchors and archive manifests. action='anchors' lists compaction/summary and compaction/prune anchors of the current session with shadowed seq ranges, missing-original checks and archive coverage, plus weave spans, Live Compact cuts and log-prune archives. Each anchor carries an evidence level (original-in-log / original-in-archive / missing-original), a confidence, and a rejudged/superseded trail when a later summary covers the same seq range. action='status' shows resolved archive roots, counts and archive heat (hot/warm/cold; advisory only, never deletes originals). Read-only.",
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['anchors', 'status'], description: 'anchors (default) or status.' },
        limit: { type: 'number', description: 'Maximum entries per section (default 20, max 100).' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, required: ['ok'], properties: { ok: { type: 'boolean' } } },
      render: (_args, value) => [{ type: 'text', text: value?.action === 'status' ? renderStatus(value) : renderAnchors(value) }],
    },
    async execute(args, exec) {
      try {
        const action = args?.action === 'status' ? 'status' : 'anchors';
        const current = await resolveCurrentEvents(exec, paths);
        if (action === 'status') {
          return {
            ok: true,
            action,
            version: VERSION,
            paths,
            counts: {
              weaveFiles: listWeaveFiles(paths).length,
              spineFiles: listSpineFiles(paths).length,
              logpruneFiles: listLogPruneFiles(paths).length,
            },
            temperatures: archiveTemperatureSummary(paths, Date.now()),
            session: { id: current.sessionId, events: current.events.length, source: current.source },
          };
        }
        const limit = clampInt(args?.limit, 1, 100, 20);
        return await buildAnchors(paths, { events: current.events, sessionId: current.sessionId, limit });
      } catch (error) {
        return { ok: false, message: String(error?.message ?? error) };
      }
    },
    presentCall() { return { card: 'generic', title: 'compact_audit', kind: 'read' }; },
  });

  try { ctx?.logger?.info?.(`dsh-compact-suite ${VERSION} 就绪：weave=${paths.weaveDir} spine=${paths.spineDir} logprune=${paths.logpruneDir}`); } catch { /* ignore */ }

  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose?.(); } catch { /* ignore */ }
    }
    disposers.length = 0;
  };
}
