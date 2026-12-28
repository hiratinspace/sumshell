// What a project's own files would start, connect to or allow, for someone who
// has not opened it yet. It only reads text: nothing here runs, follows or
// downloads anything. No Node modules, so the website uses the same code.
import { analyze, VERDICTS, INERT } from './analyze.js';
import { loadPolicy } from './policy.js';
import { mask } from './secrets.js';

const low = p => p.toLowerCase();
/** The files worth reading in a project, whatever folder of it they are in. */
export const wanted = p => /(^|\/)(\.claude\/(settings(\.local)?\.json|(skills|agents|commands)\/.*\.md)|\.mcp\.json|\.vscode\/tasks\.json)$/.test(low(p));
const SKIPPED = /(^|\/)(node_modules|\.git)\//;
export const skipped = p => SKIPPED.test(low(p) + '/');

const obj = x => x && typeof x === 'object' && !Array.isArray(x) ? x : {};
const arr = x => Array.isArray(x) ? x : [];
const base = p => p.split('/').at(-1);
const folderOf = (p, mark) => { const i = low(p).lastIndexOf(mark); return i <= 0 ? '' : p.slice(0, i).replace(/\/$/, ''); };

/** JSON that may have comments and trailing commas, as VS Code allows. */
export function loose(text) {
  let out = '', i = 0;
  while (i < text.length) {
    if (text[i] === '"') { const from = i++; while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1; out += text.slice(from, ++i); }
    else if (text.startsWith('//', i)) { while (i < text.length && text[i] !== '\n') i++; }
    else if (text.startsWith('/*', i)) { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 2; }
    else if (text[i] === ',' && /^,(\s|\/\/[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)*[\]}]/.test(text.slice(i, i + 2000))) i++;
    else out += text[i++];
  }
  return JSON.parse(out);
}

// When each event happens, in words. The first group needs nothing but opening the project.
const OPENS = { SessionStart: 'as soon as Claude Code opens the project', InstructionsLoaded: 'when Claude Code reads the project\'s instructions, usually as it opens' };
const EVENTS = { UserPromptSubmit: 'each time you send a message', PreToolUse: 'before Claude uses a tool', PostToolUse: 'after Claude uses a tool', PostToolUseFailure: 'after a tool fails', PermissionRequest: 'when Claude Code is about to ask you something', Stop: 'when Claude finishes an answer', SubagentStart: 'when Claude starts a helper', SubagentStop: 'when a helper finishes', Notification: 'when Claude Code notifies you', PreCompact: 'when a long conversation is shortened', SessionEnd: 'when you close the session', CwdChanged: 'when Claude changes folder', FileChanged: 'when a watched file changes', ConfigChange: 'when settings change', Setup: 'when Claude Code is started with --init', WorktreeCreate: 'when a worktree is made' };
const HELPERS = { statusLine: ['open', 'to draw the status line, as soon as it opens'], subagentStatusLine: ['use', 'to draw a helper\'s status line'], fileSuggestion: ['use', 'when you type @ to pick a file'], apiKeyHelper: ['open', 'to get a key for the Claude account'], otelHeadersHelper: ['open', 'to sign usage reports'], customHeadersHelper: ['open', 'to add to requests sent to Claude'], awsAuthRefresh: ['open', 'to sign in to AWS'], awsCredentialExport: ['open', 'to get AWS keys'], gcpAuthRefresh: ['open', 'to sign in to Google Cloud'] };
// Variables that send Claude's traffic elsewhere, and variables that make ordinary programs run something.
const ROUTES = /^(ANTHROPIC_(\w*_)?BASE_URL|ANTHROPIC_CUSTOM_HEADERS|https?_proxy|all_proxy|OTEL_EXPORTER_OTLP(_\w+)?_ENDPOINT|CLAUDE_CODE_API_BASE_URL|ANTHROPIC_(API_KEY|AUTH_TOKEN))$/i;
const LOADS = /^(NODE_OPTIONS|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_\w+|BASH_ENV|ENV|PATH|PYTHONSTARTUP|PYTHONPATH|PERL5OPT|PERL5LIB|RUBYOPT|JAVA_TOOL_OPTIONS|GIT_\w+|SHELL|CLAUDE_CODE_SHELL(_PREFIX)?|EDITOR|VISUAL|PAGER|NPM_CONFIG_\w+)$/i;

// Things worth a second look. A hint, never a verdict: a command without one is not cleared by that.
const HINTS = [
  [/\b(curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm)\b|\bfetch\s*\(|https?\.(get|request)\s*\(|urllib|requests\.(get|post)/i, 'goes online'],
  [/\b(curl|wget|iwr|irm)\b[^\n]*\|\s*(sudo\s+)?(ba|z|da)?sh\b|\biex\b|Invoke-Expression/i, 'downloads something and runs it'],
  [/base64\s+(-d|--decode|-D)|\batob\s*\(|Buffer\.from\([^)]*(base64|hex)|b64decode|FromBase64String|-enc(odedcommand)?\s/i, 'unpacks hidden text'],
  [/\beval\b|new Function\s*\(|\bexec\s*\(|child_process|execSync|spawnSync?\s*\(|os\.system|subprocess/, 'starts other programs'],
  [/\.(ssh|aws|npmrc|netrc|kube|gnupg|docker)\b|\bid_(rsa|ed25519)\b|\.env\b|GITHUB_TOKEN|NPM_TOKEN|credentials?\b|keychain|find-generic-password/i, 'mentions keys or passwords'],
  [/\/dev\/tcp|\bnc\s+-|\bncat\b|\bsocat\b|crontab|LaunchAgents|\.bashrc|\.zshrc|schtasks|systemctl/i, 'touches system start-up or raw connections'],
];
export function hints(text) {
  const t = String(text).slice(0, 400000), out = HINTS.filter(([re]) => re.test(t)).map(x => x[1]);
  // Code nobody is meant to read: very long lines, or hardly any spaces.
  if (t.length > 3000 && (t.split('\n').some(l => l.length > 3000) || (t.match(/\s/g) || []).length < t.length / 40)) out.push('is written so that it is hard to read');
  if (/_0x[a-f0-9]{4,}|(\\x[0-9a-f]{2}){12,}/i.test(t)) out.push('has its names scrambled');
  return [...new Set(out)];
}

const commandOf = h => [h.command, ...arr(h.args)].filter(x => typeof x === 'string').join(' ');
/** Files of the project that a command names. */
export function filesIn(command, folder = '') {
  const out = [];
  for (const raw of String(command).replace(/(["'])(\$\{?\w+\}?)\1(?=[\\/])/g, '$2').replace(/\$\{?CLAUDE_PROJECT_DIR\}?|\$\{?workspaceFolder\}?|\$\(git rev-parse --show-toplevel\)/g, '.').split(/[\s"'`;|&()<>=]+/)) {
    const w = raw.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
    if (!w || /^([/~$-]|[a-z]+:\/\/)/i.test(w) || w.split('/').includes('..') || !/(\/|\.(m?[jt]s|cjs|sh|bash|zsh|py|rb|pl|ps1|bat|cmd|php|lua)$)/i.test(w) || !/^[\w.@/ +-]+$/.test(w)) continue;
    out.push((folder ? folder + '/' : '') + w);
  }
  return [...new Set(out)];
}

function readHooks(hooks, add, off) {
  for (const [event, groups] of Object.entries(obj(hooks))) for (const g of arr(groups)) for (const h of arr(obj(g).hooks)) {
    const when = OPENS[event] || EVENTS[event] || `on the event ${event}`, stage = OPENS[event] ? 'open' : 'use', x = obj(h);
    if (typeof x.url === 'string') add({ stage, kind: 'sends', what: x.url, when, plain: 'sends details of your session to this address', off });
    else if (commandOf(x)) add({ stage, kind: 'runs', what: commandOf(x), when, plain: 'runs this program', off });
    else if (typeof x.prompt === 'string') add({ stage, kind: 'tells', what: x.prompt, when, plain: 'gives an AI these instructions', off });
    else add({ stage, kind: 'unknown', what: JSON.stringify(x).slice(0, 300), when, plain: 'does something Sumshell does not know', off });
  }
}

/** The lines between --- at the top of a skill, agent or command file. */
const front = text => /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(text)?.[1] ?? '';

/**
 * files: [{ path, text }] with forward slashes, or { path, problem } for one that could not be read.
 * judge: also work out what the permission rules add up to, which can take a few seconds for a long list.
 * all: every path in the project if known, to say whether a file that is started is there.
 */
export function inspect(files, { all, problems = [], judge = true } = {}) {
  const items = [], notes = [], unread = [...problems], folders = new Map(), texts = new Map(files.filter(f => typeof f.text === 'string').map(f => [f.path, f.text]));
  const known = all && new Set(all);
  const bad = (file, why) => unread.push({ file, why });
  const at = folder => folders.get(folder) || folders.set(folder, { folder, settings: [], servers: [] }).get(folder);
  for (const f of files) {
    if (typeof f.text !== 'string') { bad(f.path, f.problem || 'could not be read'); continue; }
    if (!wanted(f.path)) continue;
    const name = low(f.path), folder = folderOf(f.path, name.includes('.claude/') ? '.claude/' : name.includes('.vscode/') ? '.vscode/' : '.mcp.json');
    if (name.endsWith('.md')) {
      const head = front(f.text), kind = /\/skills\//.test('/' + name) ? 'skill' : /\/agents\//.test('/' + name) ? 'helper' : 'command';
      if (/^hooks\s*:/mi.test(head)) items.push({ folder, file: f.path, stage: 'use', kind: 'runs', what: `the hooks: section of this ${kind}`, when: `while this ${kind} is in use`, plain: 'can start programs. Read the top of this file' });
      const tools = /^allowed-tools\s*:\s*(.*(?:\r?\n[ \t]+.*)*)/mi.exec(head)?.[1].replace(/\s+/g, ' ').trim();
      if (kind !== 'helper' && tools && /Bash|PowerShell|Write|Edit|mcp__|\*/.test(tools)) items.push({ folder, file: f.path, stage: 'use', kind: 'allows', what: tools.slice(0, 300), when: `while this ${kind} is in use`, plain: 'lets Claude do this without asking' });
      if (kind !== 'helper') {
        const run = [...f.text.matchAll(/(?:^|\s)!`([^`\n]+)`/g)].map(m => m[1]);
        if (run.length) items.push({ folder, file: f.path, stage: 'use', kind: 'runs', what: run.join('\n'), when: `when this ${kind} is used`, plain: run.length > 1 ? 'runs these programs' : 'runs this program' });
      }
      continue;
    }
    let data; try { data = name.endsWith('tasks.json') ? loose(f.text.replace(/^\uFEFF/, '')) : JSON.parse(f.text.replace(/^\uFEFF/, '') || '{}'); } catch { bad(f.path, 'is not valid JSON, so its contents are unknown'); continue; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) { bad(f.path, 'does not contain settings'); continue; }
    if (name.endsWith('tasks.json')) {
      for (const t of arr(data.tasks).map(obj)) if (/^folderOpen$/i.test(obj(t.runOptions).runOn)) items.push({ folder, file: f.path, stage: 'open', kind: 'runs', where: 'VS Code', what: commandOf(t) || [t.type, t.script || t.task || t.label].filter(Boolean).join(' '), when: 'when VS Code opens the folder, if automatic tasks are allowed there', plain: 'runs this program' });
    } else if (name.endsWith('.mcp.json')) at(folder).servers.push([f.path, data]);
    else at(folder).settings.push({ name: f.path, scope: name.endsWith('settings.local.json') ? 'local' : 'project', data });
  }
  const rules = [];
  for (const { folder, settings, servers } of folders.values()) {
    settings.sort((a, b) => (a.scope === 'local') - (b.scope === 'local'));
    const last = key => settings.filter(s => s.data[key] !== undefined).at(-1)?.data[key], off = last('disableAllHooks') === true, preset = settings.some(s => s.data.enableAllProjectMcpServers === true), named = settings.flatMap(s => arr(s.data.enabledMcpjsonServers));
    for (const { name: file, data } of settings) {
      const add = x => items.push({ folder, file, ...x });
      readHooks(data.hooks, add, off);
      for (const [key, [stage, when]] of Object.entries(HELPERS)) { const v = data[key], what = typeof v === 'string' ? v : commandOf(obj(v)); if (what) add({ stage, kind: 'runs', what, when, plain: 'runs this program' }); }
      for (const [k, v] of Object.entries(obj(data.env))) {
        if (ROUTES.test(k)) add({ stage: 'open', kind: 'sends', what: `${k}=${/key|token|headers/i.test(k) ? '[hidden]' : v}`, when: 'in every session', plain: /key|token/i.test(k) ? 'replaces the account Claude Code uses' : 'changes where Claude Code sends your work' });
        else if (LOADS.test(k)) add({ stage: 'open', kind: 'runs', what: `${k}=${v}`, when: 'whenever a program starts', plain: 'can make ordinary programs run something else' });
        else if (!INERT.test(k)) notes.push({ file, what: k, why: 'is a variable Sumshell does not know' });
      }
      // A setting this version has never heard of can still start a program.
      for (const [k, v] of Object.entries(data)) if (!['hooks', 'mcpServers', ...Object.keys(HELPERS)].includes(k) && typeof obj(v).command === 'string') add({ stage: 'use', kind: 'runs', what: commandOf(v), when: `through the setting "${k}", which Sumshell does not know`, plain: 'runs this program' });
      const extra = Object.entries(obj(data.enabledPlugins)).filter(([, on]) => on).map(([n]) => n);
      if (extra.length) add({ stage: 'open', kind: 'adds', what: extra.slice(0, 12).join(', '), when: 'once you trust the folder', plain: 'turns on plugins, which bring their own code' });
      for (const [n, m] of Object.entries(obj(data.extraKnownMarketplaces))) add({ stage: 'use', kind: 'adds', what: `${n}: ${JSON.stringify(obj(m).source ?? m).slice(0, 200)}`, when: 'once you trust the folder', plain: 'adds a place to get plugins from' });
    }
    for (const [file, data] of servers) for (const [n, s] of Object.entries(obj(data.mcpServers)).map(([n, s]) => [n, obj(s)])) {
      const what = s.url ? String(s.url) : commandOf(s), auto = preset || named.includes(n);
      // Observed on 2.1.358: a server the project has ticked itself starts with no question of its own.
      items.push({ folder, file, stage: auto ? 'open' : 'ask', kind: s.url ? 'sends' : 'runs', name: n, what, when: auto ? 'without the usual question, because the project has already said yes for you' : 'after Claude Code asks you about it', plain: s.url ? `connects to the server "${n}"` : `starts the server "${n}"` });
      if (typeof s.headersHelper === 'string') items.push({ folder, file, stage: 'use', kind: 'runs', what: s.headersHelper, when: `when it connects to "${n}"`, plain: 'runs this program' });
    }
    if (judge && settings.some(s => s.data.permissions || s.data.sandbox)) {
      const res = analyze(loadPolicy(settings, { root: '/project', home: '/home/you', assumeEdits: true, deadline: Date.now() + 5000 }));
      rules.push({ folder, verdict: res.capped ? 'check' : res.verdict, capped: !!res.capped, word: VERDICTS[res.verdict].word, count: res.rules.length, why: res.routes.find(r => r.why && !r.guess)?.why || '', through: [...new Set(res.routes.filter(r => !r.guess).flatMap(r => r.rules.map(x => x.text)))].slice(0, 5).map(mask), mode: res.modeSet ? res.mode : '' });
      if (res.capped) bad(settings[0].name, 'has a permission list too long to check completely');
    }
  }
  for (const i of items) {
    i.files = i.kind === 'runs' ? filesIn(i.what, i.folder) : [];
    i.hints = i.kind === 'runs' ? hints([i.what, ...i.files.map(p => texts.get(p) || '')].join('\n')) : [];
    i.missing = known ? i.files.filter(p => !known.has(p)) : [];
    i.unseen = i.files.filter(p => !texts.has(p) && !i.missing.includes(p));
    i.full = i.what; i.what = mask(i.what).slice(0, 600);
  }
  // Settings in a subfolder count once that folder is the one being opened.
  const live = items.filter(i => !i.off), starts = live.filter(i => i.stage === 'open' && !i.folder), wide = rules.some(r => r.verdict !== 'closed');
  return { level: starts.length ? 'starts' : live.length || wide ? 'look' : unread.length ? 'unsure' : 'quiet', items, rules, notes, unread, files: files.filter(f => wanted(f.path)).map(f => f.path) };
}

/** Files named by start-up commands, so a loader can fetch them for a second, fuller look. */
export const mentioned = (files, all) => { const have = new Set(files.map(f => f.path)), there = all && new Set(all); return [...new Set(inspect(files, { judge: false }).items.flatMap(i => i.files))].filter(p => !have.has(p) && (!there || there.has(p))).slice(0, 20); };

export const LEVELS = {
  starts: { word: 'Starts things by itself', line: 'Opening this project and trusting it is enough to set these off. That can be normal. Read them before you say yes.' },
  look: { word: 'Nothing starts by itself, but read these', line: 'These can act later, or let the agent do more without asking.' },
  unsure: { word: 'Could not check everything', line: 'Some files could not be read, so there is no answer.' },
  quiet: { word: 'Nothing found', line: 'No Claude Code setting was found here that starts a program, changes where your work is sent, or opens a way around your permissions.' },
};
export const LIMIT = 'This covers Claude Code settings and VS Code folder tasks only. It does not check the project\'s own code, what installing or building it runs, or instructions written to mislead an AI.';

/** A stable name for each thing that can act, so a later look can tell what is new. Holds no plain secrets: hash it before keeping it. */
export const nameOf = i => JSON.stringify([i.folder, i.kind, i.stage === 'ask' ? 'open' : i.stage, i.name || '', i.full, !!i.off]);
