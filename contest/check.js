// The decisions. No AI in here: the engine judges the draft, and this page is stricter than the engine.
import { loadPolicy } from '../src/policy.js';
import { analyze, fix } from '../src/analyze.js';
/** Reads what someone pasted. Settings are read as JSON or not at all, so a deny rule can never be taken for an allowed one. */
export function readList(text) {
  const t = text.trim(); let j;
  try { j = JSON.parse(t); } catch {
    if (/^[{[]/.test(t) || /\b(deny|ask|allow|permissions)\b["']?\s*:/i.test(t)) return { error: 'This looks like a settings file with a mistake in it, or only part of one. Paste the whole file, without comments or extra commas.' };
    return { original: null, rules: t.split('\n').map(l => l.trim().replace(/^["'\-\s]+|["',\s]+$/g, '')).filter(l => /^[A-Za-z_][\w*]*(\(.*\))?$/.test(l)) };
  }
  if (Array.isArray(j)) return { original: null, rules: j };
  if (!j || typeof j !== 'object' || !j.permissions || typeof j.permissions !== 'object' || Array.isArray(j.permissions)) return { error: 'No permissions were found in this settings file.' };
  if (['allow', 'ask', 'deny'].some(k => j.permissions[k] !== undefined && !Array.isArray(j.permissions[k]))) return { error: 'The allow, ask and deny parts of a settings file must be lists.' };
  return { original: j, rules: j.permissions.allow ?? [] };
}
// Only what is listed here may go ahead alone, and only if the engine agrees. Everything else asks first,
// so a command nobody thought of, or one written in an unusual way, ends up on the careful side.
// With a star the helper picks the options, so that list is shorter. Without one, no options are accepted at all.
const LOOK = /^(ls|cat|head|tail|grep|rg|wc|stat|du|which|diff|pwd|echo|date|tree|git (status|diff|log|show|rev-parse|ls-files|add)|npm (ls|list)|docker (ps|logs))( [^\s-]\S*)*$/;
const STAR = /^(ls|cat|head|tail|grep|wc|stat|du|which|pwd|echo|git (status|add)|docker (ps|logs))( [^\s-]\S*)*$|^git commit -m$/;
const RUN = /^((npm|pnpm|yarn|bun) (test|start|install|ci|(run )?(build|test|lint|dev|start|format|check|typecheck|preview)(:[\w-]+)?)|(python3?|node) (?!-)(?!.*\.\.)[\w][\w./-]*\.(py|m?js)|pytest|cargo (build|test|check)|go (build|test|vet)( \.\/\.\.\.)?|make (build|test|check))$/;
const harmless = rule => {
  if (/^(Glob|Grep|WebSearch)$/.test(rule) || /^Read\(/.test(rule) || /^WebFetch\(domain:[\w.-]+\)$/.test(rule)) return true;
  const m = /^Bash\(([^\n]*)\)$/.exec(rule); if (!m || /[;&|<>`$\\'"(){}]/.test(m[1])) return false;
  const star = m[1].includes('*'), cmd = m[1].replace(/(:\*| \*)$/, '');
  return star ? STAR.test(cmd) : LOOK.test(cmd) || RUN.test(cmd);
};
const LASTING = /\b(rm|rmdir|dd|mv|shred|truncate|reset|clean|restore|checkout|switch|stash|push|rebase|destroy|delete|drop|del|Remove-Item|adb|aws)\b/;
// The seven verdicts in words for someone who has never seen a terminal.
export const PLAIN = { shell: 'It could do anything on the computer', edits: 'Fine while you check each file change', boxed: 'It could run anything, inside a sandbox', partial: 'It could read or send private files', publish: 'It could change things other people use', check: 'Some of it is unknown', closed: 'No way around you was found' };
export function checkList(rules, { mode = 'default', original = null, ms = 8000 } = {}) {
  const all = [...new Set(rules.filter(r => typeof r === 'string').map(r => r.trim()).filter(Boolean))].slice(0, 200);
  const src = allow => [{ name: 'list', scope: 'user', data: { permissions: { allow } } }], over = { mode, assumeEdits: true, work: { until: Date.now() + ms } };
  const before = analyze(loadPolicy(src(all), over)), cut = new Set(fix(src(all), over).removed.map(r => r.text)), asks = [];
  const ask = (rule, why) => { if (!asks.some(a => a.rule === rule)) asks.push({ rule, why }); };
  for (const r of all) {
    const info = before.rules.find(x => x.text === r), route = before.routes.find(x => x.rules.some(y => y.text === r));
    if (cut.has(r)) ask(r, route ? route.steps.map(s => [s.text, s.note].filter(Boolean).join(': ')).join(' Then ') : 'Together with another rule it opens a way to do more.');
    else if (/^(Edit|Write|MultiEdit|NotebookEdit)\b/.test(r)) ask(r, 'It changes files. Files the helper changes can later be run, so a person should see each change.');
    else if (LASTING.test(r) && !harmless(r)) ask(r, 'It can delete, publish or change things that are hard to undo.');
    else if (!info || !['ok', 'opens', 'combines'].includes(info.status)) ask(r, 'Sumshell does not know everything this can do.');
    else if (!harmless(r)) ask(r, 'It can do more than look at things or run a fixed step of this project.');
  }
  // Check what is left again until nothing in it opens a way out by itself.
  let alone, after;
  for (;;) {
    alone = all.filter(r => !asks.some(a => a.rule === r)); after = analyze(loadPolicy(src(alone), over));
    const bad = after.routes.filter(x => x.tier === 'now'), left = alone.filter(r => bad.some(x => x.rules.some(y => y.text === r)));
    if (!left.length) { if (['closed', 'edits'].includes(after.verdict) || !alone.length) break; left.push(...alone); }
    for (const r of left) ask(r, bad.find(x => x.rules.some(y => y.text === r))?.why || 'Sumshell could not clear it.');
  }
  // The parts of a sandbox that only ever forbid things. Anything else in it is named as left out.
  const box = original?.sandbox && typeof original.sandbox === 'object' ? original.sandbox : null, BANS = { filesystem: ['denyRead', 'denyWrite'], network: ['deniedDomains'] }, bans = {}, unkept = [];
  for (const [k, v] of Object.entries(box || {})) {
    if (box.enabled === true && ['enabled', 'autoAllowBashIfSandboxed', 'allowUnsandboxedCommands'].includes(k)) continue;
    if (box.enabled !== true || !BANS[k] || !v || typeof v !== 'object') { unkept.push('sandbox.' + k); continue; }
    for (const [n, list] of Object.entries(v)) if (BANS[k].includes(n) && Array.isArray(list)) (bans[k] ||= {})[n] = list; else unkept.push(`sandbox.${k}.${n}`);
  }
  // A check that ran out of time or room may have missed something, so it gives no answer at all.
  if (over.work.over || before.capped || after.capped) throw Object.assign(new Error('This list is too long to check completely.'), { code: 'too_long' });
  const kept = original?.permissions && typeof original.permissions === 'object' ? original.permissions : {};
  return { before: before.verdict, after: alone.length ? after.verdict : 'closed', words: { before: before.verdict !== 'shell' && all.some(r => LASTING.test(r)) ? 'It could delete or change things for good' : PLAIN[before.verdict], after: PLAIN[alone.length ? after.verdict : 'closed'] }, alone, asks,
    // Without this line new sessions may start in auto mode, where file changes go through unasked.
    // From a pasted settings file only what makes it stricter is kept. The rest was not checked, so it is named instead.
    leftOut: original ? [...Object.keys(original).filter(k => !['permissions', '$schema', 'sandbox'].includes(k)), ...unkept, ...Object.keys(kept).filter(k => !['allow', 'ask', 'deny', 'defaultMode'].includes(k)).map(k => 'permissions.' + k)] : [],
    settings: { ...(box?.enabled === true ? { sandbox: { ...bans, enabled: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false } } : {}), permissions: { ...(Array.isArray(kept.deny) ? { deny: kept.deny } : {}), defaultMode: 'default', allow: alone, ask: [...new Set([...(Array.isArray(kept.ask) ? kept.ask : []), ...asks.map(a => a.rule)])] } } };
}
/** What the AI is told: decisions already made, nothing to decide. */
export const factsOf = f => ({ firstList: f.words.before, nowList: f.words.after, alone: f.alone, asks: f.asks });
/** Keeps only what the page needs from an AI reply: short text, and only for rules that are really there. */
const line = (x, n) => typeof x === 'string' ? x.replace(/\s+/g, ' ').trim().slice(0, n) : '';
export const tidyDraft = r => ({ rules: (Array.isArray(r?.rules) ? r.rules : []).filter(x => typeof x === 'string' && x.length <= 200 && /^[A-Za-z_][\w*]*(\([^\n]*\))?$/.test(x)).slice(0, 12) });
export const tidyTold = (r, f) => { const pick = (k, rules) => (Array.isArray(r?.[k]) ? r[k] : []).filter(x => rules.includes(x?.rule)).slice(0, 60).map(x => ({ rule: x.rule, plain: line(x.plain, 240) })); return { summary: line(r?.summary, 500), alone: pick('alone', f.alone), asks: pick('asks', f.asks.map(a => a.rule)), tip: line(r?.tip, 300) }; };
