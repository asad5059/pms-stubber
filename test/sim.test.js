import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { renderTemplate } from '../src/template.js';
import { checkTarget } from '../src/guard.js';
import { Store } from '../src/store.js';
import { Client, validateBody } from '../src/client.js';
import { Listener } from '../src/listener.js';
import { runFlow } from '../src/flow.js';
import { createApp } from '../src/server.js';
import { DEFAULT_CONTRACTS, DEFAULT_SETTINGS } from '../src/defaults.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pms-sim-'));
const ctx = (extra = {}) => ({ vars: {}, now: new Date('2026-01-01T00:00:00Z'), seq: () => 1, random: () => 0, ...extra });

test('template keeps the type of a whole-string placeholder and interpolates inside text', () => {
  assert.equal(renderTemplate('{{seq:x}}', ctx({ seq: () => 42 })), 42);
  assert.equal(renderTemplate('id-{{seq:x}}', ctx({ seq: () => 42 })), 'id-42');
  assert.equal(renderTemplate('{{now+2h}}', ctx()), '2026-01-01T02:00:00.000Z');
  assert.deepEqual(renderTemplate({ a: ['{{var:v}}'] }, ctx({ vars: { v: 7 } })), { a: [7] });
});

test('template fallback chain uses the first non-empty part and throws when nothing resolves', () => {
  assert.equal(renderTemplate('{{var:a || profile.p || 9}}', ctx({ profile: { p: 'x' } })), 'x');
  assert.equal(renderTemplate('{{var:a || var:b || 9}}', ctx()), 9);
  assert.equal(renderTemplate("{{var:a || ''}}", ctx()), '');
  assert.equal(renderTemplate('{{var:a || null}}', ctx()), null);
  assert.throws(() => renderTemplate('{{var:missing}}', ctx()), /Cannot resolve/);
});

test('guard refuses disallowed environments and production-looking hosts, and asks before a new remote host', () => {
  const profile = { env: 'dev', baseUrl: 'https://dev.example.com', wsUrl: 'wss://dev.example.com:8765' };
  assert.equal(checkTarget({ ...profile, env: 'prod' }, DEFAULT_SETTINGS).ok, false);
  assert.equal(checkTarget({ ...profile, baseUrl: 'https://app.example.com' }, DEFAULT_SETTINGS).ok, false);
  const pending = checkTarget(profile, DEFAULT_SETTINGS, []);
  assert.equal(pending.needsApproval, true);
  assert.equal(checkTarget(profile, DEFAULT_SETTINGS, ['dev.example.com']).ok, true);
  assert.equal(checkTarget({ env: 'local', baseUrl: 'http://localhost:8000', wsUrl: 'ws://127.0.0.1:1' }, DEFAULT_SETTINGS).ok, true);
});

test('every built-in contract template renders and matches its own schema', () => {
  const store = new Store(tmp());
  store.saveProfile('p', { env: 'local', pms: 'opendental', baseUrl: 'http://localhost', wsUrl: 'ws://localhost' });
  const client = new Client(store);
  for (const c of DEFAULT_CONTRACTS.filter((x) => x.template && x.id !== 'confirm_pms_write')) {
    const { validation } = client.render(c.id, { profileName: 'p', vars: { patient_id: 1, appointment_id: 2 } });
    assert.deepEqual(validation.errors, [], c.id);
  }
});

test('contract schema rejects a numeric patient_id, because the web app matches it against a text column and fails after answering 200', () => {
  const contract = DEFAULT_CONTRACTS.find((c) => c.id === 'update_patient');
  const body = (patientId) => [{ patient_id: patientId, first_name: 'A', last_name: 'B', middle_initial: null, preferred_name: null, birth_date: null, sex: null, address_1: null, address_2: null, city: null, state: null, zipcode: null, email: null, cell_phone: null, home_phone: null, work_phone: null, drivers_license: null, social_security: null, receives_sms: true, receives_email: true }];
  assert.equal(validateBody(contract, body('12')).valid, true);
  assert.equal(validateBody(contract, body(12)).valid, false);
});

test('contract schema rejects a patient payload that is missing a key the backend reads with []', () => {
  const contract = DEFAULT_CONTRACTS.find((c) => c.id === 'update_patient');
  const { valid, errors } = validateBody(contract, [{ patient_id: 1, first_name: 'A', last_name: 'B' }]);
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes('middle_initial')));
});

test('contract override wins over the built-in and reset restores it', () => {
  const store = new Store(tmp());
  const original = store.getContract('update_patient', 'opendental');
  store.saveContract('update_patient', { ...original, path: '/data_sync/v2/patient' });
  assert.equal(store.getContract('update_patient', 'opendental').path, '/data_sync/v2/patient');
  assert.equal(store.getContract('update_patient', 'opendental').source, 'override');
  assert.equal(store.contractHistory('update_patient').length, 1);
  store.resetContract('update_patient');
  assert.equal(store.getContract('update_patient', 'opendental').path, '/data_sync/update/patient');
});

// A stand-in for the web app: records HTTP calls and pushes one writeback command over its socket.
async function fakeBackend() {
  const requests = [];
  const sockets = { headers: [], server: null };
  const httpServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(req.url.startsWith('/data_sync/get_pms_updates')
        ? { update_pms_commands: [{ schemas: [{ operation: 'insert_patient_note', table: null, fields: null }], data: [{ operation_id: 5, data: [{ note: 'n', patient_id: '1' }] }] }] }
        : { status: 'OK' }));
    });
  });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.on('listening', r));
  wss.on('connection', (socket, req) => {
    sockets.headers.push(req.headers.authorization);
    socket.send(JSON.stringify({ practice_id: 1, command: 'update_pms', command_data: { schemas: [{ operation: 'update', table: 'appointment' }, { operation: 'insert', table: 'appt_log' }], data: [{ operation_id: 77, data: [{ values: [1, 'x'], conditions: [9] }, { values: ['u', 9, 'R'] }] }] } }));
  });
  return {
    requests, sockets,
    httpUrl: `http://127.0.0.1:${httpServer.address().port}`,
    wsUrl: `ws://127.0.0.1:${wss.address().port}?pms_version=1.0`,
    close: () => { wss.clients.forEach((c) => c.terminate()); wss.close(); httpServer.close(); },
  };
}

const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error('timed out waiting for condition');
};

test('send posts the rendered contract with the token header, and blocks a body that breaks the schema', async () => {
  const backend = await fakeBackend();
  const store = new Store(tmp());
  store.saveProfile('local', { env: 'local', baseUrl: backend.httpUrl, wsUrl: backend.wsUrl, token: 'tok', clinicNum: '0' });
  const client = new Client(store);
  try {
    const ok = await client.send('update_patient');
    assert.equal(ok.response.status, 200);
    const sent = backend.requests.at(-1);
    assert.equal(sent.method, 'PUT');
    assert.equal(sent.url, '/data_sync/update/patient');
    assert.equal(sent.auth, 'Token tok');
    assert.equal(sent.body[0].patient_id, '9000001', 'PMS patient ids are strings');

    const before = backend.requests.length;
    const blocked = await client.send('update_patient', { body: [{ patient_id: 1 }] });
    assert.equal(blocked.blocked, true);
    assert.equal(backend.requests.length, before);
  } finally { backend.close(); }
});

test('listener connects with the bare token, acks a table command with one element per schema, and honours ack modes', async () => {
  const backend = await fakeBackend();
  const store = new Store(tmp());
  store.saveProfile('local', { env: 'local', baseUrl: backend.httpUrl, wsUrl: backend.wsUrl, token: 'tok' });
  const client = new Client(store);
  const listener = new Listener({ store, client });
  try {
    listener.start();
    await until(() => backend.requests.some((r) => r.url === '/data_sync/confirm_pms_write'));
    assert.deepEqual(backend.sockets.headers, ['tok']);
    const ack = backend.requests.find((r) => r.url === '/data_sync/confirm_pms_write');
    assert.equal(ack.body.operation_id, 77);
    assert.equal(ack.body.elements.length, 2);
    assert.equal(ack.body.elements[0].num_rows_modified, 1);
    assert.equal(ack.body.elements[0].result_code, 'S');

    listener.configure({ ackMode: 'fail' });
    const failAck = (await listener.ack({ schemas: [{ operation: 'insert_patient_note' }], data: [{ operation_id: 8, data: [{ note: 'x' }] }] }))[0];
    assert.equal(failAck.request.body.elements[0].num_rows_modified, 0);
    assert.equal(failAck.request.body.elements[0].result_code, 'E');
    assert.equal(failAck.request.body.elements[0].inserted_primary_key, '', 'the web app treats any id as success, so a failure must not carry one');

    listener.configure({ ackMode: 'none' });
    const before = backend.requests.length;
    await listener.ack({ schemas: [{ operation: 'insert_patient_note' }], data: [{ operation_id: 9, data: [{}] }] });
    assert.equal(backend.requests.length, before);
  } finally { listener.stop(); backend.close(); }
});

test('pull falls back to HTTP and acks the commands it receives', async () => {
  const backend = await fakeBackend();
  const store = new Store(tmp());
  store.saveProfile('local', { env: 'local', baseUrl: backend.httpUrl, wsUrl: backend.wsUrl, token: 'tok' });
  const listener = new Listener({ store, client: new Client(store) });
  try {
    const { count } = await listener.pull();
    assert.equal(count, 1);
    assert.equal(backend.requests.at(-1).body.operation_id, 5);
  } finally { backend.close(); }
});

test('visit flow reuses one patient and appointment id and sends status updates in order', async () => {
  const backend = await fakeBackend();
  const store = new Store(tmp());
  store.saveProfile('local', { env: 'local', baseUrl: backend.httpUrl, wsUrl: backend.wsUrl, token: 'tok', statusIds: { check_in: 2, seated: 3 } });
  const client = new Client(store);
  try {
    const flow = store.listFlows().find((f) => f.id === 'visit-lifecycle');
    const fast = { ...flow, steps: flow.steps.map((s) => ({ ...s, delayMs: 0 })) };
    const run = await runFlow({ client, store, flow: fast });
    assert.equal(run.ok, true);
    const [patient, appointment, checkIn, seated, completed] = backend.requests.map((r) => r.body[0]);
    assert.equal(typeof patient.patient_id, 'string');
    assert.equal(typeof appointment.patient_id, 'string');
    assert.equal(appointment.patient_id, patient.patient_id);
    assert.equal(checkIn.appointment_id, appointment.appointment_id);
    assert.equal(checkIn.pms_arrival_status, 2);
    assert.equal(seated.pms_arrival_status, 3);
    assert.equal(completed.status, 'C');
    assert.equal(completed.appointment_id, appointment.appointment_id);
  } finally { backend.close(); }
});

// A stand-in for the web app's /accounts/upload_api_key, which accepts HTTP Basic and returns the practice's token.
async function fakeLoginBackend() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    seen.push({ path: url.pathname, practiceUid: url.searchParams.get('practice_uid'), auth: req.headers.authorization });
    const valid = req.headers.authorization === `Basic ${Buffer.from('dev@example.test:s3cret').toString('base64')}` || req.headers.authorization === 'Token stored-tok';
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = valid ? 200 : 401;
    const practices = [{ id: 7, practice_uid: 'p_abc', name: 'Test Dental', management_system_name: 'opendental', city: 'X' }];
    res.end(JSON.stringify(!valid ? { detail: 'Invalid username/password.' } : url.pathname === '/data/practices' ? practices : { status: 'success', token: 'tok-from-login' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { seen, baseUrl: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

async function putProfile(app, body) {
  await new Promise((r) => app.server.listening ? r() : app.server.listen(0, '127.0.0.1', r));
  return fetch(`http://127.0.0.1:${app.server.address().port}/api/profiles`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-PMS-Sim': '1' }, body: JSON.stringify(body) });
}

test('saving a profile with a password fetches the token over Basic auth and stores the token but never the password', async () => {
  const backend = await fakeLoginBackend();
  const dir = tmp();
  const app = createApp({ dataDir: dir });
  try {
    const res = await putProfile(app, { name: 'p', env: 'local', baseUrl: backend.baseUrl, wsUrl: 'ws://localhost:8766', practiceUid: 'p_abc', loginEmail: 'dev@example.test', login: { password: 's3cret' } });
    assert.equal(res.status, 200);
    assert.equal(backend.seen[0].path, '/accounts/upload_api_key');
    assert.equal(backend.seen[0].practiceUid, 'p_abc');
    assert.equal(app.store.getProfile('p').token, 'tok-from-login');
    const onDisk = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    assert.ok(!onDisk.includes('s3cret'));
    assert.equal('login' in app.store.getProfile('p'), false);
  } finally { app.server.close(); backend.close(); }
});

test('a rejected login saves nothing, and a disallowed environment is refused before any request is made', async () => {
  const backend = await fakeLoginBackend();
  const app = createApp({ dataDir: tmp() });
  try {
    const bad = await putProfile(app, { name: 'p', env: 'local', baseUrl: backend.baseUrl, wsUrl: 'ws://localhost:8766', practiceUid: 'p_abc', loginEmail: 'dev@example.test', login: { password: 'wrong' } });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /HTTP 401/);
    assert.equal(app.store.getProfile('p'), null);

    const before = backend.seen.length;
    const blocked = await putProfile(app, { name: 'q', env: 'prod', baseUrl: backend.baseUrl, wsUrl: 'ws://localhost:8766', practiceUid: 'p_abc', loginEmail: 'dev@example.test', login: { password: 's3cret' } });
    assert.equal(blocked.status, 400);
    assert.equal(backend.seen.length, before);
  } finally { app.server.close(); backend.close(); }
});

async function postPractices(app, body) {
  await new Promise((r) => app.server.listening ? r() : app.server.listen(0, '127.0.0.1', r));
  return fetch(`http://127.0.0.1:${app.server.address().port}/api/practices`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-PMS-Sim': '1' }, body: JSON.stringify(body) });
}

test('practice list returns the uid, id, name and PMS of each practice the login can access', async () => {
  const backend = await fakeLoginBackend();
  const app = createApp({ dataDir: tmp() });
  try {
    const res = await postPractices(app, { env: 'local', baseUrl: backend.baseUrl, wsUrl: 'ws://localhost:8766', email: 'dev@example.test', password: 's3cret' });
    assert.deepEqual((await res.json()).practices, [{ uid: 'p_abc', id: 7, name: 'Test Dental', pms: 'opendental' }]);
    assert.equal(backend.seen[0].path, '/data/practices');

    const wrong = await postPractices(app, { env: 'local', baseUrl: backend.baseUrl, wsUrl: 'ws://localhost:8766', email: 'dev@example.test', password: 'nope' });
    assert.equal(wrong.status, 400);
    assert.match((await wrong.json()).error, /HTTP 401/);
  } finally { app.server.close(); backend.close(); }
});

test('practice list uses the stored token when no password is typed, and refuses a disallowed environment before any request', async () => {
  const backend = await fakeLoginBackend();
  const app = createApp({ dataDir: tmp() });
  try {
    app.store.saveProfile('p', { env: 'local', baseUrl: backend.baseUrl, wsUrl: 'ws://localhost:8766', token: 'stored-tok', httpAuthScheme: 'Token' });
    const res = await postPractices(app, { name: 'p', env: 'local', baseUrl: backend.baseUrl, wsUrl: 'ws://localhost:8766' });
    assert.equal((await res.json()).practices.length, 1);
    assert.equal(backend.seen.at(-1).auth, 'Token stored-tok');

    const before = backend.seen.length;
    const blocked = await postPractices(app, { env: 'prod', baseUrl: backend.baseUrl, wsUrl: 'ws://localhost:8766', email: 'dev@example.test', password: 's3cret' });
    assert.equal(blocked.status, 400);
    assert.equal(backend.seen.length, before);

    const none = await postPractices(app, { env: 'local', baseUrl: backend.baseUrl, wsUrl: 'ws://localhost:8766' });
    assert.equal(none.status, 400);
  } finally { app.server.close(); backend.close(); }
});
