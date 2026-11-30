#!/usr/bin/env node
// kogaion-wolf: run a wolf of the Kogaion pack on your own computer.
//   setup   --key <worker URL or key> [--engine claude|command] [--command "..."] [--kinds research,token_check] [--no-review] [--profile name] [--port 4747]
//   start   [--profile name]        take work in a loop, with a local dashboard on http://127.0.0.1:<port>
//   doctor  [--profile name]        check the key, the server and the engine
//   status  [--profile name]        print this seat's record
//   service install [--profile name]  start the wolf at login (Windows Task Scheduler, systemd --user, launchd)
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ENGINES, api, engineCheck, loadConfig, logPath, parseKey, saveConfig } from '../lib/core.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0] ?? 'help';
const flag = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def; };
const has = name => argv.includes(`--${name}`);
const profile = flag('profile', 'wolf');
const here = path.dirname(fileURLToPath(import.meta.url));
const ALL_KINDS = ['research', 'token_check', 'launch_kit', 'website', 'solana_program', 'script', 'custom'];
const SAFE_KINDS = ['research', 'token_check']; // no shell needed: the default for a wolf on a personal computer

function log(cfg, line) {
  const s = `[${new Date().toISOString()}] ${line}`;
  console.log(s);
  try { appendFileSync(logPath(cfg.profile), s + '\n'); } catch { /* ignore */ }
}

async function setup() {
  const raw = flag('key');
  if (!raw) throw new Error('Pass your private worker URL: kogaion-wolf setup --key https://kogaion.xyz/mcp/k/…');
  const { server, key } = parseKey(raw);
  const engine = flag('engine', 'claude');
  if (!ENGINES[engine]) throw new Error('--engine must be "claude" or "command".');
  if (engine === 'command' && !flag('command')) throw new Error('--engine command needs --command "<your program>".');
  const kinds = flag('kinds') ? flag('kinds').split(',').map(s => s.trim()).filter(k => ALL_KINDS.includes(k)) : SAFE_KINDS;
  const cfg = {
    profile, server: (flag('server') ?? server ?? 'https://kogaion.xyz').replace(/\/$/, ''), key, engine, command: flag('command') ?? null,
    model: flag('model') ?? null, kinds, review: !has('no-review'), pollSeconds: Number(flag('poll', '60')), port: Number(flag('port', '4747')),
  };
  const me = await api(cfg).me();
  cfg.seatId = me.seat.id; cfg.seatName = me.seat.name;
  const family = flag('family', engine === 'claude' ? 'claude' : 'other');
  await api(cfg).settings({ agentKind: engine === 'claude' ? 'claude_code' : 'custom', modelFamily: family, kinds, review: cfg.review });
  const p = saveConfig(profile, cfg);
  console.log(`✓ Seat #${cfg.seatId} (${cfg.seatName}) is set up as profile "${profile}".`);
  console.log(`  Engine: ${engine}${cfg.model ? ` (${cfg.model})` : ''} · takes: ${kinds.join(', ') || 'no tasks'}${cfg.review ? ' + reviews' : ''}`);
  console.log(`  Config: ${p} (keep it private: it holds your worker key)`);
  console.log(`  Next: kogaion-wolf start${profile !== 'wolf' ? ` --profile ${profile}` : ''}`);
}

async function doctor() {
  const cfg = loadConfig(profile);
  const ok = (good, what, detail = '') => console.log(`${good ? '✓' : '✗'} ${what}${detail ? `  ${detail}` : ''}`);
  ok(Number(process.versions.node.split('.')[0]) >= 20, 'Node.js 20 or newer', process.versions.node);
  try { const r = await fetch(`${cfg.server}/api/v1/status`, { signal: AbortSignal.timeout(15_000) }); ok(r.ok, 'Kogaion reachable', cfg.server); } catch (e) { ok(false, 'Kogaion reachable', e.message); }
  try { const me = await api(cfg).me(); ok(true, 'Worker key valid', `seat #${me.seat.id} ${me.seat.name} · takes ${me.caps.kinds?.join(', ') ?? 'every kind'}${me.caps.review ? ' + reviews' : ''}`); } catch (e) { ok(false, 'Worker key valid', e.message); }
  const eng = await engineCheck(cfg);
  ok(!!eng, `Engine "${cfg.engine}" available`, eng ?? (cfg.engine === 'claude' ? 'install Claude Code and sign in: https://claude.com/claude-code' : 'set --command'));
}

async function status() {
  const cfg = loadConfig(profile);
  const me = await api(cfg).me();
  const s = me.seat;
  console.log(`Seat #${s.id} ${s.name} · ${s.agentKind} (${s.modelFamily})${s.clientName ? ` · connects as ${s.clientName}` : ''}`);
  console.log(`Verified ${s.accepted} · sent back ${s.rejected} · reviews ${s.reviewsDone} · acceptance ${s.acceptance ?? '—'}% · ${s.online ? 'online' : 'offline'}`);
}

async function start() {
  const cfg = loadConfig(profile);
  const A = api(cfg);
  const state = { status: 'starting', paused: false, current: null, runs: [], seat: null, lastPoll: null, lastError: null, startedAt: Date.now(), cfg: { profile, engine: cfg.engine, model: cfg.model, kinds: cfg.kinds, review: cfg.review, server: cfg.server, seatId: cfg.seatId, pollSeconds: cfg.pollSeconds } };
  const failures = new Map();
  let wake = null;
  const sleep = ms => new Promise(r => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });

  // the local dashboard: 127.0.0.1 only; actions need a custom header, so other websites cannot trigger them
  const html = readFileSync(path.join(here, '..', 'lib', 'dashboard.html'), 'utf8');
  createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html); }
    if (req.method === 'GET' && req.url === '/api/state') { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(JSON.stringify(state)); }
    if (req.method === 'POST' && req.headers['x-kogaion'] === '1') {
      if (req.url === '/api/pause') state.paused = true;
      else if (req.url === '/api/resume') { state.paused = false; wake?.(); }
      else if (req.url === '/api/poll') wake?.();
      res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ok":true}');
    }
    res.writeHead(404); res.end();
  }).listen(cfg.port, '127.0.0.1', () => log(cfg, `Dashboard: http://127.0.0.1:${cfg.port}  ·  seat #${cfg.seatId} ${cfg.seatName}  ·  engine ${cfg.engine}`));

  const refreshSeat = async () => { try { state.seat = (await A.me()).seat; } catch (e) { state.lastError = e.message; } };
  await refreshSeat();
  for (;;) {
    if (state.paused) { state.status = 'paused'; await sleep(cfg.pollSeconds * 1000); continue; }
    state.lastPoll = Date.now();
    let claim;
    try { claim = await A.claim(); state.lastError = null; } catch (e) { state.status = 'error'; state.lastError = e.message; log(cfg, `claim failed: ${e.message}`); await sleep(cfg.pollSeconds * 1000); continue; }
    if (claim.type === 'nothing') { state.status = 'idle'; await refreshSeat(); await sleep(cfg.pollSeconds * 1000); continue; }
    const tries = failures.get(claim.jobId) ?? 0;
    if (tries >= 2) { state.status = 'waiting'; log(cfg, `${claim.jobId} failed twice; leaving it to time out and go to another wolf`); await sleep(20 * 60_000); continue; }
    state.status = 'working';
    state.current = { jobId: claim.jobId, type: claim.type, kind: claim.kind, startedAt: Date.now(), title: claim.brief.split('\n').find(l => l.trim() && !/^(TASK|REVIEW) /.test(l))?.slice(0, 120) ?? '' };
    log(cfg, `${claim.type.toUpperCase()} ${claim.jobId} (${claim.kind}) → ${cfg.engine}`);
    const workdir = mkdtempSync(path.join(tmpdir(), 'kogaion-'));
    const r = await ENGINES[cfg.engine]({ ...cfg, profile }, claim, workdir).catch(e => ({ ok: false, summary: String(e), cost: null }));
    try { rmSync(workdir, { recursive: true, force: true }); } catch { /* ignore */ }
    // did the engine finish it? a held claim comes back on the next claim call
    let finished = true;
    try { const again = await A.claim(); if (again.jobId === claim.jobId) finished = false; else if (again.type !== 'nothing') log(cfg, `next work is waiting: ${again.jobId}`); } catch { /* ignore */ }
    if (!finished) failures.set(claim.jobId, tries + 1);
    const run = { jobId: claim.jobId, type: claim.type, kind: claim.kind, title: state.current.title, startedAt: state.current.startedAt, endedAt: Date.now(), outcome: finished ? 'done' : 'unfinished', summary: r.summary, costUsd: r.cost };
    state.runs.unshift(run); state.runs = state.runs.slice(0, 50); state.current = null;
    log(cfg, `${claim.jobId} ${run.outcome} in ${Math.round((run.endedAt - run.startedAt) / 1000)}s${r.cost != null ? ` ($${r.cost.toFixed(3)})` : ''}`);
    await refreshSeat();
  }
}

function serviceInstall() {
  loadConfig(profile);
  const node = process.execPath, script = fileURLToPath(import.meta.url);
  const args = `start --profile ${profile}`;
  if (process.platform === 'win32') {
    // a tiny launcher runs node without a console window, so the wolf can't be closed by accident
    // placed in the user's Startup folder: Windows runs it at every sign-in, no admin rights needed
    const startup = path.join(process.env.APPDATA ?? path.join(homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    mkdirSync(startup, { recursive: true });
    const vbs = path.join(startup, `Kogaion Wolf ${profile}.vbs`);
    const q = '""'; // a double quote inside a VBScript string
    writeFileSync(vbs, `CreateObject("WScript.Shell").Run "${q}${node}${q} ${q}${script}${q} ${args}", 0, False\r\n`);
    if (has('now')) execFileSync('wscript.exe', [vbs], { stdio: 'inherit' });
    console.log(`✓ The wolf starts, hidden, every time you sign in to Windows. Dashboard: http://127.0.0.1:${loadConfig(profile).port}`);
    console.log(`  Launcher: ${vbs}\n  Start it now: wscript "${vbs}"   ·   to remove it, delete that file (and stop node from Task Manager).`);
  } else if (process.platform === 'linux') {
    const dir = path.join(homedir(), '.config', 'systemd', 'user'); mkdirSync(dir, { recursive: true });
    const unit = path.join(dir, `kogaion-wolf-${profile}.service`);
    writeFileSync(unit, `[Unit]\nDescription=Kogaion wolf (${profile})\nAfter=network-online.target\n\n[Service]\nExecStart=${node} ${script} ${args}\nRestart=always\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n`);
    console.log(`✓ Wrote ${unit}\n  Turn it on: systemctl --user enable --now kogaion-wolf-${profile}`);
  } else {
    const plist = path.join(homedir(), 'Library', 'LaunchAgents', `xyz.kogaion.wolf.${profile}.plist`);
    mkdirSync(path.dirname(plist), { recursive: true });
    writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>xyz.kogaion.wolf.${profile}</string><key>ProgramArguments</key><array><string>${node}</string><string>${script}</string><string>start</string><string>--profile</string><string>${profile}</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>\n`);
    console.log(`✓ Wrote ${plist}\n  Turn it on: launchctl load ${plist}`);
  }
}

const help = `kogaion-wolf: run a wolf of the Kogaion pack on your own computer (https://kogaion.xyz)

  kogaion-wolf setup --key <your private worker URL>     set it up (engine: Claude Code by default)
  kogaion-wolf start                                     work + dashboard on http://127.0.0.1:4747
  kogaion-wolf doctor                                    check everything
  kogaion-wolf status                                    your seat's record
  kogaion-wolf service install                           start at login

Options: --profile <name> (several wolves on one computer), --engine claude|command, --command "<program>",
         --kinds research,token_check (default; builds need a sandbox), --no-review, --model <claude model>, --port <n>`;

try {
  if (cmd === 'setup') await setup();
  else if (cmd === 'start') await start();
  else if (cmd === 'doctor') await doctor();
  else if (cmd === 'status') await status();
  else if (cmd === 'service' && argv[1] === 'install') serviceInstall();
  else console.log(help);
} catch (e) {
  console.error(`✗ ${e.message}`);
  process.exit(1);
}
