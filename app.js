'use strict';
/* Everything shown from the other side goes in with textContent. This page can
 * share its origin with other apps, so nothing received may become markup. */
const $ = (id) => document.getElementById(id);
const CHUNK = 1024 * 1024;
const POLL_MS = 2000;

let base = '';
let code = '';
let since = 0;
let max = 200 * 1024 * 1024;
let polling = 0;
let queue = Promise.resolve();

const size = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const store = {
  get(k) { try { return localStorage.getItem(`dropline.${k}`) || ''; } catch { return ''; } },
  set(k, v) { try { localStorage.setItem(`dropline.${k}`, v); } catch { /* private mode */ } },
};

function newId() {
  // randomUUID is missing when the receiver serves this page over plain http.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function toBase(text) {
  const t = text.trim().replace(/\/+$/, '');
  const url = new URL(/^https?:\/\//i.test(t) ? t : `http://${t}`);
  return url.origin + url.pathname.replace(/\/+$/, '');
}

function options(extra = {}) {
  const o = { ...extra, cache: 'no-store', credentials: 'omit', headers: { 'x-dropline-code': code } };
  // Browsers allow https page -> http office address only when they can tell the
  // address is local. A private IP says so by itself; a bare name needs this.
  const host = new URL(base).hostname;
  if (location.protocol === 'https:' && base.startsWith('http:') && !/^[\d.]+$/.test(host) && host !== 'localhost') {
    o.targetAddressSpace = 'local';
  }
  return o;
}

async function api(path, extra) {
  const res = await fetch(base + path, options(extra));
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

function setState(text, cls) {
  $('state').textContent = text;
  $('state').className = cls || '';
}

/* --- connecting --- */

function showProblem(title, tips = [], link) {
  const box = $('problem');
  box.replaceChildren();
  const strong = document.createElement('strong');
  strong.textContent = title;
  box.append(strong);
  if (tips.length || link) {
    const ul = document.createElement('ul');
    for (const tip of tips) { const li = document.createElement('li'); li.textContent = tip; ul.append(li); }
    if (link) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = link.href; a.textContent = link.text;
      li.append('Or open the same page from the receiver: ', a);
      ul.append(li);
    }
    box.append(ul);
  }
  box.hidden = false;
}

async function connect() {
  $('problem').hidden = true;
  try { base = toBase($('endpoint').value); } catch { return showProblem('That endpoint is not a valid address.'); }
  code = $('code').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  $('go').disabled = true;
  setState('Connecting…');
  try {
    const { status, body } = await api('/api/messages?since=0');
    if (status !== 200) {
      setState('Not connected');
      return showProblem(body.error || `The receiver answered ${status}.`);
    }
    store.set('endpoint', $('endpoint').value.trim());
    store.set('machine', $('machine').value.trim());
    since = 0;
    $('messages').replaceChildren();
    take(body);
    $('connect').hidden = true;
    $('work').hidden = false;
    $('limit').textContent = `Up to ${size(max)} per file`;
    setState('Connected', 'on');
    $('paste').focus();
    poll(++polling);
  } catch {
    setState('Not connected');
    const own = location.origin === base;
    showProblem('No answer from the receiver.', [
      ...(own ? [] : ['If the browser asks to reach devices on your local network, choose Allow, then connect again.']),
      'Check the endpoint, and that the receiver is still running.',
    ], own || !base.startsWith('http:') ? null : { href: `${base}/#k=${code}`, text: base });
  } finally {
    $('go').disabled = false;
  }
}

/* --- messages from the other side --- */

async function copy(text, button) {
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch {
    const area = document.createElement('textarea');
    area.value = text;
    document.body.append(area);
    area.select();
    ok = document.execCommand('copy');
    area.remove();
  }
  button.textContent = ok ? 'Copied' : 'Select and copy it';
  setTimeout(() => { button.textContent = 'Copy'; }, 2000);
}

function take(body) {
  if (body.max) max = body.max;
  for (const m of body.messages || []) {
    if (m.n <= since) continue;
    since = m.n;
    const li = document.createElement('li');
    const top = document.createElement('div');
    top.className = 'top';
    const when = document.createElement('span');
    when.className = 'hint';
    when.textContent = `${new Date(m.at).toLocaleTimeString()}${m.command ? ' · command to run' : ''}`;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Copy';
    button.addEventListener('click', () => copy(m.text, button));
    top.append(when, button);
    const text = document.createElement(m.command ? 'pre' : 'p');
    text.textContent = m.text;
    li.append(top, text);
    $('messages').prepend(li);
    $('none').hidden = true;
  }
}

async function poll(run) {
  while (run === polling) {
    await wait(POLL_MS);
    try {
      const { status, body } = await api(`/api/messages?since=${since}`);
      if (status === 401) {
        polling++;
        $('work').hidden = true;
        $('connect').hidden = false;
        setState('Not connected');
        showProblem('This session has ended. Ask for the new code.');
        return;
      }
      if (status === 200) { take(body); setState('Connected', 'on'); }
    } catch {
      setState('Receiver not answering, trying again…', 'off');
    }
  }
}

/* --- sending --- */

function row(name) {
  const li = document.createElement('li');
  const label = document.createElement('span');
  label.className = 'name';
  label.textContent = name;
  const how = document.createElement('span');
  how.className = 'how';
  how.textContent = 'Waiting';
  const bar = document.createElement('progress');
  bar.max = 1; bar.value = 0;
  li.append(label, how, bar);
  $('sent').prepend(li);
  return {
    progress(part) { bar.value = part; how.textContent = `${Math.floor(part * 100)}%`; },
    note(text) { how.textContent = text; },
    done(text) { bar.remove(); how.textContent = text; },
    fail(text) { bar.remove(); how.textContent = text; how.classList.add('bad'); },
  };
}

async function deliver(data, name, kind, ui) {
  const id = newId();
  const about = `id=${id}&total=${data.size}&kind=${kind}&name=${encodeURIComponent(name)}&machine=${encodeURIComponent($('machine').value.trim())}`;
  let offset = 0;
  for (;;) {
    let reply;
    try {
      reply = await api(`/api/drop?${about}&offset=${offset}`, { method: 'POST', body: data.slice(offset, offset + CHUNK) });
    } catch {
      ui.note('Receiver not answering, will continue');
      await wait(3000);
      continue;
    }
    const { status, body } = reply;
    if (body.done) return;
    if (typeof body.have === 'number') { offset = body.have; ui.progress(data.size ? offset / data.size : 1); continue; }
    if (body.busy) { await wait(500); continue; }
    throw new Error(body.error || `The receiver answered ${status}.`);
  }
}

function sendData(make, name, kind) {
  const ui = row(name);
  // Read it now: a log that is still being written to must not change halfway.
  const ready = make().then((data) => ({ data }), (error) => ({ error }));
  const job = queue.then(async () => {
    const { data, error } = await ready;
    if (error) { ui.fail('Could not read it. Copy the file to the Desktop and send the copy.'); return false; }
    try {
      // The first pasted line is a label for this list only, never a file name.
      await deliver(data, kind === 'text' ? 'paste.txt' : name, kind, ui);
      ui.done(`Sent, ${size(data.size)}`);
      return true;
    } catch (err) {
      ui.fail(err.message);
      return false;
    }
  });
  queue = job;
  return job;
}

function sendFiles(list) {
  for (const file of list) {
    if (file.size > max) { row(file.name).fail(`Too big, the limit is ${size(max)}`); continue; }
    sendData(async () => new Blob([await file.arrayBuffer()]), file.name, 'file');
  }
}

async function sendText() {
  const text = $('paste').value;
  if (!text.trim()) return $('paste').focus();
  $('paste').value = '';
  const first = text.trim().split('\n')[0].slice(0, 60);
  const ok = await sendData(async () => new Blob([text]), `Text: ${first}`, 'text');
  if (!ok && !$('paste').value) $('paste').value = text;
}

/* --- wiring --- */

$('connect').addEventListener('submit', (e) => { e.preventDefault(); connect(); });
$('send').addEventListener('click', sendText);
$('pick').addEventListener('click', () => $('files').click());
$('files').addEventListener('change', () => { sendFiles([...$('files').files]); $('files').value = ''; });
$('paste').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.ctrlKey) sendText(); });
$('paste').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData ? e.clipboardData.files : [])];
  if (files.length) { e.preventDefault(); sendFiles(files); }
});

const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); document.body.classList.toggle('dragging', !$('work').hidden); } });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  document.body.classList.remove('dragging');
  if ($('work').hidden) showProblem('Connect first, then drop the files.');
  else sendFiles([...e.dataTransfer.files]);
});

const link = new URLSearchParams(location.hash.slice(1));
const served = location.protocol === 'http:' && !link.get('e');
$('endpoint').value = link.get('e') || (served ? location.host : store.get('endpoint'));
$('code').value = link.get('k') || '';
$('machine').value = store.get('machine');
if (location.hash) history.replaceState(null, '', location.pathname);
if ($('endpoint').value && !$('code').value) $('code').focus();
