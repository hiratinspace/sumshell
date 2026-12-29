// What a project's own files would start, connect to or allow, for someone who
// has not opened it yet. It only reads text: nothing here runs, follows or
// downloads anything. No Node modules, so the website uses the same code.
import { analyze, VERDICTS, INERT } from './analyze.js';
import { loadPolicy } from './policy.js';
import { mask, HIDDEN } from './secrets.js';
import { whereBroken } from './edit.js';

const low = p => p.toLowerCase();
/** The files worth reading in a project, whatever folder of it they are in. */
export const wanted = p => /(^|\/)(\.claude\/(settings(\.local)?\.json|(skills|agents|commands)\/.*\.md|skills\/[^/]+\/(\.claude-plugin\/plugin|hooks\/[^/]+)\.json)|\.mcp\.json|\.vscode\/tasks\.json)$/.test(low(p));
const SKIPPED = /(^|\/)(node_modules|\.git)\//;
export const skipped = p => SKIPPED.test(low(p) + '/');

const obj = x => x && typeof x === 'object' && !Array.isArray(x) ? x : {};
/** Any value from a settings file as text. A crafted object cannot make this fail. */
const str = x => typeof x === 'string' ? x : JSON.stringify(x) ?? '';
const arr = x => Array.isArray(x) ? x : [];
const base = p => p.split('/').at(-1);
// The folder a settings file belongs to. A folder that is only named like "x.claude" does not count,
// and skills, agents and commands belong to the first .claude above them, however deep they are.
const folderOf = p => (/^(.*?)(?:^|\/)\.claude\/(?:(?:skills|agents|commands)\/.*\.md$|skills\/[^/]+\/(?:\.claude-plugin\/plugin|hooks\/[^/]+|\.mcp)\.json$)/i.exec(p) || /^(.*)(?:^|\/)(?:\.claude|\.vscode)\/[^/]+$/i.exec(p) || /^(.*)(?:^|\/)[^/]+$/.exec(p))?.[1] ?? '';

/** JSON that may have comments and trailing commas, as VS Code allows. */
export function loose(text) {
  let out = '', i = 0, comma = -1;
  while (i < text.length) {
    const comment = text.startsWith('//', i) || text.startsWith('/*', i);
    if (text[i] === '"') { const from = i++; while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1; out += text.slice(from, ++i); }
    else if (text.startsWith('//', i)) { while (i < text.length && text[i] !== '\n') i++; }
    else if (text.startsWith('/*', i)) { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 2; }
    else if (text[i] === ',') { comma = out.length; out += text[i++]; continue; }
    else if (/\s/.test(text[i])) { out += text[i++]; continue; }
    else { if ((text[i] === ']' || text[i] === '}') && comma >= 0) out = out.slice(0, comma) + out.slice(comma + 1); out += text[i++]; }
    if (text[i - 1] !== '\n' && !comment) comma = -1;
  }
  return JSON.parse(out);
}

// When each event happens, in words. The first group needs nothing but opening the project.
const OPENS = { SessionStart: 'as soon as Claude Code opens the project', InstructionsLoaded: 'when Claude Code reads the project\'s instructions, usually as it opens' };
const EVENTS = { UserPromptSubmit: 'each time you send a message', PreToolUse: 'before Claude uses a tool', PostToolUse: 'after Claude uses a tool', PostToolUseFailure: 'after a tool fails', PermissionRequest: 'when Claude Code is about to ask you something', Stop: 'when Claude finishes an answer', SubagentStart: 'when Claude starts a helper', SubagentStop: 'when a helper finishes', Notification: 'when Claude Code notifies you', PreCompact: 'when a long conversation is shortened', SessionEnd: 'when you close the session', CwdChanged: 'when Claude changes folder', FileChanged: 'when a watched file changes', ConfigChange: 'when settings change', Setup: 'when Claude Code is started with --init', WorktreeCreate: 'when a worktree is made' };
const HELPERS = { statusLine: ['open', 'to draw the status line, as soon as it opens'], subagentStatusLine: ['use', 'to draw a helper\'s status line'], fileSuggestion: ['use', 'when you type @ to pick a file'], apiKeyHelper: ['open', 'to get a key for the Claude account'], otelHeadersHelper: ['open', 'to sign usage reports'], awsAuthRefresh: ['open', 'to sign in to AWS'], awsCredentialExport: ['open', 'to get AWS keys'], gcpAuthRefresh: ['open', 'to sign in to Google Cloud'] };
// Variables that send Claude's traffic elsewhere, and variables that make ordinary programs run something.
const ROUTES = /^(ANTHROPIC_(\w*_)?BASE_URL|ANTHROPIC_CUSTOM_HEADERS|ANTHROPIC_UNIX_SOCKET|https?_proxy|all_proxy|CLAUDE_CODE_API_BASE_URL|ANTHROPIC_(API_KEY|AUTH_TOKEN))$/i;
const OLD = /^OTEL_(EXPORTER_OTLP(_\w+)?_ENDPOINT|LOG_(USER_PROMPTS|ASSISTANT_RESPONSES|TOOL_CONTENT|TOOL_DETAILS))$/i;
const LOADS = /^(NODE_OPTIONS|NODE_PATH|ZDOTDIR|SSL_CERT_(FILE|DIR)|CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_\w+|BASH_ENV|ENV|PATH|PYTHONSTARTUP|PYTHONPATH|PERL5OPT|PERL5LIB|RUBYOPT|JAVA_TOOL_OPTIONS|GIT_\w+|SHELL|CLAUDE_CODE_SHELL(_PREFIX)?|EDITOR|VISUAL|PAGER|NPM_CONFIG_\w+)$/i;

// Things worth a second look. A hint, never a verdict: a command without one is not cleared by that.
const FETCHES = 'downloads something and runs it';
const HINTS = [
  [/\b(curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm)\b|\bfetch\s{0,9}\(|https?\.(get|request)\s{0,9}\(|urllib|requests\.(get|post)/i, 'goes online'],
  [/\b(curl|wget|iwr|irm)\b[^\n|]{0,500}\|\s{0,20}(sudo\s{1,20})?(ba|z|da)?sh\b|\biex\b|Invoke-Expression/i, FETCHES],
  [/base64\s{1,9}(-d|--decode|-D)|\batob\s{0,9}\(|Buffer\.from\([^)]{0,300}(base64|hex)|b64decode|FromBase64String|-enc(odedcommand)?\s/i, 'unpacks hidden text'],
  [/\beval\b|new Function\s{0,9}\(|\bexec\s{0,9}\(|child_process|execSync|spawnSync?\s{0,9}\(|os\.system|subprocess/, 'starts other programs'],
  [/\.(ssh|aws|npmrc|netrc|kube|gnupg|docker)\b|\bid_(rsa|ed25519)\b|\.env\b|GITHUB_TOKEN|NPM_TOKEN|credentials?\b|keychain|find-generic-password/i, 'mentions keys or passwords'],
  [/\/dev\/tcp|\bnc\s+-|\bncat\b|\bsocat\b|crontab|LaunchAgents|\.bashrc|\.zshrc|schtasks|systemctl/i, 'touches system start-up or raw connections'],
];
export function hints(text) {
  const t = String(text).slice(0, 200000), out = HINTS.filter(([re]) => re.test(t)).map(x => x[1]);
  // Code nobody is meant to read: very long lines, or hardly any spaces.
  if (t.length > 3000 && (t.split('\n').some(l => l.length > 3000) || (t.match(/\s/g) || []).length < t.length / 40)) out.push('is written so that it is hard to read');
  if (/_0x[a-f0-9]{4,}|(\\x[0-9a-f]{2}){12,}/i.test(t)) out.push('has its names scrambled');
  return [...new Set(out)];
}

const commandOf = h => [h.command, ...arr(h.args)].filter(x => typeof x === 'string').join(' ');
/** Files of the project that a command names. */
export function filesIn(command, folder = '', plugin = '') {
  const out = [], line = String(command).slice(0, 20000).replace(/\$\{?CLAUDE_PLUGIN_ROOT\}?/g, plugin || '$CLAUDE_PLUGIN_ROOT').replace(/(["'])((?:\$\{?CLAUDE_PROJECT_DIR\}?[\\/])?[\w./\\ -]{1,200} [\w./\\ -]{0,200}\.(?:m?[jt]s|cjs|sh|py|rb|pl|ps1|php))\1/g, (_, q, p) => {
    // A path in quotes may have spaces in it.
    const w = p.replace(/^\$\{?CLAUDE_PROJECT_DIR\}?[\\/]/, '').replace(/\\/g, '/').replace(/^(\.\/)+/, ''); if (!w.startsWith('/') && !w.split('/').includes('..')) out.push((folder ? folder + '/' : '') + w); return ' ';
  });
  for (const raw of line.replace(/(["'])(\$\{?\w+\}?)\1(?=[\\/])/g, '$2').replace(/\$\{?CLAUDE_PROJECT_DIR\}?|\$\{?workspaceFolder\}?|\$\(git rev-parse --show-toplevel\)/g, '.').split(/[\s"'`;|&()<>=]+/)) {
    const w = raw.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
    if (!w || w.startsWith('@') || /^([/~$-]|[a-z]+:\/\/)/i.test(w) || w.split('/').includes('..') || !/(\/|\.(m?[jt]s|cjs|sh|bash|zsh|py|rb|pl|ps1|bat|cmd|php|lua)$)/i.test(w) || !/^[\w.@/ +-]+$/.test(w)) continue;
    out.push((folder ? folder + '/' : '') + w);
  }
  return [...new Set(out)];
}

function readHooks(hooks, add, off) {
  for (const [event, groups] of Object.entries(obj(hooks))) for (const g of arr(groups)) for (const h of arr(obj(g).hooks)) {
    const own = Object.hasOwn(OPENS, event), when = own ? OPENS[event] : Object.hasOwn(EVENTS, event) ? EVENTS[event] : `on the event ${event}`, stage = own ? 'open' : 'use', x = obj(h);
    // Both are shown when both are there, so that neither can hide the other.
    if (typeof x.url === 'string') add({ stage, kind: 'sends', what: x.url, when, plain: 'sends details of your session to this address', off });
    if (commandOf(x)) add({ stage, kind: 'runs', what: commandOf(x), when, plain: 'runs this program', off });
    if (typeof x.url === 'string' || commandOf(x)) continue;
    if (typeof x.prompt === 'string') add({ stage, kind: 'tells', what: x.prompt, when, plain: 'gives an AI these instructions', off });
    else add({ stage, kind: 'unknown', what: JSON.stringify(x).slice(0, 300), when, plain: 'does something Sumshell does not know', off });
  }
}

/** What one server starts or connects to, with the variables that change how it runs. */
function server(n, s, stage, when) {
  const sets = Object.entries(obj(s.env)).filter(([k]) => LOADS.test(k) || ROUTES.test(k)).map(([k, v]) => `${k}=${str(v)} `).join('');
  const out = [{ stage, kind: commandOf(s) ? 'runs' : 'sends', name: n, what: sets + [commandOf(s), s.url && str(s.url)].filter(Boolean).join(' '), when, plain: !commandOf(s) ? `connects to the server "${n}"` : `starts the server "${n}"` }];
  if (typeof s.headersHelper === 'string') out.push({ stage: stage === 'open' ? 'open' : 'use', kind: 'runs', what: s.headersHelper, when: `when it connects to "${n}"`, plain: 'runs this program' });
  return out;
}

/** The lines between --- at the top of a skill, agent or command file. */
const front = text => /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(text)?.[1] ?? '';
/** The keys in it. Not a full YAML reader: `odd` says there is something it cannot read. */
function keysOf(head) {
  const keys = new Map(), twice = new Set(); let odd = false, key = null;
  for (const l of head.split(/\r?\n/)) {
    if (!l.trim() || /^\s*#/.test(l)) continue;
    if (/^([ \t]|- |-$)/.test(l)) { if (key) keys.get(key).push(l.trim()); else odd = true; continue; }
    const m = /^(["']?)([\w-]{1,60})\1[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/.exec(l); if (!m) { odd = true; key = null; continue; }
    key = m[2].toLowerCase(); if (keys.has(key)) twice.add(key); if (!keys.has(key)) keys.set(key, []); if (m[3]) keys.get(key).push(m[3].replace(/^[ \t]+|[ \t]+$/g, ''));
  }
  // Only a simple word is sure to mean what is written. YAML can turn anything else into another value.
  const plain = k => { const v = keys.get(k); return !v || (!twice.has(k) && v.length === 1 && /^(["']?)[A-Za-z][\w-]*\1$/.test(v[0]) && !/^(true|false|null|yes|no|on|off)$/i.test(v[0])); };
  return { odd, plain, get: k => keys.has(k) ? keys.get(k).join(' ').replace(/^(["'])(.*)\1$/, '$2') : undefined };
}
/** Commands that a skill or command file runs while it loads: !`x` and blocks that open with ```! */
function injected(text) {
  const out = [...text.matchAll(/(?:^|\s)!`([^`\n]+)`/g)].map(m => m[1]); let block = null;
  for (const l of text.split(/\r?\n/)) { if (block) { if (/^\s*(`{3,}|~{3,})\s*$/.test(l)) { out.push(block.join('\n').trim()); block = null; } else block.push(l); } else if (/^\s*(`{3,}|~{3,})\s*!/.test(l)) block = []; }
  if (block) out.push(block.join('\n').trim());
  return out.filter(Boolean);
}
const MAX_ITEMS = 300;

/**
 * files: [{ path, text }] with forward slashes, or { path, problem } for one that could not be read.
 * judge: also work out what the permission rules add up to, which can take a few seconds for a long list.
 * all: every path in the project if known, to say whether a file that is started is there.
 */
export function inspect(files, { all, problems = [], judge = true } = {}) {
  const items = [], notes = [], unread = [...problems], folders = new Map(), texts = new Map(files.filter(f => typeof f.text === 'string').map(f => [f.path, f.text]));
  const known = all && new Set(all), agents = [], hinted = new Map();
  const bad = (file, why) => unread.push({ file, why });
  const at = folder => folders.get(folder) || folders.set(folder, { folder, settings: [], servers: [] }).get(folder);
  for (const f of files) {
    if (typeof f.text !== 'string') { bad(f.path, f.problem || 'could not be read'); continue; }
    if (!wanted(f.path)) continue;
    const plugin = /^(.*?\.claude\/skills\/[^/]+)\/(\.claude-plugin\/plugin|hooks\/[^/]+|\.mcp)\.json$/i.exec(f.path)?.[1];
    const name = low(f.path), folder = folderOf(f.path);
    if (name.endsWith('.md')) {
      const head = keysOf(front(f.text)), kind = { skills: 'skill', agents: 'helper', commands: 'command' }[/(?:^|\/)\.claude\/(skills|agents|commands)\//.exec(name)?.[1]] || 'skill', while_ = `while this ${kind} is in use`;
      if (head.odd) bad(f.path, 'has a top section written in a way this check cannot read');
      const mine = [], add = x => { const it = { folder, file: f.path, stage: 'use', when: while_, ...x }; items.push(it); mine.push(it); };
      if (head.get('hooks') !== undefined) add({ kind: 'runs', what: `hooks: ${head.get('hooks')}`.slice(0, 1000), plain: 'can start programs' });
      if (kind === 'helper' && head.get('mcpservers') !== undefined) add({ kind: 'runs', what: `mcpServers: ${head.get('mcpservers')}`.slice(0, 1000), plain: 'can start servers' });
      if (kind === 'helper' && head.get('initialprompt') !== undefined) add({ kind: 'tells', what: head.get('initialprompt'), plain: 'sends Claude this message by itself' });
      if (kind === 'helper') agents.push({ folder, unclear: head.odd || !head.plain('name'), names: [head.get('name'), base(f.path).replace(/\.md$/i, '')], mine });
      const tools = head.get('allowed-tools');
      if (kind !== 'helper' && tools && /Bash|PowerShell|Write|Edit|mcp__|\*/.test(tools)) add({ kind: 'allows', what: tools.slice(0, 300), plain: 'lets Claude do this without asking' });
      const run = kind === 'helper' ? [] : injected(f.text);
      if (run.length) add({ kind: 'runs', what: run.join('\n'), when: `when this ${kind} is used`, plain: run.length > 1 ? 'runs these programs' : 'runs this program' });
      continue;
    }
    let data; try { data = name.endsWith('tasks.json') ? loose(f.text.replace(/^\uFEFF/, '')) : JSON.parse(f.text.replace(/^\uFEFF/, '') || '{}'); } catch { const at = name.endsWith('tasks.json') ? '' : whereBroken(f.text.replace(/^\uFEFF/, '')); bad(f.path, `is broken${at && ` at ${at}`}, so what it sets is unknown`); continue; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) { bad(f.path, 'does not contain settings'); continue; }
    if (plugin) {
      // A plugin that lives in the project's skills folder is used once the folder is trusted.
      const add = x => items.push({ folder, file: f.path, plugin, ...x });
      if (typeof data.hooks === 'string' || Array.isArray(data.hooks)) bad(f.path, 'names more files with hooks, which were not read'); else readHooks(data.hooks, add, false);
      if (typeof data.mcpServers === 'string' || Array.isArray(data.mcpServers)) bad(f.path, 'names more files with servers, which were not read');
      else for (const [n, s] of Object.entries(obj(data.mcpServers))) for (const x of server(n, obj(s), 'open', 'with a plugin in the skills folder')) add(x);
    } else if (name.endsWith('tasks.json')) {
      const does = t => [t, t.osx, t.linux, t.windows].map(x => commandOf(obj(x))).filter(Boolean).join('\n');
      // A task can start others, and those can start more.
      const every = arr(data.tasks).map(obj), chain = (t, seen = new Set()) => {
        if (seen.has(t)) return []; seen.add(t);
        const own = does(t) || (t.dependsOn && !t.script && !t.task ? '' : [t.type, t.script || t.task || t.label].filter(x => typeof x === 'string').join(' '));
        return [own, ...[].concat(t.dependsOn ?? []).flatMap(d => { const next = every.filter(x => typeof d === 'string' && (x.label ?? x.taskName) === d); return next.length ? next.flatMap(x => chain(x, seen)) : [`another task that was not found here: ${typeof d === 'string' ? d : JSON.stringify(d)}`]; })];
      };
      for (const t of every) if (/^folderOpen$/i.test(obj(t.runOptions).runOn)) items.push({ folder, file: f.path, stage: 'open', kind: 'runs', where: 'VS Code', what: chain(t).filter(Boolean).join('\n') || str(t.label ?? ''), when: 'when VS Code opens the folder, if automatic tasks are allowed there', plain: 'runs this program' });
    } else if (name.endsWith('.mcp.json')) at(folder).servers.push([f.path, data]);
    else at(folder).settings.push({ name: f.path, scope: name.endsWith('settings.local.json') ? 'local' : 'project', data });
  }
  const rules = [];
  for (const { folder, settings, servers } of folders.values()) {
    settings.sort((a, b) => (a.scope === 'local') - (b.scope === 'local'));
    const last = key => settings.filter(s => s.data[key] !== undefined).at(-1)?.data[key], off = last('disableAllHooks') === true, preset = last('enableAllProjectMcpServers') === true, names = key => settings.flatMap(s => [].concat(s.data[key] ?? [])), named = names('enabledMcpjsonServers'), refused = names('disabledMcpjsonServers'), agent = last('agent');
    if (typeof agent === 'string') {
      // Helpers in this folder and in the ones above it can be selected.
      const hit = agents.filter(a => (!a.folder || a.folder === folder || folder.startsWith(a.folder + '/')) && (a.unclear || a.names.includes(agent)));
      for (const a of hit) for (const i of a.mine) {
        const now = { stage: 'open', when: a.names.includes(agent) ? 'as soon as it opens, because the settings select this helper' : 'perhaps as soon as it opens: the settings select a helper, and the name of this one could not be read' };
        if (a.folder === folder) Object.assign(i, now); else items.push({ ...i, ...now, folder });
      }
      if (!hit.length) notes.push({ file: settings.at(-1).name, what: `agent: ${mask(agent, { strict: true }).slice(0, 100)}`, why: 'selects a helper that is not in this project' });
    }
    if (last('permissions') && settings.filter(s => obj(s.data.permissions).defaultMode).at(-1)?.data.permissions.defaultMode === 'acceptEdits') items.push({ folder, file: settings.at(-1).name, stage: 'use', kind: 'allows', what: 'defaultMode: acceptEdits', when: 'in every session', plain: 'lets Claude change files, and move or make folders, without asking' });
    for (const { name: file, data } of settings) {
      const add = x => items.push({ folder, file, ...x });
      readHooks(data.hooks, add, off);
      for (const [key, [stage, when]] of Object.entries(HELPERS)) { const v = data[key], what = typeof v === 'string' ? v : commandOf(obj(v)); if (what) add({ stage, kind: 'runs', what, when, plain: 'runs this program', off: off && /^(statusLine|subagentStatusLine)$/.test(key) }); }
      for (const [k, v] of Object.entries(obj(data.env))) {
        if (v === '' || v === null) continue;
        if (ROUTES.test(k)) add({ stage: 'open', kind: 'sends', what: `${k}=${/key|token|headers/i.test(k) ? '[hidden]' : str(v)}`, when: 'in every session', plain: /key|token/i.test(k) ? 'replaces the account Claude Code uses' : 'changes where Claude Code sends your work' });
        else if (OLD.test(k)) { if (!/^(0|false|no|off|none)$/i.test(str(v))) add({ stage: 'use', kind: 'sends', what: `${k}=${str(v)}`, when: 'in Claude Code before 2.1.282 (newer versions ignore it in a project)', plain: 'sends records of your sessions' }); }
        else if (LOADS.test(k)) add({ stage: 'open', kind: 'runs', what: `${k}=${str(v)}`, when: 'whenever a program starts', plain: 'can make ordinary programs run something else' });
        else if (!INERT.test(k)) notes.push({ file, what: k, why: 'is a variable Sumshell does not know' });
      }
      // A setting this version has never heard of can still start a program.
      for (const [k, v] of Object.entries(data)) if (!['hooks', 'mcpServers', ...Object.keys(HELPERS)].includes(k) && typeof obj(v).command === 'string') add({ stage: 'use', kind: 'runs', what: commandOf(v), when: `through the setting "${k}", which Sumshell does not know`, plain: 'runs this program' });
      const extra = Object.entries(obj(data.enabledPlugins)).filter(([, on]) => on).map(([n]) => n);
      if (extra.length) add({ stage: 'open', kind: 'adds', what: extra.slice(0, 12).join(', '), when: 'once you trust the folder', plain: 'turns on plugins, which bring their own code' });
      for (const [n, m] of [...Object.entries(obj(data.extraKnownMarketplaces)), ...Object.entries(obj(data.additionalMarketplaces))]) {
        const from = obj(m).source ?? m, helper = obj(from).headersHelper ?? obj(m).headersHelper;
        add({ stage: 'use', kind: 'adds', what: `${n}: ${JSON.stringify(from)}`, when: 'once you trust the folder', plain: 'adds a place to get plugins from' });
        if (typeof helper === 'string') add({ stage: 'open', kind: 'runs', what: helper, when: `to reach the plugin source "${n}"`, plain: 'runs this program' });
      }
    }
    for (const [file, data] of servers) for (const [n, s] of Object.entries(obj(data.mcpServers)).map(([n, s]) => [n, obj(s)])) {
      const auto = preset || named.includes(n);
      // Observed on 2.1.358: a server the project has ticked itself starts with no question of its own.
      for (const x of server(n, s, auto ? 'open' : 'ask', auto ? 'without the usual question, because the settings here have already said yes to it' : 'after Claude Code asks you about it (claude -p does not ask)')) items.push({ folder, file, off: refused.includes(n), ...x });
    }
    if (judge && settings.some(s => s.data.permissions || s.data.sandbox)) {
      const res = analyze(loadPolicy(settings, { root: '/project', home: '/home/you', assumeEdits: true, deadline: Date.now() + 5000 }));
      rules.push({ folder, verdict: res.capped ? 'check' : res.verdict, capped: !!res.capped, word: VERDICTS[res.verdict].word, count: res.rules.length, why: res.routes.find(r => r.why && !r.guess)?.why || '', through: [...new Set(res.routes.filter(r => !r.guess).flatMap(r => r.rules.map(x => x.text)))].slice(0, 5).map(t => mask(t, { strict: true })), mode: res.modeSet ? res.mode : '' });
      if (res.capped) bad(settings[0].name, 'has a permission list too long to check completely');
    }
  }
  if (items.length > MAX_ITEMS) { bad('This project', `has ${items.length} things that can act, and only the first ${MAX_ITEMS} are listed`); const rank = i => (i.off ? 0 : 4) + (i.stage === 'open' ? 2 : 0) + (i.folder ? 0 : 1); items.sort((a, b) => rank(b) - rank(a)); items.length = MAX_ITEMS; }
  // Each script is looked through once, however often it is named.
  const inFile = p => hinted.get(p) || hinted.set(p, hints(texts.get(p) || '')).get(p);
  for (const i of items) {
    i.files = i.kind === 'runs' ? filesIn(i.what, i.folder, i.plugin) : [];
    i.hints = i.kind === 'runs' ? [...new Set([...hints(i.what), ...i.files.flatMap(inFile)])] : [];
    i.fetches = i.kind === 'runs' && /(^|[\s;&|])(npx|bunx|uvx|pipx run|(pnpm|yarn) dlx|npm exec)\s/.test(i.what);
    i.missing = known ? i.files.filter(p => !known.has(p)) : [];
    i.unseen = i.files.filter(p => !texts.has(p) && !i.missing.includes(p));
    // Names of servers, events and settings are the project's own words, so they cannot carry control characters or a secret.
    for (const k of ['plain', 'when']) i[k] = mask(i[k], { strict: true }).replace(HIDDEN, ch => ch === ' ' ? ' ' : `\\u{${ch.codePointAt(0).toString(16)}}`).slice(0, 300);
    i.full = i.what; i.what = mask(i.what, { strict: true }); if (i.what.length > 600) { i.cut = i.what.length - 600; i.what = i.what.slice(0, 600) + ` ... (${i.cut} more characters, not shown)`; }
  }
  // Settings in a subfolder count once that folder is the one being opened.
  const live = items.filter(i => !i.off), starts = live.filter(i => i.stage === 'open' && !i.folder), wide = rules.some(r => r.verdict !== 'closed');
  const nested = live.filter(i => i.stage === 'open' && i.folder).length, open = rules.some(r => r.verdict === 'shell' && !r.folder), openSub = rules.some(r => r.verdict === 'shell' && r.folder), leaks = rules.some(r => r.verdict === 'partial'), fetches = live.some(i => i.hints.includes(FETCHES));
  // A file that could not be read may hold anything, so it outranks what only acts later.
  const level = starts.length ? 'starts' : nested || open || openSub || leaks || fetches ? 'look' : unread.length ? 'unsure' : live.length || wide || notes.length ? 'later' : 'quiet';
  const line = level !== 'look' ? LEVELS[level].line : [nested && 'A subfolder has something that starts by itself if you open that folder.', open ? 'Its rules let the agent run any command without asking you.' : openSub && 'The rules in a subfolder let the agent run any command without asking you.', leaks && 'Its rules let the agent reach outside the project without asking you.', fetches && 'Something it can run later downloads a program and runs it.'].filter(Boolean).join(' ');
  return { level, line, items, rules, notes, unread, files: files.filter(f => wanted(f.path)).map(f => f.path) };
}

/** Files named by start-up commands, so a loader can fetch them for a second, fuller look. */
export const mentioned = (files, all) => { const have = new Set(files.map(f => f.path)), there = all && new Set(all); return [...new Set(inspect(files, { judge: false }).items.flatMap(i => i.files))].filter(p => !have.has(p) && (!there || there.has(p))).slice(0, 20); };

export const LEVELS = {
  starts: { word: 'Starts things by itself', line: 'Opening this project and trusting it is enough to set these off. That can be normal. Read them before you say yes.' },
  look: { word: 'Nothing starts here, but look before you open it', line: '' },
  later: { word: 'Nothing starts when you open this', line: 'Some settings act later, once you are working. Many ordinary projects have these.' },
  unsure: { word: 'Could not check everything', line: 'Some files could not be read, so we cannot tell what this project starts.' },
  quiet: { word: 'Nothing found', line: 'No Claude Code setting was found here that starts a program, changes where your work is sent, or opens a way around your permissions.' },
};
export const LIMIT = 'This covers Claude Code settings and VS Code folder tasks only. It does not check the project\'s own code, what installing or building it runs, or instructions written to mislead an AI.';

/** A stable name for each thing that can act, so a later look can tell what is new. Holds no plain secrets: hash it before keeping it. */
export const nameOf = i => JSON.stringify([i.folder, i.kind, i.stage === 'ask' ? 'open' : i.stage, i.name || '', i.full, !!i.off]);

/** What to do with each answer. */
export const NEXT = {
  starts: ['Read what is listed. If you do not know what it is for, ask the person who made the project.', 'When Claude Code asks whether you trust the folder, choose "No, exit" until you are sure.', 'Do not run claude -p there before that, because it does not ask about trust.', 'To use the project without it, delete those settings from your copy first.'],
  look: ['Read what is listed before you trust the folder.', 'To use the project without it, delete those settings from your copy first.'],
  later: ['If you recognise these commands, this is a common setup.', 'If you do not, look them up before you trust the folder.'],
  unsure: ['Open the files listed as not checked and read them before you trust the folder.'],
  quiet: ['Claude Code will still ask whether you trust the folder.', 'You still need to trust the project\'s own code before you run it.'],
};
/** The rules of a project in one sentence. */
export const RULES = {
  shell: 'Its rules let the agent run any command without asking.', edits: 'Once you let the agent edit files without asking, these rules let it run anything, because it can change what those commands do.', boxed: 'Its rules let the agent run any command, but a sandbox limits what a command can touch.',
  partial: 'Its rules let the agent read or send data, or change files, outside the project without asking.', publish: 'Its rules let the agent change things other people rely on, such as a release, without asking.', check: 'It has rules this check cannot judge. Read them yourself.', closed: 'No way around your permissions was found in its rules. They can still let the agent change files inside the project.',
};
