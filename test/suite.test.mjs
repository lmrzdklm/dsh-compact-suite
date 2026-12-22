import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { tokenize, eventText, makeSnippet } from '../lib/text.js';
import { resolvePaths } from '../lib/paths.js';
import { parseRef, readRef, resolveCurrentEvents } from '../lib/sources.js';
import { runSearch, archiveTemperature } from '../lib/search.js';
import { scanCompactionEvents, buildAnchors, archiveTemperatureSummary } from '../lib/audit.js';
import { apply } from '../lib/index.js';

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function jsonl(lines) {
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
}

function makeFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-suite-'));
  const weaveDir = path.join(home, 'storages', 'dsh-compaction-weave');
  const spineDir = path.join(home, 'compaction-spine', 'shadow');
  const logpruneDir = path.join(home, '记忆', '日志存档');
  const sessionsDir = path.join(home, 'sessions');

  write(
    path.join(weaveDir, 'sessions', 's-aaa', 'weave-1.jsonl'),
    jsonl([
      { kind: 'compaction-weave/span', version: 3, compactionId: 'weave-test-1', sessionId: 'session-abc', entries: 2, bytes: 300, checksum: 'x', at: '2026-12-22T00:00:00.000Z' },
      { event: { type: 'assistant/message', seq: 5, time: 1795343876144, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '讨论压缩插件与小满的桥接方案' }, { type: 'text', text: 'weave archive says hello' }] } } } },
      { event: { type: 'user/message', seq: 6, time: 1795343877000, data: { role: 'user', content: [{ type: 'text', text: '请查找历史里的蓝色大象' }] } } },
    ]),
  );

  write(path.join(spineDir, 'session-abc', 'ingress-abc.json'), JSON.stringify({ target: 'ingress:call_1', sid: 'session-abc', bytes: 20 }));
  write(path.join(spineDir, 'session-abc', 'ingress-abc.raw'), 'spine secret 蓝色鲸鱼 hidden output');
  write(path.join(spineDir, 'session-abc', 'raw-1.txt'), 'raw tool output zebra');
  write(path.join(spineDir, 'session-abc', 'raw-1.txt.meta.json'), JSON.stringify({ name: 'terminal_send', toolCallId: 'call_2', label: '命令' }));
  write(path.join(spineDir, 'session-abc', 'cut-1.txt'), 'cut archived text 压缩前原文');
  write(
    path.join(spineDir, 'spine-cuts.jsonl'),
    jsonl([
      { v: 1, ts: '2026-12-22T00:00:00.000Z', sid: 'session-abc', kind: 'cut', pass: 0, saved: 120, total: 500, tokens: 400, trigger: 'turn-end' },
      { v: 1, ts: '2026-12-22T00:01:00.000Z', sid: 'session-abc', kind: 'cut', pass: 1, saved: 80, total: 380, tokens: 300, trigger: 'turn-end' },
    ]),
  );

  const archiveEvents = [
    { type: 'session', seq: -1, id: 'session-abc' },
    { type: 'user/message', seq: 1, time: 1795343800000, data: { role: 'user', content: [{ type: 'text', text: 'logprune archive 长颈鹿' }] } },
    { type: 'assistant/message', seq: 2, time: 1795343801000, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'logprune reply' }] } } },
  ];
  const archiveFile = path.join(logpruneDir, '20261222_session-abc.日志');
  write(archiveFile, zlib.zstdCompressSync(Buffer.from(jsonl(archiveEvents))));
  write(archiveFile + '.seqs.json', JSON.stringify({ ranges: [[1, 2, 2]], complete: true }));

  const sessionEvents = [
    { seq: 5, type: 'user/message', time: 1795343800000, data: { role: 'user', content: [{ type: 'text', text: '原文 5' }] } },
    { seq: 6, type: 'assistant/message', time: 1795343800001, data: { message: { role: 'assistant', content: [{ type: 'text', text: '原文 6' }] } } },
    { seq: 10, type: 'user/message', time: 1795343800002, data: { role: 'user', content: [{ type: 'text', text: '当前会话里的秘密：橙色狐狸' }] } },
    { seq: 11, type: 'compaction/start', time: 1795343800003, data: { compactionId: 'c1', turn: 1 } },
    {
      seq: 12,
      type: 'compaction/summary',
      time: 1795343800004,
      data: {
        compactionId: 'c1',
        summary: [{ type: 'text', text: '摘要：之前聊了压缩插件' }],
        shadowedRange: { start: 5, end: 6 },
        shadowedSeqs: [5, 6],
        shadowedTokenCount: 100,
        model: 'test-model',
        provider: 'test-provider',
      },
    },
    { seq: 13, type: 'compaction/end', time: 1795343800005, data: { compactionId: 'c1' } },
    { seq: 14, type: 'compaction/prune', time: 1795343800006, data: { shadowedRange: { start: 8, end: 9 }, shadowedSeqs: [8, 9], shadowedTokenCount: 50 } },
  ];

  write(
    path.join(sessionsDir, 'ws', 'session-abc', 'session.v4.jsonl.zstd'),
    zlib.zstdCompressSync(
      Buffer.from(
        jsonl([
          { type: 'session', seq: -1, id: 'session-abc' },
          { type: 'user/message', seq: 100, time: 1795343900000, data: { role: 'user', content: [{ type: 'text', text: 'disk fallback 回退文本' }] } },
        ]),
      ),
    ),
  );

  return { home, paths: { home, weaveDir, spineDir, logpruneDir, sessionsDir }, sessionEvents };
}

const fixture = makeFixture();
test.after(() => fs.rmSync(fixture.home, { recursive: true, force: true }));

test('tokenize handles CJK bigrams/trigrams and Latin words', () => {
  const tokens = tokenize('压缩插件 Live Compact 2026');
  assert.ok(tokens.includes('压缩'));
  assert.ok(tokens.includes('缩插'));
  assert.ok(tokens.includes('插件'));
  assert.ok(tokens.includes('压缩插'));
  assert.ok(tokens.includes('live'));
  assert.ok(tokens.includes('compact'));
  assert.ok(tokens.includes('2026'));
  assert.deepEqual(tokenize('  '), []);
});

test('eventText extracts session and archive event content', () => {
  const text = eventText({ type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'reasoning', text: 'why' }, { type: 'text', text: 'answer' }] } } });
  assert.match(text, /why/);
  assert.match(text, /answer/);
  const tool = eventText({ type: 'tool/call', seq: 2, data: { name: 'terminal_send', arguments: { command: 'ls' } } });
  assert.match(tool, /terminal_send/);
  assert.match(tool, /ls/);
  assert.match(makeSnippet('prefix 蓝色大象 suffix', '蓝色大象', 5), /蓝色大象/);
});

test('resolvePaths honours explicit config and DSH_HOME', () => {
  const paths = resolvePaths({ dshHome: fixture.home });
  assert.equal(paths.weaveDir, fixture.paths.weaveDir);
  assert.equal(paths.spineDir, fixture.paths.spineDir);
  assert.equal(paths.logpruneDir, fixture.paths.logpruneDir);
  const custom = resolvePaths({ dshHome: fixture.home, weaveDir: '/tmp/weave-custom' });
  assert.equal(custom.weaveDir, '/tmp/weave-custom');
});

test('batch search finds hits in weave, spine, logprune and session', async () => {
  const result = await runSearch({
    paths: fixture.paths,
    queries: ['weave archive', '长颈鹿', '蓝色鲸鱼', '橙色狐狸'],
    source: 'all',
    currentEvents: fixture.sessionEvents,
    currentSessionId: 'abc',
    limit: 5,
    snippetChars: 120,
  });
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 4);
  const [weave, logprune, spine, session] = result.results;
  assert.ok(weave.hits.some((hit) => hit.source === 'weave'));
  assert.ok(logprune.hits.some((hit) => hit.source === 'logprune'));
  assert.ok(spine.hits.some((hit) => hit.source === 'spine' && hit.ref.includes('ingress-abc.raw')));
  assert.ok(session.hits.some((hit) => hit.source === 'session'));
  assert.ok(weave.hits[0].snippet.length > 0);
});

test('readRef returns exact text for each source and rejects unsafe refs', async () => {
  const weaveRef = 'weave:s-aaa/weave-1.jsonl#5';
  assert.deepEqual(parseRef(weaveRef), { source: 'weave', sdir: 's-aaa', file: 'weave-1.jsonl', seq: 5 });
  const weave = await readRef(fixture.paths, weaveRef);
  assert.match(weave.text, /weave archive says hello/);

  const spine = await readRef(fixture.paths, 'spine:session-abc/ingress-abc.raw');
  assert.match(spine.text, /蓝色鲸鱼/);
  assert.equal(spine.title, 'ingress:call_1');

  const raw = await readRef(fixture.paths, 'spine:session-abc/raw-1.txt');
  assert.match(raw.text, /zebra/);
  assert.match(raw.title, /terminal_send/);

  const logprune = await readRef(fixture.paths, 'logprune:20261222_session-abc.日志#1');
  assert.match(logprune.text, /长颈鹿/);

  const session = await readRef(fixture.paths, 'session:5-6', fixture.sessionEvents);
  assert.match(session.text, /原文 5/);
  assert.match(session.text, /原文 6/);
  assert.equal(session.missing, 0);

  assert.equal(parseRef('weave:../x.jsonl#1'), null);
  assert.equal(parseRef('spine:..%2f/x'), null);
  assert.equal(parseRef('logprune:../x#1'), null);
  assert.equal(parseRef('session:9-3'), null);
  const bad = await readRef(fixture.paths, 'weave:s-aaa/weave-1.jsonl#999');
  assert.equal(bad.ok, false);
});

test('current session resolves from memory and disk fallback', async () => {
  const memory = await resolveCurrentEvents({ agent: { session: { id: 'abc', snapshotEvents: () => fixture.sessionEvents } } }, fixture.paths);
  assert.equal(memory.ok, true);
  assert.equal(memory.source, 'memory');
  assert.equal(memory.events.length, fixture.sessionEvents.length);

  const disk = await resolveCurrentEvents({ agent: { session: { id: 'abc' } } }, fixture.paths);
  assert.equal(disk.ok, true);
  assert.equal(disk.source, 'disk');
  assert.match(eventText(disk.events[0]), /disk fallback/);
});

test('audit pairs compact anchors and flags missing originals', async () => {
  const scanned = scanCompactionEvents(fixture.sessionEvents);
  assert.equal(scanned.summaries.length, 1);
  assert.equal(scanned.prunes.length, 1);
  assert.equal(scanned.summaries[0].startSeq, 11);
  assert.equal(scanned.summaries[0].endSeq, 13);
  assert.equal(scanned.summaries[0].missingFromLog, 0);
  assert.equal(scanned.prunes[0].missingFromLog, 2);

  const audit = await buildAnchors(fixture.paths, { events: fixture.sessionEvents, sessionId: 'abc', limit: 10 });
  assert.equal(audit.ok, true);
  assert.equal(audit.archives.weave.totalFiles, 1);
  assert.equal(audit.archives.weave.totalEntries, 2);
  assert.equal(audit.archives.weave.mismatched, 0);
  assert.equal(audit.archives.spine.cutRecords, 2);
  assert.equal(audit.archives.spine.savedTokens, 200);
  assert.equal(audit.archives.logprune.totalFiles, 1);
  assert.equal(audit.current.summaries[0].archiveCovered, true);
  assert.equal(audit.audit.missingFromLog, 1);
});

test('plugin registers three read-only tools and executes them', async () => {
  const defs = new Map();
  const logs = [];
  const ctx = {
    tools: { register(definition) { defs.set(definition.name, definition); return () => defs.delete(definition.name); } },
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  };
  const dispose = apply(ctx, { dshHome: fixture.home });
  assert.deepEqual([...defs.keys()].sort(), ['compact_audit', 'compact_read', 'compact_search']);
  const exec = { agent: { session: { id: 'abc', snapshotEvents: () => fixture.sessionEvents } } };

  const searched = await defs.get('compact_search').execute({ queries: ['zebra', '长颈鹿'], source: 'all' }, exec);
  assert.equal(searched.ok, true);
  assert.ok(searched.results[0].hits.some((hit) => hit.source === 'spine'));
  assert.ok(searched.results[1].hits.some((hit) => hit.source === 'logprune'));
  assert.match(defs.get('compact_search').output.render({}, searched)[0].text, /ref: /);

  const read = await defs.get('compact_read').execute({ ref: 'session:10' }, exec);
  assert.equal(read.ok, true);
  assert.match(read.text, /橙色狐狸/);

  const audit = await defs.get('compact_audit').execute({ action: 'anchors' }, exec);
  assert.equal(audit.ok, true);
  assert.equal(audit.audit.summaries, 1);
  assert.match(defs.get('compact_audit').output.render({}, audit)[0].text, /摘要锚点/);

  const status = await defs.get('compact_audit').execute({ action: 'status' }, exec);
  assert.equal(status.ok, true);
  assert.equal(status.counts.weaveFiles, 1);
  assert.match(defs.get('compact_audit').output.render({ action: 'status' }, status)[0].text, /压缩套件/);

  assert.equal(typeof dispose, 'function');
  dispose();
  assert.equal(defs.size, 0);
});

test('search deduplicates the same session event from multiple sources', async () => {
  const same = { seq: 5, type: 'assistant/message', time: 1795343876144, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'weave archive says hello' }] } } };
  const result = await runSearch({
    paths: fixture.paths,
    queries: ['weave archive'],
    source: 'all',
    currentEvents: [same],
    currentSessionId: 'abc',
    limit: 5,
  });
  assert.equal(result.ok, true);
  const hits = result.results[0].hits;
  const sameEvent = hits.filter((hit) => hit.ref === 'session:5' || hit.ref.includes('weave-1.jsonl#5'));
  assert.equal(sameEvent.length, 1);
  assert.ok(result.deduped >= 1);
  assert.ok(['direct', 'archive'].includes(sameEvent[0].evidence));
  assert.ok(sameEvent[0].confidence >= 0.8);
});

test('search reports no evidence and enforces the output budget', async () => {
  const none = await runSearch({ paths: fixture.paths, queries: ['完全不存在的词xyz'], source: 'all' });
  assert.equal(none.ok, true);
  assert.equal(none.results[0].total, 0);
  assert.equal(none.results[0].evidence, 'none');
  assert.deepEqual(none.results[0].hits, []);

  const longEvent = { seq: 20, type: 'user/message', data: { content: [{ type: 'text', text: 'archive ' + 'x'.repeat(800) }] } };
  const limited = await runSearch({
    paths: fixture.paths,
    queries: ['archive'],
    source: 'all',
    currentEvents: [longEvent],
    currentSessionId: 'abc',
    limit: 5,
    snippetChars: 400,
    maxTotalChars: 500,
  });
  assert.ok(limited.budget.dropped > 0);
  assert.ok(limited.budget.usedChars > 0);
});

test('search ranks newer hits first and marks multi-source hits with heat', async () => {
  const now = 1795344900000;
  const oldEvent = { seq: 1, type: 'user/message', time: now - 90 * 86400000, data: { content: [{ type: 'text', text: 'rankingtest old copy' }] } };
  const newEvent = { seq: 2, type: 'user/message', time: now - 86400000, data: { content: [{ type: 'text', text: 'rankingtest new copy' }] } };
  const ranked = await runSearch({
    paths: fixture.paths,
    queries: ['rankingtest'],
    source: 'session',
    currentEvents: [oldEvent, newEvent],
    currentSessionId: 'abc',
    limit: 5,
    now,
  });
  assert.equal(ranked.ok, true);
  assert.deepEqual(ranked.results[0].hits.map((hit) => hit.ref), ['session:2', 'session:1']);
  assert.equal(ranked.results[0].hits[0].temperature, 'hot');
  assert.equal(ranked.results[0].hits[1].temperature, 'cold');

  const multi = await runSearch({
    paths: fixture.paths,
    queries: ['weave archive'],
    source: 'all',
    currentEvents: [{ seq: 5, type: 'assistant/message', time: 1795343876144, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'weave archive says hello' }] } } }],
    currentSessionId: 'abc',
    limit: 5,
    now: 1795343900000,
  });
  const sameEvent = multi.results[0].hits.find((hit) => hit.ref === 'session:5');
  assert.equal(sameEvent.sourceCount, 2);
  assert.deepEqual(sameEvent.sources, ['session', 'weave']);
  assert.equal(archiveTemperature(now - 20 * 86400000, now), 'warm');
});

test('audit reports archive heat without deleting anything', async () => {
  const now = 1795344900000;
  const summary = archiveTemperatureSummary(fixture.paths, now);
  assert.equal(summary.totals.hot > 0, true);
  assert.equal(summary.cleanableCandidates, summary.totals.cold);
  const audit = await buildAnchors(fixture.paths, { events: fixture.sessionEvents, sessionId: 'abc', limit: 10, now });
  assert.equal(audit.archiveTemperatures.totals.hot, summary.totals.hot);

  const defs = new Map();
  const ctx = {
    tools: { register(definition) { defs.set(definition.name, definition); return () => defs.delete(definition.name); } },
    logger: { info() {}, warn() {} },
  };
  const dispose = apply(ctx, { dshHome: fixture.home });
  const exec = { agent: { session: { id: 'abc', snapshotEvents: () => fixture.sessionEvents } } };
  const status = await defs.get('compact_audit').execute({ action: 'status' }, exec);
  assert.equal(status.ok, true);
  assert.ok(status.temperatures.totals.hot > 0);
  assert.match(defs.get('compact_audit').output.render({ action: 'status' }, status)[0].text, /归档冷热/);
  dispose();
});

test('audit marks rejudged ranges and evidence levels', async () => {
  const later = {
    seq: 15,
    type: 'compaction/summary',
    time: 1795343800007,
    data: {
      compactionId: 'c2',
      summary: [{ type: 'text', text: '新摘要：覆盖同一段原文' }],
      shadowedRange: { start: 5, end: 6 },
      shadowedSeqs: [5, 6],
      shadowedTokenCount: 80,
      model: 'test-model-2',
      provider: 'test-provider',
    },
  };
  const events = [...fixture.sessionEvents, later];
  const scanned = scanCompactionEvents(events);
  const first = scanned.summaries.find((item) => item.seq === 12);
  assert.equal(first.supersededBy, 15);
  assert.equal(first.supersededReason, 'overlap');
  assert.match(first.summaryHash, /^[0-9a-f]{12}$/);

  const audit = await buildAnchors(fixture.paths, { events, sessionId: 'abc', limit: 10 });
  assert.equal(audit.audit.rejudged, 1);
  const item = audit.current.summaries.find((s) => s.seq === 12);
  assert.equal(item.evidence, 'original-in-log');
  assert.equal(item.confidence, 0.95);
  assert.equal(item.recoverable, true);
});
