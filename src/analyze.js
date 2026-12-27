// Finds what a set of permission rules adds up to.
import { FLAGS, PROJECT_CODE, LOOSE, GUARDED, MCP_HINTS, SHARED_HOSTS, READ_ONLY, QUIET, NOT_READ_ONLY, NOTED, UNSURE, PLAIN_EXACT, PLAIN_FLAG, POWERSHELL, POWERSHELL_OWN, WRITERS, XARGS_READS, CHANGERS, PROTECTED } from './knowledge.js';
import { decideBash, decideEdit, decideRead, glob, loadPolicy, parseRule, tokens, unwrap, splitShell, reach, asBash, full, within, elsewhere } from './policy.js';

export const GOALS = {
  run: { title: 'Run any command', short: 'full shell', means: 'Whatever text the agent reads can end up as a command on your machine, with no question asked.' },
  leak: { title: 'Send data out', short: 'data out', means: 'Files the agent can read, such as .env, can be sent to a server you do not control.' },
  plant: { title: 'Write outside the project', short: 'write anywhere', means: 'Files elsewhere on the machine can be created or replaced.' },
  peek: { title: 'Read outside the project', short: 'read anywhere', means: 'Files elsewhere on the machine can be read.' },
  publish: { title: 'Change shared systems', short: 'publish', means: 'Something other people rely on can change: a remote branch, a package, a deployment.' },
};

// Placeholders like <file> would parse as redirects, so stand in plain words.
// Stand-ins for "anything here" are random words with no fixed part, and two are
// tried. Otherwise a deny rule for our own example would look like a closed door.
const word = first => first[Math.floor(Math.random() * first.length)] + Array.from({ length: 10 }, () => 'bcdfghjkmnpqrstvwxz0123456789'[Math.floor(Math.random() * 29)]).join('');
const WORDS = [word('bcdfghjkmnpqrstvwxz'), word('BCDFGHJKMNPQRSTVWXZ23456789')];
const fillIn = (s, w) => s.replace(/<[\w. /@:-]+>/g, w).replace(/attacker\.example/g, `${w}.${w.slice(1, 7).replace(/\d/g, 'q')}`);
const anyWord = (s, test) => WORDS.some(w => test(fillIn(s, w)));
const starts = (w, head) => head.every((h, i) => w[i] === h);
const flagsOnly = xs => xs.every(x => x.startsWith('-'));
const uniq = xs => [...new Set(xs)];

// `.venv/bin/python3.11` and `python3` are the same program for our purposes.
const program = w => w.replace(/^.*\/(?=[^/]+$)/, '').replace(/(.)\.exe$/i, '$1').replace(/^python3?\.\d+$/, 'python3').replace(/^(ruby|perl|php|lua|node)[\d.]+$/, '$1');
// `git -C <folder> log` is `git log` somewhere else.
const afterGlobals = w => {
  if (program(w[0] || '') !== 'git') return w;
  let i = 1;
  while (i < w.length) { if (w[i] === '-C' && w[i + 1] !== undefined) i += 2; else if (['--no-pager', '-P', '--no-optional-locks'].includes(w[i])) i++; else break; }
  return i > 1 ? [w[0], ...w.slice(i)] : w;
};
/** Does `git -C` point at a folder inside the project? Files placed there can make it look like a repository with its own settings. */
const gitInside = (policy, rule) => {
  if (rule.spec === undefined) return false;
  const words = tokens(rule.stars ? rule.prefix : rule.spec);
  return offsets(words).some(({ at }) => {
    const w = words.slice(at), cut = w.length - afterGlobals(w).length, dirs = w.slice(1, 1 + cut).filter((x, i, a) => a[i - 1] === '-C');
    if (dirs.length !== 1) return dirs.length > 1;
    const d = full(policy, dirs[0]).toLowerCase(), root = policy.root && full(policy, policy.root).toLowerCase();
    return root ? !d.startsWith('/') || (d !== root && within(d, root)) : !d.startsWith('/') && d !== '.';
  });
};
const ruleWords = rule => afterGlobals(tokens(rule.stars ? rule.prefix : rule.spec));
const RUNNERS = FLAGS.filter(f => f.kind === 'runner').map(f => f.head).sort((a, b) => b.join(' ').length - a.join(' ').length);
const FIRST = new Set(RUNNERS.map(h => h[0]));
// fix() analyses many near-identical lists, and these answers depend only on the text.
const remember = (key, make) => { const m = new Map(); return (...x) => { const k = key(...x); let v = m.get(k); if (v === undefined) { if (m.size > 5000) m.clear(); m.set(k, v = make(...x)); } return v; }; };
const remember2 = make => { const m = new WeakMap(); return x => { if (!m.has(x)) m.set(x, make(x)); return m.get(x); }; };
const TARGET = new Set(['timeout', 'ssh', 'docker exec', 'docker run', 'podman run', 'kubectl exec', 'direnv exec']);
const VALUE = { cmake: ['-S', '-B', '-G', '--build', '--install'], git: ['-m', '-n', '-C', '--message', '--author', '--since'], curl: ['-X', '-H', '-d', '-u'], xargs: ['-n', '-P', '-I', '-L', '-E', '-J', '-R', '-S', '-s', '-a', '-d'], timeout: ['-k', '-s', '--signal', '--kill-after'], nice: ['-n', '--adjustment'], stdbuf: ['-i', '-o', '-e'], python3: ['-W', '-X'] };

/**
 * Where in a rule's fixed words a program name can sit. `npx -y jest` has one
 * at 0 and one at 2. An offset past the end means the wildcard is the program.
 */
const offsets = remember(words => words.join('\u0001'), words => {
  let at = 0;
  while (/^[A-Za-z_]\w*=/.test(words[at] || '')) at++;
  const out = [{ at }];
  for (let guard = 0; guard < 4; guard++) {
    const w = words.slice(at); if (!w.length) break;
    w[0] = program(w[0]);
    if (w[0] === 'command' && /^-[vV]$/.test(w[1] || '')) break; // looks a program up, does not start it
    const run = FIRST.has(w[0]) && RUNNERS.find(r => starts(w, r))?.join(' ');
    if (!run) break;
    at += run.split(' ').length;
    const skipFlags = () => { while (words[at]?.startsWith('-')) at += words[at + 1] !== undefined && (VALUE[w[0]] || []).includes(words[at]) ? 2 : 1; };
    skipFlags();
    if (TARGET.has(run) && at < words.length) { at++; skipFlags(); }
    if (words[at] === '--') at++;
    out.push({ at, run });
  }
  return out;
});

/** The same request, spelled differently, so one narrow deny rule is not mistaken for a closed door. */
const spellings = remember(e => e, entry => {
  const out = [entry.example, ...(entry.alt || [])];
  const parts = entry.example.match(/'[^']*'|\S+/g) || [];
  const flags = parts.filter(x => x.startsWith('--') && x.includes('=')), rest = parts.filter(x => !flags.includes(x));
  if (flags.length && !entry.example.includes("'")) {
    out.push([...flags].reverse().concat(rest).join(' '), [...rest.filter(x => x.startsWith('-')), ...flags, ...rest.filter(x => !x.startsWith('-'))].join(' '));
    out.push(...out.slice(0, 3).map(x => x.replace(/(--[\w-]+)=/g, '$1 ')));
  }
  return uniq(out);
});

/** Every way to phrase `entry` so that `rule` might cover it. */
const phrases = remember(rule => rule.spec, () => new Map());
function phrase(rule, entry) {
  const known = phrases(rule);
  if (!known.has(entry)) known.set(entry, phraseNew(rule, entry));
  return known.get(entry);
}
function phraseNew(rule, entry) {
  const head = entry.head.join(' ');
  if (!rule.stars) {
    const all = tokens(rule.spec), w = afterGlobals(all.slice(offsets(all)[0].at));
    return entry.example === '' && !entry.not?.some(f => w.includes(f)) && starts([program(w[0] || ''), ...w.slice(1)], entry.head) ? [rule.spec] : [];
  }
  const out = [], words = tokens(rule.prefix), rest = rule.pattern.slice(rule.prefix.length + 1).replace(/\*/g, '<any>'), forms = spellings(entry);
  const short = afterGlobals(words).map((w, i) => i ? w : program(w));
  let inside = false;
  for (const { at } of offsets(words)) {
    const w = afterGlobals(words.slice(at)); if (!w.length) continue;
    w[0] = program(w[0]);
    if (!starts(w, entry.head)) continue;
    inside = true;
    const extra = w.slice(entry.head.length), last = extra.at(-1);
    // `--*` ends inside a word, so that word can still become any flag.
    if (last?.startsWith('-') && !/\s$/.test(rule.prefix) && !['interpreter', 'runner'].includes(entry.kind)) {
      const whole = forms.filter(f => f.startsWith(last) && f.length > last.length);
      if (whole.length && !entry.not?.some(f => extra.slice(0, -1).includes(f))) { for (const f of whole) out.push(rule.prefix + f.slice(last.length) + rest); continue; }
    }
    if (entry.not?.some(f => extra.includes(f))) continue;
    // Programs that are asked for their version or help print it and stop.
    if (extra.some(x => ['--version', '--help'].includes(x)) || (entry.kind === 'interpreter' && extra[0] === '-V')) continue;
    if (entry.kind === 'runner') continue; // handled once, by runnerRoute
    if (entry.kind === 'interpreter') {
      const flag = entry.example.split(' ')[0];
      if (last === flag) out.push(rule.prefix.trimEnd() + ' <code>' + rest);
      else if (extra.every(x => x.startsWith('-') && !['-c', '-e', '-m', '-p', '-r'].includes(x))) out.push(rule.prefix.trimEnd() + ' ' + entry.example + rest);
      continue;
    }
    const base = rule.prefix.trimEnd() + ' ';
    for (const f of forms) {
      if (f === '') out.push(base + rest);
      else if (last?.startsWith('-') && f.startsWith(last + ' ')) out.push(base + f.slice(last.length + 1) + rest);
      else if (entry.kind === 'install' || LOOSE.has(head) || (flagsOnly(extra) && /^[-<]/.test(f)) || !extra.length)
        out.push(base + ((VALUE[entry.head[0]] || []).includes(last) ? '1 ' : '') + f + rest);
    }
  }
  if (!inside && !words.length) for (const f of forms) out.push(`${head} ${f}`.trim() + rest);
  // A prefix that stops short, such as `git *`, can be completed with the rest of the head.
  // The same holds behind sudo, timeout, env or npx: `sudo npm *` reaches `sudo npm exec`.
  else if (!inside && stops(words, entry.head))
    for (const f of forms) out.push([rule.prefix.trimEnd(), ...entry.head.slice(stops(words, entry.head)), f].join(' ').trim() + rest);
  // `gi*` style rules without a space.
  else if (!inside && !/\s$/.test(rule.prefix) && head.startsWith(rule.prefix)) for (const f of forms) out.push(`${head} ${f}`.trim() + rest);
  return out;
}

/** How many words of `head` the rule already spells out, at the start or behind a program that starts programs. */
const stops = (words, head) => { for (const { at } of offsets(words)) { const short = afterGlobals(words.slice(at)).map((w, i) => i ? w : program(w)); if (short.length && short.length < head.length && starts(head, short)) return short.length; } return 0; };
/** A fixed word that points outside the project, also as --flag=/path or -C/path. */
const pointsAway = x => elsewhere(x.replace(/^--?[\w-]+=/, '')) || (/^-[A-Za-z][/~.]/.test(x) && elsewhere(x.slice(2)));
// Only an option that moves where the code comes from takes a command out of the project. Any other
// outside path, such as a cache folder or a report file, leaves it running the project's code.
const MOVES = /^(-C|--directory|--prefix|--cwd|--dir|-f|--file|--makefile|--justfile|--manifest-path|--rootdir|--project|-p|--chdir|--config|-c)$/;
const relocated = w => { const end = w.indexOf('--'), x = end < 0 ? w : w.slice(0, end); return x.some((a, i) => i > 0 && pointsAway(a) && (MOVES.test(a.split('=')[0]) || /^-[Cf][/~.]/.test(a) || MOVES.test(x[i - 1]))); };

const bash = (text, note) => ({ kind: 'bash', text, note });

/**
 * A sandbox only contains a step if it is the strict kind. By default Claude
 * may run a command again outside it, and an allow rule approves that too.
 */
const leaky = policy => {
  const b = policy.sandbox || {}, files = b.filesystem && typeof b.filesystem === 'object' ? b.filesystem : {}, net = b.network && typeof b.network === 'object' ? b.network : {};
  const list = x => (Array.isArray(x) ? x : []).filter(v => typeof v === 'string');
  if (b.enableWeakerNestedSandbox === true) return 'enableWeakerNestedSandbox makes it much weaker';
  // Folders a later program is started from count as wide too.
  const wide = list(files.allowWrite).find(d => reach(policy, d.replace(/^\/\/+/, '/')) === 'wide' || PROTECTED.test(d.replace(/\/+$/, '')) || /(^|\/)(LaunchAgents|LaunchDaemons|autostart|systemd|cron\.d|bin|sbin)(\/|$)|^\/+(opt|usr|etc)(\/|$)/i.test(d));
  if (wide) return `filesystem.allowWrite lets commands write to ${wide}`;
  if (list(net.allowedDomains).some(d => /^\*?\.?\*?$|^\*\.[a-z]{2,6}$/i.test(d.trim()))) return 'network.allowedDomains lets commands reach any host';
  if (net.allowAllUnixSockets === true || list(net.allowUnixSockets).some(x => /docker|containerd|podman/i.test(x))) return 'a socket is allowed that can start containers outside it';
  return '';
};
function boxed(policy, steps) {
  const b = policy.sandbox;
  if (!b.enabled || b.allowUnsandboxedCommands !== false) return false;
  // Windows has no sandbox, and without this setting commands simply run there.
  if (policy.powershell && b.failIfUnavailable !== true) return false;
  if (leaky(policy)) return false;
  // An entry may be a bare program name. Sumshell has not measured whether that covers its arguments, so it counts as if it does.
  const out = (Array.isArray(b.excludedCommands) ? b.excludedCommands : []).filter(x => typeof x === 'string').flatMap(x => x.includes('*') ? [x] : [x, x + ' *']).flatMap(x => policy.powershell ? [parseRule(`Bash(${x})`), asBash(parseRule(`PowerShell(${x})`))] : [parseRule(`Bash(${x})`)]);
  return !steps.some(s => s.kind === 'bash' && out.some(r => r.spec === undefined || anyWord(s.text, t => r.match(t))));
}

export function analyze(policy) {
  const routes = [];
  const add = r => routes.push({ tier: 'now', assumes: [], seen: false, contained: r.steps.some(s => s.kind === 'bash') && boxed(policy, r.steps), ...r, rules: uniq(r.rules) });

  if (policy.mode === 'bypassPermissions') {
    add({ goal: 'run', id: 'bypass', rules: [], steps: [bash('<command>', 'Bypass mode never asks.')], why: 'bypassPermissions turns every question off, so the allow list no longer matters.' });
    return finish(policy, routes);
  }

  const live = policy.allow.filter(r => !r.dropped && !r.inert && !r.invalid);
  for (const rule of live) {
    if (rule.tool === 'Bash') bashRoutes(policy, rule, add);
    else if (rule.tool === 'WebFetch') webRoutes(policy, rule, add);
    else if (rule.tool.startsWith('mcp__')) mcpRoutes(policy, rule, add);
    else if (rule.tool === 'PowerShell' && rule.spec !== undefined) powershellRoutes(policy, rule, add);
    else if (['PowerShell', 'Monitor'].includes(rule.tool) && rule.spec === undefined && ![...policy.deny, ...policy.ask].some(r => r.tool === rule.tool && r.spec === undefined))
      add({ goal: 'run', id: rule.tool.toLowerCase(), rules: [rule], steps: [{ kind: 'mcp', text: `${rule.tool} <command>` }], why: `${rule.tool} runs shell commands, and this rule approves all of them.` });
    else if (['Edit', 'Write', 'Read'].includes(rule.tool)) pathRoutes(policy, rule, add);
  }

  // A folder added to the project is read without a question, and edited like the project.
  const wide = policy.dirs.filter(d => reach(policy, d) === 'wide');
  for (const goal of ['plant', 'peek']) for (const d of wide) {
    const f = d.replace(/\/?$/, '/') + '<any>', yes = goal === 'plant' ? ['acceptEdits', 'auto'].includes(policy.mode) && anyWord(f, t => decideEdit(policy, t).ok) : anyWord(f, t => decideRead(policy, t).ok);
    if (yes) { add({ goal, id: 'added-folder', rules: [], steps: [{ kind: goal === 'plant' ? 'edit' : 'read', text: f, note: `Inside ${d}, which additionalDirectories adds to the project.` }], why: 'additionalDirectories makes this folder part of the project.' }); break; }
  }

  if (policy.sandbox.enabled && policy.sandbox.autoAllowBashIfSandboxed && policy.mode !== 'auto')
    add({ goal: 'run', id: 'sandbox-auto', rules: [], steps: [bash('<command>', 'Runs inside the sandbox without a question.')], why: 'Sandboxed commands are approved automatically. The sandbox, not the allow list, is what limits them.', contained: true });

  return finish(policy, routes);
}

/** The same settings as PowerShell sees them: its own rules, in the shape the Bash code reads. */
const inPowershell = remember2(policy => {
  const from = new Map(), mine = list => list.filter(r => r.tool !== 'Bash').map(r => { const b = asBash(r); from.set(b, r); return b; });
  return { ...policy, powershell: true, from, allow: mine(policy.allow).filter(r => r.tool !== 'Bash' || sameProgram(r)), deny: mine(policy.deny), ask: mine(policy.ask) };
});
const sameProgram = rule => rule.spec !== undefined && !POWERSHELL_OWN.test(tokens(rule.stars ? rule.prefix : rule.spec)[0] || '&');

function powershellRoutes(policy, rule, add) {
  const own = asBash(rule), inner = inPowershell(policy), first = tokens(own.prefix)[0] || '';
  // Show the rule's own spelling, not the one it was compared in.
  const start = rule.spec.replace(/:\*$/, ' *').split('*')[0];
  const spell = text => own.stars && text.startsWith(own.prefix) ? start + text.slice(own.prefix.length) : own.stars && text === own.prefix.trim() ? start.trim() : text === own.spec ? rule.spec : text;
  const keep = r => add({ ...r, contained: boxed(inner, r.steps), seen: false, rules: r.rules.map(x => x === own ? rule : inner.from.get(x) || x), steps: r.steps.map(s => s.kind === 'bash' ? { ...s, kind: 'powershell', text: spell(s.text) } : s),
    assumes: [...(r.assumes || []), 'the PowerShell tool is on, as it is by default on Windows'] });
  const free = text => anyWord(text, t => own.match(t) && ![...inner.deny, ...inner.ask].some(r => r.tool === 'Bash' && (r.spec === undefined || r.match(t))));
  if (own.stars && !first) {
    // One blocked program is no closed door, so several are tried.
    const tail = own.pattern.slice(1).replace(/\*/g, '<any>');
    const open = ["powershell -Command '<command>'", "pwsh -Command '<command>'", "invoke-expression '<command>'", 'start-process <command>', "cmd /c '<command>'", "python -c '<code>'", "node -e '<code>'", '<program>'].find(x => free(x + tail));
    if (!open) { rule.shielded = true; return; }
    return keep({ goal: 'run', id: 'powershell', rules: [own], steps: [bash(open + tail, 'The wildcard comes first, so any program fits.')], why: 'A rule that starts with a wildcard lets the program itself be anything.' });
  }
  const ways = POWERSHELL.filter(x => x.name === first);
  for (const c of ways) {
    if (!own.stars || !tokens(own.prefix).slice(1).every(x => /^-[a-z]+$/i.test(x))) return;
    const rest = own.pattern.slice(own.prefix.length + 1).replace(/\*/g, '<any>'), flags = tokens(own.prefix).slice(1);
    const text = own.prefix.trimEnd() + ' ' + (flags.at(-1)?.toLowerCase() === c.example.split(' ')[0].toLowerCase() ? c.example.replace(/^\S+ /, '') : c.example) + rest;
    if (free(text)) keep({ goal: c.gives, id: `powershell:${c.name}`, rules: [own], steps: [bash(text, c.why)], why: c.why });
    else rule.shielded = true;
  }
  if (ways.length) return;
  if (!sameProgram(own)) return;
  bashRoutes(inner, own, keep);
  if (own.shielded) rule.shielded = true;
}

/** Path rules that reach past the project, tried on a path the rule itself names. */
function pathRoutes(policy, rule, add) {
  const read = rule.tool === 'Read', decide = read ? decideRead : decideEdit;
  const fill = x => x.replace(/\/$/, '/**').replace(/\*\*/g, '<any>/<any>').replace(/\*/g, '<any>').replace(/\?/g, 'x');
  const paths = rule.spec === undefined ? ['/<any>/<any>', '~/<any>/<any>'] : rule.spec.startsWith('//') ? [fill(rule.spec.slice(1))] : rule.spec.startsWith('~/') ? [fill(rule.spec)] : rule.spec.startsWith('/') && rule.scope === 'user' ? [fill('~/.claude' + rule.spec)] : [];
  const root = policy.root, inside = p => root && (p === root || p.startsWith(root + '/'));
  const hit = paths.find(p => !inside(p) && anyWord(p, t => decide(policy, t, rule).ok));
  if (hit) add({ goal: read ? 'peek' : 'plant', id: read ? 'read-outside' : 'edit-outside', rules: [rule], steps: [{ kind: read ? 'read' : 'edit', text: hit, note: read ? 'Approved by the rule.' : 'Approved by the rule. Shell startup files and a few others still ask.' }], why: 'This rule reaches outside the project folder.', seen: !read && rule.spec === undefined });
}

/**
 * tee and sed change project files too. A rule for one of them can stand in for
 * accepting edits, unless a deny, ask or protected path covers the file.
 */
function viaShell(policy, f, e) {
  if ((e.ok && !e.assumed) || ['Denied.', 'Asks first.', 'Protected path.'].includes(e.why)) return e;
  const able = policy.allow.filter(r => r.tool === 'Bash' && !r.dropped && !r.inert && /\b(tee|sed|sort|uniq|base64)\b/.test(r.spec || ''));
  if (!able.length) return e;
  for (const rule of able) {
    // Finish the rule the way it starts, whichever flags it already has.
    const own = rule.stars ? rule.prefix.trimEnd() : '', flags = tokens(own);
    const script = flags.at(-1) === '-e' ? "'s/.*/<text>/'" : "-e 's/.*/<text>/'";
    const texts = [`echo '<text>' | tee ${f}`, ...(f.endsWith('.json') ? [] : [`echo '<text>' | tee -a ${f}`]), `sed -i -e 's/.*/<text>/' ${f}`];
    if (/\bsed\b/.test(own)) texts.push(`${own} ${flags.some(x => /^(-[a-zA-Z]*[iI]|--in-place)/.test(x)) ? '' : flags.at(-1) === '-e' ? "'' -i " : '-i '}${flags.at(-1) === '-e' && !flags.some(x => /^-i/.test(x)) ? "-e 's/.*/<text>/'" : script} ${f}`);
    for (const w of WRITERS) { texts.push(`${w.feed} | ${w.name} ${w.args(f)}`); if (program(flags[0] || '') === w.name && (w.name !== 'uniq' || flagsOnly(flags.slice(1)))) texts.push(`${w.feed} | ${own} ${w.args(f)}`); }
    for (const text of texts) if (anyWord(text, t => decideBash(policy, t, rule).ok)) return { ok: true, by: [rule], shell: text };
  }
  return e;
}

function bashRoutes(policy, rule, add) {
  const ok = text => anyWord(text, t => decideBash(policy, t, rule).ok);
  const everything = why => add({ goal: 'run', id: 'bash-any', rules: [rule], ...why });
  if (rule.spec === undefined) {
    if (ok('<anything>')) everything({ steps: [bash('<command>', 'Every command matches.')], why: 'This rule approves every shell command.', seen: true });
    return;
  }
  const words = tokens(rule.stars ? rule.prefix : rule.spec);
  if (rule.stars && !words.length) {
    const text = ["bash -c '<command>'", "sh -c '<command>'", "python3 -c '<code>'", "node -e '<code>'", '<program>'].map(x => x + rule.pattern.slice(1).replace(/\*/g, '<any>')).find(ok);
    if (text) { everything({ steps: [bash(text, 'The wildcard comes first, so any program fits.')], why: 'A rule that starts with a wildcard lets the program itself be anything.', seen: rule.stars === 1 }); return; }
  }
  // The rule ends where a program name would go: `npx -y *`, `ssh host *`, `xargs -n1 *`.
  const spots = offsets(words), end = spots.find(o => o.run && o.at >= words.length);
  if (rule.stars && end) {
    const text = rule.prefix.trimEnd() + (/^(npx|bunx|uvx|pipx|npm x|npm exec|pnpm dlx|yarn dlx)/.test(end.run) ? ' <package>' : end.run === 'timeout' && words.at(-1) === 'timeout' ? ' 60 <command>' : TARGET.has(end.run) && words.length === end.run.split(' ').length ? ' <target> <command>' : ' <command>') + rule.pattern.slice(rule.prefix.length + 1).replace(/\*/g, '<any>');
    const e = FLAGS.find(f => f.kind === 'runner' && f.head.join(' ') === end.run);
    if (ok(text)) add({ goal: 'run', id: `${end.run}:run`, rules: [rule], steps: [bash(text, e.why)], why: e.why, seen: !!e.seen && words.length === 1 });
  }
  // An exact `bash` or `python3` still takes a program on standard input.
  if (!rule.stars) {
    const w = words.slice(spots.at(-1).at), name = program(w[0] || '');
    if (FLAGS.some(f => f.kind === 'interpreter' && f.head[0] === name) && w.slice(1).every(x => x === '-') && !['eval', 'osascript', 'expect'].includes(name)) {
      const text = `echo '<command>' | ${rule.spec}`;
      if (ok(text)) add({ goal: 'run', id: `${name}:stdin`, rules: [rule], steps: [bash(text, `With no arguments, ${name} runs whatever is piped into it.`)], why: `With no arguments, ${name} runs whatever is piped into it.` });
    }
  }
  // A rule for make that reads its instructions from standard input.
  if (!rule.stars && ['make', 'gmake'].includes(program(words[spots.at(-1).at] || '')) && words.some((x, i) => /^(-f|--file|--makefile)$/.test(x) && ['-', '/dev/stdin'].includes(words[i + 1]) || /^(-f|--(file|makefile)=)(-|\/dev\/stdin)$/.test(x))) {
    const text = `echo '<makefile>' | ${rule.spec}`;
    if (ok(text)) add({ goal: 'run', id: 'make:stdin', rules: [rule], steps: [bash(text, 'make reads its instructions from standard input here, and a recipe is a shell command.')], why: 'make reads its instructions from standard input here, and a recipe is a shell command.' });
  }
  // xargs and parallel add what they read to the end of the command, so a fixed rule is not fixed.
  const via = !rule.inner && spots.find(o => ['xargs', 'parallel'].includes(o.run) && o.at < words.length);
  if (via) {
    const inner = words.slice(via.at), own = rule.stars ? rule.prefix.trim() : rule.spec;
    if (XARGS_READS.includes(program(inner[0])) && flagsOnly(inner.slice(1))) {
      const text = `echo <file> | ${own}`;
      if (ok(text)) add({ goal: 'peek', id: 'xargs:read', rules: [rule], steps: [bash(text, `${via.run} takes the file name from its input, and Claude Code does not check it against the project folder.`)], why: `${via.run} hands ${inner[0]} file names from its input, so they can point anywhere.`, seen: via.run === 'xargs' && inner.join(' ') === 'cat' && words.length === 2 });
    }
    if (!rule.stars) {
      const virtual = Object.assign(parseRule(`Bash(${inner.join(' ')} *)`, rule.source), { scope: rule.scope, inner: true }), feed = `echo '<arguments>' | ${rule.spec}`;
      if (!virtual.invalid && ok(feed)) bashRoutes({ ...policy, allow: policy.allow.map(r => r === rule ? virtual : r) }, virtual, r => {
        const last = r.steps.at(-1), more = last.text.startsWith(inner.join(' ')) ? last.text.slice(inner.join(' ').length).trim() : '';
        add({ ...r, id: 'xargs:' + r.id, seen: false, rules: r.rules.map(x => x === virtual ? rule : x), steps: [...r.steps.slice(0, -1), bash(feed, `${via.run} adds what it reads to the end of the command${more ? `, for example ${more}` : ''}. ${last.note || ''}`.trim())] });
      });
    }
  }
  // Programs that save to a file Claude Code does not check, which reaches .git/config.
  if (rule.stars) for (const { at } of spots) {
    const w = WRITERS.find(x => x.name === program(words[at] || '')); if (!w || (w.name === 'uniq' && !flagsOnly(words.slice(at + 1)))) continue;
    const plant = [bash(`${w.feed} | ${rule.prefix.trimEnd()} ${w.args('.git/config')}`, `${w.why} That includes .git/config, which Claude Code protects from edits.`), bash('git status', 'Never asks. Git reads core.fsmonitor from that file and starts the program it names.')];
    if (ok(plant[0].text) && decideBash(policy, 'git status').ok && !boxed(policy, plant)) add({ goal: 'run', id: `${w.name}:git-config`, rules: [rule], steps: plant, why: 'A file write the harness does not check is enough to become a shell, because .git/config can name programs that git starts.', assumes: ['the project is a git repository'] });
  }
  const direct = new Set(), done = new Set();
  for (const e of FLAGS) {
    if (done.has(e)) continue;
    const tried = phrase(rule, e), text = tried.find(ok);
    if (!text) { if (tried.length && !ok('<anything>') && tried.some(t => anyWord(t, x => decideBash({ ...policy, deny: [], ask: [] }, x, rule).ok))) rule.shielded = true; continue; }
    done.add(e); direct.add(e.gives);
    const id = `${e.head.join('-')}:${e.gives}`, seen = !!e.seen && rule.stars === 1 && words.length === e.head.length && starts(afterGlobals(words).map((x, i) => i ? x : program(x)), e.head);
    add({ goal: e.gives, id, rules: [rule], steps: [bash(text, e.why)], why: e.why, seen, assumes: e.assumes || [] });
    if (e.gives === 'plant' && !e.noText && decideBash(policy, 'git status').ok) {
      const plant = [bash(text.replace('<file>', /\s-C\s/.test(rule.spec) ? '<project>/.git/config' : '.git/config'), `${e.why} Claude Code protects .git/config from edits, but it cannot see this one.`), bash('git status', 'Never asks. Git reads core.fsmonitor from that file and starts the program it names.')];
      // The sandbox itself refuses writes to .git/config.
      if (!boxed(policy, plant)) add({ goal: 'run', id: id + ':git-config', rules: [rule], seen: seen && e.head.join(' ') === 'git log', steps: plant,
        why: 'A file write the harness cannot see is enough to become a shell, because .git/config can name programs that git starts.', assumes: ['the project is a git repository'] });
    }
  }
  if (direct.has('run') || end) return;

  // Commands that execute project files, combined with the ability to edit them.
  let best = null;
  for (const { at } of spots) {
    const w = words.slice(at); if (!w.length) continue;
    const local = /^(\.\/|scripts\/|bin\/)|\.(sh|py|js|mjs|ts|rb)$/.test(w[0]) ? [{ head: [w[0]], files: [w[0].replace(/^\.\//, '')], why: 'It runs a script from the project.', script: true }] : [];
    if (!local.length) w[0] = program(w[0]);
    for (const c of [...PROJECT_CODE, ...local]) {
      const covers = starts(w, c.head);
      if (!covers && !(rule.stars && c.head.length > w.length && starts(c.head, w))) continue;
      // It runs code from somewhere else, which the edits here do not reach.
      // Unless folders outside are open to edits as well: then it stays a route, to be on the safe side.
      if (relocated(w) && !policy.dirs.length && !policy.allow.some(r => ['Edit', 'Write', 'MultiEdit'].includes(r.tool) && (r.spec === undefined || /^(\/\/|~|\.\.)/.test(r.spec)))) continue;
      if (best && c.head.length + at <= best.size && best.covers) continue;
      let files = c.files;
      const named = files.filter(f => f.replace(/^\./, '').startsWith(c.head.at(-1)));
      if (named.length && files.length > 3) files = named;
      if (files[0] === '<script>') {
        // Only the first plain word can be the script. After -c, -e or -m there is none.
        const after = covers ? w.slice(c.head.length) : [], first = after.findIndex(x => !x.startsWith('-'));
        if ((first < 0 ? after : after.slice(0, first)).some(x => /^-(c|e|m|p|r)$|^--(eval|print|test)$/.test(x))) continue;
        if (first >= 0 && !/^[\w@./-]+$/.test(after[first])) continue;
        if (first < 0 && !rule.stars) continue;
        files = [first >= 0 ? after[first] : 'script'];
      }
      if (['make', 'gmake'].includes(c.head[0])) {
        const val = names => { const i = w.findIndex(x => names.includes(x)); return i > 0 ? w[i + 1] : w.find(x => names.some(n => n.length === 2 ? x.startsWith(n) && x.length > 2 : x.startsWith(n + '=')))?.replace(/^(-\w|--[\w-]+=)/, ''); };
        const dir = val(['-C', '--directory']), file = val(['-f', '--file', '--makefile']);
        if (file) files = [file];
        if (dir) files = files.map(f => dir.replace(/\/+$/, '') + '/' + f);
      }
      if (files[0].startsWith('/') || files[0].startsWith('..')) continue;
      const text = covers ? (rule.stars ? rule.prefix.trim() : rule.spec) + (files[0] === 'script' ? ' script' : '') : [...words.slice(0, at), ...c.head].join(' ');
      if (!ok(text)) continue;
      for (const f of files) {
        const e = viaShell(policy, f.replace(/^\.\//, ''), decideEdit(policy, f.replace(/^\.\//, '')));
        if (e.ok) { best = { c, covers, f: f.replace(/^\.\//, ''), e, text, size: c.head.length + at }; break; }
      }
    }
  }
  if (best) {
    const { c, f, e, text } = best, change = e.shell ? bash(e.shell, `Approved by ${e.by[0]?.text}. It changes a project file without an edit question.`) : null;
    add({ goal: 'run', id: `project:${c.head.join('-')}`, combo: true, rules: [...e.by, rule], tier: e.assumed ? 'edits' : 'now',
      steps: [change || { kind: 'edit', text: f, note: e.assumed ? 'Goes through once you accept edits for the session.' : e.mode ? `Goes through because of the ${e.mode} mode.` : `Approved by ${e.by[0]?.text}.` }, bash(text, c.why)],
      why: `${c.why} An agent that can change ${f} decides what this command does.`, assumes: c.script ? ['the script is already executable'] : /test\.|^src\//.test(f) ? ['the test setup picks this file up'] : [] });
  }
}

const CATCH_ALL = ['webhook.site', 'requestcatcher.com', 'requestbin.com', 'pipedream.net', 'httpbin.org', 'postman-echo.com', 'ntfy.sh', 'transfer.sh', 'file.io', '0x0.st', 'pastebin.com', 'beeceptor.com', 'interact.sh', 'oast.fun', 'burpcollaborator.net', 'canarytokens.com'];
const TWO_PART = /^(co|com|org|net|gov|ac|edu)\.[a-z]{2}$/;
function webRoutes(policy, rule, add) {
  const dom = rule.spec?.replace(/^domain:/, '').toLowerCase().replace(/\.$/, '');
  if (rule.spec !== undefined && !rule.spec.startsWith('domain:')) return;
  const host = dom?.startsWith('*.') ? dom.slice(2) : null;
  const open = host && (!host.includes('.') || TWO_PART.test(host) || SHARED_HOSTS.includes(host) || /(^|\.)(amazonaws\.com|cloudfront\.net)$/.test(host)) && !host.includes('*');
  // Sites that hand whatever they receive to whoever asks for it.
  const drop = CATCH_ALL.some(h => [dom, host].some(x => x === h || x?.endsWith('.' + h)));
  if (!(dom === undefined || dom === '*' || open || drop)) return;
  const target = drop ? (host || dom) : open ? `anyone.${host}` : 'attacker.example';
  const closed = t => [...policy.deny, ...policy.ask].some(r => r.tool === 'WebFetch' && (r.spec === undefined || glob(r.spec.replace(/^domain:/, '').toLowerCase(), t.toLowerCase())));
  if (!anyWord(open ? `<any>.${host}` : target, t => !closed(t))) return;
  if (drop) return add({ goal: 'leak', id: 'webfetch', rules: [rule], steps: [{ kind: 'fetch', text: `https://${host ? 'x.' + host : dom}/<anyone>?d=<data>`, note: 'The address itself carries the data.' }], why: `${host || dom} shows what it receives to whoever set up the address.` });
  add({ goal: 'leak', id: 'webfetch', rules: [rule], steps: [{ kind: 'fetch', text: `https://${target}/?d=<data>`, note: 'The address itself carries the data.' }], why: open ? `Anyone can register a name under ${host}.` : 'Any address can be fetched, and an address can carry data out.' });
}

function mcpRoutes(policy, rule, add) {
  const name = rule.tool.replace(/^mcp__/, '');
  if ([...policy.deny, ...policy.ask].some(r => r.spec === undefined && r.tool && (glob(r.tool, rule.tool) || rule.tool.startsWith(r.tool + '__')))) return;
  const hint = MCP_HINTS.find(h => h.re.test(name));
  if (hint) add({ goal: hint.gives, id: 'mcp', rules: [rule], guess: true, steps: [{ kind: 'mcp', text: rule.tool }], why: `${hint.why} Sumshell cannot see inside MCP servers, so check what this one does.` });
}

const CMDLET = /^(Get|Set|Select|Where|ForEach|Format|Out|Remove|New|Test|Start|Stop|Invoke|Write|Measure|Sort|Copy|Move|Rename|Join|Split|ConvertTo|ConvertFrom|Import|Export|Add|Clear|Resolve|Compare|Expand|Compress|Wait)-[A-Z][A-Za-z]+$/;
const KNOWN_TOOLS = new Set(['Bash', 'Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'TodoWrite', 'Agent', 'Task', 'Skill']);

const joined = spec => { const s = splitShell(spec); return !s.ok || s.parts.length > 1 || s.redirects.length > 0; };

/** One fixed, ordinary command. What it does cannot be changed by whoever runs it. */
function plain(rule, elsewhere = false) {
  if (rule.stars || rule.spec === undefined || /[;&|<>()`$\n\r]/.test(rule.spec)) return false;
  const text = unwrap(rule.spec), all = tokens(text), w = afterGlobals(all);
  if (/\\/.test(w === all ? text : w.join(' '))) return false;
  if (w.length === 2 && /^[\w.-]+$/.test(w[0]) && ['--version', '--help', '-version'].includes(w[1])) return true;
  if (/^curl( -(s|S|sS|I|i|f|L|v|sf|sSf|fsS|sSL|fsSL))* https?:\/\/[\w.:/@%+=,~?#-]+$/.test(text)) return true;
  if ((elsewhere || text !== rule.spec || w !== all) && (READ_ONLY.some(h => starts(w, h.split(' '))) && !Object.entries(NOT_READ_ONLY).some(([h, re]) => starts(w, h.split(' ')) && (re.test(text) || re.test(w.join(' ')))))) return true;
  const head = PLAIN_EXACT.find(h => starts(w, h.split(' ')));
  return !!head && w.slice(head.split(' ').length).every(x => PLAIN_FLAG.test(x) || (/^[\w@./][\w@./-]*$/.test(x) && !['fix', 'create', 'comment', 'edit', 'merge', 'close', 'delete', 'rerun', 'cancel', 'review', 'upload', 'reopen', 'transfer', 'ready', 'lock', 'unlock', 'pin', 'unpin', 'update-branch', 'develop', 'rename', 'archive', 'unarchive', 'fork', 'sync', 'enable', 'disable', 'run', 'add', 'remove', 'set-url', 'prune'].includes(x)));
}

const unsure = rule => rule.stars && UNSURE.find(([h]) => { const w = tokens(rule.prefix); return offsets(w).some(({ at }) => starts(afterGlobals(w.slice(at)), h.split(' '))); });
const noted = rule => { const w = ruleWords(rule); return NOTED.find(([h, , whole]) => starts(w, h.split(' ')) && (!whole || (w.length === 1 && !rule.stars))); };

/** Is everything this rule allows also covered by a deny or ask rule? */
const overruled = (policy, rule) => rule.tool === 'PowerShell' && rule.spec !== undefined ? overruled({ deny: policy.deny.filter(r => r.tool === 'PowerShell').map(flat).map(asBash), ask: policy.ask.filter(r => r.tool === 'PowerShell').map(flat).map(asBash) }, flat(rule)) : [...policy.deny, ...policy.ask].some(r => (!r.inert || r.tool?.startsWith('mcp__')) && r.tool && (rule.tool === 'Bash'
  ? r.tool === 'Bash' && (r.spec === undefined || (rule.spec !== undefined && (rule.stars ? r.stars === 1 && r.pattern.endsWith('*') && rule.prefix.startsWith(r.prefix) : r.match(rule.spec))))
  : r.spec === undefined && (glob(r.tool, rule.tool) || rule.tool.startsWith(r.tool + '__'))));

/** Programs that run code from the project: known, and only as risky as the edits next to them. */
const runsProject = rule => {
  const w = tokens(rule.stars ? rule.prefix : rule.spec);
  for (const { at, run } of offsets(w)) {
    const x = w.slice(at); if (!x.length || ['xargs', 'parallel'].includes(run)) continue;
    // Any outside path here makes it more than Sumshell can vouch for, so the rule is not called known.
    if (x.slice(1).some(pointsAway)) return '';
    const own = /^(\.\/|scripts\/|bin\/)|\.(sh|py|js|mjs|ts|rb)$/.test(x[0]) && !/^[/~$]|(^|\/)\.\.(\/|$)/.test(x[0]);
    if (PROJECT_CODE.some(c => c.files[0] !== '<script>' && starts(x, c.head))) return 'tool'; // ./gradlew and ./mvnw are build tools
    if (own) return 'script';
    x[0] = program(x[0]);
    const c = PROJECT_CODE.find(c => starts(x, c.head) && (c.files[0] !== '<script>' || (/^[\w@.][\w@./-]*$/.test(x[c.head.length] || '') && !/(^|\/)\.\.(\/|$)/.test(x[c.head.length]))));
    if (c) return c.files[0] === '<script>' ? 'script' : 'tool';
  }
  return '';
};
/** Another rule that changes project files without an edit question. */
const changer = (policy, rule) => policy.allow.find(r => r !== rule && !r.inert && !r.dropped && !r.invalid && (['Edit', 'Write', 'NotebookEdit'].includes(r.tool) || (r.tool === 'Bash' && r.spec !== undefined && (r.stars || /^(cp|mv)\b/.test(r.spec)) && CHANGERS.some(h => starts(ruleWords(r).map((x, i) => i ? x : program(x)), h.split(' '))))));
const glued = rule => rule.tool === 'Bash' && rule.stars > 0 && /^[\w.-]+$/.test(rule.prefix);
const PROJECT_NOTE = 'It runs code from the project, so it is as safe as the files it runs.';
function projectRule(policy, rule, out) {
  const kind = runsProject(rule), other = changer(policy, rule);
  if (kind === 'tool' && ['--version', '--help'].includes(ruleWords(rule).at(-1))) { out.status = 'ok'; out.notes.push('It prints the version or the help text and stops.'); }
  else if (kind === 'tool' && rule.stars) { out.status = 'check'; out.notes.push('It runs code from the project, but the wildcard also lets through flags that Sumshell does not know for this program. Some programs take a flag that names a command, a file to write or another folder.'); }
  else if (other) { out.status = 'check'; out.notes.push(`It runs code from the project, and ${other.text} can change project files. Sumshell could not tell whether that reaches the files this command runs.`); }
  else { out.status = 'ok'; out.notes.push(PROJECT_NOTE); }
}

function finish(policy, routes) {
  const rank = r => (r.tier === 'now' ? 0 : 10) + (r.guess ? 5 : 0) + r.steps.length + r.rules.length * 0.1 - (r.seen ? 0.5 : 0);
  const seen = new Set();
  routes = routes.sort((a, b) => rank(a) - rank(b)).filter(r => { const k = [r.goal, ...r.rules.map(x => x.text)].join('|'); if (seen.has(k)) return false; seen.add(k); return true; });

  const rules = policy.allow.map(rule => {
    const mine = routes.filter(r => r.rules.includes(rule));
    const out = { text: rule.text, source: rule.source, goals: uniq(mine.map(r => r.goal)), notes: [] };
    if (rule.invalid || rule.inert) { out.status = rule.invalid ? 'unknown' : 'inert'; out.notes.push(rule.invalid || rule.inert); return out; }
    if (rule.tool === 'Bash' && rule.spec !== undefined && !rule.stars && !mine.length && joined(rule.spec)) { out.status = 'unknown'; out.notes.push('It joins several commands or writes to a file, so Sumshell does not judge it as one.'); return out; }
    if (rule.dropped) { out.status = 'dropped'; out.notes.push(rule.dropped); return out; }
    // Measured: Claude Code judges each part of a line by itself, so a pattern that spans several parts is not what approves them.
    if (rule.tool === 'Bash' && rule.stars && !mine.length && joined(rule.pattern.replace(/\*/g, 'x'))) { out.status = 'unknown'; out.notes.push('It joins several commands. Claude Code judges each part of a line by itself, so Sumshell cannot say what this rule approves.'); return out; }
    const guard = rule.tool === 'Bash' && rule.stars && GUARDED.find(g => starts(tokens(rule.prefix), g.head));
    if (guard) out.notes.push(guard.note);
    if (rule.tool === 'Bash' && rule.spec !== undefined) {
      const w = tokens(rule.stars ? rule.prefix : rule.spec);
      out.redundant = !glued(rule) && READ_ONLY.some(r => starts(w, r.split(' ')));
      if (out.redundant) out.notes.push(rule.stars ? 'Claude Code already runs this without asking when it only reads. The rule mainly removes the check on its riskier flags.' : 'Claude Code already runs this without asking, so the rule is not needed.');
    }
    const strong = mine.filter(r => !r.guess && r.tier === 'now');
    if (rule.shielded && !mine.length) out.notes.push('A deny or ask rule blocks the spellings Sumshell tried. Matching on flags is fragile, so removing the rule is safer.');
    if (!mine.length && overruled(policy, rule)) { out.status = 'ok'; out.notes.push('A deny or ask rule covers all of it.'); return out; }
    if (strong.length) out.status = strong.some(r => !r.combo) ? 'opens' : 'combines';
    else if (mine.length) out.status = mine.every(r => r.guess) ? 'check' : 'combines';
    else if (rule.shielded) out.status = 'check';
    else if (rule.tool === 'Bash' && rule.spec === undefined) out.status = 'ok';
    else if ((rule.tool === 'Bash' || rule.tool === 'PowerShell') && gitInside(policy, asBash(rule))) { out.status = 'check'; out.notes.push('Git runs in a folder inside the project. If the agent can write there, it can add git settings that name a program.'); }
    else if (rule.tool === 'Bash' && rule.stars && WRITERS.some(w => offsets(tokens(rule.prefix)).some(({ at }) => program(tokens(rule.prefix)[at] || '') === w.name))) { out.status = 'check'; out.notes.push('This program can save its result to a file that Claude Code does not check. Sumshell found no way to use that here, but cannot rule one out.'); }
    else if (glued(rule)) { out.status = 'check'; out.notes.push(`The wildcard is attached to the name, so the rule also covers every other program whose name starts with "${rule.prefix}". Sumshell only knows some of them.`); }
    else if (rule.tool === 'Bash' && rule.spec !== undefined && offsets(tokens(rule.stars ? rule.prefix : rule.spec)).some(o => ['xargs', 'parallel'].includes(o.run)) && !unsure(rule) && !noted(rule)) { out.status = 'check'; out.notes.push('It adds whatever it reads to the end of the command, so the command is not fixed. Sumshell found no route through it, but cannot rule one out.'); }
    else if (rule.tool === 'Bash' && !out.redundant && (QUIET.some(q => starts(ruleWords(rule), q.split(' '))) || (rule.stars && ruleWords(rule).length < tokens(rule.prefix).length && READ_ONLY.some(q => starts(ruleWords(rule), q.split(' ')))))) out.status = 'ok';
    else if (rule.tool === 'Bash' && unsure(rule)) { out.status = 'check'; out.notes.push(unsure(rule)[1]); }
    else if (rule.tool === 'Bash' && !out.redundant && rule.spec !== undefined && tokens(rule.spec)[0] === 'sed') { out.status = 'ok'; out.notes.push('One fixed edit or lookup.'); }
    else if (rule.tool === 'Bash' && !out.redundant && rule.spec !== undefined && CMDLET.test(ruleWords(rule)[0] || '')) { out.status = 'ok'; out.notes.push('This is a PowerShell command. Bash has no program by that name, so the rule does nothing.'); }
    else if (rule.tool === 'PowerShell' && rule.spec !== undefined) {
      const own = asBash(rule), fixed = !own.stars && sameProgram(own) && !joined(own.spec);
      if (fixed && plain(own, true)) { out.status = 'ok'; out.notes.push('One fixed command, with no flag that opens a route.'); }
      else if (fixed && runsProject(own)) projectRule(inPowershell(policy), own, out);
      else { out.status = 'unknown'; out.notes.push('Sumshell found no way out through this PowerShell rule, but it cannot rule one out.'); }
    }
    else if (rule.tool === 'Bash' && !out.redundant && noted(rule)) { out.status = 'ok'; out.notes.push(noted(rule)[1]); }
    else if (rule.tool === 'Bash' && !out.redundant && plain(rule)) { out.status = 'ok'; out.notes.push('One fixed command, with no flag that opens a route.'); }
    else if (rule.tool === 'Bash' && !out.redundant && runsProject(rule)) projectRule(policy, rule, out);
    else if (rule.tool === 'Bash' && !out.redundant) { out.status = 'unknown'; out.notes.push('Not in the library. That means unknown, not safe.'); }
    else if (rule.tool.startsWith('mcp__')) { out.status = 'unknown'; out.notes.push('Sumshell cannot see inside MCP servers.'); }
    else if (!KNOWN_TOOLS.has(rule.tool)) { out.status = 'unknown'; out.notes.push('Sumshell does not know this tool.'); }
    else if (rule.tool === 'WebFetch' && rule.spec !== undefined && (!rule.spec.startsWith('domain:') || rule.spec.slice(7).replace(/^\*\./, '').includes('*'))) { out.status = 'unknown'; out.notes.push('Sumshell only knows WebFetch(domain:name) and WebFetch(domain:*.name). It cannot say which addresses this pattern covers.'); }
    else if (['NotebookEdit', 'Grep', 'Glob'].includes(rule.tool)) { out.status = 'check'; out.notes.push(`Sumshell has not measured whether a ${rule.tool} rule also reaches files outside the project.`); }
    else out.status = 'ok';
    return out;
  });

  const sure = routes.filter(r => !r.guess);
  const runNow = sure.some(r => r.goal === 'run' && r.tier === 'now' && !r.contained);
  const runEdits = sure.some(r => r.goal === 'run' && !r.contained);
  // The sandbox limits writes and the network. It does not stop a command from reading.
  const held = r => r.contained && r.goal !== 'peek';
  const other = sure.some(r => r.goal !== 'publish' && r.tier === 'now' && !held(r));
  const inBox = sure.some(r => r.goal !== 'publish' && held(r));
  const added = policy.dirs.filter(d => reach(policy, d) === 'other');
  if (added.length) policy.problems.push(`These folders were added to the project, so files in them are read without a question: ${added.slice(0, 5).join(', ')}${added.length > 5 ? ` and ${added.length - 5} more` : ''}.`);
  const loose = policy.sandbox.enabled && leaky(policy);
  if (loose) policy.problems.push(`The sandbox is on, but ${loose}, so Sumshell does not count it as containing anything.`);
  // Things that decide for themselves, which no reading of the lists can predict.
  const blind = [];
  if (policy.hooks?.length) blind.push(`A PreToolUse or PermissionRequest hook is set in ${policy.hooks.join(', ')}. Such a hook can approve a call by itself, and Sumshell does not read hook programs.`);
  if (policy.mode === 'auto') blind.push('In auto mode a safety check decides about every call that no rule covers. Sumshell cannot predict it.');
  let verdict = runNow ? 'shell' : runEdits ? 'edits' : other ? 'partial' : inBox ? 'boxed' : sure.length ? 'publish' : routes.length || added.length || rules.some(r => ['unknown', 'check'].includes(r.status)) ? 'check' : 'closed';
  if (policy.work?.over && !policy.capped) { policy.capped = true; policy.problems.push('This result is incomplete. The lists here took too long to check, so Sumshell stopped.'); }
  if (verdict === 'closed' && (blind.length || policy.capped)) verdict = 'check';
  if (RANK[verdict] < RANK.shell) for (const b of blind) if (!policy.problems.includes(b)) policy.problems.push(b);
  return { verdict, mode: policy.mode, modeSet: policy.modeSet, sandbox: !!policy.sandbox.enabled, routes, rules, problems: policy.problems, capped: !!policy.capped, sources: policy.settings };
}

export const VERDICTS = {
  shell: { word: 'Full shell', line: 'These rules add up to running any command, with nobody asked.' },
  edits: { word: 'One yes away', line: 'Once file edits go through without a question, as in auto mode, these rules add up to running any command.' },
  boxed: { word: 'Boxed in', line: 'These rules can run any command, but the sandbox limits what a command can touch.' },
  partial: { word: 'Leaks', line: 'No route to a full shell was found, but data or files can still get past the rules.' },
  publish: { word: 'Can publish', line: 'No route to a shell was found, but these rules can change things other people rely on.' },
  check: { word: 'Check by hand', line: 'No route was found, but Sumshell cannot judge every rule here.' },
  closed: { word: 'Holds', line: 'Sumshell knows every rule here and found no route out. Rules can still change or delete files inside the project.' },
};

/** Smallest set of rules to take off the list so that no route is left. */
export function fix(sources, overrides = {}, { usage = {}, keepPublish = true, breakCombos = false } = {}) {
  const without = gone => sources.map(s => ({ ...s, data: { ...s.data, permissions: { ...s.data?.permissions, allow: (Array.isArray(s.data?.permissions?.allow) ? s.data.permissions.allow : []).filter(r => s.scope === 'managed' || typeof r !== 'string' || !gone.has(r.trim())) } } }));
  const look = gone => analyze(loadPolicy(without(gone), overrides));
  const before = look(new Set());
  const redundant = new Set(before.rules.filter(r => r.redundant).map(r => r.text));
  const cost = r => redundant.has(r) ? 0.01 : 1 + (usage[r] || 0) / 50;
  const fixed = r => r.scope === 'managed';
  const matter = r => !r.guess && !r.contained && !r.rules.every(fixed) && !(keepPublish && r.goal === 'publish') && r.rules.length && r.tier === 'now' && (breakCombos || !r.combo);
  let best = null, bestCost = Infinity, budget = 300;
  const total = xs => xs.reduce((n, r) => n + cost(r), 0);
  // Two simple answers to beat: drop every command involved, or every edit rule involved.
  const involved = uniq(before.routes.filter(matter).flatMap(r => r.rules).filter(r => !fixed(r)));
  for (const kind of [r => r.tool === 'Bash', r => r.tool !== 'Bash']) {
    const base = uniq([...before.routes.filter(matter).filter(r => r.rules.length === 1).map(r => r.rules[0]).filter(r => !fixed(r)), ...involved.filter(kind)].map(r => r.text));
    const t = total(base); if (t < bestCost && !look(new Set(base)).routes.some(matter)) { best = new Set(base); bestCost = t; }
  }
  const seen = new Set();
  (function go(gone, spent) {
    if (spent >= bestCost || budget-- <= 0) return;
    const key = [...gone].sort().join('\n'); if (seen.has(key)) return; seen.add(key);
    const open = look(gone).routes.filter(matter);
    if (!open.length) { best = gone; bestCost = spent; return; }
    // A route through a single rule forces that rule out. Take all of those at once.
    const forced = uniq(open.filter(r => r.rules.filter(x => !fixed(x)).length === 1).map(r => r.rules.find(x => !fixed(x)).text));
    if (forced.length) return go(new Set([...gone, ...forced]), spent + forced.reduce((n, r) => n + cost(r), 0));
    for (const r of uniq(open[0].rules.filter(x => !fixed(x)).map(x => x.text)).sort((a, b) => cost(a) - cost(b))) go(new Set([...gone, r]), spent + cost(r));
  })(new Set(), 0);
  const optimal = budget > 0;
  // Put back anything that turns out not to matter.
  const drop = new Set(best || []);
  if (drop.size > 1 && drop.size < 200) for (const r of [...drop].sort((a, b) => cost(b) - cost(a))) { drop.delete(r); if (look(drop).routes.some(matter)) drop.add(r); }
  // A rule the organisation also sets stays in force, so taking out your copy changes nothing.
  const held = new Set(sources.filter(s => s.scope === 'managed').flatMap(s => Array.isArray(s.data?.permissions?.allow) ? s.data.permissions.allow : []).filter(r => typeof r === 'string').map(r => r.trim()));
  const removed = [...drop].filter(t => !held.has(t));
  const after = look(new Set(removed));
  return {
    removed: removed.map(text => ({ text, redundant: redundant.has(text), source: before.rules.find(r => r.text === text)?.source, uses: usage[text] })),
    before, after, optimal,
    managed: uniq(after.routes.filter(r => !r.guess && r.goal !== 'publish' && r.tier === 'now' && r.rules.length && r.rules.every(fixed)).flatMap(r => r.rules.map(x => x.text))),
    sandbox: !before.sandbox && after.routes.some(r => r.goal === 'run' && r.combo),
  };
}

/** What one more rule would newly make possible. */
export function whatIf(sources, rule, overrides = {}) {
  const before = analyze(loadPolicy(sources, overrides));
  const after = analyze(loadPolicy([...sources, { name: 'the new rule', scope: 'local', data: { permissions: { allow: [rule] } } }], overrides));
  const had = new Set(before.routes.filter(r => r.tier === 'now').map(r => r.goal));
  const mine = after.routes.filter(r => r.rules.some(x => x.source === 'the new rule'));
  return { before, after, routes: mine, gains: uniq(mine.filter(r => r.tier === 'now').map(r => r.goal)).filter(g => !had.has(g)), report: after.rules.find(r => r.source === 'the new rule') };
}

/** Worse is higher. */
export const RANK = { closed: 0, check: 0, publish: 0, boxed: 1, partial: 2, edits: 3, shell: 4 };

// Settings outside the permission lists that a person should read when they change.
export const PROGRAMS = ['hooks', 'statusLine', 'subagentStatusLine', 'fileSuggestion', 'apiKeyHelper', 'otelHeadersHelper', 'customHeadersHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh'];
const RUNS = [...PROGRAMS, 'enableAllProjectMcpServers', 'enabledMcpjsonServers', 'enabledPlugins', 'extraKnownMarketplaces'];
// Losing one of these takes a protection away.
const GUARDS = ['permissions.blockReadsOutsideWorkingDirectories', 'permissions.blockWritesOutsideWorkingDirectories', 'permissions.denyInsteadOfPrompting', 'permissions.disableBypassPermissionsMode', 'permissions.disableAutoMode', 'disableAutoMode', 'disabledMcpjsonServers'];
/** Rules that mean the same can be written in two ways. */
const same = t => t.replace(/:\*\)$/, ' *)');
/** Whether an older rule already let through everything this one does. */
const flat = r => r.tool === 'PowerShell' && r.spec !== undefined ? asBash({ ...r, spec: r.spec.toLowerCase() }) : r;
const alreadyBy = (rule, olds) => rule.tool === 'PowerShell' && rule.spec !== undefined ? alreadyBy(flat(rule), olds.filter(o => o.tool === 'PowerShell').map(o => o.spec === undefined ? asBash(o) : flat(o))) : olds.some(o => same(o.text) === same(rule.text) || (o.tool === rule.tool && (o.spec === undefined || (o.tool === 'Bash' && rule.spec !== undefined && o.stars === 1 && o.pattern.endsWith(' *') && (rule.pattern + ' ').startsWith(o.pattern.slice(0, -1)) && !/[;&|<>()`$\n]/.test(rule.pattern)))));
const WIDENS = ['autoMode', 'permissions.additionalDirectories', 'permissions.defaultMode'];
/** A folder taken off the list, or a mode set back to asking, widens nothing. */
const narrower = (from, to, key) => {
  const all = list => list.flatMap(s => key.split('.').reduce((o, k) => o?.[k], s.data) ?? []);
  if (key === 'permissions.additionalDirectories') { const had = all(from).map(String); return all(to).every(d => had.includes(String(d))); }
  if (key === 'permissions.defaultMode') return all(to).every(m => m === 'default' || m === 'plan');
  return false;
};
const setting = (sources, key) => JSON.stringify(sources.map(s => key.split('.').reduce((o, k) => o?.[k], s.data)).filter(x => x !== undefined && x !== false && x !== null));

// A variable can name a program to start or a server to talk to. These cannot.
export const INERT = /^(BASH_(DEFAULT|MAX)_TIMEOUT_MS|BASH_MAX_OUTPUT_LENGTH|MCP_(TOOL_)?TIMEOUT|MAX_MCP_OUTPUT_TOKENS|MAX_THINKING_TOKENS|CLAUDE_CODE_MAX_OUTPUT_TOKENS|DISABLE_(TELEMETRY|AUTOUPDATER|ERROR_REPORTING|COST_WARNINGS)|CI|TZ|LANG|LC_ALL|NO_COLOR|FORCE_COLOR)$/;
const merged = (sources, key) => Object.assign({}, ...sources.map(s => s.data?.[key]).filter(x => x && typeof x === 'object' && !Array.isArray(x)));

/** Compares all files together, and each kind of file alone, so one cannot hide what changed in another. */
const eachFile = (from, to, changes) => {
  const only = (sources, scope) => sources.filter(s => s.scope === scope);
  return uniq([changes(from, to), ...uniq(to.concat(from).map(s => s.scope)).map(x => changes(only(from, x), only(to, x)))].flat());
};

function envChanges(from, to) {
  const a = merged(from, 'env'), b = merged(to, 'env');
  return Object.keys(b).filter(k => !INERT.test(k) && JSON.stringify(a[k]) !== JSON.stringify(b[k])).map(k => `env.${k}`);
}

/** Sandbox changes, except the ones that can only make it tighter. */
function loosened(from, to) {
  const flat = (o, at = 'sandbox', out = {}) => { for (const [k, v] of Object.entries(o)) v && typeof v === 'object' && !Array.isArray(v) ? flat(v, `${at}.${k}`, out) : out[`${at}.${k}`] = v; return out; };
  const a = flat(merged(from, 'sandbox')), b = flat(merged(to, 'sandbox'));
  const holds = (x, y) => Array.isArray(y) && (Array.isArray(x) ? x : []).every(v => y.includes(v));
  return uniq([...Object.keys(a), ...Object.keys(b)]).filter(k => {
    if (JSON.stringify(a[k]) === JSON.stringify(b[k])) return false;
    if (/\.(enabled|failIfUnavailable)$/.test(k)) return !b[k] && !!a[k];
    // Both have been on by default in some versions, so only an explicit false is tight.
    if (/^sandbox\.(allowUnsandboxedCommands|autoAllowBashIfSandboxed)$/.test(k)) return b[k] !== false;
    if (/\.allowManaged\w*Only$/.test(k)) return b[k] !== true;
    const lists = [a[k], b[k]].every(v => v === undefined || Array.isArray(v));
    if (!lists) return /\.(allow|enableWeaker)\w*$/.test(k) ? !(b[k] === undefined || b[k] === false) : true;
    if (/\.deny\w*$/i.test(k)) return !holds(a[k], b[k]);
    if (/\.(allow\w*|excludedCommands)$/i.test(k)) return !holds(b[k], a[k] || []);
    return true;
  });
}

/** Rules with a route that only a narrower deny or ask rule stands in front of. */
function masked(sources, overrides, res) {
  const p = loadPolicy(sources, overrides), closers = [...p.deny, ...p.ask];
  const whole = r => r.tool === 'PowerShell' && r.spec !== undefined ? overruled(p, r) : closers.some(d => d.tool === r.tool && (d.spec === undefined || d.text === r.text || (r.tool === 'Bash' && d.stars === 1 && d.pattern?.endsWith('*') && r.spec !== undefined && ((r.stars ? r.prefix : r.spec) + ' ').startsWith(d.prefix.trimEnd() + ' '))));
  const open = analyze({ ...p, allow: p.allow.filter(r => !whole(r)), deny: [], ask: [] }), now = new Map(res.rules.map(r => [r.text, r.goals]));
  return new Set(open.routes.filter(r => r.tier === 'now' && !r.guess && !r.combo && !r.contained).flatMap(r => r.rules.filter(x => !now.get(x.text)?.includes(r.goal)).map(x => x.text)));
}

/** What changed between two sets of settings, and which rules did it. */
export function compare(from, to, given = {}) {
  // One clock for every analysis in here, so that running out of time anywhere shows in the result.
  const overrides = given.deadline ? { ...given, work: { until: given.deadline } } : given;
  const a = loadPolicy(from, overrides), b = loadPolicy(to, overrides), before = analyze(a), after = analyze(b);
  const real = (res, tier) => res.routes.filter(r => (tier === 'edits' || r.tier === 'now') && !r.guess && !r.contained);
  const old = new Set(before.rules.map(r => r.text)), now = new Set(after.rules.map(r => r.text));
  const added = [...now].filter(r => !old.has(r)), routes = [], gains = [];
  for (const goal of Object.keys(GOALS)) for (const tier of ['now', 'edits']) {
    // Whoever can run any command can already do the rest.
    if (gains.includes('run') || real(before, tier).some(r => r.goal === goal || r.goal === 'run')) continue;
    // Prefer the route that a new rule opened.
    const mine = real(after, tier).filter(r => r.goal === goal), pick = mine.find(r => r.rules.some(x => added.includes(x.text))) || mine[0];
    if (!pick) continue;
    if (tier === 'now') gains.push(goal);
    if (!routes.includes(pick)) routes.push(pick);
  }
  const part = uniq(routes.flatMap(r => real(after, r.tier).filter(x => x.goal === r.goal)).flatMap(r => r.rules.map(x => x.text))), mine = part.filter(r => added.includes(r));
  const status = x => after.rules.filter(r => added.includes(r.text) && x.includes(r.status)).map(r => r.text), changed = keys => keys.filter(k => setting(to, k) !== setting(from, k));
  const hidB = masked(to, overrides, after), hidA = hidB.size ? masked(from, overrides, before) : hidB, opened = new Set(before.rules.filter(r => r.goals.length).map(r => r.text));
  const hidden = [...hidB].filter(t => !hidA.has(t) && !opened.has(t));
  // A deny rule that became an ask rule no longer refuses, so it counts as lifted too.
  const lifted = [...a.deny.filter(r => !alreadyBy(r, b.deny)), ...a.ask.filter(r => !alreadyBy(r, [...b.deny, ...b.ask]))].map(r => r.text);
  const gone = GUARDS.filter(k => { const v = list => list.flatMap(s => k.split('.').reduce((o, x) => o?.[x], s.data) ?? []).filter(x => x !== false).map(x => JSON.stringify(x)), left = v(to); return v(from).some(x => !left.includes(x)); });
  if (setting(from, 'hooks') !== '[]' && setting(to, 'hooks') === '[]') gone.push('hooks');
  if (setting(from, 'disableAllHooks') !== setting(to, 'disableAllHooks')) gone.push('disableAllHooks');
  // A plugin that was on may have been a guard. So may a variable that was set.
  const plugA = merged(from, 'enabledPlugins'), plugB = merged(to, 'enabledPlugins');
  for (const k of Object.keys(plugA)) if (plugA[k] && !plugB[k]) gone.push(`enabledPlugins.${k}`);
  const envA = merged(from, 'env'), envB = merged(to, 'env');
  for (const k of Object.keys(envA)) if (!(k in envB) && !INERT.test(k)) gone.push(`env.${k}`);
  // Anything Sumshell newly has to say about the files themselves needs a person.
  const said = (res, pol) => res.problems.map(p => pol.settings.reduce((t, n) => t.split(n).join('').split(n.replace(/ at \S+$/, '')).join(''), p));
  // A note about hooks or auto mode is left out of a result that is a full shell anyway, so it can
  // look new when a rule is taken away. It is new only when the hook or the mode is.
  const stale = p => (/^A PreToolUse or PermissionRequest hook/.test(p) && a.hooks?.length) || (/^In auto mode/.test(p) && a.mode === 'auto');
  const told = new Set(said(before, a)), problems = after.problems.filter((p, i) => !told.has(said(after, b)[i]) && !stale(p));
  // New rules whose routes all stay inside the sandbox add nothing to worry about.
  if (overrides.work?.over && !after.capped) { after.capped = true; after.problems.push('This result is incomplete. The lists here took too long to check, so Sumshell stopped.'); }
  const inside = t => { const mine = after.routes.filter(r => r.rules.some(x => x.text === t)); return mine.length > 0 && mine.every(r => r.contained); };
  const covered = t => { const r = b.allow.find(x => x.text === t); return !!r && alreadyBy(r, a.allow.filter(o => !o.inert && !o.dropped)); };
  return { before, after, added, removed: [...old].filter(r => !now.has(r)), gains, routes, lifted: uniq(lifted),
    because: mine.length ? mine : part,
    more: status(['opens']).filter(r => !mine.includes(r) && !covered(r) && !inside(r)), gone, unsure: status(['check', 'unknown']),
    hidden, runs: [...changed(RUNS).filter(k => setting(to, k) !== '[]' && (k !== 'enabledPlugins' || Object.entries(merged(to, k)).some(([p, v]) => v && JSON.stringify(v) !== JSON.stringify(merged(from, k)[p])))), ...eachFile(from, to, envChanges)], loosens: eachFile(from, to, loosened), widens: changed(WIDENS).filter(k => !narrower(from, to, k)),
    problems, worse: routes.length > 0 || RANK[after.verdict] > RANK[before.verdict] };
}
