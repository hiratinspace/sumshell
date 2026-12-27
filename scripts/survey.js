// How do real permission lists add up? Reads public, committed Claude Code
// settings through the GitHub API (needs a signed-in `gh`) and reports totals.
//
// Repository names are used only to fetch each file once and are never written
// to the result. File contents go to a scratch folder you name and should be
// deleted afterwards. Contents are parsed as JSON and never run.
//
//   node scripts/survey.js collect <scratch-folder>
//   node scripts/survey.js count <scratch-folder>      writes test/survey.json
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { analyze, fix, VERDICTS } from '../src/analyze.js';
import { loadPolicy } from '../src/policy.js';
import { FLAGS } from '../src/knowledge.js';

const [, , cmd, dir] = process.argv;
if (!['collect', 'count'].includes(cmd) || !dir) { console.error('Usage: node scripts/survey.js collect|count <scratch-folder>'); process.exit(2); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const gh = args => new Promise(r => execFile('gh', ['api', ...args], { maxBuffer: 1 << 28 }, (e, out) => { let j = null; try { j = JSON.parse(out); } catch { /* error page */ } r({ ok: !e, j }); }));

// Search returns at most 1000 hits per query, so slice by file size.
const SIZES = ['60..200', '201..320', '321..450', '451..600', '601..800', '801..1050', '1051..1400', '1401..1900', '1901..2600', '2601..3600', '3601..5500', '5501..9000', '9001..40000'];
const KINDS = [['shared', 'filename:settings.json path:.claude'], ['personal', 'filename:settings.local.json path:.claude']];

// The plainest way a list reaches a full shell. First match wins.
const KIND = new Map(FLAGS.filter(f => f.kind).map(f => [f.head.join(' '), f.kind]));
function plainest(res) {
  const kinds = new Set(res.routes.filter(r => r.goal === 'run' && r.tier === 'now' && !r.guess && !r.contained).map(r => {
    if (!r.id.includes(':')) return 'code';
    if (r.id.endsWith(':git-config')) return 'write';
    if (r.id.startsWith('project:')) return 'project';
    const head = r.id.slice(0, r.id.lastIndexOf(':')), kind = KIND.get(head) || KIND.get(head.replace(/-/g, ' '));
    return kind === 'install' ? 'install' : kind || r.id.endsWith(':stdin') ? 'code' : 'flag';
  }));
  return ['code', 'install', 'project', 'flag', 'write'].find(k => kinds.has(k));
}

async function collect() {
  fs.mkdirSync(dir, { recursive: true });
  const found = new Map(), totals = {};
  for (const [kind, q] of KINDS) for (const size of SIZES) for (let page = 1; page <= 2; page++) {
    let r;
    for (let tries = 0; tries < 5; tries++) {
      r = await gh(['-X', 'GET', 'search/code', '-f', `q=permissions allow ${q} size:${size}`, '-F', 'per_page=100', '-F', `page=${page}`]);
      await sleep(6500); if (r.ok) break; await sleep(20000);
    }
    if (!r.ok) { console.log(kind, size, 'gave up'); continue; }
    if (page === 1) totals[kind] = (totals[kind] || 0) + r.j.total_count;
    for (const i of r.j.items) if (/(^|\/)\.claude\/settings(\.local)?\.json$/.test(i.path) && !i.repository.fork) found.set(i.repository.full_name + ' ' + i.path, { kind, repo: i.repository.full_name, path: i.path });
    console.log(kind, size, 'page', page, 'found so far', found.size);
    if (r.j.items.length < 100) break;
  }
  fs.writeFileSync(path.join(dir, 'totals.json'), JSON.stringify(totals));
  const list = [...found.values()];
  for (let i = 0; i < list.length; i += 40) {
    const part = list.slice(i, i + 40);
    const query = 'query{' + part.map((f, n) => { const [o, r] = f.repo.split('/'); return `r${n}:repository(owner:${JSON.stringify(o)},name:${JSON.stringify(r)}){object(expression:${JSON.stringify('HEAD:' + f.path)}){... on Blob{text isTruncated}}}`; }).join(' ') + '}';
    const { j } = await gh(['graphql', '-f', 'query=' + query]);
    part.forEach((f, n) => { const b = j?.data?.['r' + n]?.object; if (b?.text && !b.isTruncated) fs.writeFileSync(path.join(dir, `${f.kind}-${crypto.createHash('sha256').update(f.repo).digest('hex').slice(0, 16)}-${crypto.createHash('sha256').update(f.path).digest('hex').slice(0, 6)}.json`), b.text); });
  }
  console.log('files', fs.readdirSync(dir).length);
}

function count() {
  const seenRepo = new Set(), seenBody = new Set(), rows = [], skipped = { unreadable: 0, noRules: 0, duplicate: 0, failed: 0 }, unknown = {}, culprits = {}, ruleCount = {};
  for (const f of fs.readdirSync(dir).filter(x => /^(shared|personal)-/.test(x)).sort()) {
    const [kind, repo] = f.split('-'), text = fs.readFileSync(path.join(dir, f), 'utf8');
    let data; try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { skipped.unreadable++; continue; }
    const allow = data?.permissions?.allow;
    if (!Array.isArray(allow) || !allow.some(r => typeof r === 'string' && r.trim())) { skipped.noRules++; continue; }
    // One file per repository and kind, and identical lists count once.
    const body = JSON.stringify([allow, data.permissions.deny, data.permissions.ask, data.permissions.defaultMode, data.sandbox]);
    if (seenRepo.has(kind + repo) || seenBody.has(body)) { skipped.duplicate++; continue; }
    seenRepo.add(kind + repo); seenBody.add(body);
    try {
      const src = [{ name: 'file', scope: kind === 'shared' ? 'project' : 'local', data }];
      const res = analyze(loadPolicy(src, { assumeEdits: true })), f = fix(src, { assumeEdits: true });
      const gitWrite = res.routes.some(r => r.goal === 'run' && r.tier === 'now' && !r.contained && !r.guess && r.rules.length === 1 && /^Bash\(git (log|diff|show)\b/.test(r.rules[0].text));
      rows.push({ kind, verdict: res.verdict, rules: res.rules.length, removed: f.removed.length, free: f.removed.filter(r => r.redundant).length, after: f.after.verdict, sandbox: !!res.sandbox, how: res.verdict === 'shell' ? plainest(res) : null, deny: !!data.permissions.deny?.length, gitWrite });
      for (const t of new Set(res.rules.filter(r => r.status === 'unknown').map(r => r.text.replace(/^Bash\(([\w./-]+(?: [a-z][\w-]*)?).*$/s, '$1').slice(0, 40)))) unknown[t] = (unknown[t] || 0) + 1;
      for (const t of new Set(res.rules.filter(r => r.status === 'opens').map(r => r.text))) culprits[t] = (culprits[t] || 0) + 1;
      for (const t of new Set(res.rules.map(r => r.text))) ruleCount[t] = (ruleCount[t] || 0) + 1;
    } catch (e) { skipped.failed++; console.log('failed:', e.message); }
  }
  if (skipped.failed) { console.error(`${skipped.failed} files made the analyser fail, so the totals would be wrong. Nothing was written.`); process.exit(1); }
  const mid = xs => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
  const top = (o, n) => Object.entries(o).filter(([, v]) => v >= 10).sort((a, b) => b[1] - a[1]).slice(0, n);
  const sum = xs => ({ files: xs.length, verdicts: Object.fromEntries(Object.keys(VERDICTS).map(v => [v, xs.filter(r => r.verdict === v).length])), how: Object.fromEntries(['code', 'install', 'project', 'flag', 'write'].map(k => [k, xs.filter(r => r.how === k).length])), medianRules: mid(xs.map(r => r.rules)), withDeny: xs.filter(r => r.deny).length, sandboxed: xs.filter(r => r.sandbox).length, gitAlone: xs.filter(r => r.gitWrite).length, shellMedianRemoved: mid(xs.filter(r => r.verdict === 'shell').map(r => r.removed)) });
  const out = { date: new Date().toISOString().slice(0, 10), all: sum(rows), shared: sum(rows.filter(r => r.kind === 'shared')), personal: sum(rows.filter(r => r.kind === 'personal')), skipped, topOpeners: top(culprits, 25) };
  fs.writeFileSync(new URL('../test/survey.json', import.meta.url), JSON.stringify(out, null, 2) + '\n');
  console.log(JSON.stringify(out, null, 1)); console.log('UNKNOWN', JSON.stringify(top(unknown, 90)));
}
await (cmd === 'collect' ? collect() : count());
