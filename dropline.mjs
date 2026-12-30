#!/usr/bin/env node
/* Dropline receiver. No dependencies, Node 18+.
 *
 *   node dropline.mjs start [--port 8787] [--host <ip>] [--resume]
 *   node dropline.mjs watch            one line per new event, then keeps following
 *   node dropline.mjs say "text"       show a message on the page
 *   node dropline.mjs say --command -  same, as a command block, read from stdin
 *   node dropline.mjs status | stop
 *
 * The page sends to POST /api/drop in pieces, so an interrupted upload carries
 * on where it stopped. Everything lands in ~/.dropline/<session>/inbox.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.DROPLINE_HOME || path.join(os.homedir(), '.dropline');
const CURRENT = path.join(ROOT, 'current.json');

const PAGE_ORIGINS = (process.env.DROPLINE_ORIGINS || 'https://jogendra-india.github.io').split(',');
const PAGE_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

const MAX_FILE = 200 * 1024 * 1024;
const MAX_CHUNK = 4 * 1024 * 1024;
const MAX_SESSION = 2 * 1024 * 1024 * 1024;
const MAX_HOURS = 12;
const BAD_CODES = 10;
const BLOCK_MS = 5 * 60 * 1000;
// No 0/O or 1/I/L: the code is read off one screen and typed on another.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const newCode = () => Array.from({ length: 8 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
const tidyCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const readLines = (file) => {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};

/* Names come from the other computer. They end up in a path and in a line that
 * an LLM reads, so only plain characters survive, and not many of them. */
export function safeName(name, fallback = 'file') {
  const base = String(name || '').split(/[\\/]/).pop();
  const clean = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '');
  return (clean.length > 80 ? clean.slice(0, 40) + '_' + clean.slice(-39) : clean) || fallback;
}

export function lanAddress() {
  const found = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) found.push(a.address);
    }
  }
  return found.find((a) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a)) || found[0] || '127.0.0.1';
}

export function createSession({ resume = false, port, host }) {
  fs.mkdirSync(ROOT, { recursive: true });
  const old = readJson(CURRENT);
  if (resume && old && fs.existsSync(old.dir)) return { ...old, port: port || old.port, host: host || lanAddress(), pid: process.pid };
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const dir = path.join(ROOT, `${stamp}-${crypto.randomBytes(2).toString('hex')}`);
  fs.mkdirSync(path.join(dir, 'inbox'), { recursive: true });
  return {
    dir, code: newCode(), admin: crypto.randomBytes(24).toString('hex'),
    port: port || 8787, host: host || lanAddress(), pid: process.pid,
  };
}

export function createReceiver(session, { onEvent = () => {} } = {}) {
  const inbox = path.join(session.dir, 'inbox');
  const partDir = path.join(session.dir, 'partial');
  fs.mkdirSync(partDir, { recursive: true });
  const eventsFile = path.join(session.dir, 'events.jsonl');
  const messagesFile = path.join(session.dir, 'messages.jsonl');

  const past = readLines(eventsFile);
  const done = new Set(past.filter((e) => e.id).map((e) => e.id));
  let used = past.reduce((n, e) => n + (e.size || 0), 0);
  let count = past.filter((e) => e.id).length;
  const messages = readLines(messagesFile);
  const busy = new Set();
  const joined = new Set();
  const bad = new Map();

  function event(e) {
    const row = { at: new Date().toISOString(), ...e };
    fs.appendFileSync(eventsFile, JSON.stringify(row) + '\n');
    onEvent(row);
  }

  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  async function readBody(req, limit) {
    const parts = [];
    let size = 0;
    for await (const part of req) {
      size += part.length;
      if (size > limit) throw Object.assign(new Error('Too large.'), { status: 413 });
      parts.push(part);
    }
    return Buffer.concat(parts);
  }

  async function drop(req, res, q, ip) {
    const id = q.get('id') || '';
    const total = Number(q.get('total'));
    const offset = Number(q.get('offset'));
    const kind = q.get('kind') === 'text' ? 'text' : 'file';
    if (!/^[a-f0-9-]{16,40}$/.test(id) || !Number.isSafeInteger(total) || !Number.isSafeInteger(offset) || total < 0 || offset < 0) {
      return send(res, 400, { error: 'Bad request.' });
    }
    if (total > MAX_FILE) return send(res, 413, { error: `The limit is ${MAX_FILE / 1048576} MB per file.` });
    if (used + total > MAX_SESSION) return send(res, 507, { error: 'This session is full. Start a new one.' });
    if (done.has(id)) { req.resume(); return send(res, 200, { done: true }); }
    if (busy.has(id)) { req.resume(); return send(res, 409, { error: 'Still writing the last piece.', busy: true }); }
    busy.add(id);
    try {
      const body = await readBody(req, MAX_CHUNK);
      const part = path.join(partDir, id);
      const have = fs.existsSync(part) ? fs.statSync(part).size : 0;
      // The page asks again after a lost reply; tell it where to carry on.
      if (offset !== have) return send(res, 409, { have });
      if (have + body.length > total) return send(res, 400, { error: 'More data than announced.' });
      fs.appendFileSync(part, body);
      if (have + body.length < total) return send(res, 200, { have: have + body.length });

      const name = safeName(q.get('name'), kind === 'text' ? 'paste.txt' : 'file');
      const file = path.join(inbox, `${String(count + 1).padStart(3, '0')}-${name}`);
      fs.renameSync(part, file);
      count += 1; used += total; done.add(id);
      event({ type: kind, id, file, size: total, machine: safeName(q.get('machine'), ''), ip });
      return send(res, 200, { done: true });
    } finally {
      busy.delete(id);
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const origin = req.headers.origin;
    const own = `http://${req.headers.host}`;

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Vary', 'Origin');
    if (origin && origin !== own) {
      if (!PAGE_ORIGINS.includes(origin)) return send(res, 403, { error: 'This page may not use this service.' });
      res.setHeader('Access-Control-Allow-Origin', origin);
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Methods': 'GET, POST',
          'Access-Control-Allow-Headers': 'content-type, x-dropline-code',
          'Access-Control-Allow-Private-Network': 'true',
          'Access-Control-Max-Age': '600',
        });
        return res.end();
      }
    }

    if (req.method === 'GET' && Object.hasOwn(PAGE_FILES, url.pathname)) {
      const [file, type] = PAGE_FILES[url.pathname];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(HERE, file)));
    }
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found.' });

    // The local command line, never the page.
    if (['/api/say', '/api/stop', '/api/ping'].includes(url.pathname)) {
      if (req.method !== 'POST' || origin || !same(req.headers['x-dropline-admin'], session.admin)) {
        return send(res, 403, { error: 'Not allowed.' });
      }
      if (url.pathname === '/api/ping') return send(res, 200, { ok: true });
      if (url.pathname === '/api/stop') {
        send(res, 200, { ok: true });
        return receiver.emit('dropline-stop');
      }
      const { text, command } = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8'));
      const message = { n: messages.length + 1, at: new Date().toISOString(), text: String(text), command: !!command };
      messages.push(message);
      fs.appendFileSync(messagesFile, JSON.stringify(message) + '\n');
      return send(res, 200, { ok: true, n: message.n, pages: joined.size });
    }

    const tries = bad.get(ip);
    if (tries && tries.until > Date.now()) return send(res, 429, { error: 'Too many wrong codes. Wait 5 minutes.' });
    if (!same(tidyCode(req.headers['x-dropline-code']), session.code)) {
      const n = (tries && !tries.until ? tries.n : 0) + 1;
      bad.set(ip, { n, until: n >= BAD_CODES ? Date.now() + BLOCK_MS : 0 });
      if (n >= BAD_CODES) event({ type: 'blocked', ip });
      return send(res, 401, { error: 'Wrong code.' });
    }
    bad.delete(ip);

    if (req.method === 'GET' && url.pathname === '/api/messages') {
      if (!joined.has(ip)) { joined.add(ip); event({ type: 'joined', ip }); }
      const since = Number(url.searchParams.get('since')) || 0;
      return send(res, 200, { messages: messages.filter((m) => m.n > since), max: MAX_FILE });
    }
    if (req.method === 'POST' && url.pathname === '/api/drop') return drop(req, res, url.searchParams, ip);
    return send(res, 404, { error: 'Not found.' });
  }

  const receiver = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'The receiver had an error.' });
      if (!err.status) console.error(err);
    });
  });
  return receiver;
}

const mb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} bytes`);
export function describe(e) {
  const from = `${e.machine ? `${e.machine} ` : ''}(${e.ip})`;
  if (e.type === 'joined') return `JOINED ${from}`;
  if (e.type === 'blocked') return `BLOCKED ${from}: ${BAD_CODES} wrong codes`;
  return `NEW ${e.type} ${mb(e.size)} from ${from}: ${e.file}`;
}

async function call(session, route, body) {
  const res = await fetch(`http://127.0.0.1:${session.port}${route}`, {
    method: 'POST', headers: { 'x-dropline-admin': session.admin }, body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`The receiver answered ${res.status}.`);
  return res.json();
}

const alive = (session) => call(session, '/api/ping').then(() => true, () => false);

async function start(opts) {
  const old = readJson(CURRENT);
  if (old && await alive(old)) {
    console.log(`Already running: http://${old.host}:${old.port}/  code ${old.code}`);
    return;
  }
  const session = createSession(opts);
  const server = createReceiver(session, { onEvent: (e) => console.log(describe(e)) });
  // The page reaches the LAN address, this computer's own commands use 127.0.0.1.
  const local = http.createServer((req, res) => server.emit('request', req, res));
  const listen = (s, host) => new Promise((ok, no) => { s.once('error', no); s.listen(session.port, host, ok); });
  await listen(server, session.host);
  if (session.host !== '127.0.0.1' && session.host !== '0.0.0.0') await listen(local, '127.0.0.1');
  fs.writeFileSync(CURRENT, JSON.stringify(session, null, 2), { mode: 0o600 });

  const pretty = `${session.code.slice(0, 4)}-${session.code.slice(4)}`;
  console.log(`Endpoint: ${session.host}:${session.port}`);
  console.log(`Code:     ${pretty}`);
  console.log(`Page:     ${PAGE_ORIGINS[0]}/dropline/#e=${session.host}:${session.port}&k=${session.code}`);
  console.log(`Direct:   http://${session.host}:${session.port}/#k=${session.code}`);
  console.log(`Inbox:    ${path.join(session.dir, 'inbox')}`);

  const quit = (why) => { console.log(`STOPPED ${why}`); setTimeout(() => process.exit(0), 100); };
  server.on('dropline-stop', () => quit('on request'));
  process.on('SIGINT', () => quit('by signal'));
  process.on('SIGTERM', () => quit('by signal'));
  setTimeout(() => quit(`after ${MAX_HOURS} hours`), MAX_HOURS * 3600 * 1000).unref();
}

async function watch() {
  const session = readJson(CURRENT);
  if (!session) { console.log('No session. Run start first.'); process.exit(1); }
  const events = path.join(session.dir, 'events.jsonl');
  const cursor = path.join(session.dir, 'cursor');
  let seen = Number(readJson(cursor)) || 0;
  let misses = 0;
  for (let tick = 0; ; tick++) {
    const rows = readLines(events);
    for (const row of rows.slice(seen)) console.log(describe(row));
    if (rows.length !== seen) { seen = rows.length; fs.writeFileSync(cursor, String(seen)); }
    if (tick % 10 === 0) {
      misses = await alive(session) ? 0 : misses + 1;
      if (misses >= 2) { console.log('RECEIVER DOWN. Start it again with: start --resume'); process.exit(1); }
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function main(argv) {
  const [command, ...rest] = argv;
  const flag = (name) => { const i = rest.indexOf(name); if (i < 0) return undefined; return rest.splice(i, 2)[1]; };
  const has = (name) => { const i = rest.indexOf(name); if (i < 0) return false; rest.splice(i, 1); return true; };
  if (command === 'start') return start({ port: Number(flag('--port')) || undefined, host: flag('--host'), resume: has('--resume') });
  if (command === 'watch') return watch();
  const session = readJson(CURRENT);
  if (command === 'say' && session) {
    const isCommand = has('--command');
    const text = rest[0] === '-' ? fs.readFileSync(0, 'utf8').trimEnd() : rest.join(' ');
    if (!text) throw new Error('Nothing to say.');
    const r = await call(session, '/api/say', { text, command: isCommand });
    console.log(r.pages ? `Sent (message ${r.n}).` : `Saved (message ${r.n}); no page has joined yet.`);
    return;
  }
  if (command === 'stop' && session) { await call(session, '/api/stop'); console.log('Stopped.'); return; }
  if (command === 'status') {
    if (!session) return console.log('No session yet.');
    console.log(`${await alive(session) ? 'Running' : 'Not running'}: http://${session.host}:${session.port}/  code ${session.code}\nFolder: ${session.dir}`);
    return;
  }
  console.log('Usage: dropline.mjs start [--port n] [--host ip] [--resume] | watch | say [--command] <text|-> | status | stop');
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => { console.error(err.message); process.exit(1); });
}
