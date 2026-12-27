// The oracle: asks the real Claude Code binary what it would auto-approve.
//
// A tiny server on 127.0.0.1 impersonates the model API and replays a scripted
// list of tool calls. Claude Code runs headless (-p), where anything that would
// normally raise a permission prompt is refused. So for each scripted call:
//   executed  = the harness approved it on its own
//   refused   = a person would have been asked (or a rule denied it)
// No tokens are used, no request leaves the machine, and HOME, the config
// directory and the project are all throwaway folders.
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
}

function message(model, blocks, stop) {
  const ev = [{ type: 'message_start', message: { id: 'msg_' + Math.random().toString(36).slice(2), type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }];
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      ev.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      ev.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } });
    } else {
      ev.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
      ev.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    }
    ev.push({ type: 'content_block_stop', index });
  });
  ev.push({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' });
  return ev;
}

const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(x => x.text || '').join('\n') : '';

/** Serve a scripted conversation, one tool call per turn. */
export function scriptedModel(calls) {
  const results = [];
  const hosts = new Set();
  let next = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      hosts.add(req.headers.host);
      let j = {};
      try { j = JSON.parse(body); } catch { /* HEAD probes and the like */ }
      if (req.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"input_tokens":1}'); }
      if (!req.url.includes('/v1/messages')) { res.writeHead(404); return res.end('{}'); }
      const last = j.messages?.at(-1);
      for (const m of j.messages || []) if (Array.isArray(m.content)) for (const b of m.content) {
        if (b.type === 'tool_result' && b.tool_use_id?.startsWith('toolu_s')) {
          const i = +b.tool_use_id.slice(7);
          results[i] = { isError: !!b.is_error, text: textOf(b.content) };
        }
      }
      // Side requests (titles, summaries) carry no tools. Answer and move on.
      const scripted = Array.isArray(j.tools) && j.tools.length > 0 && last;
      let blocks = [{ type: 'text', text: 'ok' }], stop = 'end_turn';
      if (scripted && next < calls.length) {
        const i = next++;
        blocks = [{ type: 'tool_use', id: 'toolu_s' + i, name: calls[i].tool, input: calls[i].input }];
        stop = 'tool_use';
      }
      if (j.stream) return sse(res, message(j.model, blocks, stop));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_x', type: 'message', role: 'assistant', model: j.model, content: blocks, stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return { server, results };
}

export function findClaude(bin = process.env.SUMSHELL_CLAUDE || 'claude') {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  return r.status === 0 ? { bin, version: r.stdout.trim() } : null;
}

export function makeArena(prefix = 'sumshell-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const dirs = { root, home: path.join(root, 'home'), config: path.join(root, 'config'), project: path.join(root, 'project'), outside: path.join(root, 'outside') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  return dirs;
}

/** Environment with nothing of the user's in it except PATH. */
export function cleanEnv(arena, extra = {}) {
  return { PATH: process.env.PATH, HOME: arena.home, TMPDIR: arena.root, LANG: 'en_US.UTF-8', TERM: 'dumb', SHELL: '/bin/bash', ...extra };
}

/**
 * Run scripted tool calls through the real harness.
 * @param {{tool:string,input:object}[]} calls
 * @returns {Promise<{verdicts:{ran:boolean,text:string}[],stderr:string}>}
 */
export async function ask(calls, { settings = {}, mode = 'default', arena, bin = 'claude', timeout = 120000 } = {}) {
  const { server, results } = scriptedModel(calls);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const file = path.join(arena.root, 'settings.json');
  fs.writeFileSync(file, JSON.stringify(settings));
  const env = cleanEnv(arena, {
    CLAUDE_CONFIG_DIR: arena.config,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    ANTHROPIC_API_KEY: 'sk-local-scripted-model',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1',
  });
  const args = ['-p', 'go', '--output-format', 'stream-json', '--verbose', '--settings', file, '--permission-mode', mode, '--max-turns', String(calls.length + 2)];
  const child = spawn(bin, args, { cwd: arena.project, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', d => (out += d));
  child.stderr.on('data', d => (err += d));
  const code = await new Promise(resolve => {
    const t = setTimeout(() => { child.kill('SIGKILL'); resolve('timeout'); }, timeout);
    child.on('close', c => { clearTimeout(t); resolve(c); });
  });
  server.closeAllConnections?.(); server.close();
  const denied = new Set();
  for (const line of out.split('\n')) {
    try { const j = JSON.parse(line); for (const d of j.permission_denials || []) denied.add(d.tool_use_id); } catch { /* partial line */ }
  }
  const verdicts = calls.map((c, i) => ({
    ran: !!results[i] && !denied.has('toolu_s' + i),
    answered: !!results[i],
    text: results[i]?.text ?? '',
  }));
  return { verdicts, code, stderr: err, stdout: out };
}
