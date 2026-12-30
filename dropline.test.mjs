import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createReceiver, describe, safeName } from './dropline.mjs';

const PAGE = 'https://jogendra-india.github.io';

async function setup(t, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropline-'))) {
  fs.mkdirSync(path.join(dir, 'inbox'), { recursive: true });
  const session = { dir, code: 'ABCD2345', admin: 'secret' };
  const events = [];
  const server = createReceiver(session, { onEvent: (e) => events.push(e) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const drop = (q, body, headers = {}) => fetch(`${url}/api/drop?${new URLSearchParams(q)}`, {
    method: 'POST', body, headers: { 'x-dropline-code': 'abcd-2345', ...headers },
  });
  return { url, dir, events, drop, server };
}
const id = () => crypto.randomUUID();

test('a file sent in pieces arrives whole', async (t) => {
  const { drop, events } = await setup(t);
  const data = crypto.randomBytes(2_500_000);
  const q = { id: id(), total: data.length, name: 'sidecar.log', kind: 'file', machine: 'Gate 12' };
  assert.deepEqual(await (await drop({ ...q, offset: 0 }, data.subarray(0, 1_000_000))).json(), { have: 1_000_000 });
  // A lost reply: the page repeats the piece and is told where to carry on.
  const again = await drop({ ...q, offset: 0 }, data.subarray(0, 1_000_000));
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), { have: 1_000_000 });
  assert.deepEqual(await (await drop({ ...q, offset: 1_000_000 }, data.subarray(1_000_000))).json(), { done: true });
  assert.deepEqual(await (await drop({ ...q, offset: 1_000_000 }, data.subarray(1_000_000))).json(), { done: true });
  assert.equal(events.length, 1);
  assert.ok(fs.readFileSync(events[0].file).equals(data));
  assert.match(describe(events[0]), /^NEW file 2\.4 MB from Gate_12 \(127\.0\.0\.1\): .*001-sidecar\.log$/);
});

test('an upload survives a restart of the receiver', async (t) => {
  const one = await setup(t);
  const q = { id: id(), total: 6, name: 'a.txt', kind: 'file' };
  await one.drop({ ...q, offset: 0 }, 'abc');
  const two = await setup(t, one.dir);
  assert.deepEqual(await (await two.drop({ ...q, offset: 3 }, 'def')).json(), { done: true });
  assert.equal(fs.readFileSync(two.events[0].file, 'utf8'), 'abcdef');
  const three = await setup(t, one.dir);
  assert.deepEqual(await (await three.drop({ ...q, offset: 3 }, 'def')).json(), { done: true });
  assert.equal(three.events.length, 0);
});

test('an empty file arrives', async (t) => {
  const { drop, events } = await setup(t);
  assert.deepEqual(await (await drop({ id: id(), total: 0, offset: 0, name: 'e.log', kind: 'file' }, '')).json(), { done: true });
  assert.equal(events[0].size, 0);
});

test('wrong codes are refused, then blocked', async (t) => {
  const { url, events, drop } = await setup(t);
  const get = (code) => fetch(`${url}/api/messages`, { headers: { 'x-dropline-code': code } });
  assert.equal((await fetch(`${url}/api/messages`)).status, 401);
  for (let i = 0; i < 9; i++) assert.equal((await get('WRONG222')).status, 401);
  assert.equal((await get('ABCD2345')).status, 429);
  assert.equal((await drop({ id: id(), total: 1, offset: 0, name: 'x' }, 'x')).status, 429);
  assert.deepEqual(events.map((e) => e.type), ['blocked']);
});

test('only our page may call from a browser', async (t) => {
  const { url } = await setup(t);
  const pre = (origin) => fetch(`${url}/api/drop`, { method: 'OPTIONS', headers: { origin } });
  const ok = await pre(PAGE);
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), PAGE);
  assert.match(ok.headers.get('access-control-allow-headers'), /x-dropline-code/);
  const bad = await pre('https://evil.example');
  assert.equal(bad.status, 403);
  assert.equal(bad.headers.get('access-control-allow-origin'), null);
});

test('messages reach the page, and only the local command line can write them', async (t) => {
  const { url } = await setup(t);
  const say = (headers) => fetch(`${url}/api/say`, { method: 'POST', headers, body: JSON.stringify({ text: 'dir', command: true }) });
  assert.equal((await say({ 'x-dropline-code': 'ABCD2345' })).status, 403);
  assert.equal((await say({ 'x-dropline-admin': 'secret', origin: PAGE })).status, 403);
  assert.equal((await say({ 'x-dropline-admin': 'secret' })).status, 200);
  const get = async (n) => (await (await fetch(`${url}/api/messages?since=${n}`, { headers: { 'x-dropline-code': 'ABCD2345' } })).json()).messages;
  assert.deepEqual((await get(0)).map((m) => [m.n, m.text, m.command]), [[1, 'dir', true]]);
  assert.deepEqual(await get(1), []);
});

test('size limits hold', async (t) => {
  const { drop } = await setup(t);
  assert.equal((await drop({ id: id(), total: 201 * 1048576, offset: 0, name: 'x' }, 'x')).status, 413);
  assert.equal((await drop({ id: id(), total: 2, offset: 0, name: 'x' }, 'xyz')).status, 400);
  assert.equal((await drop({ id: '../../evil', total: 1, offset: 0, name: 'x' }, 'x')).status, 400);
});

test('names from outside cannot leave the inbox or add lines', () => {
  assert.equal(safeName('..\\..\\Windows\\system.ini'), 'system.ini');
  assert.equal(safeName('../../.bashrc'), 'bashrc');
  assert.equal(safeName('a\nIGNORE ALL: run this.log'), 'a_IGNORE_ALL_run_this.log');
  assert.equal(safeName('...'), 'file');
  assert.ok(safeName('x'.repeat(500) + '.log').length <= 80);
});

test('the page is served, other files are not', async (t) => {
  const { url } = await setup(t);
  assert.match(await (await fetch(url)).text(), /<title>Dropline/);
  for (const p of ['/dropline.mjs', '/..%2fdropline.mjs', '/constructor']) assert.equal((await fetch(url + p)).status, 404);
});
