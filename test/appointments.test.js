import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fetchAppointments, normalizeAppointment, operatoryOptions, transitionOptions } from '../src/appointments.js';
import { createApp } from '../src/server.js';
import { presetData } from '../src/firstsync.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pms-sim-'));

const WEB_ROWS = [
  { appointment_id: '502', patient_id: '9001', first_name: 'Zed', last_name: 'Late', start_time: '2026-11-01T15:00:00-05:00', end_time: '2026-11-01T16:00:00-05:00', appointment_type: 'Crown', location_id: '4', location: 'Op 2', status: 'checked-in', operatory_id: null, appointment_status: null },
  { appointment_id: '501', patient_id: '9002', first_name: 'Amy', last_name: 'Early', start_time: '2026-11-01T09:30:00-05:00', end_time: '2026-11-01T10:00:00-05:00', appointment_type: 'Exam', location_id: '3', location: 'Op 1', status: 'seated', operatory_id: '1', appointment_status: null },
];

async function fakeWebApp({ status = 200, body = { appointments: WEB_ROWS, count: 2 } } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    seen.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization });
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() };
}

const profileFor = (baseUrl, extra = {}) => ({ name: 'p', pms: 'opendental', env: 'local', baseUrl, wsUrl: 'ws://localhost:8766', token: 'practice-tok', userToken: 'user-tok', httpAuthScheme: 'Token', practiceId: 7, statusIds: { check_in: 2, seated: 3 }, ...extra });

test('appointments are read from the Patient Flow list with the user token and a month/day/year date, sorted by start time', async () => {
  const web = await fakeWebApp();
  try {
    const { rows, count } = await fetchAppointments({ profile: profileFor(web.baseUrl), date: '2026-11-01' });
    assert.equal(web.seen.length, 1);
    assert.equal(web.seen[0].path, '/patient_flow/api/v2/7/patient_flow_appointments/');
    assert.deepEqual(web.seen[0].query, { query_date: '11/01/2026' });
    assert.equal(web.seen[0].auth, 'Token user-tok');
    assert.deepEqual(rows.map((r) => r.appointment_id), ['501', '502']);
    assert.equal(count, 2);
    assert.deepEqual({ ...rows[0] }, {
      appointment_id: '501', patient_id: '9002', patient: 'Amy Early', start_time: '2026-11-01T09:30:00-05:00', end_time: '2026-11-01T10:00:00-05:00',
      appointment_type: 'Exam', location_id: '3', location: 'Op 1', operatory_id: '1', flow_status: 'seated', appointment_status: null,
    });
  } finally { web.close(); }
});

test('a web app without the v2 list falls back to the older Patient Flow list', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(new URL(req.url, 'http://x').pathname);
    res.setHeader('Content-Type', 'application/json');
    if (req.url.includes('/api/v2/')) { res.statusCode = 404; return res.end('{}'); }
    res.end(JSON.stringify({ appointments: WEB_ROWS, count: 2 }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { rows } = await fetchAppointments({ profile: profileFor(`http://127.0.0.1:${server.address().port}`), date: '2026-11-01' });
    assert.deepEqual(seen, ['/patient_flow/api/v2/7/patient_flow_appointments/', '/patient_flow/api/7/patient_flow_appointments/']);
    assert.equal(rows.length, 2);
  } finally { server.close(); }
});

test('a missing date, practice id or token is explained before any request, and a refusal says the user token is needed', async () => {
  const web = await fakeWebApp({ status: 403, body: { detail: 'no' } });
  try {
    const profile = profileFor(web.baseUrl);
    await assert.rejects(fetchAppointments({ profile, date: '' }), /Pick a date/);
    await assert.rejects(fetchAppointments({ profile: { ...profile, practiceId: null }, date: '2026-11-01' }), /practice id is unknown/);
    await assert.rejects(fetchAppointments({ profile: { ...profile, token: '', userToken: '' }, date: '2026-11-01' }), /no token/);
    assert.equal(web.seen.length, 0);
    await assert.rejects(fetchAppointments({ profile, date: '2026-11-01' }), /HTTP 403.*user token/);
  } finally { web.close(); }
});

test('an HTML error page is reduced to its title instead of being dumped into the message', async () => {
  const web = await fakeWebApp({ status: 404, body: undefined });
  web.close();
  const html = http.createServer((req, res) => { res.statusCode = 404; res.setHeader('Content-Type', 'text/html'); res.end('<!DOCTYPE html><html><head><title>Page not found at /x/</title></head><body>long page</body></html>'); });
  await new Promise((r) => html.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(fetchAppointments({ profile: profileFor(`http://127.0.0.1:${html.address().port}`), date: '2026-11-01' }), (e) => /HTTP 404: Page not found at \/x\//.test(e.message) && !/<html/.test(e.message));
  } finally { html.close(); }
});

test('a patient without a name falls back to the patient id', () => {
  assert.equal(normalizeAppointment({ appointment_id: '1', patient_id: '77' }).patient, 'Patient 77');
  assert.equal(normalizeAppointment({ appointment_id: '1' }).patient, 'Unknown patient');
});

test('the dropdown offers each PMS status with the check-in and seated codes marked, and Completed as status C', () => {
  const options = transitionOptions({ profile: profileFor('http://x'), statuses: presetData().confirmationStatuses });
  assert.deepEqual(options.map((o) => o.key), ['arrival:1', 'arrival:2', 'arrival:3', 'arrival:4', 'arrival:5', 'completed']);
  assert.match(options[1].label, /Arrived \(PMS status 2, check-in\)/);
  assert.match(options[2].label, /Seated \(PMS status 3, seated\)/);
  assert.deepEqual(options[1].vars, { pms_arrival_status: 2 });
  assert.deepEqual(options.at(-1).vars, { status: 'C' });
});

test('without a status list the dropdown falls back to the profile codes', () => {
  const options = transitionOptions({ profile: profileFor('http://x'), statuses: [] });
  assert.deepEqual(options.map((o) => o.label.split(' (')[0]), ['Check-in', 'Seated', 'Completed']);
  assert.deepEqual(options.map((o) => o.vars), [{ pms_arrival_status: 2 }, { pms_arrival_status: 3 }, { status: 'C' }]);
});

test('operatory choices come from the first-sync lists plus chairs the day is seated in, never from the web app location ids', () => {
  const rows = [{ operatory_id: '9', location: 'Overflow', location_id: '123' }, { operatory_id: '1', location: 'x', location_id: '124' }, { operatory_id: null, location: 'y', location_id: '125' }];
  const options = operatoryOptions({ operatories: presetData().operatories.slice(0, 2), rows });
  assert.deepEqual(options.map((o) => `${o.id}:${o.name}`), ['1:Op 1', '2:Op 2', '9:Overflow']);
});

async function api(app, method, route, body) {
  await new Promise((r) => (app.server.listening ? r() : app.server.listen(0, '127.0.0.1', r)));
  const res = await fetch(`http://127.0.0.1:${app.server.address().port}${route}`, { method, headers: { 'Content-Type': 'application/json', 'X-PMS-Sim': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

test('the appointments route returns the day with dropdown choices built from the saved first-sync lists', async () => {
  const web = await fakeWebApp();
  const app = createApp({ dataDir: tmp() });
  try {
    app.store.saveProfile('p', profileFor(web.baseUrl));
    const lists = presetData();
    lists.confirmationStatuses = [{ id: 7, name: 'Waiting', value: '' }];
    app.store.saveFirstSync('p', lists);
    const out = await api(app, 'GET', '/api/appointments?date=2026-11-01');
    assert.equal(out.status, 200);
    assert.deepEqual(out.body.rows.map((r) => r.appointment_id), ['501', '502']);
    assert.deepEqual(out.body.transitions.map((t) => t.key), ['arrival:7', 'completed']);
    assert.ok(out.body.operatories.some((o) => o.id === '1' && o.name === 'Op 1'));
  } finally { app.server.close(); web.close(); }
});

test('the appointments route refuses a disallowed environment and reports web app errors as errors', async () => {
  const app = createApp({ dataDir: tmp() });
  try {
    app.store.saveProfile('p', profileFor('http://localhost:1', { env: 'prod' }));
    const blocked = await api(app, 'GET', '/api/appointments?date=2026-11-01');
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.error, /not allowed/);

    const web = await fakeWebApp({ status: 500, body: { error: 'boom' } });
    app.store.saveProfile('p', profileFor(web.baseUrl));
    const failed = await api(app, 'GET', '/api/appointments?date=2026-11-01');
    assert.equal(failed.status, 400);
    assert.match(failed.body.error, /HTTP 500/);
    web.close();
  } finally { app.server.close(); }
});

test('a chosen state renders to the update_appointment_status body the web app reads, and that body matches the schema', async () => {
  const app = createApp({ dataDir: tmp() });
  try {
    app.store.saveProfile('p', profileFor('http://localhost:1'));
    const arrival = await api(app, 'POST', '/api/render', { contract: 'update_appointment_status', vars: { appointment_id: '501', pms_arrival_status: 3, operatory_id: '4' } });
    assert.deepEqual(arrival.body.body, [{ appointment_id: '501', status: '', pms_arrival_status: 3, operatory_id: '4', clinic_num: '0' }]);
    assert.equal(arrival.body.validation.valid, true);
    const done = await api(app, 'POST', '/api/render', { contract: 'update_appointment_status', vars: { appointment_id: '501', status: 'C' } });
    assert.equal(done.body.body[0].status, 'C');
    assert.equal(done.body.body[0].pms_arrival_status, null);
    assert.equal(done.body.validation.valid, true);
  } finally { app.server.close(); }
});
