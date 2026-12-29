// Changes one permission list inside a settings file and nothing else in it. Rewriting
// the whole file would lose its formatting, round large numbers and drop repeated
// keys, so this finds the list in the text and replaces only that part.

/** Walk JSON text. Throws { at } where it stops being JSON. Calls `see(path, start, end, items)` for arrays. */
function walk(raw, see) {
  let i = 0;
  const bad = () => { throw Object.assign(new Error('not JSON'), { at: Math.min(i, raw.length) }); };
  const ws = () => { while (/[ \t\r\n]/.test(raw[i] ?? '')) i++; };
  const str = () => {
    const from = i; if (raw[i] !== '"') bad(); i++;
    while (raw[i] !== '"') { if (raw[i] === undefined || raw[i] < ' ') bad(); if (raw[i] === '\\') { if (!/^\\(["\\/bfnrt]|u[0-9a-fA-F]{4})/.test(raw.slice(i, i + 6))) bad(); i++; } i++; }
    return JSON.parse(raw.slice(from, ++i));
  };
  const value = (path, depth) => {
    if (depth > 500) bad();
    ws(); const start = i, c = raw[i];
    if (c === '"') { str(); return; }
    if (c === '{') {
      i++; ws(); const keys = new Set();
      if (raw[i] === '}') { i++; return; }
      for (;;) {
        ws(); const k = str(); ws(); if (raw[i] !== ':') bad(); i++;
        const at = [...path, k]; if (keys.has(k)) see(at, null); keys.add(k);
        value(at, depth + 1); ws();
        if (raw[i] === ',') { i++; continue; } if (raw[i] === '}') { i++; return; } bad();
      }
    }
    if (c === '[') {
      const items = []; i++; ws();
      if (raw[i] === ']') { i++; see(path, start, i, items); return; }
      for (;;) {
        ws(); const from = i; value([...path, items.length], depth + 1); items.push([from, i]); ws();
        if (raw[i] === ',') { i++; continue; } if (raw[i] === ']') { i++; see(path, start, i, items); return; } bad();
      }
    }
    const m = /^(true|false|null|-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?)/.exec(raw.slice(i, i + 400)); if (!m) bad(); i += m[0].length;
  };
  value([], 0); ws(); if (i < raw.length) bad();
}

/** Where a text stops being JSON, as "line 3, column 7". Never quotes the text, which can hold secrets. */
export function whereBroken(raw) {
  try { walk(raw, () => {}); return ''; } catch (e) {
    if (e.at === undefined) return '';
    const before = raw.slice(0, e.at).split('\n'); return `line ${before.length}, column ${before.at(-1).length + 1}`;
  }
}

/** The text with some rules taken out of one of the permission lists and others put in. */
export function editList(raw, name, drop, add = []) {
  let list = null, twice = false;
  walk(raw, (path, start, end, items) => {
    if (start === null) { if (path[0] === 'permissions' && (path.length === 1 || (path.length === 2 && path[1] === name))) twice = true; }
    else if (path.length === 2 && path[0] === 'permissions' && path[1] === name) list = { start, end, items };
  });
  if (twice) throw new Error(`has "permissions" or "${name}" in it twice`);
  if (!list) throw new Error(`has no ${name} list`);
  const { start, end, items } = list, text = ([a, b]) => raw.slice(a, b);
  const keep = items.map((x, i) => ({ x, i })).filter(({ x }) => { const v = JSON.parse(text(x)); return typeof v !== 'string' || !drop(v); });
  if (!items.length) return raw.slice(0, start) + '[' + add.map(r => JSON.stringify(r)).join(', ') + ']' + raw.slice(end);
  const lead = raw.slice(start + 1, items[0][0]), tail = raw.slice(items.at(-1)[1], end - 1);
  // Each rule keeps the line break and indent it already had in front of it.
  const gap = i => raw.slice(items[i - 1][1], items[i][0]), usual = items.length > 1 ? gap(items.length - 1) : ',' + (lead || ' ');
  let inner = ''; for (const { x, i } of keep) inner += (inner ? (i ? gap(i) : usual) : lead) + text(x);
  for (const r of add) inner += (inner ? usual : lead) + JSON.stringify(r);
  return raw.slice(0, start) + '[' + (inner ? inner + tail : '') + ']' + raw.slice(end);
}
