'use strict';
/* Quotidian Timeline v0.2 — plain CommonJS, no build step. */

let obsidian = null, cmView = null, cmState = null;
try {
  obsidian = require('obsidian');
  cmView = require('@codemirror/view');
  cmState = require('@codemirror/state');
} catch (e) { /* running outside Obsidian (tests) */ }

/* Per-task colour lives in the note text as one of these emoji, so it syncs anywhere. */
const COLOR_EMOJI = [
  ['🔴', '#e5484d', 'Red'], ['🟠', '#f76b15', 'Orange'], ['🟡', '#e9b10c', 'Yellow'], ['🟢', '#30a46c', 'Green'],
  ['🔵', '#0090ff', 'Blue'], ['🟣', '#8e4ec6', 'Purple'], ['🟤', '#a07553', 'Brown'], ['⚫', '#8b8d98', 'Grey'],
];
const EMOJI_HEX = Object.fromEntries(COLOR_EMOJI.map(([e, h]) => [e, h]));
const EMOJI_RE = /(🔴|🟠|🟡|🟢|🔵|🟣|🟤|⚫)️?/gu;

const VERSION = '0.11.0';

const DEFAULT_SETTINGS = {
  folder: '',             // '' = any note named like "26.10.08, ..."
  startMode: 'lead',      // 'lead' | 'first' | 'fixed'
  leadMinutes: 60,
  trailMinutes: 60,
  fixedStartHour: 8,
  pxPerHour: 48,
  maxHeight: 420,
  mobileMaxHeight: 260,
  dayStartHour: 6,        // bare times before this are read as pm ("2:30" -> 14:30)
  snapMinutes: 15,
  writeFormat: 'auto',    // 'auto' | '24h' | '12h'
  defaultColor: '',       // '' = theme accent
  tagColors: { Ma: '#3e8ef7', Fm: '#8e4ec6', Ph: '#30a46c', Ec: '#e9a70c', HP: '#e5484d', MATS: '#12a594' },
  collapsedDesktop: false,
  collapsedMobile: false,
  hideEventLines: true,
  autoSort: true,
  lockStatsNote: true,
  popupMode: 'end',       // add/edit menu: 'end' = start + end time, 'dur' = start + duration
  mobileNextInline: true, // phone: show the 'next task in …' text right after the free-time figure    // the note holding the ```quotidian-stats block always opens in reading view         // keep timed lines in time order whenever the plugin edits them
  fullDay: false,         // header toggle: show 7:00–23:00 squeezed into the same height
  fullDayStart: 7,
  fullDayEnd: 23,   // hide no-checkbox time blocks from the note text (timeline only)
  swapArrows: false,
  cleanupEnabled: true,   // trash untouched template-only day notes
  cleanupDays: 3,      // false: ◀ earlier day, ▶ later day
};

/* ---------- parsing ---------- */

// "- [ ] (9:00-10:00) Task"  or, with no checkbox, "- (13:00-14:00) Lunch" (an event)
const TASK_RE = /^(\s*[-*+]\s+)(?:\[(.)\]\s+)?\(\s*([^)\-–—]+?)\s*[-–—]\s*([^)]*?)\s*\)\s*(.*?)\r?$/;
const EVENT_GREY = '#8b8d98';
const PRIORITY = { hp: 'hp', mp: 'mp', lp: 'lp' };
function priorityOf(tags) { for (const t of tags) { const k = t.toLowerCase(); if (PRIORITY[k]) return k; } return null; }
const CLOCK_RE = /^(\d{1,2})(?:[:.h](\d{1,2}))?\s*(am|pm|a|p)?$/i;

function parseClock(tok) {
  const m = CLOCK_RE.exec((tok || '').trim());
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = m[2] ? parseInt(m[2].padEnd(2, '0'), 10) : 0;
  if (h > 24 || min > 59) return null;
  return { h, min, ampm: m[3] ? m[3][0].toLowerCase() : null };
}

function resolveClock(c, floor) {
  if (c.ampm) return ((c.h % 12) + (c.ampm === 'p' ? 12 : 0)) * 60 + c.min;
  if (c.h >= 13 || c.h === 0) return c.h * 60 + c.min;
  if (c.h === 12) return 720 + c.min;
  const am = c.h * 60 + c.min;
  return am >= floor ? am : am + 720;
}

function parseTasks(lines, lineOffset, settings) {
  const tasks = [];
  let floor = ((settings && settings.dayStartHour) ?? 6) * 60;
  lines.forEach((text, i) => {
    const m = TASK_RE.exec(text);
    if (!m) return;
    const sc = parseClock(m[3]);
    if (!sc) return;
    const start = resolveClock(sc, floor);
    let end, open = false;
    const ec = parseClock(m[4]);
    if (ec) {
      end = resolveClock(ec, start + 1);
      while (end <= start) end += 720;
    } else {
      end = start + 60; open = true;
    }
    const rest = m[5].trim();
    const box = m[2] !== undefined;
    const emojis = rest.match(EMOJI_RE) || [];
    const color = emojis.length ? emojis[emojis.length - 1].replace('️', '') : null;
    const restNoEmoji = rest.replace(EMOJI_RE, '').replace(/\s+/g, ' ').trim();
    const tags = (restNoEmoji.match(/#[\w\/-]+/g) || []).map(t => t.slice(1));
    const title = restNoEmoji.replace(/#[\w\/-]+/g, '').replace(/\s+/g, ' ').trim() || tags.join(' ') || 'Untitled';
    let style = null;
    if (sc.h >= 13 || sc.h === 0 || (ec && (ec.h >= 13 || ec.h === 0))) style = '24';
    else if (!sc.ampm && (start >= 780 || end >= 780)) style = '12';
    tasks.push({
      line: lineOffset + i, raw: text.replace(/\r$/, ''), bullet: m[1], box, check: box ? m[2] : null, endRaw: m[4],
      event: !box, done: box && m[2].trim() !== '', start, end, open, rest: restNoEmoji, color, title, tags, style,
      priority: priorityOf(tags),
    });
    floor = start;
  });
  return tasks;
}

function findTimelines(lines, settings) {
  const out = [];
  const heads = [];
  lines.forEach((l, i) => { if (/^#{1,6}\s/.test(l)) heads.push(i); });
  const bounds = [];
  if (!heads.length || heads[0] > 0) bounds.push([0, heads.length ? heads[0] : lines.length, null]);
  heads.forEach((h, k) => bounds.push([h, k + 1 < heads.length ? heads[k + 1] : lines.length, lines[h]]));
  for (const [a, b, heading] of bounds) {
    const tasks = parseTasks(lines.slice(a, b), a, settings);
    if (!tasks.length) continue;
    // sit directly under the heading (above the list); no heading → after the list
    let anchor = b - 1;
    if (heading != null) anchor = a;
    else while (anchor > a && !lines[anchor].trim()) anchor--;
    out.push({ anchor, tasks, start: a, end: b, tomorrow: !!(heading && /tomorrow/i.test(heading)) });
  }
  return out;
}

const PLACEHOLDER_RE = /^(\s*[-*+]\s+\[)(.)(\]\s+)\(\s*time\s*-\s*time\s*\)\s*(.*)$/i;
/* Timelines, or (if the note has none) one empty block under the Today/Tomorrow heading. */
function findBlocks(lines, settings) {
  const tls = findTimelines(lines, settings);
  if (tls.length) return tls;
  const h = lines.findIndex(l => /^#{1,6}\s.*(today|tomorrow)/i.test(l));
  if (h < 0) return [];
  let b = lines.findIndex((l, i) => i > h && /^#{1,6}\s/.test(l));
  if (b < 0) b = lines.length;
  return [{ anchor: h, tasks: [], start: h, end: b, empty: true, tomorrow: /tomorrow/i.test(lines[h]) }];
}
function planFirstTask(lines, tl, start, end, rest, S, na) {
  const fresh = findBlocks(lines, S).find(x => x.start === tl.start) || tl;
  const style = S.writeFormat === '12h' ? '12' : '24';
  const times = `(${fmtWrite(start, style)}-${fmtWrite(end, style)}) `;
  for (let i = fresh.start + 1; i < fresh.end; i++) {
    const m = PLACEHOLDER_RE.exec(lines[i]);
    if (m) return { type: 'replace', i, text: na ? `${m[1].replace(/\[$/, '')}${times}${rest || ''}` : `${m[1]} ${m[3]}${times}${rest || ''}` };
  }
  return { type: 'insert', i: fresh.anchor + 1, text: `- ${na ? '' : '[ ] '}${times}${rest || ''}` };
}
function relDay(d) {
  if (!d) return null;
  const t = new Date(); t.setHours(0, 0, 0, 0);
  const x = new Date(d); x.setHours(0, 0, 0, 0);
  const n = Math.round((x - t) / 86400000);
  const text = n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : n === -1 ? 'Yesterday' : n > 1 ? `In ${n} days` : `${-n} days ago`;
  return { text, cls: n === 0 ? 'qtl-day-today' : n > 0 ? 'qtl-day-future' : 'qtl-day-past' };
}
function dayBadge(date) {
  const r = relDay(date);
  return r ? el('span', 'qtl-day ' + r.cls, r.text) : null;
}

function noteDate(path, tomorrow) {
  const name = (path || '').split('/').pop();
  const m = /^(\d{2})\.(\d{2})\.(\d{2})/.exec(name || '');
  if (!m) return null;
  const d = new Date(2000 + +m[1], +m[2] - 1, +m[3]);
  if (tomorrow) d.setDate(d.getDate() + 1);
  return d;
}
function sameDay(a, b) { return a && b && a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate(); }
const isoDate = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/* ---------- writing lines back ---------- */

const fmtClock = m => { m = ((m % 1440) + 1440) % 1440; return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; };
const fmtDur = m => { const h = Math.floor(m / 60), r = m % 60; return h && r ? `${h}h ${r}m` : h ? `${h}h` : `${r}m`; };
function fmtWrite(m, style) {
  m = ((m % 1440) + 1440) % 1440;
  const mm = String(m % 60).padStart(2, '0');
  if (style === '12') return `${(Math.floor(m / 60) % 12) || 12}:${mm}`;
  return `${Math.floor(m / 60)}:${mm}`;
}
function styleFor(t, tasks, S) {
  if (S.writeFormat === '24h') return '24';
  if (S.writeFormat === '12h') return '12';
  if (t && t.style) return t.style;
  const styles = (tasks || []).map(x => x.style).filter(Boolean);
  return styles.includes('12') && !styles.includes('24') ? '12' : '24';
}
function buildLine(t, ch, style) {
  const start = ch.start ?? t.start, end = ch.end ?? t.end;
  const open = ch.open ?? t.open;
  const box = ch.na === undefined ? t.box : !ch.na;
  const done = ch.done ?? t.done;
  const check = !box ? null : (ch.done === undefined && t.box ? t.check : (done ? 'x' : ' '));
  const color = ch.color === undefined ? t.color : ch.color;
  let rest = (ch.rest ?? t.rest).replace(EMOJI_RE, '').replace(/\s{2,}/g, ' ').trim();
  if (color) rest = rest ? `${rest} ${color}` : color;
  const e = open ? (t.open && t.endRaw ? t.endRaw : '?') : fmtWrite(end, style);
  return `${t.bullet}${box ? `[${check}] ` : ''}(${fmtWrite(start, style)}-${e}) ${rest}`.replace(/\s+$/, '');
}

/* Pure planners: given current lines, return one edit op (or null). */
function locate(lines, t) {
  if (lines[t.line] !== undefined && lines[t.line].replace(/\r$/, '') === t.raw) return t.line;
  return lines.findIndex(l => l.replace(/\r$/, '') === t.raw);
}
function planInsert(lines, tl, start, end, rest, S, na) {
  const proto = tl.tasks[0];
  const style = styleFor(null, tl.tasks, S);
  const text = `${proto.bullet}${na ? '' : '[ ] '}(${fmtWrite(start, style)}-${fmtWrite(end, style)}) ${rest || ''}`;
  // place in time order within the section
  const fresh = findTimelines(lines, S).find(x => x.start === tl.start) || tl;
  const after = fresh.tasks.find(x => x.start > start);
  const i = after ? after.line : fresh.tasks[fresh.tasks.length - 1].line + 1;
  return { type: 'insert', i, text };
}
function applyOp(lines, op) {
  if (!op) return lines;
  if (op.type === 'range') { lines.splice(op.from, Math.max(0, op.to - op.from + 1), ...op.lines); return lines; }
  if (op.type === 'replace') lines[op.i] = op.text;
  else if (op.type === 'insert') lines.splice(op.i, 0, op.text);
  else if (op.type === 'remove') lines.splice(op.i, 1);
  return lines;
}
/* Smallest single edit turning `a` into `b`: {type:'range', from, to (inclusive, may be from-1 = pure insert), lines} */
function diffOp(a, b) {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  if (p === a.length && p === b.length) return null;
  return { type: 'range', from: p, to: a.length - 1 - s, lines: b.slice(p, b.length - s) };
}
/* Re-order the timed lines of the section containing line `at` by start time (they keep their slots).
   `pin` = { lineIndex: knownStart } for a line the plugin just wrote, whose position may still be wrong. */
function sortSection(lines, at, S, pin) {
  let h = at;
  while (h > 0 && !/^#{1,6}\s/.test(lines[h])) h--;
  let end = lines.findIndex((l, k) => k > at && /^#{1,6}\s/.test(l));
  if (end < 0) end = lines.length;
  const tasks = parseTasks(lines.slice(h, end), h, S);
  if (tasks.length < 2) return lines;
  // don't shuffle lines that own indented sub-items
  if (tasks.some(t => { const nx = lines[t.line + 1]; return nx && nx.trim() && indentOf(nx) > indentOf(lines[t.line]); })) return lines;
  for (const t of tasks) if (pin && pin[t.line] != null) t.start = pin[t.line];
  const sorted = [...tasks].sort((a, b) => a.start - b.start || a.line - b.line);
  const out = lines.slice();
  tasks.forEach((t, k) => { out[t.line] = lines[sorted[k].line]; });
  return out;
}

/* Insert a task line into the Today/Tomorrow section of another note's text. */
function insertIntoDay(data, text, S) {
  const lines = data.split('\n');
  const newT = parseTasks([text.split('\n')[0]], 0, S)[0];
  let h = lines.findIndex(l => /^#{1,6}\s.*(today|tomorrow)/i.test(l));
  if (h < 0) h = lines.findIndex(l => /^#{1,6}\s/.test(l));
  if (h < 0) { lines.unshift(text); return lines.join('\n'); }
  let end = lines.findIndex((l, i) => i > h && /^#{1,6}\s/.test(l));
  if (end < 0) end = lines.length;
  const sec = parseTasks(lines.slice(h, end), h, S);
  const after = newT ? sec.find(x => x.start > newT.start) : null;
  let i;
  if (after) i = after.line;
  else if (sec.length) i = sec[sec.length - 1].line + 1;
  else {
    const ph = lines.findIndex((l, k) => k > h && k < end && PLACEHOLDER_RE.test(l));
    if (ph >= 0) { lines[ph] = text; return lines.join('\n'); }
    const rule = lines.findIndex((l, k) => k > h && k < end && /^\s*-{3,}\s*$/.test(l));
    if (rule >= 0) i = rule;
    else {
      i = end - 1;
      while (i > h && !/^\s*[-*+]\s/.test(lines[i])) i--;
      i += 1;
    }
  }
  lines.splice(i, 0, text);
  return lines.join('\n');
}

/* ---------- plain to-dos (send to tomorrow) ---------- */

const TASK_LINE_RE = /^\s*[-*+]\s+(?:\[.\]\s+|\(\s*\d)/;   // checkbox item, or a timed item without one
const indentOf = l => l.match(/^\s*/)[0].replace(/\t/g, '    ').length;
/* A task line plus its indented sub-items: [start, endExclusive] */
function taskBlockAt(lines, i) {
  const base = indentOf(lines[i]);
  let j = i + 1;
  while (j < lines.length && lines[j].trim() && indentOf(lines[j]) > base) j++;
  return [i, j];
}
function headingAbove(lines, i) {
  for (let k = i; k >= 0; k--) if (/^#{1,6}\s/.test(lines[k])) return lines[k];
  return null;
}
function dedent(block) {
  const ind = block[0].match(/^\s*/)[0];
  return block.map(l => (l.startsWith(ind) ? l.slice(ind.length) : l));
}
const RULE_RE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;
const sectionEnd = (lines, h) => { const e = lines.findIndex((l, k) => k > h && /^#{1,6}\s/.test(l)); return e < 0 ? lines.length : e; };
const headingIndexAbove = (lines, i) => { for (let k = i; k >= 0; k--) if (/^#{1,6}\s/.test(lines[k])) return k; return -1; };

/* Plain to-dos go in the to-do area: replace a "To-do N" placeholder, else after the last item below the --- rule
   (or right under the rule), else after the last list item. Mutates and returns lines. */
function insertUntimedInSection(lines, h, block) {
  const end = sectionEnd(lines, h);
  const ph = lines.findIndex((l, k) => k > h && k < end && /^\s*[-*+]\s+\[ \]\s+to-?do\s*\d*\s*$/i.test(l));
  if (ph >= 0) { lines.splice(ph, 1, ...block); return lines; }
  const rule = lines.findIndex((l, k) => k > h && k < end && RULE_RE.test(l));
  let i = end - 1;
  const floor = rule >= 0 ? rule : h;
  while (i > floor && !/^\s*[-*+]\s/.test(lines[i])) i--;
  lines.splice(i + 1, 0, ...block);
  return lines;
}
/* Timed tasks go in time order among the timed lines; into a "(Time-time)" placeholder if there are none. */
function insertTimedInSection(lines, h, block, start, S) {
  const end = sectionEnd(lines, h);
  const tasks = parseTasks(lines.slice(h + 1, end), h + 1, S);
  const after = tasks.find(x => x.start > start);
  if (after) { lines.splice(after.line, 0, ...block); return lines; }
  if (tasks.length) { const last = tasks[tasks.length - 1]; lines.splice(taskBlockAt(lines, last.line)[1], 0, ...block); return lines; }
  const ph = lines.findIndex((l, k) => k > h && k < end && PLACEHOLDER_RE.test(l));
  if (ph >= 0) { lines.splice(ph, 1, ...block); return lines; }
  lines.splice(h + 1, 0, ...block);
  return lines;
}
const TIMED_BOX_RE = /^(\s*[-*+]\s+\[.\]\s+)\(\s*[^)]*\)\s*/;
const PLAIN_BOX_RE = /^(\s*[-*+]\s+)\[(.)\]\s+(.*)$/;
/* Toggle a checkbox line between timed and plain (moving it to the right area). Returns new lines or null. */
function toggleTimedLines(lines, i, S, defaultSlot) {
  const line = lines[i] || '';
  const m = TASK_RE.exec(line);
  const timed = m && m[2] !== undefined && parseClock(m[3]);
  if (!timed && !PLAIN_BOX_RE.test(line)) return null;
  if (!timed && PLACEHOLDER_RE.test(line)) return null;
  const [a, b] = taskBlockAt(lines, i);
  const block = lines.slice(a, b);
  const out = lines.slice(0, a).concat(lines.slice(b));
  const h = headingIndexAbove(out, Math.min(a, out.length - 1));
  if (timed) {
    block[0] = block[0].replace(TIMED_BOX_RE, '$1');
    if (h < 0) { out.splice(a, 0, ...block); return out; }
    return insertUntimedInSection(out, h, dedent(block));
  }
  const pm = PLAIN_BOX_RE.exec(block[0]);
  const [s0, e0] = defaultSlot;
  const style = S.writeFormat === '12h' ? '12' : '24';
  block[0] = `${pm[1]}[${pm[2]}] (${fmtWrite(s0, style)}-${fmtWrite(e0, style)}) ${pm[3]}`;
  if (h < 0) { out.splice(a, 0, ...block); return out; }
  return insertTimedInSection(out, h, dedent(block), s0, S);
}

/* Put untimed to-dos into the Today section of another note. */
function insertUntimedIntoDay(data, block) {
  const lines = data.split('\n');
  let h = lines.findIndex(l => /^#{1,6}\s.*(today|tomorrow)/i.test(l));
  if (h < 0) h = lines.findIndex(l => /^#{1,6}\s/.test(l));
  if (h < 0) { lines.unshift(...block); return lines.join('\n'); }
  return insertUntimedInSection(lines, h, block).join('\n');
}

/* ---------- rendering ---------- */

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function colorFor(t, S) {
  if (t.color && EMOJI_HEX[t.color]) return EMOJI_HEX[t.color];
  if (t.event) return EVENT_GREY;
  const map = S.tagColors || {};
  for (const tag of t.tags) {
    const k = Object.keys(map).find(x => x.toLowerCase() === tag.toLowerCase());
    if (k) return map[k];
  }
  return S.defaultColor || null;
}

function layoutColumns(tasks) {
  const sorted = tasks.map((t, i) => ({ t, i })).sort((a, b) => a.t.start - b.t.start || b.t.end - a.t.end);
  const res = new Array(tasks.length);
  let cluster = [], clusterEnd = -1, cols = [];
  const flush = () => { const n = cols.length; cluster.forEach(c => { res[c.i].cols = n; }); cluster = []; cols = []; };
  for (const s of sorted) {
    if (s.t.start >= clusterEnd) { flush(); clusterEnd = -1; }
    let col = cols.findIndex(endAt => endAt <= s.t.start);
    if (col < 0) { col = cols.length; cols.push(0); }
    cols[col] = s.t.end;
    res[s.i] = { col, cols: 1 };
    cluster.push(s);
    clusterEnd = Math.max(clusterEnd, s.t.end);
  }
  flush();
  return res;
}

function freeGaps(tasks) {
  const iv = tasks.map(t => [t.start, t.end]).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [s, e] of iv) {
    if (merged.length && s <= merged[merged.length - 1][1]) merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e);
    else merged.push([s, e]);
  }
  const gaps = [];
  for (let i = 1; i < merged.length; i++) if (merged[i][0] - merged[i - 1][1] >= 5) gaps.push([merged[i - 1][1], merged[i][0]]);
  return { gaps, busy: merged.reduce((a, [s, e]) => a + e - s, 0) };
}

/*
 opts: { today, now(), date (Date|null), isMobile, collapsed, onToggleCollapse(), api }
 api:  { update(t, changes), insert(tl, start, end), remove(t), goto(t), moveToDate(t, changes, isoDate), canFocus }
*/
function renderTimeline(tl, settings, opts = {}) {
  const S = Object.assign({}, DEFAULT_SETTINGS, settings);
  const tasks = tl.tasks;
  const minS = Math.min(...tasks.map(t => t.start));
  const maxE = Math.max(...tasks.map(t => t.end));
  let ws;
  if (S.startMode === 'first') ws = Math.floor(minS / 60) * 60;
  else if (S.startMode === 'fixed') ws = Math.min(S.fixedStartHour * 60, Math.floor(minS / 60) * 60);
  else ws = Math.floor((minS - S.leadMinutes) / 60) * 60;
  let we = Math.ceil((maxE + S.trailMinutes) / 60) * 60;
  // on today's note, stretch the window (up to 4h each way) so the now-line is visible
  if (opts.today) {
    const d0 = opts.now ? opts.now() : new Date();
    const n0 = d0.getHours() * 60 + d0.getMinutes();
    if (n0 < ws && ws - n0 <= 240) ws = Math.floor(n0 / 60) * 60;
    if (n0 > we && n0 - we <= 240) we = Math.ceil((n0 + 15) / 60) * 60;
  }
  const maxH = opts.isMobile ? S.mobileMaxHeight : S.maxHeight;
  if (S.fullDay) {
    ws = Math.min(S.fullDayStart * 60, Math.floor(minS / 60) * 60);
    we = Math.max(S.fullDayEnd * 60, Math.ceil(maxE / 60) * 60);
  }
  ws = Math.max(0, ws);
  // full day: squeeze the hours so the whole day fits the normal height
  const pxm = S.fullDay ? Math.max(0.2, (maxH - 16) / (we - ws)) : S.pxPerHour / 60;
  const y = m => (m - ws) * pxm;

  const root = el('div', 'qtl');
  if (opts.collapsed) root.classList.add('qtl-collapsed');
  if (opts.api) root.classList.add('qtl-interactive');
  const { gaps } = freeGaps(tasks);
  const busy = freeGaps(tasks.filter(t => !t.event)).busy;
  const free = gaps.reduce((a, [s, e]) => a + e - s, 0);
  const head = el('div', 'qtl-head');
  let openCreateFromPlus = null;
  if (opts.api) head.append(plusButton(btn => openCreateFromPlus && openCreateFromPlus(btn)));
  if (opts.onToggleFull) {
    const fb = iconButton(S.fullDay ? 'M5 1.5 2.5 4h5zM5 8.5 2.5 6h5z' : 'M5 .8 2.5 3.3h5zM5 9.2 2.5 6.7h5z',
      S.fullDay ? 'Back to the fitted view' : 'Show the whole day (7:00–23:00)', () => opts.onToggleFull());
    fb.classList.add('qtl-full-btn');
    if (S.fullDay) fb.classList.add('is-on');
    head.append(fb);
  }
  if (S.fullDay) root.classList.add('qtl-fullday');
  head.append(
    el('span', 'qtl-head-range', `${fmtClock(minS)} → ${fmtClock(maxE)}`),
    el('span', 'qtl-head-stat qtl-planned', `${fmtDur(busy)} planned`),
    el('span', 'qtl-head-stat qtl-free', free ? `${fmtDur(free)} free` : 'back-to-back'),
  );
  const nextLine = el('span', 'qtl-head-next');
  if (opts.isMobile && S.mobileNextInline) {
    // phone: keep "X in 20m" right after the free time so it isn't squeezed to one letter
    nextLine.classList.add('qtl-next-inline');
    head.append(nextLine, el('span', 'qtl-spacer'));
    root.classList.add('qtl-mobile-head');
  } else head.append(el('span', 'qtl-spacer'), nextLine);
  const badge = dayBadge(opts.date);
  if (badge) head.append(badge);
  if (opts.onToggleCollapse) {
    head.classList.add('qtl-head-toggle');
    head.addEventListener('mousedown', e => e.preventDefault());
    head.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); opts.onToggleCollapse(); });
  }
  root.append(head);

  const scroll = el('div', 'qtl-scroll');
  scroll.style.maxHeight = maxH + 'px';
  const grid = el('div', 'qtl-grid');
  grid.style.height = (we - ws) * pxm + 'px';

  for (let m = ws; m <= we; m += 30) {
    const line = el('div', m % 60 ? 'qtl-line qtl-half' : 'qtl-line');
    line.style.top = y(m) + 'px';
    if (m % 60 === 0 && m < we) line.append(el('span', 'qtl-hour-label', fmtClock(m)));
    grid.append(line);
  }

  const lane = el('div', 'qtl-lane');
  for (const [s, e] of gaps) {
    const g = el('div', 'qtl-gap');
    g.style.top = y(s) + 'px';
    g.style.height = (e - s) * pxm + 'px';
    if ((e - s) * pxm < 16) g.classList.add('qtl-tight');
    g.append(el('span', 'qtl-gap-label', `${fmtDur(e - s)} free`));
    lane.append(g);
  }

  const cols = layoutColumns(tasks);
  const metaText = (t, s, e, open) => `${t.tags.length ? t.tags.map(x => '#' + x).join(' ') + ' · ' : ''}${fmtClock(s)}–${open ? '?' : fmtClock(e)} · ${open ? 'open-ended' : fmtDur(e - s)}`;
  tasks.forEach((t, i) => {
    const b = el('div', 'qtl-block');
    b._qtlTask = t;
    const h = (t.end - t.start) * pxm;
    b.style.top = y(t.start) + 'px';
    b.style.height = Math.max(h, 12) - 2 + 'px';
    b.style.left = `calc(${(cols[i].col / cols[i].cols) * 100}% + 2px)`;
    b.style.width = `calc(${100 / cols[i].cols}% - 4px)`;
    const c = colorFor(t, S);
    if (c) b.style.setProperty('--qtl-c', c);
    if (t.done) b.classList.add('qtl-done');
    if (t.event) b.classList.add('qtl-event');
    if (t.priority) b.classList.add('qtl-prio-' + t.priority);
    if (t.open) b.classList.add('qtl-open');
    if (h < 34) b.classList.add('qtl-compact');
    if (h < 16) b.classList.add('qtl-tiny');
    b.append(el('span', 'qtl-title', t.title), el('span', 'qtl-meta', metaText(t, t.start, t.end, t.open)));
    if (opts.api) b.append(el('div', 'qtl-handle'));
    lane.append(b);
  });
  grid.append(lane);

  let nowEl = null, timer = null;
  const nowMinutes = () => { const d = opts.now ? opts.now() : new Date(); return d.getHours() * 60 + d.getMinutes(); };
  const updateNow = () => {
    nextLine.textContent = '';
    if (!opts.today) return;
    const n = nowMinutes();
    if (n >= ws && n <= we) {
      if (!nowEl) { nowEl = el('div', 'qtl-now'); nowEl.append(el('span', 'qtl-now-label')); grid.append(nowEl); }
      nowEl.style.display = '';
      nowEl.style.top = y(n) + 'px';
      nowEl.firstChild.textContent = fmtClock(n);
    } else if (nowEl) nowEl.style.display = 'none';
    const cur = tasks.find(t => t.start <= n && n < t.end && !t.done);
    const next = tasks.filter(t => t.start > n && !t.done).sort((a, b) => a.start - b.start)[0];
    const sep = nextLine.classList.contains('qtl-next-inline') ? ' ' : ': ';
    if (cur) nextLine.textContent = `${cur.title}${sep}${fmtDur(cur.end - n)} left`;
    else if (next) nextLine.textContent = `${next.title} in ${fmtDur(next.start - n)}`;
    nextLine.title = nextLine.textContent;
  };
  updateNow();
  if (opts.today) {
    // tick on each minute boundary
    const d = new Date();
    timer = setTimeout(function tick() { updateNow(); timer = setTimeout(tick, 60000 - (Date.now() % 60000) + 50); }, 60000 - (d.getSeconds() * 1000 + d.getMilliseconds()) + 50);
  }

  scroll.append(grid);
  root.append(scroll);

  let closePopup = () => {};
  if (opts.api) {
    const openCreate = (a, b, anchor, onClose) => { closePopup(); closePopup = openPopup(null, anchor, tl, S, opts, { start: a, end: b, onClose }); };
    openCreateFromPlus = btn => { const a = defaultStart(tasks, opts, S); openCreate(a, a + 60, btn); };
    attachInteractions({ root, lane, scroll, tl, ws, we, pxm, S, opts, metaText, y, openCreate,
      openPopup: (t, anchor) => { closePopup(); closePopup = openPopup(t, anchor, tl, S, opts); } });
  }
  const cleanupFn = () => { if (timer) clearTimeout(timer); closePopup(); };
  root._qtlCleanup = cleanupFn;

  if (opts.today && !opts.collapsed && !S.fullDay) {
    requestAnimationFrame(() => {
      const n = nowMinutes();
      if (n > ws && n < we && scroll.scrollHeight > scroll.clientHeight) scroll.scrollTop = Math.max(0, y(n) - scroll.clientHeight / 3);
    });
  }
  return wrapNav(root, S, opts, cleanupFn);
}

/* Where a new block should start: after the last task, never in the past on today's note. */
function defaultStart(tasks, opts, S) {
  let a = tasks.length ? Math.max(...tasks.map(t => t.end)) : S.fixedStartHour * 60;
  if (opts.today) {
    const d = opts.now ? opts.now() : new Date();
    const nowUp = Math.ceil((d.getHours() * 60 + d.getMinutes()) / 15) * 15;
    a = tasks.length ? Math.max(a, nowUp) : nowUp;
  }
  return Math.min(23 * 60, a);
}
function iconButton(path, title, onClick) {
  const b = el('button', 'qtl-plus qtl-icon-btn');
  b.type = 'button'; b.title = title; b.setAttribute('aria-label', title);
  b.innerHTML = `<svg viewBox="0 0 10 10" aria-hidden="true"><path d="${path}" fill="currentColor" stroke="none"/></svg>`;
  b.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });
  b.addEventListener('pointerdown', e => e.stopPropagation());
  b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); onClick(b); });
  return b;
}
function plusButton(onClick) {
  const b = el('button', 'qtl-plus');
  b.type = 'button'; b.title = 'Add a task'; b.setAttribute('aria-label', 'Add a task');
  b.innerHTML = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M5 1.5v7M1.5 5h7"/></svg>';
  b.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });
  b.addEventListener('pointerdown', e => e.stopPropagation());
  b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); onClick(b); });
  return b;
}

/* Shown when a day note has no timed tasks yet: header + one full-width Add bar. */
function renderEmpty(tl, settings, opts = {}) {
  const S = Object.assign({}, DEFAULT_SETTINGS, settings);
  const root = el('div', 'qtl qtl-empty');
  const head = el('div', 'qtl-head');
  let closePopup = () => {};
  const create = anchor => { const a = defaultStart([], opts, S); closePopup(); closePopup = openPopup(null, anchor, tl, S, opts, { start: a, end: a + 60 }); };
  if (opts.api) head.append(plusButton(create));
  head.append(el('span', 'qtl-head-stat', 'No times yet'), el('span', 'qtl-spacer'));
  const badge = dayBadge(opts.date);
  if (badge) head.append(badge);
  root.append(head);
  if (opts.api) {
    const add = el('div', 'qtl-add');
    add.style.height = S.pxPerHour + 'px';
    add.append(el('span', 'qtl-add-plus', '+'), el('span', 'qtl-add-text', 'Add a task'));
    add.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });
    add.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); create(add); });
    root.append(add);
  }
  return wrapNav(root, S, opts, () => closePopup());
}

function wrapNav(root, S, opts, cleanupFn) {
  root._qtlCleanup = cleanupFn;
  if (!opts.onNav) return root;
  // day-switch arrows outside the box
  const outer = el('div', 'qtl-outer');
  const arrow = (side) => {
    const step = (side === 'left' ? -1 : 1) * (S.swapArrows ? -1 : 1);
    const a = el('div', 'qtl-nav qtl-nav-' + side);
    a.innerHTML = side === 'left'
      ? '<svg viewBox="0 0 10 14" aria-hidden="true"><path d="M9 1 L1.5 7 L9 13 Z"/></svg>'
      : '<svg viewBox="0 0 10 14" aria-hidden="true"><path d="M1 1 L8.5 7 L1 13 Z"/></svg>';
    const word = step < 0 ? 'previous' : 'next';
    a.title = `Go to the ${word} day's note\nShift-click: open/create the day ${step < 0 ? 'before' : 'after'} this one`;
    a.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });
    a.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); opts.onNav(step, e.shiftKey); });
    return a;
  };
  outer.append(arrow('left'), root, arrow('right'));
  outer._qtlCleanup = cleanupFn;
  return outer;
}

/* ---------- drag / click ---------- */

function attachInteractions(c) {
  const { root, lane, scroll, tl, ws, we, pxm, S, opts, metaText, y } = c;
  const api = opts.api;
  const snap = S.snapMinutes || 15;
  const minAt = cy => ws + (cy - lane.getBoundingClientRect().top) / pxm;
  const sn = (m, f = 'round') => Math[f](m / snap) * snap;
  let st = null;

  const cleanup = () => {
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onCancel, true);
    if (st && st.timer) clearTimeout(st.timer);
    if (st && st.ghost) st.ghost.remove();
    if (st && st.bEl) st.bEl.classList.remove('qtl-dragging');
    root.classList.remove('qtl-busy');
    st = null;
  };
  const restore = () => {
    if (st && st.bEl && st.t) {
      st.bEl.style.top = y(st.t.start) + 'px';
      st.bEl.style.height = Math.max((st.t.end - st.t.start) * pxm, 12) - 2 + 'px';
      st.bEl.querySelector('.qtl-meta').textContent = metaText(st.t, st.t.start, st.t.end, st.t.open);
    }
  };
  const activate = () => {
    st.active = true;
    root.classList.add('qtl-busy');
    try { lane.setPointerCapture(st.id); } catch (e) {}
    if (st.kind === 'create') {
      st.ghost = el('div', 'qtl-ghost');
      st.ghost.append(el('span', 'qtl-ghost-label'));
      lane.append(st.ghost);
    } else st.bEl.classList.add('qtl-dragging');
    update(st.lastY);
  };
  const update = cy => {
    const sr = scroll.getBoundingClientRect();
    if (cy < sr.top + 20) scroll.scrollTop -= 8; else if (cy > sr.bottom - 20) scroll.scrollTop += 8;
    const m = minAt(cy);
    if (st.kind === 'create') {
      let a = sn(Math.min(st.m0, m), 'floor'), b = sn(Math.max(st.m0, m), 'ceil');
      a = Math.max(ws, a); b = Math.min(we, b);
      if (b - a < snap) b = a + snap;
      st.a = a; st.b = b;
      st.ghost.style.top = y(a) + 'px';
      st.ghost.style.height = (b - a) * pxm + 'px';
      st.ghost.firstChild.textContent = `${fmtClock(a)}–${fmtClock(b)} · ${fmtDur(b - a)}`;
    } else if (st.kind === 'move') {
      const dur = st.t.end - st.t.start;
      let ns = sn(st.t.start + (m - st.m0));
      ns = Math.max(0, Math.min(1440 - dur, ns));
      st.a = ns; st.b = ns + dur;
      st.bEl.style.top = y(ns) + 'px';
      st.bEl.querySelector('.qtl-meta').textContent = metaText(st.t, ns, ns + dur, st.t.open);
    } else {
      const ne = Math.max(st.t.start + snap, sn(m));
      st.a = st.t.start; st.b = ne;
      st.bEl.style.height = (ne - st.t.start) * pxm - 2 + 'px';
      st.bEl.querySelector('.qtl-meta').textContent = metaText(st.t, st.t.start, ne, false);
    }
  };
  function onMove(e) {
    if (!st || e.pointerId !== st.id) return;
    st.lastY = e.clientY;
    const dist = Math.hypot(e.clientX - st.x0, e.clientY - st.y0);
    if (!st.active) {
      if (st.touch) { if (dist > 8) { cleanup(); } return; }   // let the page scroll
      if (dist > 4) activate(); else return;
    }
    e.preventDefault();
    update(e.clientY);
  }
  function onUp(e) {
    if (!st || e.pointerId !== st.id) return;
    const s = st;
    if (s.active) {
      if (s.kind === 'create') {
        const ghost = s.ghost; s.ghost = null; cleanup();
        c.openCreate(s.a, s.b, ghost, () => ghost.remove());
      }
      else if (s.kind === 'move') {
        if (s.a !== s.t.start) { cleanup(); api.update(s.t, { start: s.a, end: s.b }); }
        else { restore(); cleanup(); }
      } else {
        if (s.b !== s.t.end || s.t.open) { cleanup(); api.update(s.t, { end: s.b, open: false }); }
        else { restore(); cleanup(); }
      }
    } else {
      cleanup();
      if (s.t) c.openPopup(s.t, s.bEl);
    }
  }
  function onCancel(e) { if (st && e.pointerId === st.id) { restore(); cleanup(); } }

  lane.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (st) cleanup();
    const bEl = e.target.closest('.qtl-block');
    const t = bEl ? bEl._qtlTask : null;
    let kind = 'create';
    if (t) kind = e.target.classList.contains('qtl-handle') ? 'resize' : 'move';
    const touch = e.pointerType !== 'mouse';
    st = { id: e.pointerId, kind, t, bEl, x0: e.clientX, y0: e.clientY, lastY: e.clientY, m0: minAt(e.clientY), active: false, touch };
    if (touch) st.timer = setTimeout(() => { if (st && !st.active) activate(); }, 350);
    else e.preventDefault();
    e.stopPropagation();
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
  });
  // stop iPad scrolling once a long-press drag is active
  lane.addEventListener('touchmove', e => { if (st && st.active) e.preventDefault(); }, { passive: false });
  lane.addEventListener('contextmenu', e => {
    if (st && st.active) { e.preventDefault(); return; }
    const bEl = e.target.closest('.qtl-block');
    if (!bEl || !api.contextMenu) { if (st) e.preventDefault(); return; }
    e.preventDefault(); e.stopPropagation();
    if (st) cleanup();
    api.contextMenu(bEl._qtlTask, e, () => c.openPopup(bEl._qtlTask, bEl));
  });
}

/* ---------- popup editor ---------- */

function openPopup(t, anchor, tl, S, opts, init) {
  const api = opts.api;
  const creating = !t;
  if (creating) t = { rest: '', start: init.start, end: init.end, open: false, color: null, done: false, event: false };
  const pop = el('div', 'qtl-pop');
  if (creating) pop.classList.add('qtl-pop-create');
  const toTime = m => { m = ((m % 1440) + 1440) % 1440; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
  const fromTime = v => { const m = /^(\d{1,2}):(\d{2})/.exec(v || ''); return m ? +m[1] * 60 + +m[2] : null; };

  const title = el('input', 'qtl-pop-title'); title.type = 'text'; title.value = t.rest; title.placeholder = creating ? 'New task (tags like #Ph work)' : 'Task (tags like #Ph work)';
  // ---- times: start is always set; then EITHER end time OR duration drives the task (blue = you set it, grey = worked out)
  const row1 = el('div', 'qtl-pop-row qtl-pop-times');
  const step = 60 * (S.snapMinutes || 15);
  const sIn = el('input', 'qtl-ctl'); sIn.type = 'time'; sIn.step = step; sIn.value = toTime(t.start);
  sIn.title = 'Start';
  const eIn = el('input', 'qtl-ctl'); eIn.type = 'time'; eIn.step = step; eIn.value = t.open ? '' : toTime(t.end);
  eIn.title = 'End time';
  const dIn2 = el('select', 'qtl-ctl qtl-dur-in');
  dIn2.title = 'Duration';
  const durOpts = [];
  for (let m = 5; m < 60; m += 5) durOpts.push(m);
  for (let m = 60; m <= 12 * 60; m += 15) durOpts.push(m);
  const fillDur = cur => {
    const list = durOpts.includes(cur) ? durOpts : [...durOpts, cur].sort((x, y) => x - y);
    dIn2.textContent = '';
    for (const m of list) { const o = document.createElement('option'); o.value = String(m); o.textContent = fmtDur(m); dIn2.append(o); }
    dIn2.value = String(cur);
  };
  const eCalc = el('button', 'qtl-calc'); eCalc.type = 'button'; eCalc.title = 'Set by duration. Tap to set the end time instead';
  const dCalc = el('button', 'qtl-calc'); dCalc.type = 'button'; dCalc.title = 'Worked out from the end time. Tap to set a duration instead';
  let mode = (opts.popupMode && opts.popupMode()) || 'end';
  let lastDur = t.open ? 60 : ((t.end - t.start + 1440) % 1440 || 60);
  const startM = () => fromTime(sIn.value);
  const durText = m => m == null ? 'open' : fmtDur(m);
  const sync = () => {
    const a = startM();
    if (mode === 'dur') {
      const dd = parseInt(dIn2.value, 10);
      if (dd > 0) lastDur = dd;
      if (a != null) eIn.value = toTime(a + lastDur);
    } else {
      const b = fromTime(eIn.value);
      if (a != null && b != null) lastDur = ((b - a + 1440) % 1440) || 1440;
    }
    const b = fromTime(eIn.value);
    eCalc.textContent = b == null ? '–' : toTime(b);
    dCalc.textContent = b == null ? 'open' : durText(lastDur);
    if (String(lastDur) !== dIn2.value) fillDur(lastDur);
    eIn.style.display = mode === 'end' ? '' : 'none';
    eCalc.style.display = mode === 'end' ? 'none' : '';
    dIn2.style.display = mode === 'dur' ? '' : 'none';
    dCalc.style.display = mode === 'dur' ? 'none' : '';
  };
  const setMode = m => { mode = m; if (opts.setPopupMode) opts.setPopupMode(m); sync(); (m === 'dur' ? dIn2 : eIn).focus(); };
  eCalc.addEventListener('click', ev => { ev.preventDefault(); setMode('end'); });
  dCalc.addEventListener('click', ev => { ev.preventDefault(); setMode('dur'); });
  sIn.addEventListener('input', sync); eIn.addEventListener('input', sync); dIn2.addEventListener('change', sync); dIn2.addEventListener('input', sync);
  let na = !!t.event;
  const naB = el('button', 'qtl-btn qtl-na', 'N/A'); naB.type = 'button';
  naB.title = 'No checkbox: a plain time block (lunch, travel, lessons…)';
  const syncNa = () => { naB.classList.toggle('is-on', na); if (typeof doneB !== 'undefined' && doneB) doneB.style.display = na ? 'none' : ''; };
  naB.addEventListener('click', ev => { ev.preventDefault(); na = !na; syncNa(); });
  row1.append(sIn, el('span', 'qtl-pop-arrow', '→'), eIn, eCalc, dIn2, dCalc, naB);
  sync();

  // ---- Now + Day (the day picker only opens when you tap Day)
  let dIn = null;
  const row2 = el('div', 'qtl-pop-row qtl-pop-dayrow');
  const nowB = el('button', 'qtl-btn qtl-now-btn', 'Now'); nowB.type = 'button';
  nowB.title = 'Start now (today); the end follows your end time or duration';
  nowB.addEventListener('click', ev => {
    ev.preventDefault();
    const d = new Date();
    const n = Math.floor((d.getHours() * 60 + d.getMinutes()) / 5) * 5;
    sIn.value = toTime(n);
    if (mode === 'end') { const b = fromTime(eIn.value); if (b == null || b <= n) eIn.value = toTime(n + lastDur); }
    if (dIn) dIn.value = isoDate(new Date());
    sync(); syncDay();
  });
  row2.append(nowB);
  const dayB = el('button', 'qtl-btn qtl-day-btn'); dayB.type = 'button';
  const syncDay = () => {
    if (!dIn) return;
    const [Y, M, D] = (dIn.value || isoDate(opts.date)).split('-').map(Number);
    const dd = new Date(Y, M - 1, D);
    const rel = relDay(dd);
    dayB.textContent = (rel && Math.abs((dd - new Date().setHours(0, 0, 0, 0)) / 864e5) < 2 ? rel.text : dd.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })) + ' ▾';
  };
  if (opts.date) {
    dIn = el('input', 'qtl-day-in'); dIn.type = 'date'; dIn.value = isoDate(opts.date);
    dIn.style.display = 'none';
    dIn.addEventListener('input', syncDay);
    dayB.addEventListener('click', ev => {
      ev.preventDefault();
      const open = dIn.style.display === 'none';
      dIn.style.display = open ? '' : 'none';
      if (open) { dIn.focus(); try { dIn.showPicker && dIn.showPicker(); } catch (e) {} }
    });
    syncDay();
    row2.append(dayB, dIn);
  }

  let color = t.color;
  const sw = el('div', 'qtl-pop-swatches');
  const swatches = [];
  const mk = (emoji, hex, name) => {
    const s = el('button', 'qtl-sw');
    s.type = 'button'; s.title = name;
    if (hex) s.style.setProperty('--qtl-c', hex); else { s.classList.add('qtl-sw-auto'); s.textContent = 'A'; }
    s._emoji = emoji;
    s.addEventListener('click', ev => { ev.preventDefault(); color = emoji; swatches.forEach(x => x.classList.toggle('is-on', x._emoji === color)); });
    swatches.push(s); sw.append(s);
  };
  mk(null, null, 'Auto (tag / default colour)');
  COLOR_EMOJI.forEach(([e, h, n]) => mk(e, h, n));
  swatches.forEach(x => x.classList.toggle('is-on', x._emoji === color));

  let done = t.done;
  const actions = el('div', 'qtl-pop-row qtl-pop-actions');
  const doneB = el('button', 'qtl-btn', done ? '✓ Done' : '○ Not done');
  doneB.type = 'button';
  doneB.addEventListener('click', ev => { ev.preventDefault(); done = !done; doneB.textContent = done ? '✓ Done' : '○ Not done'; doneB.classList.toggle('is-on', done); });
  doneB.classList.toggle('is-on', done);
  syncNa();
  const delB = el('button', 'qtl-btn qtl-btn-danger', 'Delete'); delB.type = 'button';
  let armed = false;
  delB.addEventListener('click', ev => {
    ev.preventDefault();
    if (!armed) { armed = true; delB.textContent = 'Confirm delete'; return; }
    close(); api.remove(t);
  });
  if (!creating) {
    actions.append(doneB);
    if (dIn) {
      const tmB = el('button', 'qtl-btn', 'Tomorrow →'); tmB.type = 'button';
      tmB.title = 'Move this task to the next day';
      tmB.addEventListener('click', ev => {
        ev.preventDefault();
        const d = new Date(opts.date); d.setDate(d.getDate() + 1);
        dIn.value = isoDate(d); save();
      });
      actions.append(tmB);
    }
    if (api.canFocus) {
      const goB = el('button', 'qtl-btn', 'Go to line'); goB.type = 'button';
      goB.addEventListener('click', ev => { ev.preventDefault(); close(); api.goto(t); });
      actions.append(goB);
    }
    actions.append(delB);
  }
  actions.append(el('span', 'qtl-spacer'));
  if (creating) {
    const cancelB = el('button', 'qtl-btn', 'Cancel'); cancelB.type = 'button';
    cancelB.addEventListener('click', ev => { ev.preventDefault(); close(); });
    actions.append(cancelB);
  }
  const saveB = el('button', 'qtl-btn mod-cta', creating ? 'Add' : 'Save'); saveB.type = 'button';
  actions.append(saveB);

  pop.append(title, row1, row2);
  pop.append(sw, actions);

  const save = () => {
    const a = fromTime(sIn.value);
    if (a == null) { sIn.focus(); return; }
    let b = fromTime(eIn.value);
    const ch = { rest: title.value.trim(), done: na ? false : done, color, start: a, na };
    if (b == null) ch.open = true;
    else { if (b <= a) b += 1440; ch.end = b; ch.open = false; }
    close();
    const newDate = dIn && dIn.value && dIn.value !== isoDate(opts.date) ? dIn.value : null;
    if (creating) {
      if (ch.open) { ch.open = false; ch.end = a + 60; }
      api.create(tl, ch, newDate);
    } else if (newDate) api.moveToDate(t, ch, newDate);
    else api.update(t, ch);
  };
  saveB.addEventListener('click', ev => { ev.preventDefault(); save(); });
  pop.addEventListener('keydown', ev => {
    ev.stopPropagation();
    if (ev.key === 'Enter') { ev.preventDefault(); save(); }
    if (ev.key === 'Escape') { ev.preventDefault(); close(); }
  });

  document.body.append(pop);
  // position
  const r = anchor.getBoundingClientRect();
  const pw = pop.offsetWidth, vw = window.innerWidth;
  const sheet = vw < 520;
  if (sheet) pop.classList.add('qtl-pop-sheet');
  else {
    let left = r.right + 8;
    if (left + pw > vw - 8) left = Math.max(8, r.left - pw - 8);
    if (left < 8) left = Math.max(8, Math.min(vw - pw - 8, r.left));
    pop.style.left = left + 'px';
  }
  // Visible area = above the on-screen keyboard. visualViewport shrinks for it on most devices; if it doesn't
  // (some iPad set-ups), assume the keyboard covers the bottom part of the screen while a field is focused.
  const vv = window.visualViewport;
  const typing = () => pop.contains(document.activeElement) && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
  const visible = () => {
    const top0 = vv ? vv.offsetTop : 0;
    let h = vv ? vv.height : window.innerHeight;
    if (opts.isMobile && typing() && h > window.innerHeight * 0.85) h = Math.round(window.innerHeight * (window.innerWidth > window.innerHeight ? 0.55 : 0.64));
    return { top0, h };
  };
  const place = () => {
    const { top0, h } = visible();
    const ar = anchor.getBoundingClientRect();
    const ph2 = Math.min(pop.offsetHeight, h - 16);
    let top = sheet ? ar.bottom + 8 : ar.top;                         // by what you tapped
    if (top + ph2 > top0 + h - 8) top = sheet ? ar.top - ph2 - 8 : top0 + h - ph2 - 8;
    top = Math.max(top0 + 8, Math.min(top, top0 + h - ph2 - 8));     // always fully visible, above the keyboard
    pop.style.top = top + 'px';
    pop.style.maxHeight = (h - 16) + 'px';
  };
  place();
  const replace = () => requestAnimationFrame(place);
  if (vv) { vv.addEventListener('resize', replace); vv.addEventListener('scroll', replace); }
  window.addEventListener('resize', replace);
  pop.addEventListener('focusin', () => setTimeout(place, 50));
  pop.addEventListener('focusout', () => setTimeout(place, 50));
  const unplace = () => {
    if (vv) { vv.removeEventListener('resize', replace); vv.removeEventListener('scroll', replace); }
    window.removeEventListener('resize', replace);
  };

  const outside = ev => { if (!pop.contains(ev.target)) close(); };
  setTimeout(() => document.addEventListener('pointerdown', outside, true), 0);
  let closed = false;
  function close() {
    if (closed) return; closed = true;
    document.removeEventListener('pointerdown', outside, true);
    unplace();
    pop.remove();
    if (init && init.onClose) init.onClose();
  }
  if (!opts.isMobile) setTimeout(() => title.focus(), 0);
  return close;
}

/* ---------- stats note: year heatmap + tag ranking ---------- */

function renderStats(data, year, settings, opts = {}) {
  const S = Object.assign({}, DEFAULT_SETTINGS, settings);
  const root = el('div', 'qtl-stats');
  const { days, tags } = data;

  // ----- header
  const head = el('div', 'qtl-stats-head');
  const prev = el('button', 'qtl-stats-nav', '◀'), next = el('button', 'qtl-stats-nav', '▶');
  prev.type = next.type = 'button';
  prev.addEventListener('click', e => { e.preventDefault(); opts.onYear && opts.onYear(year - 1); });
  next.addEventListener('click', e => { e.preventDefault(); opts.onYear && opts.onYear(year + 1); });
  head.append(prev, el('span', 'qtl-stats-year', String(year)), next);
  root.append(head);

  // ----- year grid (weeks as columns, Mon..Sun rows)
  const jan1 = new Date(year, 0, 1), dec31 = new Date(year, 11, 31);
  const start = new Date(jan1); start.setDate(start.getDate() - ((start.getDay() + 6) % 7));   // back to Monday
  const today = new Date(); today.setHours(0, 0, 0, 0);
  let max = 0, total = 0, active = 0, best = null;
  for (const [iso, r] of days) {
    if (!iso.startsWith(year + '-')) continue;
    total += r.done; if (r.done) active++;
    if (r.done > max) { max = r.done; best = iso; }
  }
  // current streak (consecutive days up to today/yesterday with ≥1 done)
  let streak = 0;
  { const d = new Date(today); const has = x => { const r = days.get(isoDate(x)); return r && r.done > 0; };
    if (!has(d)) d.setDate(d.getDate() - 1);
    while (has(d)) { streak++; d.setDate(d.getDate() - 1); } }
  const level = n => !n ? 0 : max <= 1 ? 4 : Math.min(4, Math.ceil((n / max) * 4));

  const summary = el('div', 'qtl-stats-summary');
  const stat = (v, l) => { const x = el('div', 'qtl-stat'); x.append(el('div', 'qtl-stat-v', String(v)), el('div', 'qtl-stat-l', l)); return x; };
  const fmtShort = iso => { const [Y, M, D] = iso.split('-').map(Number); return new Date(Y, M - 1, D).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); };
  summary.append(stat(total, 'to-dos done'), stat(active, 'active days'), stat(streak, 'day streak'),
    stat(best ? `${max}` : '–', best ? `best day (${fmtShort(best)})` : 'best day'));
  root.append(summary);

  const wrap = el('div', 'qtl-heat-wrap');
  const months = el('div', 'qtl-heat-months');
  const grid = el('div', 'qtl-heat');
  const wd = el('div', 'qtl-heat-wd');
  ['Mon', '', 'Wed', '', 'Fri', '', ''].forEach(t => wd.append(el('span', null, t)));
  let col = 0, lastMonth = -1;
  for (const d = new Date(start); d <= dec31 || ((d.getDay() + 6) % 7) !== 0; d.setDate(d.getDate() + 1)) {
    const dow = (d.getDay() + 6) % 7;
    if (dow === 0) {
      col++;
      const inYear = d.getFullYear() === year ? d : (new Date(d.getTime() + 6 * 864e5).getFullYear() === year ? new Date(year, 0, 1) : null);
      if (inYear && inYear.getMonth() !== lastMonth) {
        lastMonth = inYear.getMonth();
        const m = el('span', 'qtl-heat-month', inYear.toLocaleDateString(undefined, { month: 'short' }));
        m.style.gridColumn = String(col);
        months.append(m);
      }
    }
    const c = el('div', 'qtl-cell');
    c.style.gridColumn = String(col); c.style.gridRow = String(dow + 1);
    if (d.getFullYear() !== year) { c.classList.add('qtl-cell-out'); grid.append(c); continue; }
    const iso = isoDate(d), r = days.get(iso);
    const n = r ? r.done : 0;
    c.classList.add('qtl-l' + level(n));
    if (d > today) c.classList.add('qtl-cell-future');
    if (+d === +today) c.classList.add('qtl-cell-today');
    c.title = `${d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}: ${n} done${r && r.total ? ` of ${r.total}` : ''}`;
    if (r && r.file && opts.onOpenDay) { c.classList.add('qtl-cell-link'); c.addEventListener('click', () => opts.onOpenDay(r.file)); }
    grid.append(c);
  }
  const right = el('div', 'qtl-heat-right');
  right.append(months, grid);
  wrap.append(wd, right);
  root.append(wrap);
  const GAP = 3;
  const size = () => {
    const w = right.clientWidth || 600;
    const cell = Math.max(10, Math.min(16, Math.floor((w - (col - 1) * GAP) / col)));
    root.style.setProperty('--cell', cell + 'px');
    grid.style.gridTemplateColumns = months.style.gridTemplateColumns = `repeat(${col}, ${cell}px)`;
    // too narrow (phone): scroll so today / the latest activity is in view
    if (right.scrollWidth > right.clientWidth + 2 && !right._scrolled) {
      right._scrolled = true;
      const tc = grid.querySelector('.qtl-cell-today') || [...grid.querySelectorAll('[class*="qtl-l"]:not(.qtl-l0)')].pop();
      if (tc) right.scrollLeft = Math.max(0, tc.offsetLeft - right.clientWidth * 0.75);
    }
  };
  requestAnimationFrame(size);
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => size()).observe(right);
  const legend = el('div', 'qtl-heat-legend');
  legend.append(el('span', null, 'Less'));
  for (let i = 0; i <= 4; i++) legend.append(el('span', 'qtl-cell qtl-l' + i));
  legend.append(el('span', null, 'More'));
  root.append(legend);

  // ----- tag ranking (this year)
  const rows = [...tags.values()].map(t => ({ ...t, n: t.years[year] || 0 })).filter(t => t.n > 0)
    .sort((a, b) => b.n - a.n || b.minutes - a.minutes);
  const rank = el('div', 'qtl-rank');
  rank.append(el('div', 'qtl-rank-title', `Tags — to-dos done in ${year}`));
  if (!rows.length) rank.append(el('div', 'qtl-rank-empty', 'No tagged to-dos done yet.'));
  const top = rows.length ? rows[0].n : 1;
  const medals = ['🥇', '🥈', '🥉'];
  let showAll = false;
  const list = el('div', 'qtl-rank-list');
  const drawList = () => {
    list.textContent = '';
    rows.slice(0, showAll ? rows.length : 10).forEach((t, i) => {
      const row = el('div', 'qtl-rank-row');
      const key = Object.keys(S.tagColors || {}).find(k => k.toLowerCase() === t.name.toLowerCase());
      const c = key ? S.tagColors[key] : (PRIORITY[t.name.toLowerCase()] ? { hp: '#ff5a36', mp: '#ff9500', lp: '#ffbf2e' }[t.name.toLowerCase()] : null);
      if (c) row.style.setProperty('--qtl-c', c);
      const bar = el('div', 'qtl-rank-bar'); bar.style.width = Math.max(4, (t.n / top) * 100) + '%';
      const barWrap = el('div', 'qtl-rank-barwrap'); barWrap.append(bar);
      row.append(el('span', 'qtl-rank-pos', medals[i] || `${i + 1}`), el('span', 'qtl-rank-tag', '#' + t.name), barWrap,
        el('span', 'qtl-rank-n', `${t.n}${t.minutes ? ` · ${fmtDur(t.minutes)}` : ''}`));
      list.append(row);
    });
    if (rows.length > 10) {
      const more = el('button', 'qtl-rank-more', showAll ? 'Show top 10' : `Show all ${rows.length}`);
      more.type = 'button';
      more.addEventListener('click', e => { e.preventDefault(); showAll = !showAll; drawList(); });
      list.append(more);
    }
  };
  drawList();
  rank.append(list);
  root.append(rank);
  return root;
}

/* ---------- Obsidian glue ---------- */

function cmApplyRange(view, op) {
  const doc = view.state.doc, n = doc.lines, ins = op.lines;
  let from, to, text;
  if (op.from >= n) { from = to = doc.length; text = ins.length ? '\n' + ins.join('\n') : ''; }
  else if (op.to < op.from) { from = to = doc.line(op.from + 1).from; text = ins.length ? ins.join('\n') + '\n' : ''; }
  else if (op.to + 1 < n) { from = doc.line(op.from + 1).from; to = doc.line(op.to + 2).from; text = ins.length ? ins.join('\n') + '\n' : ''; }
  else if (ins.length) { from = doc.line(op.from + 1).from; to = doc.length; text = ins.join('\n'); }
  else { from = op.from > 0 ? doc.line(op.from).to : 0; to = doc.length; text = ''; }
  if (text || from !== to) view.dispatch({ changes: { from, to, insert: text } });
}

const DATE_NAME_RE = /^\d{2}\.\d{2}\.\d{2}\b/;
/* Folder setting empty: any note whose name starts with YY.MM.DD.
   Otherwise: notes inside any folder whose name matches (comma-separated, matched anywhere in the path). */
function isTarget(path, folder) {
  if (!path || !/\.md$/i.test(path)) return false;
  const name = path.split('/').pop();
  const fs = (folder || '').split(',').map(f => f.trim().replace(/^\/+|\/+$/g, '').toLowerCase()).filter(Boolean);
  if (!fs.length) return DATE_NAME_RE.test(name);
  const dir = '/' + path.toLowerCase().split('/').slice(0, -1).join('/') + '/';
  return fs.some(f => dir.includes('/' + f + '/'));
}
/* Matches a note that is still exactly the template ({{...}} tokens match anything on that line), or blank. */
function templateMatcher(tplText) {
  const norm = t => t.replace(/\r/g, '').split('\n').map(l => l.replace(/\s+$/, '')).join('\n').replace(/\n+$/, '');
  const parts = norm(tplText).split(/{{[^}]*}}/);
  const re = new RegExp('^' + parts.map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^\\n]*?') + '$');
  return text => text.trim() === '' || re.test(norm(text));
}
const LEGACY_TEMPLATE_LINES = ['- [ ] (Time-time) Do this', '- [ ] (Time-time) Do that'];
/* A day note is "empty" if every line is blank, a heading, a --- rule, or a line that appears in the template
   ({{...}} matches anything). Anything typed or ticked makes it not empty. */
function emptyChecker(tplText) {
  const norm = l => l.replace(/\r/g, '').replace(/\s+$/, '');
  const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lines = (tplText || '').split('\n').map(norm).filter(l => l.trim()).concat(LEGACY_TEMPLATE_LINES);
  const res = lines.map(l => new RegExp('^' + l.split(/{{[^}]*}}/).map(esc).join('.*?') + '$'));
  return text => text.split('\n').map(norm).every(l => {
    const x = l.trim();
    if (!x || /^#{1,6}\s/.test(x) || /^(-{3,}|\*{3,}|_{3,})$/.test(x)) return true;
    return res.some(re => re.test(l));
  });
}
const parentDir = path => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';

/* Make the api for one timeline, on top of an accessor that applies a planned op. */
function makeApi(plugin, acc, tl, path) {
  const S = plugin.settings;
  const style = t => styleFor(t, tl.tasks, S);
  const run = planner => acc.run(planner);
  // wrap a planner so the section is re-sorted by time afterwards (fixes am/pm mix-ups from out-of-order lines)
  const sortAfter = (planner, start) => lines => {
    const op = planner(lines);
    if (!op || !S.autoSort || (op.type !== 'replace' && op.type !== 'insert')) return op;
    const nl = applyOp(lines.slice(), op);
    return diffOp(lines, sortSection(nl, op.i, S, start == null ? null : { [op.i]: start })) || op;
  };
  return {
    canFocus: !!acc.focusLine,
    update(t, ch) {
      return run(sortAfter(lines => { const i = locate(lines, t); return i < 0 ? null : { type: 'replace', i, text: buildLine(t, ch, style(t)) }; },
        ch.start ?? t.start));
    },
    remove(t) {
      return run(lines => { const i = locate(lines, t); return i < 0 ? null : { type: 'remove', i }; });
    },
    async insertFirst(tl2, a, b) {
      const op = await run(lines => planFirstTask(lines, tl2, a, b, acc.focusLine ? '' : 'New task', S));
      if (op && acc.focusLine) acc.focusLine(op.i);
    },
    async insert(tl2, a, b) {
      const op = await run(lines => planInsert(lines, tl2, a, b, acc.focusLine ? '' : 'New task', S));
      if (op && acc.focusLine) acc.focusLine(op.i);
    },
    async create(tl2, ch, iso) {
      const sty = styleFor(null, tl2.tasks, S);
      let rest = (ch.rest || '').replace(EMOJI_RE, '').replace(/\s{2,}/g, ' ').trim();
      if (ch.color) rest = rest ? `${rest} ${ch.color}` : ch.color;
      if (iso) {
        try {
          const text = `- ${ch.na ? '' : '[ ] '}(${fmtWrite(ch.start, sty)}-${fmtWrite(ch.end, sty)}) ${rest}`.replace(/\s+$/, '');
          const target = await plugin.insertIntoDate(text, iso, path);
          new obsidian.Notice(`Added to ${target.basename}`);
        } catch (err) { console.error(err); new obsidian.Notice('Quotidian Timeline: could not add task — ' + err.message); }
        return;
      }
      return run(sortAfter(lines => (tl2.empty ? planFirstTask : planInsert)(lines, tl2, ch.start, ch.end, rest, S, ch.na), ch.start));
    },
    contextMenu(t, ev, openEdit) {
      if (!obsidian || !obsidian.Menu) return;
      const m = new obsidian.Menu();
      const base = noteDate(path, tl.tomorrow) || new Date();
      const next = new Date(base); next.setDate(next.getDate() + 1);
      m.addItem(i => i.setTitle('Send to tomorrow').setIcon('calendar-plus').onClick(() => this.moveToDate(t, {}, isoDate(next))));
      m.addItem(i => i.setTitle('Edit…').setIcon('pencil').onClick(openEdit));
      if (!t.event) m.addItem(i => i.setTitle(t.done ? 'Mark not done' : 'Mark done').setIcon('check').onClick(() => this.update(t, { done: !t.done })));
      if (!t.event) m.addItem(i => i.setTitle('Make plain to-do (remove time)').setIcon('clock').onClick(() =>
        run(lines => { const k = locate(lines, t); const nl = k < 0 ? null : toggleTimedLines(lines, k, S, [0, 60]); return nl ? diffOp(lines, nl) : null; })));
      m.addSeparator();
      m.addItem(i => { i.setTitle('Delete').setIcon('trash').onClick(() => this.remove(t)); if (i.setWarning) i.setWarning(true); });
      m.showAtMouseEvent(ev);
    },
    goto(t) { run(lines => { const i = locate(lines, t); if (i >= 0) acc.focusLine(i); return null; }); },
    async moveToDate(t, ch, iso) {
      const text = buildLine(t, ch, style(t));
      try {
        const target = await plugin.insertIntoDate(text, iso, path);
        await run(lines => { const i = locate(lines, t); return i < 0 ? null : { type: 'remove', i }; });
        new obsidian.Notice(`Moved to ${target.basename}`);
      } catch (err) {
        console.error(err);
        new obsidian.Notice('Quotidian Timeline: could not move task — ' + err.message);
      }
    },
  };
}

let PluginBase = obsidian ? obsidian.Plugin : class {};

class QuotidianTimelinePlugin extends PluginBase {
  async onload() {
    this._readers = new Map();   // path -> Set of reading-view boxes
    const data = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
    this.settings.tagColors = Object.assign({}, data.tagColors || DEFAULT_SETTINGS.tagColors);
    const plugin = this;
    const isMobile = !!(obsidian.Platform && obsidian.Platform.isMobile);
    this.isMobile = isMobile;
    const { WidgetType, Decoration, EditorView } = cmView;
    const { StateField, StateEffect, RangeSetBuilder } = cmState;
    const refresh = StateEffect.define();
    this._refresh = refresh;

    const toggle = () => {
      const k = isMobile ? 'collapsedMobile' : 'collapsedDesktop';
      plugin.settings[k] = !plugin.settings[k];
      plugin.saveSettings();
    };
    const collapsed = () => plugin.settings[isMobile ? 'collapsedMobile' : 'collapsedDesktop'];
    const toggleFull = () => { plugin.settings.fullDay = !plugin.settings.fullDay; plugin.saveSettings(); };
    const popupMode = () => plugin.settings.popupMode;
    const setPopupMode = m => { if (plugin.settings.popupMode !== m) { plugin.settings.popupMode = m; plugin.saveData(plugin.settings); } };

    class TimelineWidget extends WidgetType {
      constructor(tl, path) {
        super();
        this.tl = tl; this.path = path;
        this.key = JSON.stringify([tl.tasks, tl.start, tl.end, tl.anchor, tl.empty, tl.tomorrow, path, plugin.settings, new Date().toDateString()]);
      }
      eq(o) { return o.key === this.key; }
      toDOM(view) {
        const acc = {
          run(planner) {
            const lines = view.state.doc.toString().split('\n');
            const op = planner(lines);
            if (!op) return Promise.resolve(null);
            const r = diffOp(lines, applyOp(lines.slice(), op));
            if (r) cmApplyRange(view, r);
            return Promise.resolve(op);
          },
          focusLine(i) {
            const l = view.state.doc.line(Math.min(i + 1, view.state.doc.lines));
            view.dispatch({ selection: { anchor: l.to }, scrollIntoView: true });
            view.focus();
          },
        };
        const date = noteDate(this.path, this.tl.tomorrow);
        const wrap = document.createElement('div');
        wrap.className = 'qtl-cm-wrap';
        try {
          wrap.append((this.tl.empty ? renderEmpty : renderTimeline)(this.tl, plugin.settings, {
            today: sameDay(date, new Date()), date, isMobile,
            collapsed: collapsed(), onToggleCollapse: toggle, onToggleFull: toggleFull, popupMode, setPopupMode,
            onNav: (step, create) => plugin.navDay(this.path, step, create),
            api: makeApi(plugin, acc, this.tl, this.path),
          }));
        } catch (err) {
          console.error('[Quotidian Timeline]', err);
          wrap.className = 'qtl-error';
          wrap.textContent = 'Quotidian Timeline hit an error: ' + err.message;
        }
        return wrap;
      }
      destroy(dom) { const r = dom.firstChild; if (r && r._qtlCleanup) r._qtlCleanup(); }
      ignoreEvent() { return true; }
      get estimatedHeight() { return collapsed() ? 32 : 32 + (isMobile ? plugin.settings.mobileMaxHeight : plugin.settings.maxHeight) / 2; }
    }

    const build = state => {
      const info = state.field(obsidian.editorInfoField, false);
      const path = info && info.file && info.file.path;
      if (!isTarget(path, plugin.settings.folder)) return Decoration.none;
      try {
        const lines = state.doc.toString().split('\n');
        const b = new RangeSetBuilder();
        for (const tl of findBlocks(lines, plugin.settings)) {
          const line = state.doc.line(tl.anchor + 1);
          b.add(line.to, line.to, Decoration.widget({ widget: new TimelineWidget(tl, path), block: true, side: 1 }));
        }
        return b.finish();
      } catch (err) {
        console.error('[Quotidian Timeline]', err);
        return Decoration.none;
      }
    };

    const field = StateField.define({
      create: build,
      update(deco, tr) {
        if (tr.docChanged || tr.effects.some(e => e.is(refresh))) return build(tr.state);
        return deco.map(tr.changes);
      },
      provide: f => EditorView.decorations.from(f),
    });
    this.registerEditorExtension(field);

    // Editing view: tuck away no-checkbox time lines (shown again when the cursor is on them, e.g. via "Go to line")
    const buildHidden = state => {
      if (!plugin.settings.hideEventLines) return Decoration.none;
      const info = state.field(obsidian.editorInfoField, false);
      const path = info && info.file && info.file.path;
      if (!isTarget(path, plugin.settings.folder)) return Decoration.none;
      try {
        const doc = state.doc, sel = state.selection.main;
        const lines = doc.toString().split('\n');
        const hide = new Set();
        for (const tl of findTimelines(lines, plugin.settings)) for (const t of tl.tasks) if (t.event) hide.add(t.line);
        const b = new RangeSetBuilder();
        let i = 0;
        while (i < lines.length) {
          if (!hide.has(i)) { i++; continue; }
          let j = i;
          while (hide.has(j + 1)) j++;
          const from = doc.line(i + 1).from, to = doc.line(j + 1).to;
          const touched = sel.from <= to && sel.to >= from;
          if (!touched) b.add(from, to, Decoration.replace({ block: true }));
          i = j + 1;
        }
        return b.finish();
      } catch (err) { console.error('[Quotidian Timeline]', err); return Decoration.none; }
    };
    const hiddenField = StateField.define({
      create: buildHidden,
      update(deco, tr) {
        if (tr.docChanged || tr.selection || tr.effects.some(e => e.is(refresh))) return buildHidden(tr.state);
        return deco;
      },
      provide: f => EditorView.decorations.from(f),
    });
    this.registerEditorExtension(hiddenField);

    // Reading view
    this.registerMarkdownPostProcessor((elem, ctx) => { try {
      if (!isTarget(ctx.sourcePath, this.settings.folder)) return;
      const info = ctx.getSectionInfo(elem);
      if (!info) return;
      // Reading view: hide no-checkbox time lines (they live on the timeline)
      if (this.settings.hideEventLines) {
        const all0 = info.text.split('\n');
        elem.querySelectorAll('li[data-line]').forEach(li => {
          const k = info.lineStart + Number(li.getAttribute('data-line'));
          const m = TASK_RE.exec(all0[k] || '');
          if (m && m[2] === undefined && parseClock(m[3])) li.classList.add('qtl-hidden-line');
        });
      }
      // Reading view: right-click a task item → Send to tomorrow
      if (elem.querySelector('li[data-line]')) {
        elem.addEventListener('contextmenu', ev => {
          const li = ev.target.closest && ev.target.closest('li[data-line]');
          if (!li || !elem.contains(li) || ev.target.closest('.qtl-reading-wrap')) return;
          const cur = ctx.getSectionInfo(elem);
          if (!cur) return;
          const i = cur.lineStart + Number(li.getAttribute('data-line'));
          if (!TASK_LINE_RE.test(cur.text.split('\n')[i] || '')) return;
          ev.preventDefault(); ev.stopPropagation();
          const f = this.app.vault.getAbstractFileByPath(ctx.sourcePath);
          const menu = new obsidian.Menu();
          menu.addItem(it => it.setTitle('Send to tomorrow').setIcon('calendar-plus').onClick(() => f && this.sendFromFile(f, i)));
          const src = cur.text.split('\n')[i] || '';
          if (/^\s*[-*+]\s+\[.\]/.test(src) && !PLACEHOLDER_RE.test(src))
            menu.addItem(it => it.setTitle(this.isTimedLine(src) ? 'Make plain to-do (remove time)' : 'Make timed to-do').setIcon('clock')
              .onClick(() => f && this.toggleTimeInFile(f, i)));
          menu.showAtMouseEvent(ev);
        });
      }
      const all = info.text.split('\n');
      const file = this.app.vault.getAbstractFileByPath(ctx.sourcePath);
      const acc = {
        async run(planner) {
          let op = null;
          await plugin.app.vault.process(file, d => { const lines = d.split('\n'); op = planner(lines); return applyOp(lines, op).join('\n'); });
          if (op) plugin.refreshReaders(file);
          return op;
        },
      };
      for (const tl of findBlocks(all, this.settings)) {
        if (tl.anchor < info.lineStart || tl.anchor > info.lineEnd) continue;
        const holder = document.createElement('div');
        holder.className = 'qtl-reading-wrap';
        const entry = { holder, path: ctx.sourcePath, start: tl.start, r: null };
        entry.render = blk => {
          if (entry.r && entry.r._qtlCleanup) entry.r._qtlCleanup();
          holder.textContent = '';
          entry.r = null;
          if (!blk) return;
          entry.start = blk.start;
          const date = noteDate(ctx.sourcePath, blk.tomorrow);
          entry.r = (blk.empty ? renderEmpty : renderTimeline)(blk, plugin.settings, {
            today: sameDay(date, new Date()), date, isMobile,
            collapsed: collapsed(), onToggleCollapse: toggle, onToggleFull: toggleFull, popupMode, setPopupMode,
            onNav: (step, create) => plugin.navDay(ctx.sourcePath, step, create),
            api: file ? makeApi(plugin, acc, blk, ctx.sourcePath) : null,
          });
          holder.append(entry.r);
        };
        entry.render(tl);
        elem.append(holder);
        plugin.addReader(entry);
        const child = new obsidian.MarkdownRenderChild(holder);
        child.onunload = () => { plugin.removeReader(entry); if (entry.r && entry.r._qtlCleanup) entry.r._qtlCleanup(); };
        ctx.addChild(child);
      }
    } catch (err) { console.error('[Quotidian Timeline]', err); } });

    this.registerEvent(this.app.workspace.on('file-open', () => this.refreshAll()));
    // stats note lock: re-check whenever a tab opens/changes mode
    const lock = () => { clearTimeout(this._lockT); this._lockT = setTimeout(() => this.enforceStatsLock(), 30); };
    this.registerEvent(this.app.workspace.on('file-open', lock));
    this.registerEvent(this.app.workspace.on('layout-change', lock));
    this.registerEvent(this.app.workspace.on('active-leaf-change', lock));
    // Reading view caches unchanged sections (our box hangs off the heading), so redraw on any change
    this.registerEvent(this.app.vault.on('modify', f => { if (this._readers.has(f.path)) this.refreshReaders(f); }));
    this.registerEvent(this.app.workspace.on('layout-change', () => this.refreshAllReaders()));
    this.app.workspace.onLayoutReady(() => this.refreshAll());
    this.addSettingTab(new QTLSettingTab(this.app, this));
    const activePath = () => { const f = this.app.workspace.getActiveFile(); return f && f.path; };
    const cmd = (id, name, step, create) => this.addCommand({ id, name, callback: () => { const p = activePath(); if (p) this.navDay(p, step, create); } });
    cmd('prev-day-note', 'Go to previous day note', -1, false);
    cmd('next-day-note', 'Go to next day note', 1, false);
    cmd('create-prev-day-note', 'Open/create the day before', -1, true);
    cmd('create-next-day-note', 'Open/create the day after', 1, true);
    this.app.workspace.onLayoutReady(() => {
      // give sync a moment to bring in edits from other devices before judging notes empty
      setTimeout(() => { if (this.settings.cleanupEnabled) this.runCleanup(false); }, 30000);
    });
    this.registerInterval(window.setInterval(() => { if (this.settings.cleanupEnabled) this.runCleanup(false); }, 6 * 3600 * 1000));
    // Right-click any task line (timed or plain) in editing mode
    this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, view) => {
      const file = view && view.file;
      if (!file || !isTarget(file.path, this.settings.folder)) return;
      const i = editor.getCursor().line;
      if (!TASK_LINE_RE.test(editor.getLine(i))) return;
      menu.addItem(it => it.setTitle('Send to tomorrow').setIcon('calendar-plus').onClick(() => this.sendFromEditor(editor, file, i)));
      const line = editor.getLine(i);
      if (/^\s*[-*+]\s+\[.\]/.test(line) && !PLACEHOLDER_RE.test(line))
        menu.addItem(it => it.setTitle(this.isTimedLine(line) ? 'Make plain to-do (remove time)' : 'Make timed to-do').setIcon('clock')
          .onClick(() => this.toggleTimeInEditor(editor, file, i)));
    }));
    this.addCommand({
      id: 'toggle-task-time', name: 'Toggle task between timed and plain to-do', icon: 'clock',
      editorCheckCallback: (checking, editor, view) => {
        const file = view && view.file, line = editor.getLine(editor.getCursor().line);
        const ok = !!file && isTarget(file.path, this.settings.folder) && /^\s*[-*+]\s+\[.\]/.test(line) && !PLACEHOLDER_RE.test(line);
        if (ok && !checking) this.toggleTimeInEditor(editor, file, editor.getCursor().line);
        return ok;
      },
    });
    // Command (for a hotkey or the iPad toolbar): sends the task the cursor is on
    this.addCommand({
      id: 'send-task-to-tomorrow', name: 'Send task to tomorrow', icon: 'calendar-plus',
      editorCheckCallback: (checking, editor, view) => {
        const file = view && view.file;
        const ok = !!file && isTarget(file.path, this.settings.folder) && TASK_LINE_RE.test(editor.getLine(editor.getCursor().line));
        if (ok && !checking) this.sendFromEditor(editor, file, editor.getCursor().line);
        return ok;
      },
    });
    this.addCommand({
      id: 'sort-timed-tasks', name: 'Sort timed tasks in this note by time',
      editorCheckCallback: (checking, editor, view) => {
        const file = view && view.file;
        const ok = !!file && isTarget(file.path, this.settings.folder);
        if (ok && !checking) {
          const lines = editor.getValue().split('\n');
          let out = lines;
          for (const tl of findTimelines(lines, this.settings)) out = sortSection(out, tl.tasks[0].line, this.settings);
          const r = diffOp(lines, out);
          if (r) cmApplyRange(editor.cm, r);
          new obsidian.Notice(r ? 'Sorted by time' : 'Already in time order');
        }
        return ok;
      },
    });
    this.addCommand({ id: 'toggle-full-day', name: 'Toggle full-day timeline view', callback: () => toggleFull() });
    this.addCommand({ id: 'open-stats-note', name: 'Open stats & heatmap note', callback: () => this.openStatsNote() });
    this.registerMarkdownCodeBlockProcessor('quotidian-stats', (src, elem, ctx) => {
      const holder = elem.createDiv({ cls: 'qtl-stats-holder' });
      let year = new Date().getFullYear();
      const opts = /year\s*:\s*(\d{4})/i.exec(src);
      if (opts) year = +opts[1];
      const child = new obsidian.MarkdownRenderChild(holder);
      let timer = null;
      const draw = async () => {
        try {
          const data = await this.collectStats();
          holder.empty();
          holder.append(renderStats(data, year, this.settings, {
            onYear: y => { year = y; draw(); },
            onOpenDay: f => this.openFileHere(f, ctx.sourcePath),
          }));
        } catch (err) { console.error('[Quotidian Timeline] stats', err); holder.setText('Stats error: ' + err.message); }
      };
      child.registerEvent(this.app.vault.on('modify', f => {
        if (isTarget(f.path, this.settings.folder) && DATE_NAME_RE.test(f.basename)) { clearTimeout(timer); timer = setTimeout(draw, 800); }
      }));
      child.onunload = () => clearTimeout(timer);
      ctx.addChild(child);
      draw();
    });
    this.addCommand({ id: 'cleanup-empty-day-notes', name: 'Clean up empty day notes now', callback: () => this.runCleanup(true) });
    console.log(`[Quotidian Timeline] v${VERSION} loaded`);
  }

  async insertIntoDate(text, iso, sourcePath, inserter) {
    const m = window.moment(iso, 'YYYY-MM-DD');
    const S = this.settings;
    const prefix = m.format('YY.MM.DD');
    const dir = parentDir(sourcePath || '');
    const candidates = this.app.vault.getMarkdownFiles().filter(f => f.basename.startsWith(prefix) && !/template/i.test(f.basename));
    let file = candidates.find(f => f.parent && f.parent.path === (dir || '/')) || candidates.find(f => isTarget(f.path, S.folder));
    // keep the template's placeholders; the inserter swaps out only the matching one
    if (!file) file = await this.createDayNote(m, dir, true);
    await this.app.vault.process(file, d => (inserter ? inserter(d) : insertIntoDay(d, text, S)));
    return file;
  }

  dayNotes(dir) {
    const S = this.settings;
    const all = this.app.vault.getMarkdownFiles()
      .filter(f => DATE_NAME_RE.test(f.basename) && !/template/i.test(f.basename) && isTarget(f.path, S.folder));
    const same = all.filter(f => parentDir(f.path) === dir);
    return (same.length ? same : all).map(f => ({ f, d: noteDate(f.path, false) })).sort((a, b) => a.d - b.d);
  }

  async navDay(path, step, create) {
    try {
      const cur = noteDate(path, false);
      if (!cur) { new obsidian.Notice('This note is not a dated day note.'); return; }
      const dir = parentDir(path);
      const list = this.dayNotes(dir);
      let file;
      if (create) {
        const m = window.moment(cur).add(step, 'day');
        const hit = list.find(x => sameDay(x.d, m.toDate()));
        file = hit ? hit.f : await this.createDayNote(m, dir, true);
        if (!hit) new obsidian.Notice(`Created ${file.basename}`);
      } else {
        const hit = step > 0 ? list.find(x => x.d > cur) : list.filter(x => x.d < cur).pop();
        if (!hit) { new obsidian.Notice(step > 0 ? 'No later day note. Shift-click to create one.' : 'No earlier day note. Shift-click to create one.'); return; }
        file = hit.f;
      }
      // open in the tab showing this note (getLeaf() is redirected to a new tab by tab plugins)
      let leaf = null;
      this.app.workspace.iterateAllLeaves(l => { if (!leaf && l.view && l.view.file && l.view.file.path === path) leaf = l; });
      if (!leaf) { const v = this.app.workspace.getActiveViewOfType(obsidian.MarkdownView); leaf = v && v.leaf; }
      if (leaf) await leaf.openFile(file, { active: true });
      else await this.app.workspace.getLeaf(false).openFile(file);
    } catch (err) {
      console.error('[Quotidian Timeline]', err);
      new obsidian.Notice('Quotidian Timeline: ' + err.message);
    }
  }

  findTemplate(folder) {
    const files = this.app.vault.getMarkdownFiles().filter(f => /template/i.test(f.basename) && /checklist/i.test(f.basename) && !/weekly/i.test(f.basename));
    return files.find(f => parentDir(f.path) === folder) || files.find(f => /^YY\.MM\.DD/i.test(f.basename)) || null;
  }

  async findEmptyDayNotes() {
    const S = this.settings;
    const cutoff = window.moment().startOf('day').subtract(S.cleanupDays, 'days').toDate();
    const open = new Set(this.app.workspace.getLeavesOfType('markdown').map(l => l.view && l.view.file && l.view.file.path));
    const active = this.app.workspace.getActiveFile();
    if (active) open.add(active.path);
    const matchers = new Map();
    const out = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (!DATE_NAME_RE.test(f.basename) || /template/i.test(f.basename) || !isTarget(f.path, S.folder)) continue;
      const d = noteDate(f.path, false);
      if (!d || d >= cutoff || open.has(f.path)) continue;
      const dir = parentDir(f.path);
      if (!matchers.has(dir)) {
        const tpl = this.findTemplate(dir);
        matchers.set(dir, emptyChecker(tpl ? await this.app.vault.cachedRead(tpl) : ''));
      }
      if (matchers.get(dir)(await this.app.vault.cachedRead(f))) out.push(f);
    }
    return out;
  }

  async runCleanup(manual) {
    if (this._cleaning) return;
    this._cleaning = true;
    try {
      const files = await this.findEmptyDayNotes();
      for (const f of files) {
        if (this.app.fileManager.trashFile) await this.app.fileManager.trashFile(f);
        else await this.app.vault.trash(f, true);
      }
      if (files.length || manual) new obsidian.Notice(files.length
        ? `Quotidian Timeline: moved ${files.length} empty day note${files.length > 1 ? 's' : ''} to trash`
        : 'Quotidian Timeline: no empty day notes to clean up');
    } catch (err) {
      console.error('[Quotidian Timeline] cleanup', err);
    } finally { this._cleaning = false; }
  }

  async openFileHere(file, fromPath) {
    let leaf = null;
    this.app.workspace.iterateAllLeaves(l => { if (!leaf && l.view && l.view.file && l.view.file.path === fromPath) leaf = l; });
    if (leaf) await leaf.openFile(file, { active: true });
    else await this.app.workspace.getLeaf(false).openFile(file);
  }

  dayFiles() {
    return this.app.vault.getMarkdownFiles()
      .filter(f => DATE_NAME_RE.test(f.basename) && !/template/i.test(f.basename) && isTarget(f.path, this.settings.folder));
  }

  /* Per-day counts of done/total to-dos, plus per-tag done counts and hours (from done timed tasks). */
  async collectStats() {
    const days = new Map();   // iso -> { done, total, file }
    const tags = new Map();   // lower -> { name, done, minutes }
    for (const f of this.dayFiles()) {
      const lines = (await this.app.vault.cachedRead(f)).split('\n');
      let tomorrow = false;
      const timed = new Map();
      for (const tl of findTimelines(lines, this.settings)) for (const t of tl.tasks) timed.set(t.line, t);
      lines.forEach((l, i) => {
        if (/^#{1,6}\s/.test(l)) { tomorrow = /tomorrow/i.test(l); return; }
        const m = /^\s*[-*+]\s+\[(.)\]\s+(.*)$/.exec(l);
        if (!m) return;
        if (/\(\s*time\s*-\s*time\s*\)/i.test(m[2]) || /^to-?do\s*\d*\s*$/i.test(m[2].trim())) return;   // template placeholders
        const d = noteDate(f.path, tomorrow);
        if (!d) return;
        const iso = isoDate(d);
        const rec = days.get(iso) || { done: 0, total: 0, file: f };
        if (!tomorrow) rec.file = f;
        rec.total++;
        const done = m[1].trim() !== '';
        if (done) {
          rec.done++;
          const t = timed.get(i);
          for (const mm of m[2].matchAll(/(^|\s)#([A-Za-z][\w\/-]*)/g)) {
            const name = mm[2], k = name.toLowerCase();
            const tr = tags.get(k) || { name, done: 0, minutes: 0, years: {} };
            tr.done++;
            tr.years[d.getFullYear()] = (tr.years[d.getFullYear()] || 0) + 1;
            if (t && !t.open) tr.minutes += t.end - t.start;
            tags.set(k, tr);
          }
        }
        days.set(iso, rec);
      });
    }
    return { days, tags };
  }

  /* The stats note is whichever note contains a quotidian-stats block (so renaming it is fine). */
  async isStatsNote(file) {
    if (!file || file.extension !== 'md') return false;
    try { return /```quotidian-stats/.test(await this.app.vault.cachedRead(file)); } catch (e) { return false; }
  }
  async findStatsNote() {
    for (const f of this.app.vault.getMarkdownFiles()) if (!DATE_NAME_RE.test(f.basename) && await this.isStatsNote(f)) return f;
    return null;
  }
  /* Keep the stats note in reading view: switch any tab showing it out of editing mode. */
  async enforceStatsLock() {
    if (!this.settings.lockStatsNote) return;
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const v = leaf.view;
      if (!v || !v.file || !v.getMode || v.getMode() === 'preview') continue;
      if (!(await this.isStatsNote(v.file))) continue;
      const st = leaf.getViewState();
      await leaf.setViewState({ ...st, state: { ...(st.state || {}), mode: 'preview' } });
    }
  }

  async openStatsNote() {
    const existing = await this.findStatsNote();
    if (existing) { await this.app.workspace.getLeaf(false).openFile(existing, { state: { mode: 'preview' } }); return; }
    const files = this.dayFiles();
    const counts = {};
    files.forEach(f => { const d = parentDir(f.path); counts[d] = (counts[d] || 0) + 1; });
    const dir = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || '';
    const path = `${dir ? dir + '/' : ''}00 Stats.md`;
    let file = this.app.vault.getAbstractFileByPath(path);
    if (!file) file = await this.app.vault.create(path, '```quotidian-stats\n```\n');
    await this.app.workspace.getLeaf(false).openFile(file);
  }

  async createDayNote(m, folder, keepPlaceholders) {
    const name = m.format('YY.MM.DD, dddd, [W]WW [Checklist]');
    const tpl = this.findTemplate(folder);
    let body = '### Today:\n';
    if (tpl) {
      body = (await this.app.vault.read(tpl))
        .replace(/{{\s*date(?::([^}]+))?\s*}}/g, (_, fmt) => m.format(fmt ? fmt.trim() : 'YYYY-MM-DD'))
        .replace(/{{\s*title\s*}}/g, name)
        .split('\n').filter(l => keepPlaceholders || !/^\s*[-*+]\s+\[.\]\s+\(\s*time\s*-\s*time\s*\)/i.test(l)).join('\n');
    }
    return this.app.vault.create(`${folder ? folder + '/' : ''}${name}.md`, body);
  }

  /* Copy the task (and its sub-items) at line i into the next day's note. Returns the source range to remove. */
  async copyTaskToNextDay(path, lines, i) {
    const [a, b] = taskBlockAt(lines, i);
    const block = dedent(lines.slice(a, b));
    const base = noteDate(path, /tomorrow/i.test(headingAbove(lines, i) || '')) || new Date();
    const next = new Date(base); next.setDate(next.getDate() + 1);
    const timed = parseTasks([block[0]], 0, this.settings).length > 0;
    const target = await this.insertIntoDate(block.join('\n'), isoDate(next), path,
      timed ? null : d => insertUntimedIntoDay(d, block));
    return { a, b, original: lines.slice(a, b), target };
  }

  /* Default slot for a to-do being given a time: after the last timed task (never before now on today's note). */
  slotFor(path, lines, i) {
    const h = headingIndexAbove(lines, i);
    const tasks = h >= 0 ? parseTasks(lines.slice(h + 1, sectionEnd(lines, h)), h + 1, this.settings) : [];
    const date = noteDate(path, h >= 0 && /tomorrow/i.test(lines[h]));
    const a = defaultStart(tasks, { today: sameDay(date, new Date()) }, this.settings);
    return [a, a + 60];
  }
  isTimedLine(line) { const m = TASK_RE.exec(line || ''); return !!(m && m[2] !== undefined && parseClock(m[3])); }
  toggleTimeInEditor(editor, file, i) {
    const lines = editor.getValue().split('\n');
    const nl = toggleTimedLines(lines, i, this.settings, this.slotFor(file.path, lines, i));
    const r = nl && diffOp(lines, nl);
    if (r) cmApplyRange(editor.cm, r);
  }
  async toggleTimeInFile(file, i) {
    let changed = false;
    await this.app.vault.process(file, d => {
      const lines = d.split('\n');
      const nl = toggleTimedLines(lines, i, this.settings, this.slotFor(file.path, lines, i));
      if (!nl) return d;
      changed = true;
      return nl.join('\n');
    });
    if (changed) this.refreshReaders(file);
  }

  async sendFromEditor(editor, file, i) {
    try {
      const lines = editor.getValue().split('\n');
      if (!TASK_LINE_RE.test(lines[i] || '')) return;
      const r = await this.copyTaskToNextDay(file.path, lines, i);
      // remove from this note (re-find it in case the text shifted)
      const now = editor.getValue().split('\n');
      let a = now.slice(r.a, r.b).join('\n') === r.original.join('\n') ? r.a
        : now.findIndex((_, k) => now.slice(k, k + r.original.length).join('\n') === r.original.join('\n'));
      if (a >= 0) {
        const b = a + r.original.length;
        if (b < now.length) editor.replaceRange('', { line: a, ch: 0 }, { line: b, ch: 0 });
        else if (a > 0) editor.replaceRange('', { line: a - 1, ch: now[a - 1].length }, { line: b - 1, ch: now[b - 1].length });
        else editor.replaceRange('', { line: 0, ch: 0 }, { line: b - 1, ch: now[b - 1].length });
      }
      new obsidian.Notice(`Sent to ${r.target.basename}`);
    } catch (err) { console.error('[Quotidian Timeline]', err); new obsidian.Notice('Quotidian Timeline: ' + err.message); }
  }

  async sendFromFile(file, i) {
    try {
      const lines = (await this.app.vault.read(file)).split('\n');
      if (!TASK_LINE_RE.test(lines[i] || '')) { new obsidian.Notice('Could not find that task in the file.'); return; }
      const r = await this.copyTaskToNextDay(file.path, lines, i);
      await this.app.vault.process(file, d => {
        const now = d.split('\n'), want = r.original.join('\n');
        const a = now.slice(r.a, r.b).join('\n') === want ? r.a
          : now.findIndex((_, k) => now.slice(k, k + r.original.length).join('\n') === want);
        if (a >= 0) now.splice(a, r.original.length);
        return now.join('\n');
      });
      this.refreshReaders(file);
      new obsidian.Notice(`Sent to ${r.target.basename}`);
    } catch (err) { console.error('[Quotidian Timeline]', err); new obsidian.Notice('Quotidian Timeline: ' + err.message); }
  }

  addReader(entry) {
    if (!this._readers.has(entry.path)) this._readers.set(entry.path, new Set());
    this._readers.get(entry.path).add(entry);
  }
  removeReader(entry) {
    const set = this._readers.get(entry.path);
    if (set) { set.delete(entry); if (!set.size) this._readers.delete(entry.path); }
  }
  /* Re-draw reading-view boxes for a file straight from its current text (Obsidian caches the heading section). */
  async refreshReaders(file) {
    const set = this._readers.get(file.path);
    if (!set || !set.size) return;
    let text;
    try { text = await this.app.vault.read(file); } catch (e) { return; }
    const blocks = findBlocks(text.split('\n'), this.settings);
    for (const entry of [...set]) {
      if (!entry.holder.isConnected) { this.removeReader(entry); continue; }
      try { entry.render(blocks.find(b => b.start === entry.start) || blocks[0] || null); }
      catch (err) { console.error('[Quotidian Timeline]', err); }
    }
  }
  refreshAllReaders() {
    clearTimeout(this._rrTimer);
    this._rrTimer = setTimeout(() => {
      for (const p of [...this._readers.keys()]) {
        const f = this.app.vault.getAbstractFileByPath(p);
        if (f) this.refreshReaders(f); else this._readers.delete(p);
      }
    }, 80);
  }

  refreshAll() {
    this.app.workspace.getLeavesOfType('markdown').forEach(leaf => {
      const v = leaf.view;
      const cm = v && v.editor && v.editor.cm;
      if (cm) cm.dispatch({ effects: this._refresh.of(null) });
      if (v && v.previewMode && v.getMode && v.getMode() === 'preview') v.previewMode.rerender(true);
    });
    this.refreshAllReaders();
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.refreshAll();
  }
}

const SettingTabBase = obsidian ? obsidian.PluginSettingTab : class {};
class QTLSettingTab extends SettingTabBase {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this; const p = this.plugin; const S = obsidian.Setting;
    containerEl.empty();
    const save = () => p.saveSettings();
    const num = (name, desc, key, min, max) => new S(containerEl).setName(name).setDesc(desc).addText(t => t
      .setValue(String(p.settings[key]))
      .onChange(async v => { const n = Number(v); if (v !== '' && !isNaN(n) && n >= min && n <= max) { p.settings[key] = n; await save(); } }));

    new S(containerEl).setName('Layout').setHeading();
    new S(containerEl).setName('Folder (optional)').setDesc('Leave empty: any note named like "26.10.08, Thursday…" gets a timeline, wherever it is. Or type folder names, comma-separated, e.g. "Quotidian".')
      .addText(t => t.setValue(p.settings.folder).onChange(async v => { p.settings.folder = v.trim(); await save(); }));
    new S(containerEl).setName('Timeline starts').setDesc('Where the visible window begins.')
      .addDropdown(d => d
        .addOption('lead', 'A lead-in before the first task')
        .addOption('first', 'At the first task')
        .addOption('fixed', 'At a fixed hour (start of workday)')
        .setValue(p.settings.startMode)
        .onChange(async v => { p.settings.startMode = v; await save(); }));
    num('Lead-in (minutes)', 'Used with "lead-in" mode.', 'leadMinutes', 0, 240);
    num('Workday start hour', 'Used with "fixed hour" mode (0–23).', 'fixedStartHour', 0, 23);
    num('Space after last task (minutes)', 'Room to drag new tasks below the last one.', 'trailMinutes', 0, 360);
    num('Pixels per hour', 'Vertical scale.', 'pxPerHour', 20, 200);
    num('Max height on desktop (px)', 'Taller timelines scroll inside this.', 'maxHeight', 120, 2000);
    num('Max height on phone/iPad (px)', '', 'mobileMaxHeight', 80, 2000);
    new S(containerEl).setName('Keep timed tasks in time order')
      .setDesc('When the timeline adds, moves or edits a task, re-sort the timed lines so a morning task never ends up below an afternoon one (which made 10:45 read as 22:45).')
      .addToggle(t => t.setValue(p.settings.autoSort).onChange(async v => { p.settings.autoSort = v; await save(); }));
    num('Full-day view: start hour', 'Used by the ⇕ button in the timeline header.', 'fullDayStart', 0, 23);
    num('Full-day view: end hour', '', 'fullDayEnd', 1, 24);
    new S(containerEl).setName('Phone header: next task by free time')
      .setDesc('On a phone, show "Task in 20m" right after the free-time figure so it is not cut down to one letter.')
      .addToggle(t => t.setValue(p.settings.mobileNextInline).onChange(async v => { p.settings.mobileNextInline = v; await save(); }));
    new S(containerEl).setName('Lock the stats note')
      .setDesc('The note with the stats block (any name) always opens in reading view, and flips back if switched to editing. Turn off to edit it.')
      .addToggle(t => t.setValue(p.settings.lockStatsNote).onChange(async v => { p.settings.lockStatsNote = v; await save(); }));
    new S(containerEl).setName('Hide time blocks in notes')
      .setDesc('No-checkbox items like "- (12:00-13:00) Lunch" only show on the timeline, not in the list. (Other devices without the plugin still show the text.)')
      .addToggle(t => t.setValue(p.settings.hideEventLines).onChange(async v => { p.settings.hideEventLines = v; await save(); }));
    new S(containerEl).setName('Swap day arrows').setDesc('Off: ◀ = earlier day, ▶ = later day. On: the reverse.')
      .addToggle(t => t.setValue(p.settings.swapArrows).onChange(async v => { p.settings.swapArrows = v; await save(); }));

    new S(containerEl).setName('Editing').setHeading();
    num('Drag snap (minutes)', '', 'snapMinutes', 5, 60);
    new S(containerEl).setName('Write times as')
      .setDesc('Format used when dragging or the popup rewrites a line. "Match note" keeps 12h notes 12h.')
      .addDropdown(d => d.addOption('auto', 'Match note').addOption('24h', '24-hour (14:00)').addOption('12h', '12-hour (2:00)')
        .setValue(p.settings.writeFormat).onChange(async v => { p.settings.writeFormat = v; await save(); }));
    num('Morning cutoff hour', 'Bare times before this hour count as pm, so "2:30" = 14:30.', 'dayStartHour', 0, 12);

    new S(containerEl).setName('Colours').setHeading();
    containerEl.createEl('p', { cls: 'setting-item-description', text:
      'Priority: a colour emoji on the line (🔴🟠🟡🟢🔵🟣🟤⚫, set from the popup or typed) → the first tag with a colour below → the default colour.' });
    new S(containerEl).setName('Default colour').setDesc('For tasks with no tag colour. Reset to follow your theme accent.')
      .addColorPicker(cp => cp.setValue(p.settings.defaultColor || '#7f6df2').onChange(async v => { p.settings.defaultColor = v; await save(); }))
      .addExtraButton(b => b.setIcon('rotate-ccw').setTooltip('Use theme accent').onClick(async () => { p.settings.defaultColor = ''; await save(); this.display(); }));
    for (const tag of Object.keys(p.settings.tagColors)) {
      new S(containerEl).setName('#' + tag)
        .addColorPicker(cp => cp.setValue(p.settings.tagColors[tag]).onChange(async v => { p.settings.tagColors[tag] = v; await save(); }))
        .addExtraButton(b => b.setIcon('trash').setTooltip('Remove').onClick(async () => { delete p.settings.tagColors[tag]; await save(); this.display(); }));
    }
    let newTag = '';
    new S(containerEl).setName('Add a tag colour')
      .addText(t => t.setPlaceholder('e.g. ESAT').onChange(v => { newTag = v.replace(/^#/, '').trim(); }))
      .addButton(b => b.setButtonText('Add').onClick(async () => {
        if (!newTag || p.settings.tagColors[newTag]) return;
        p.settings.tagColors[newTag] = COLOR_EMOJI[Object.keys(p.settings.tagColors).length % COLOR_EMOJI.length][1];
        await save(); this.display();
      }));

    new S(containerEl).setName('Clean-up').setHeading();
    new S(containerEl).setName('Trash empty day notes')
      .setDesc('Day notes still exactly like your template (nothing typed, nothing ticked) get moved to trash once they are older than the days below. Runs on this device when Obsidian opens and every 6 hours. Recoverable from trash.')
      .addToggle(t => t.setValue(p.settings.cleanupEnabled).onChange(async v => { p.settings.cleanupEnabled = v; await save(); }));
    num('Older than (days)', 'Counted from the date in the note name.', 'cleanupDays', 1, 365);
    new S(containerEl).setName('Check now')
      .setDesc('Preview lists what would go, without deleting.')
      .addButton(b => b.setButtonText('Preview').onClick(async () => {
        const files = await p.findEmptyDayNotes();
        new obsidian.Notice(files.length ? 'Would trash:\n' + files.map(f => '• ' + f.basename).join('\n') : 'Nothing to clean up.', 8000);
      }))
      .addButton(b => b.setButtonText('Clean up now').setWarning().onClick(() => p.runCleanup(true)));

    const foot = containerEl.createDiv({ cls: 'qtl-version' });
    foot.setText(`Quotidian Timeline v${VERSION}`);
  }
}

module.exports = QuotidianTimelinePlugin;
module.exports.__test = { toggleTimedLines, insertUntimedInSection, insertTimedInSection, diffOp, sortSection, renderStats, priorityOf, taskBlockAt, insertUntimedIntoDay, dedent, headingAbove, emptyChecker, defaultStart, findBlocks, planFirstTask, renderEmpty, relDay, templateMatcher, isTarget, VERSION, parseTasks, findTimelines, renderTimeline, buildLine, planInsert, applyOp, insertIntoDay, locate, styleFor, DEFAULT_SETTINGS };
