// Replaces rules that open a route with narrower ones learned from past
// commands, then replays those commands to count what it would have cost.
// Nothing here runs a command or changes a file.
import { FLAGS, PROJECT_CODE } from './knowledge.js';
import { loadPolicy, parseRule, decideBash, decideEdit, splitShell, unwrap } from './policy.js';
import { analyze, compare, fix, RANK } from './analyze.js';

// A learned rule must be right without anyone reading it closely, and it lands in
// a file that is often committed. So only plain, everyday forms are learned:
// checks and builds of the project, with options that take no value. Anything
// else, however often it was used, is left to a person.
const OPTION = /^(-[qvxsw]|-vv|-race|--(verbose|quiet|silent|fix|check|noEmit|watch|coverage|run|bail|ci|release|locked|all|workspace|all-targets|all-features|no-cache|passWithNoTests|strict))$/;
const NAME = /^[A-Za-z_][A-Za-z_.-]{0,30}\d{0,3}$/;
const TASK = /^(test|tests|unit|e2e|integration|lint|format|fmt|check|types|typecheck|type-check|tsc|build|compile|bundle|coverage|verify)([:_-][a-z]{1,15}){0,3}$/;
const FINAL = /\b(rm|rmdir|dd|shred|truncate|kill|pkill|killall|taskkill|shutdown|reboot|halt|chmod|chown|mkfs|push|publish|deploy|release|prod|production|reset|restore|clean|purge|prune|drop|destroy|delete|remove|uninstall|terminate|archive|rebase|down|migrate|seed|sudo)\b|--force|--hard|\s-f\b|\sbranch\s.*-[dDfM]\b|\s(checkout|switch)\s/i;
const place = w => w === '.' || w === './...' || (/^(\.\/)?[\w.-]+(\/[\w.-]+)*(::\w+)*\/?$/.test(w) && !w.split('/').includes('..') && w.split(/[/:]+/).every(x => x === '' || x === '.' || NAME.test(x)));
const RUNNERS = [
  [/^(npm|pnpm|yarn|bun) (test|t|ci|install)$/, 'none'],
  [/^(npm|pnpm|yarn|bun) run \S+$/, 'task'],
  [/^(pytest|python3? -m (pytest|unittest)|ruff check|ruff format|mypy|eslint|prettier|jest|vitest|vitest run)$/, 'places'],
  [/^cargo (test|build|check|clippy|fmt)$/, 'options'],
  [/^go (test|build|vet)$/, 'places'],
  [/^(tsc|dotnet (test|build)|mvn (test|compile|verify)|(\.\/)?gradlew? (test|build|check))$/, 'options'],
  [/^make \S+$/, 'task'],
  [/^git add$/, 'places'],
];
// These run nothing from the project and are fine to learn. Every other runner
// has to be known to the analyzer as one that runs project code.
export const PLAIN = ['ruff check', 'ruff format', 'cargo fmt', 'go build', 'go vet', 'tsc', 'git add', 'curl'];
const under = (part, head) => part === head || part.startsWith(head + ' ');
const vouched = part => PLAIN.some(h => under(part, h)) || PROJECT_CODE.some(e => under(part, e.head.join(' ')));
// One star rule is worth having: staging files starts no program and sends nothing.
const WILD = [['git add', 'Bash(git add *)']];
const LOOK = /^curl( -(s|S|sS|i|I|f|v|sf|sSf))* https?:\/\/(localhost|127\.0\.0\.1)(:\d{2,5})?(\/[A-Za-z_.-]{1,30}){0,6}\/?$/;
// In a script name, `_` separates words just as `-` does.
const final = part => FINAL.test(part) || FINAL.test(part.replace(/_/g, ' '));
const uniq = xs => [...new Set(xs)];

/** The rule text for a plain command, or null. */
function plainForm(part) {
  if (part.length > 160 || final(part) || !vouched(part)) return null;
  if (LOOK.test(part)) return `Bash(${part})`;
  const words = part.split(' ');
  for (const [head, rest] of RUNNERS) for (let n = 1; n <= Math.min(4, words.length); n++) {
    if (!head.test(words.slice(0, n).join(' '))) continue;
    const more = words.slice(n);
    if (rest === 'task' && !(TASK.test(words[n - 1]) && !more.length)) continue;
    if (rest === 'none' && more.length) continue;
    if (more.every(w => OPTION.test(w) || (rest === 'places' && place(w)))) return `Bash(${part})`;
  }
  return null;
}

/** Only the program and a known subcommand: the rest could be private. */
function nameOf(part) {
  const w = unwrap(part, { anyEnv: true }).split(/\s+/), first = w[0].split('/').at(-1);
  if (!/^[a-zA-Z][\w.-]{0,20}$/.test(first)) return null;
  return FLAGS.some(f => f.head[0] === first && f.head[1] === w[1]) ? `${first} ${w[1]}` : first;
}

export const REASONS = {
  nested: 'Nested commands, variables or groups. No narrow rule can cover these.',
  redirect: 'Writes to a file through the shell.',
  path: 'Spelled out the full path of the project.',
  final: 'Could be hard to undo, so a person should decide.',
  risky: 'A rule for it would open a route together with the rules that stay.',
  other: 'Not one of the plain commands Sumshell writes rules for.',
  rare: 'Used too rarely to deserve a rule.',
};

const listOf = s => Array.isArray(s.data?.permissions?.allow) ? s.data.permissions.allow : [];
const withRules = (sources, gone, add) => sources.map(s => {
  const mine = add.filter(a => a.source === s.name).map(a => a.text);
  if (s.scope === 'managed' || (!gone.size && !mine.length)) return s;
  return { ...s, data: { ...s.data, permissions: { ...s.data?.permissions, allow: [...listOf(s).filter(r => typeof r !== 'string' || !gone.has(r.trim())), ...mine] } } };
});

/**
 * Would this line run without asking? Paths are judged as seen from the project,
 * but a rule has to match what was typed.
 */
function runs(policy, { command, typed }) {
  const d = decideBash(policy, command);
  if (!typed || !d.ok || !d.by.length) return d;
  const a = splitShell(typed), b = splitShell(command);
  if (!a.ok || !b.ok || a.parts.length !== b.parts.length) return d;
  for (let i = 0; i < a.parts.length; i++) {
    if (a.parts[i] === b.parts[i]) continue;
    const by = decideBash(policy, b.parts[i]).by || [];
    if (by.length && !by.some(r => r.tool !== 'Bash' || r.spec === undefined || r.match(unwrap(a.parts[i])))) return { ok: false, by: [], why: 'No rule covers it.' };
  }
  return d;
}

function learn(sources, items, overrides, { strict, minUses, maxRules }) {
  // The replay asks what Claude Code would have done, so it does not assume that edits get accepted:
  // a line that writes a file through the shell counts as one that asks.
  const replay = { ...overrides, assumeEdits: false };
  const before = loadPolicy(sources, replay), counts = new Map(), usage = {};
  for (const { command, typed } of items) { const k = typed || command, e = counts.get(k) || { command, typed, n: 0 }; e.n++; counts.set(k, e); }
  const ran = [...counts.values()].map(x => ({ ...x, was: runs(before, x) })).filter(x => x.was.ok);
  for (const x of ran) for (const r of x.was.by) usage[r.text] = (usage[r.text] || 0) + x.n;
  const f = fix(sources, overrides, { usage, breakCombos: strict }), gone = new Set(f.removed.map(r => r.text));
  const removals = sources.filter(s => s.scope !== 'managed').flatMap(s => uniq(listOf(s).filter(r => typeof r === 'string').map(r => r.trim())).filter(t => gone.has(t)).map(text => ({ text, source: s.name })));
  const cut = withRules(sources, gone, []), base = loadPolicy(cut, replay), added = [];
  const lost = ran.filter(x => !runs(base, x).ok);

  // What is missing, piece by piece: a line can join several commands. Each piece
  // belongs to the file whose rule let it through, the most personal one first.
  const personal = [...sources].sort((a, b) => (b.scope === 'local') - (a.scope === 'local')).flatMap(s => removals.filter(r => r.source === s.name)).map(r => ({ ...parseRule(r.text), source: r.source })).filter(r => r.tool === 'Bash');
  const need = new Map();
  for (const x of lost) {
    const s = splitShell(x.command);
    if (!s.ok) { x.stuck = 'nested'; continue; }
    if (s.redirects.some(p => !decideEdit(base, p).ok)) { x.stuck = 'redirect'; continue; }
    const typed = x.typed ? splitShell(x.typed).parts || [] : s.parts, same = typed.length === s.parts.length;
    x.parts = uniq(s.parts.map((p, i) => [unwrap(p), same ? unwrap(typed[i]) : unwrap(p)]).filter(([p]) => !decideBash(base, p).ok).map(([, t]) => t));
    for (const p of x.parts) {
      const from = personal.find(r => r.spec === undefined || r.match(p)); if (!from) continue;
      const e = need.get(p) || { n: 0, source: from.source }; e.n += x.n; need.set(p, e);
    }
  }
  const options = new Map(), offer = (text, source, p, n) => { const o = options.get(text) || { text, source, parts: 0, uses: 0 }; o.parts++; o.uses += n; options.set(text, o); };
  for (const [p, { n, source }] of need) { const text = plainForm(p); if (text) offer(text, source, p, n); }
  for (const [head, star] of WILD) {
    const mine = [...options.values()].filter(o => o.text.startsWith(`Bash(${head} `));
    if (mine.length > 1) { for (const o of mine) options.delete(o.text); options.set(star, { text: star, source: mine[0].source, parts: mine.length, uses: mine.reduce((n, o) => n + o.uses, 0) }); }
  }
  const limit = Math.max(RANK[f.after.verdict], strict ? 0 : RANK.edits), refused = new Set();
  // Fine by itself, and together with everything that stays.
  const safe = list => {
    const alone = analyze(loadPolicy([{ name: 'x', scope: 'local', data: { permissions: { allow: [list.at(-1).text] } } }], { ...overrides, mode: 'default', assumeEdits: true }));
    if (alone.routes.some(r => r.tier === 'now' || strict)) return false;
    const d = compare(cut, withRules(sources, gone, list), overrides);
    return !d.gains.length && !d.more.length && !d.hidden.length && RANK[d.after.verdict] <= limit && !d.after.capped;
  };
  for (const o of [...options.values()].filter(o => o.uses >= minUses).sort((a, b) => b.uses - a.uses)) {
    if (added.length >= maxRules) break;
    if (safe([...added, o])) added.push({ text: o.text, source: o.source, uses: o.uses }); else refused.add(o.text);
  }
  const after = withRules(sources, gone, added), policy = loadPolicy(after, replay);
  const asks = lost.filter(x => !runs(policy, x).ok), why = {}, yours = {};
  for (const x of asks) {
    const p = x.parts?.find(p => !decideBash(policy, p).ok), form = p && plainForm(p);
    x.why = x.stuck || (!p ? 'other' : x.typed && /(^|\s)(\/|[A-Z]:\\)/.test(p) ? 'path' : final(p) ? 'final' : !form ? 'other' : refused.has(form) ? 'risky' : 'rare');
    why[x.why] = (why[x.why] || 0) + x.n;
    if (['final', 'other'].includes(x.why)) { const k = p && nameOf(p); if (k) yours[k] = (yours[k] || 0) + x.n; }
  }
  const sum = xs => xs.reduce((n, x) => n + x.n, 0);
  return { fix: f, removals, added, after, policy, verdictPolicy: loadPolicy(after, overrides), commands: items.length, ran: sum(ran), lost: sum(lost), asks: sum(asks), why,
    // Program names only. What followed them stays in the history.
    yours: Object.entries(yours).map(([name, uses]) => ({ name, uses })).filter(r => r.uses >= minUses).sort((a, b) => b.uses - a.uses).slice(0, 8) };
}

/**
 * history: [{ command, typed?, at }], where `at` is a time in milliseconds.
 * With enough history, the older part is used to learn and the newer part to
 * test, which says more about next week than a replay of the same commands.
 */
export function tighten(sources, history, overrides = {}, { strict = false, minUses = 3, maxRules = 40 } = {}) {
  const options = { strict, minUses, maxRules }, all = learn(sources, history, overrides, options);
  const result = { ...all, before: all.fix.before, final: analyze(all.verdictPolicy), test: null };
  const timed = history.filter(x => x.at).sort((a, b) => a.at - b.at), at = Math.floor(timed.length * 0.7);
  if (all.fix.removed.length && timed.length >= 100) {
    const old = learn(sources, timed.slice(0, at), overrides, options), was = loadPolicy(sources, { ...overrides, assumeEdits: false }), bare = loadPolicy(withRules(sources, new Set(old.fix.removed.map(r => r.text)), []), { ...overrides, assumeEdits: false });
    const memo = new Map(), look = x => {
      const k = x.typed || x.command;
      if (!memo.has(k)) { const lost = runs(was, x).ok && !runs(bare, x).ok; memo.set(k, [lost, lost && !runs(old.policy, x).ok]); }
      return memo.get(k);
    };
    const later = timed.slice(at), n = i => later.filter(x => look(x)[i]).length;
    result.test = { commands: later.length, removed: n(0), tightened: n(1), days: uniq(later.map(x => new Date(x.at).toISOString().slice(0, 10))).length };
  }
  return result;
}
