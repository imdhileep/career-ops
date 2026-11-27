#!/usr/bin/env node
/**
 * office.mjs — the career-ops AI Office.
 *
 * A roster of agents (office/agents.yml) organised into desks. Each agent is
 * either a zero-token script or a headless Claude Code run. This file
 * schedules them, runs them, keeps their state, and serves a live dashboard.
 *
 *   node office/office.mjs                 start dashboard + scheduler (http://127.0.0.1:4747)
 *   node office/office.mjs serve --port 5000 --no-scheduler
 *   node office/office.mjs list            show the roster and next runs
 *   node office/office.mjs run <agent-id>  run one agent now in the foreground
 *
 * State:  data/office-state.json   Logs: data/office-logs/<agent>.log
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as jsYaml from 'js-yaml';

// js-yaml v4 is CommonJS (default export); newer releases are ESM with named exports only.
const yaml = jsYaml.default ?? jsYaml;

const OFFICE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(OFFICE_DIR, '..');
const STATE_FILE = path.join(ROOT, 'data', 'office-state.json');
const LOG_DIR = path.join(ROOT, 'data', 'office-logs');
const PUBLIC_DIR = path.join(OFFICE_DIR, 'public');

// ───────────────────────── roster ─────────────────────────

export function loadRoster(file) {
  const local = path.join(OFFICE_DIR, 'agents.local.yml');
  const src = file || (fs.existsSync(local) ? local : path.join(OFFICE_DIR, 'agents.yml'));
  const doc = yaml.load(fs.readFileSync(src, 'utf8')) || {};
  const settings = {
    max_parallel: 2,
    timeout_minutes: 30,
    claude_command: 'claude',
    claude_allowed_tools: 'Read,Glob,Grep,Write,Edit,Bash(node:*),WebFetch,WebSearch',
    ...(doc.settings || {}),
  };
  const seen = new Set();
  const departments = (doc.departments || []).map(d => {
    if (!d.id || !d.name) throw new Error(`Department needs id and name: ${JSON.stringify(d)}`);
    const agents = (d.agents || []).map(a => {
      if (!a.id || !a.name) throw new Error(`Agent in "${d.id}" needs id and name`);
      if (seen.has(a.id)) throw new Error(`Duplicate agent id: ${a.id}`);
      seen.add(a.id);
      if (a.type !== 'script' && a.type !== 'claude') throw new Error(`Agent ${a.id}: type must be script or claude`);
      if (a.type === 'script' && !a.command) throw new Error(`Agent ${a.id}: script agents need a command`);
      if (a.type === 'claude' && !a.prompt) throw new Error(`Agent ${a.id}: claude agents need a prompt`);
      return {
        ...a,
        department: d.id,
        enabled: d.enabled !== false && a.enabled !== false,
        schedule: parseSchedule(a.schedule),
        scheduleText: a.schedule || 'manual',
        requires: a.requires || [],
      };
    });
    return { id: d.id, name: d.name, tagline: d.tagline || '', enabled: d.enabled !== false, agents };
  });
  return { source: path.relative(ROOT, src), settings, departments, agents: departments.flatMap(d => d.agents) };
}

// ───────────────────────── schedules ─────────────────────────

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const UNIT = { m: 60e3, h: 3600e3, d: 86400e3 };

export function parseSchedule(s) {
  const text = String(s || 'manual').trim().toLowerCase();
  if (text === 'manual') return { kind: 'manual' };
  let m;
  if ((m = /^every\s+(\d+)\s*([mhd])$/.exec(text))) return { kind: 'every', ms: Number(m[1]) * UNIT[m[2]] };
  if ((m = /^daily\s+(\d{1,2}):(\d{2})$/.exec(text))) return { kind: 'daily', h: +m[1], min: +m[2] };
  if ((m = /^weekly\s+(sun|mon|tue|wed|thu|fri|sat)\s+(\d{1,2}):(\d{2})$/.exec(text)))
    return { kind: 'weekly', dow: DAYS.indexOf(m[1]), h: +m[2], min: +m[3] };
  throw new Error(`Unrecognised schedule "${s}" (use manual | every 6h | daily 07:30 | weekly mon 09:00)`);
}

/** Most recent scheduled moment at or before `now` (daily/weekly). */
function previousSlot(sched, now) {
  const d = new Date(now);
  d.setHours(sched.h, sched.min, 0, 0);
  if (sched.kind === 'daily') {
    if (d.getTime() > now) d.setDate(d.getDate() - 1);
  } else {
    let back = (d.getDay() - sched.dow + 7) % 7;
    d.setDate(d.getDate() - back);
    if (d.getTime() > now) d.setDate(d.getDate() - 7);
  }
  return d.getTime();
}

/**
 * When should this agent run next? Returns a timestamp, or null for manual.
 * A missed daily/weekly slot (e.g. laptop was asleep) is caught up once.
 * Agents that never ran wait for their first slot rather than firing on boot.
 */
export function nextRunAt(sched, lastStart, now = Date.now()) {
  if (sched.kind === 'manual') return null;
  if (sched.kind === 'every') return lastStart ? lastStart + sched.ms : now;
  const prev = previousSlot(sched, now);
  const period = sched.kind === 'daily' ? UNIT.d : 7 * UNIT.d;
  if (lastStart && lastStart < prev) return now;
  // Next slot after prev (DST shifts of an hour are tolerated).
  const next = new Date(prev + period + 2 * 3600e3);
  next.setHours(sched.h, sched.min, 0, 0);
  return next.getTime();
}

// ───────────────────────── output parsing ─────────────────────────

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

function fill(template, m) {
  return template.replace(/\{(\d+)\}/g, (_, i) => m[+i] ?? '');
}

export function summarise(agent, output, exitCode) {
  const text = output.replace(ANSI, '');
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const tag = name => {
    const re = new RegExp(`^\\**${name}\\**:\\s*(.+)$`, 'i');
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = re.exec(lines[i]);
      if (m) return m[1].replace(/\*+$/, '').trim();
    }
    return null;
  };
  let summary = tag('SUMMARY');
  if (!summary && agent.summary_regex) {
    const m = new RegExp(agent.summary_regex, 'm').exec(text);
    if (m) summary = agent.summary_template ? fill(agent.summary_template, m) : m[0];
  }
  if (!summary) {
    const useful = lines
      .map(l => l.replace(/^[\s║│|]+|[\s║│|]+$/g, ''))
      .filter(l => l && !/^[\s═║╔╗╚╝─━=\-|+*_~.]+$/.test(l) && !/^→|discord\.gg/i.test(l));
    summary = (exitCode !== 0 && useful.filter(l => /\b(fatal|error|failed|exception)\b/i.test(l)).pop()) || useful.pop() || '';
  }
  let needsYou = tag('NEEDS_YOU');
  if (needsYou && /^(none|no|n\/a|nothing)\.?$/i.test(needsYou)) needsYou = null;
  if (!needsYou && agent.needs_you_regex && new RegExp(agent.needs_you_regex, 'm').test(text)) needsYou = summary;
  if (!needsYou && exitCode !== 0) needsYou = `Run failed (exit ${exitCode})${summary ? ': ' + summary : ''}`;
  return { summary: summary.slice(0, 220), next: tag('NEXT')?.slice(0, 160) || null, needsYou: needsYou?.slice(0, 220) || null };
}

const CLAUDE_FOOTER = `

Rules: work only inside this repository. Never submit applications, send messages,
post publicly or spend money — prepare drafts for the human instead.
When finished, end your reply with exactly these lines:
SUMMARY: <one line on what you did>
NEXT: <one line on what should happen next>
NEEDS_YOU: <one line on what the human must decide or do, or "none">`;

// ───────────────────────── the office ─────────────────────────

class Office {
  constructor({ scheduler = true } = {}) {
    this.roster = loadRoster();
    this.state = this.loadState();
    this.running = new Map(); // id -> { child, startedAt, tail }
    this.queue = [];
    this.listeners = new Set();
    this.scheduler = scheduler;
    // Anything marked "working" in a previous process died with it.
    for (const s of Object.values(this.state.agents)) {
      if (s.status === 'working' || s.status === 'queued') {
        s.status = 'needs_you';
        s.needsYou = 'Interrupted — the office was restarted mid-run';
      }
    }
  }

  loadState() {
    try {
      const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      return { agents: s.agents || {} };
    } catch {
      return { agents: {} };
    }
  }

  saveState() {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), agents: this.state.agents }, null, 2));
    fs.renameSync(tmp, STATE_FILE);
  }

  agentState(id) {
    return (this.state.agents[id] ||= { status: 'idle', history: [] });
  }

  agent(id) {
    return this.roster.agents.find(a => a.id === id);
  }

  reload() {
    this.roster = loadRoster();
    this.emit();
  }

  missingRequirements(agent) {
    return agent.requires.filter(f => !fs.existsSync(path.join(ROOT, f)));
  }

  /** Start an agent (or queue it if the office is at capacity). */
  run(id, trigger = 'manual') {
    const agent = this.agent(id);
    if (!agent) throw new Error(`No agent "${id}"`);
    if (!agent.enabled) throw new Error(`${agent.name} is not hired yet — set enabled: true in the roster`);
    if (this.running.has(id) || this.queue.some(q => q.id === id)) return { ok: true, status: 'already busy' };
    const st = this.agentState(id);
    const missing = this.missingRequirements(agent);
    if (missing.length) {
      Object.assign(st, { status: 'needs_you', needsYou: `Missing ${missing.join(', ')} — finish career-ops onboarding first` });
      // Count as an attempt so the scheduler doesn't retry every minute.
      st.lastStart = Date.now();
      this.saveState();
      this.emit();
      return { ok: false, status: 'needs_you' };
    }
    if (this.running.size >= this.roster.settings.max_parallel) {
      this.queue.push({ id, trigger });
      st.status = 'queued';
      this.emit();
      return { ok: true, status: 'queued' };
    }
    this.start(agent, trigger);
    return { ok: true, status: 'working' };
  }

  start(agent, trigger) {
    const st = this.agentState(agent.id);
    const startedAt = Date.now();
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const logPath = path.join(LOG_DIR, `${agent.id}.log`);
    const log = fs.createWriteStream(logPath);
    log.write(`# ${agent.name} — ${new Date(startedAt).toLocaleString()} (${trigger})\n\n`);

    let child;
    const opts = { cwd: ROOT, env: { ...process.env, FORCE_COLOR: '0', CAREER_OPS_OFFICE: '1' } };
    if (agent.type === 'script') {
      child = spawn(agent.command, { ...opts, shell: true });
      log.write(`$ ${agent.command}\n\n`);
    } else {
      const { claude_command, claude_allowed_tools } = this.roster.settings;
      const args = ['-p', agent.prompt.trim() + CLAUDE_FOOTER, '--allowedTools', agent.allowed_tools || claude_allowed_tools];
      if (agent.model) args.push('--model', agent.model);
      child = spawn(claude_command, args, opts);
      log.write(`$ ${claude_command} -p <prompt>\n\n`);
    }

    const run = { child, startedAt, output: '' };
    this.running.set(agent.id, run);
    Object.assign(st, { status: 'working', lastStart: startedAt, trigger, needsYou: null, current: 'Starting…' });
    this.saveState();
    this.emit();

    const onData = chunk => {
      const s = chunk.toString();
      log.write(s);
      run.output = (run.output + s).slice(-200_000);
      const last = s.replace(ANSI, '').split('\n').map(l => l.trim()).filter(Boolean).pop();
      if (last) {
        st.current = last.slice(0, 160);
        this.emitSoon();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    const timeout = setTimeout(() => {
      run.timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, (agent.timeout_minutes || this.roster.settings.timeout_minutes) * 60e3);

    let finished = false;
    const finish = (code, errMsg) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      this.running.delete(agent.id);
      const endedAt = Date.now();
      let result = summarise(agent, run.output, code);
      if (errMsg) result = { summary: '', next: null, needsYou: errMsg };
      if (run.timedOut) result.needsYou = `Timed out after ${this.roster.settings.timeout_minutes} min`;
      if (run.stopped) result.needsYou = 'Stopped by you';
      log.end(`\n\n# exit ${code} after ${Math.round((endedAt - startedAt) / 1000)}s\n`);

      const today = new Date().toDateString();
      if (st.doneDate !== today) Object.assign(st, { doneDate: today, doneToday: 0 });
      const ok = !result.needsYou;
      if (ok) st.doneToday += 1;
      Object.assign(st, {
        status: result.needsYou ? 'needs_you' : 'done',
        lastEnd: endedAt,
        exitCode: code,
        summary: result.summary || st.summary,
        next: result.next,
        needsYou: result.needsYou,
        current: null,
      });
      st.history = [{ start: startedAt, end: endedAt, code, summary: result.summary, needsYou: result.needsYou, trigger }, ...(st.history || [])].slice(0, 20);
      this.saveState();
      this.emit();
      this.drain();
    };
    child.on('error', err =>
      finish(-1, err.code === 'ENOENT' && agent.type === 'claude'
        ? `Claude Code CLI not found ("${this.roster.settings.claude_command}") — install it or set settings.claude_command`
        : `Could not start: ${err.message}`));
    child.on('close', code => finish(code ?? -1));
  }

  stop(id) {
    const run = this.running.get(id);
    if (run) {
      run.stopped = true;
      run.child.kill('SIGTERM');
      return true;
    }
    const i = this.queue.findIndex(q => q.id === id);
    if (i >= 0) {
      this.queue.splice(i, 1);
      this.agentState(id).status = 'idle';
      this.emit();
      return true;
    }
    return false;
  }

  drain() {
    while (this.queue.length && this.running.size < this.roster.settings.max_parallel) {
      const { id, trigger } = this.queue.shift();
      const agent = this.agent(id);
      if (agent) this.start(agent, trigger);
    }
  }

  tick() {
    if (!this.scheduler) return;
    const now = Date.now();
    for (const a of this.roster.agents) {
      if (!a.enabled || this.running.has(a.id) || this.queue.some(q => q.id === a.id)) continue;
      const st = this.agentState(a.id);
      if (!st.firstSeen) st.firstSeen = now; // anchor so never-run daily agents wait for their slot
      const due = nextRunAt(a.schedule, st.lastStart ?? (a.schedule.kind === 'every' ? null : st.firstSeen), now);
      if (due !== null && due <= now) this.run(a.id, 'schedule');
    }
  }

  // ── view model for the dashboard ──
  snapshot() {
    const now = Date.now();
    const endOfDay = new Date();
    endOfDay.setHours(23, 59, 59, 999);
    const today = new Date().toDateString();
    let working = 0, upcoming = 0, needYou = 0, doneToday = 0;
    const departments = this.roster.departments.map(d => {
      const agents = d.agents.map(a => {
        const st = this.agentState(a.id);
        const anchor = st.lastStart ?? (a.schedule.kind === 'every' ? null : st.firstSeen ?? now);
        const next = a.enabled && this.scheduler ? nextRunAt(a.schedule, anchor, now) : null;
        const done = st.doneDate === today ? st.doneToday || 0 : 0;
        let status = st.status;
        if (!a.enabled) status = 'not_hired';
        else if (status === 'done' && st.lastEnd && new Date(st.lastEnd).toDateString() !== today) status = 'idle';
        if (a.enabled) {
          if (status === 'working') working++;
          if (status === 'needs_you') needYou++;
          if (next && next > now && next <= endOfDay.getTime()) upcoming++;
          doneToday += done;
        }
        return {
          id: a.id, name: a.name, role: a.role || '', color: a.color || 'blue', type: a.type,
          schedule: a.scheduleText, status, doneToday: done,
          summary: st.summary || null, next: st.next || null, needsYou: st.needsYou || null,
          current: st.current || null, lastStart: st.lastStart || null, lastEnd: st.lastEnd || null,
          nextRun: next, history: (st.history || []).slice(0, 5),
        };
      });
      const busy = agents.filter(a => a.status === 'working').length;
      return { id: d.id, name: d.name, tagline: d.tagline, enabled: d.enabled, busy, agents };
    });
    return {
      now, source: this.roster.source, scheduler: this.scheduler,
      tiles: { working, upcoming, needYou, doneToday },
      departments,
    };
  }

  emit() {
    const data = JSON.stringify(this.snapshot());
    for (const res of this.listeners) res.write(`data: ${data}\n\n`);
  }

  emitSoon() {
    if (this._emitTimer) return;
    this._emitTimer = setTimeout(() => { this._emitTimer = null; this.emit(); }, 500);
  }
}

// ───────────────────────── http ─────────────────────────

function serve(office, { port, host }) {
  const send = (res, code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(/^\/api\/agents\/([\w-]+)\/(run|stop|log)$/);
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html'))
        return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8'), 'text/html; charset=utf-8');
      if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, office.snapshot());
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(`data: ${JSON.stringify(office.snapshot())}\n\n`);
        office.listeners.add(res);
        req.on('close', () => office.listeners.delete(res));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/reload') { office.reload(); return send(res, 200, { ok: true }); }
      if (m && m[2] === 'log' && req.method === 'GET') {
        if (!office.agent(m[1])) return send(res, 404, { error: 'unknown agent' });
        const p = path.join(LOG_DIR, `${m[1]}.log`);
        const text = fs.existsSync(p) ? fs.readFileSync(p, 'utf8').slice(-20000) : 'No runs yet.';
        return send(res, 200, text, 'text/plain; charset=utf-8');
      }
      if (m && req.method === 'POST' && m[2] === 'run') return send(res, 200, office.run(m[1], 'manual'));
      if (m && req.method === 'POST' && m[2] === 'stop') return send(res, 200, { ok: office.stop(m[1]) });
      send(res, 404, { error: 'not found' });
    } catch (err) {
      send(res, 400, { error: err.message });
    }
  });
  server.listen(port, host, () => {
    console.log(`\n🏢 AI Office open at http://${host}:${port}`);
    console.log(`   Roster: ${office.roster.source} · ${office.roster.agents.filter(a => a.enabled).length} agents on staff`);
    console.log(`   Scheduler: ${office.scheduler ? 'on' : 'off'} · Ctrl+C to close the office\n`);
  });
  return server;
}

// ───────────────────────── cli ─────────────────────────

function fmt(ts) {
  return ts ? new Date(ts).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] && !args[0].startsWith('--') ? args[0] : 'serve';
  const flag = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : dflt;
  };

  if (cmd === 'list') {
    const office = new Office();
    for (const d of office.snapshot().departments) {
      console.log(`\n${d.name}${d.enabled ? '' : '  (not hired yet)'}`);
      for (const a of d.agents)
        console.log(`  ${a.id.padEnd(20)} ${a.type.padEnd(7)} ${a.schedule.padEnd(18)} next: ${fmt(a.nextRun).padEnd(14)} ${a.status}`);
    }
    return;
  }

  if (cmd === 'run') {
    const id = args[1];
    if (!id) throw new Error('Usage: node office/office.mjs run <agent-id>');
    const office = new Office({ scheduler: false });
    const agent = office.agent(id);
    if (!agent) throw new Error(`No agent "${id}". Try: node office/office.mjs list`);
    office.emit = () => {};
    office.emitSoon = () => {};
    const res = office.run(id, 'cli');
    const st = office.agentState(id);
    if (res.status === 'working') {
      const run = office.running.get(id);
      run.child.stdout.pipe(process.stdout);
      run.child.stderr.pipe(process.stderr);
      await new Promise(r => run.child.on('close', () => setImmediate(r)));
    }
    console.log(`\n── ${agent.name}: ${st.status}`);
    if (st.summary) console.log(`   ${st.summary}`);
    if (st.needsYou) console.log(`   ⚠ ${st.needsYou}`);
    process.exitCode = st.status === 'needs_you' ? 1 : 0;
    return;
  }

  if (cmd === 'serve') {
    const office = new Office({ scheduler: !args.includes('--no-scheduler') });
    serve(office, { port: Number(flag('--port', process.env.OFFICE_PORT || 4747)), host: flag('--host', '127.0.0.1') });
    office.tick();
    setInterval(() => office.tick(), 30e3);
    setInterval(() => office.emit(), 60e3); // keep "next run" times fresh
    const close = () => {
      for (const { child } of office.running.values()) child.kill('SIGTERM');
      process.exit(0);
    };
    process.on('SIGINT', close);
    process.on('SIGTERM', close);
    return;
  }

  throw new Error(`Unknown command "${cmd}". Use: serve | list | run <agent-id>`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(`office: ${err.message}`);
    process.exit(1);
  });
}
