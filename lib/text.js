/** Text helpers shared by search, read and audit. */

function isCjkCode(c) {
  return (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af);
}

const UNICODE_WORD = /[\p{L}\p{N}]/u;

function isWordCode(c) {
  if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) return true;
  if (c < 128) return false;
  return !isCjkCode(c) && UNICODE_WORD.test(String.fromCharCode(c));
}

function scanTokens(source, emit) {
  const text = String(source ?? '').toLowerCase();
  const length = text.length;
  let i = 0;
  while (i < length) {
    const code = text.charCodeAt(i);
    if (isCjkCode(code)) {
      let j = i + 1;
      while (j < length && isCjkCode(text.charCodeAt(j))) j++;
      const runLength = j - i;
      if (runLength === 1) emit(text.slice(i, j));
      else {
        for (let n = 2; n <= 3; n++) {
          if (runLength < n) continue;
          for (let k = i; k + n <= j; k++) emit(text.slice(k, k + n));
        }
      }
      i = j;
    } else if (isWordCode(code)) {
      let j = i + 1;
      while (j < length && isWordCode(text.charCodeAt(j))) j++;
      emit(text.slice(i, j));
      i = j;
    } else i++;
  }
}

/** Tokenize mixed CJK/Latin text. CJK runs yield 2- and 3-grams; Latin words stay whole. */
export function tokenize(text) {
  const out = [];
  scanTokens(text, (token) => out.push(token));
  return out;
}

/** Token counts without materializing the full token array (keeps search memory small). */
export function tokenCounts(text) {
  const map = new Map();
  let length = 0;
  scanTokens(text, (token) => {
    map.set(token, (map.get(token) ?? 0) + 1);
    length++;
  });
  return { map, length };
}

function safeJson(value) {
  try {
    const s = JSON.stringify(value);
    return typeof s === 'string' && s.length <= 200000 ? s : '';
  } catch {
    return '';
  }
}

function pushBlocks(blocks, out, depth = 0) {
  if (depth > 6 || blocks === null || blocks === undefined) return;
  if (typeof blocks === 'string') {
    out.push(blocks);
    return;
  }
  if (Array.isArray(blocks)) {
    for (const block of blocks) pushBlocks(block, out, depth + 1);
    return;
  }
  if (typeof blocks !== 'object') return;
  const type = blocks.type;
  if (type === 'image' || type === 'image_url' || type === 'audio' || type === 'file') return;
  if (typeof blocks.text === 'string') out.push(blocks.text);
  if (typeof blocks.thinking === 'string') out.push(blocks.thinking);
  if (typeof blocks.reasoning === 'string') out.push(blocks.reasoning);
  if (typeof blocks.name === 'string') out.push(blocks.name);
  for (const key of ['input', 'arguments', 'args', 'output', 'result', 'content', 'summary']) {
    const value = blocks[key];
    if (typeof value === 'string') out.push(value);
    else if (value !== null && typeof value === 'object') pushBlocks(value, out, depth + 1);
  }
}

/** Extract searchable text from one DSH session event (or an archive event wrapper). */
export function eventText(event, maxChars = 200000) {
  const ev = event?.event ?? event;
  if (!ev || typeof ev !== 'object') return '';
  const data = ev.data ?? {};
  const out = [];
  if (typeof data.text === 'string') out.push(data.text);
  if (Array.isArray(data.content)) pushBlocks(data.content, out);
  if (data.message) {
    if (Array.isArray(data.message.content)) pushBlocks(data.message.content, out);
    else if (typeof data.message.content === 'string') out.push(data.message.content);
  }
  if (Array.isArray(data.summary)) pushBlocks(data.summary, out);
  else if (typeof data.summary === 'string') out.push(data.summary);
  if (typeof data.name === 'string') out.push(data.name);
  for (const key of ['arguments', 'input', 'output', 'result']) {
    const value = data[key];
    if (typeof value === 'string') out.push(value);
    else if (value !== null && typeof value === 'object') out.push(safeJson(value));
  }
  if (out.length === 0) pushBlocks(data, out);
  return out.join('\n').slice(0, Math.max(0, maxChars));
}

export function collapse(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/** Make a one-line snippet centered on the first query occurrence. */
export function makeSnippet(text, query, radius = 80) {
  const norm = collapse(text);
  const q = collapse(query).toLowerCase();
  let index = q ? norm.toLowerCase().indexOf(q) : -1;
  if (index < 0 && q) {
    for (const token of tokenize(q)) {
      if (token.length < 2) continue;
      index = norm.toLowerCase().indexOf(token);
      if (index >= 0) break;
    }
  }
  if (index < 0) {
    const end = Math.min(norm.length, radius * 2);
    return (end < norm.length ? norm.slice(0, end) + '…' : norm.slice(0, end));
  }
  const start = Math.max(0, index - radius);
  const end = Math.min(norm.length, index + Math.max(1, q.length) + radius);
  return (start > 0 ? '…' : '') + norm.slice(start, end) + (end < norm.length ? '…' : '');
}

/** Normalize a possibly-wrapped event object. */
export function unwrapEvent(value) {
  return value?.event ?? value;
}

export function eventSeq(event) {
  const n = Number(unwrapEvent(event)?.seq);
  return Number.isFinite(n) ? n : null;
}
