import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildSyncFile, openDentalRows, presetData, runFirstSync, validateData, withDefaults } from '../src/firstsync.js';
import { createApp } from '../src/server.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pms-sim-'));
const f = (name, type = 'varchar(100)') => ({ name, type });

// What get_schema returns for a full update, reduced to the tables that matter here plus one the simulator never fills.
const TABLES = [
  { table: 'operatory', primary_key: ['OperatoryNum'], fields: ['OperatoryNum', 'OpName', 'Abbrev', 'IsHidden', 'ProvDentist', 'ProvHygienist', 'IsHygiene', 'ClinicNum', 'DateTStamp'].map((n) => f(n)) },
  { output_table: 'operatory_primary_keys', table: 'operatory', primary_key: ['OperatoryNum'], fields: [f('OperatoryNum')] },
  { table: 'provider', primary_key: ['ProvNum'], fields: ['ProvNum', 'LName', 'FName', 'IsSecondary', 'FeeSched', 'Abbr', 'NationalProvID', 'ProvColor', 'DateTStamp'].map((n) => f(n)) },
  { table: 'appointmenttype', primary_key: ['AppointmentTypeNum'], fields: ['AppointmentTypeNum', 'AppointmentTypeName', 'IsHidden'].map((n) => f(n)) },
  { table: 'definition', primary_key: ['DefNum'], fields: ['DefNum', 'Category', 'ItemName', 'ItemValue', 'IsHidden', 'ItemOrder', 'ItemColor'].map((n) => f(n)) },
  { table: 'userod', primary_key: ['UserNum'], fields: ['UserNum', 'UserName', 'EmployeeNum', 'ClinicNum', 'ProvNum', 'IsHidden'].map((n) => f(n)) },
  { table: 'preference', fields: ['PrefName', 'ValueString', 'PrefNum', 'Comments'].map((n) => f(n)) },
  { table: 'feesched', primary_key: ['FeeSchedNum'], fields: ['FeeSchedNum', 'Description', 'FeeSchedType', 'ItemOrder', 'IsHidden'].map((n) => f(n)) },
  { table: 'patient', primary_key: ['PatNum'], fields: [f('PatNum'), f('LName'), { name: 'Photo', type: 'binary' }] },
];

const build = (overrides = {}) => buildSyncFile({ tables: TABLES, rows: openDentalRows(presetData(), new Date('2026-01-02T03:04:05Z')), pmsVersion: '21.1.0.0', schemaVersion: 1, now: new Date('2026-01-02T03:04:05Z'), ...overrides });

// SQLite needs a file to open, so the bytes are written out and read back the way the web app's loader would.
function open(bytes) {
  const file = path.join(tmp(), 'x.db');
  fs.writeFileSync(file, bytes);
  return new DatabaseSync(file);
}

test('the sync file has the PN_Metadata row the web app reads, and every requested table even when empty', () => {
  const { bytes, summary } = build();
  const db = open(bytes);
  assert.deepEqual({ ...db.prepare('SELECT * FROM PN_Metadata').get() }, {
    last_update: '2026-01-02T03:04:05.000Z', update_type: 'full', schema_version: '1', pms_version: '21.1.0.0', update_data: '{}',
  });
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  for (const t of TABLES) assert.ok(names.includes(t.output_table ?? t.table), t.output_table ?? t.table);
  assert.equal(db.prepare('SELECT count(*) AS n FROM patient').get().n, 0);
  assert.deepEqual(summary.populated.sort(), ['appointmenttype', 'definition', 'feesched', 'operatory', 'preference', 'provider', 'userod']);
});

test('every value is stored as text and a column nobody filled is NULL, because the web app calls string methods on each value', () => {
  const db = open(build().bytes);
  const op = db.prepare('SELECT * FROM operatory WHERE OperatoryNum = ?').get('4');
  assert.equal(typeof op.OperatoryNum, 'string');
  assert.deepEqual({ opname: op.OpName, hygiene: op.IsHygiene, dentist: op.ProvDentist, hygienist: op.ProvHygienist, clinic: op.ClinicNum }, { opname: 'Hyg 1', hygiene: '1', dentist: '0', hygienist: '3', clinic: '0' });
  assert.equal(db.prepare('SELECT typeof(PrefNum) AS t, Comments FROM preference LIMIT 1').get().Comments, null);
});

test('the primary-keys copy lists the keys of the base table, and a binary column exists but is never filled', () => {
  const db = open(build().bytes);
  assert.deepEqual(db.prepare('SELECT OperatoryNum FROM operatory_primary_keys ORDER BY CAST(OperatoryNum AS INTEGER)').all().map((r) => r.OperatoryNum), ['1', '2', '3', '4', '5', '6']);
  assert.equal(db.prepare("SELECT count(*) AS n FROM pragma_table_info('patient') WHERE name = 'Photo'").get().n, 1);
  const withPatient = open(build({ rows: { ...openDentalRows(presetData()), patient: [{ patnum: 5, lname: 'X', photo: 'ignored' }] } }).bytes);
  assert.deepEqual({ ...withPatient.prepare('SELECT * FROM patient').get() }, { PatNum: '5', LName: 'X', Photo: null });
});

test('definitions carry each category with its own id range, and the check-in / seated ids match the profile defaults', () => {
  const defs = openDentalRows(presetData()).definition;
  assert.equal(new Set(defs.map((d) => d.defnum)).size, defs.length);
  const confirmation = defs.filter((d) => d.category === 2).map((d) => `${d.defnum}:${d.itemname}`);
  assert.ok(confirmation.includes('2:Arrived') && confirmation.includes('3:Seated'));
  assert.deepEqual([...new Set(defs.map((d) => d.category))].sort((a, b) => a - b), [1, 2, 4, 10, 25]);
});

test('users are sent as visible userod rows, because the write-back provider dropdown lists them for Open Dental', () => {
  const rows = openDentalRows(presetData()).userod;
  assert.deepEqual(rows.map((r) => [r.usernum, r.username, r.provnum, r.ishidden]), [[1, 'admin', '0', '0'], [2, 'ddentist', 1, '0'], [3, 'hhygienist', 3, '0']]);
  assert.match(validateData({ ...presetData(), users: [{ id: 1, username: 'a', providerId: 99 }] }).join(' '), /User 1 points at provider 99/);
  assert.deepEqual(withDefaults({ ...presetData(), users: undefined }).users.length, 3);
});

test('an adjustment type is required, because the web app transform adds 1 to the highest category 1 id and crashes on None', () => {
  assert.ok(openDentalRows(presetData()).definition.some((d) => d.category === 1));
  assert.match(validateData({ ...presetData(), adjustmentTypes: [] }).join(' '), /adjustment type/);
});

test('lists saved before a key existed get the standard values for it', () => {
  const { adjustmentTypes, ...old } = presetData();
  assert.deepEqual(withDefaults(old).adjustmentTypes, adjustmentTypes);
  assert.equal(withDefaults({ ...old, operatories: [] }).operatories.length, 0);
});

test('validation accepts the preset and names each problem that would make the web app drop or reject rows', () => {
  assert.deepEqual(validateData(presetData()), []);
  const bad = presetData();
  bad.operatories[1].id = 1;
  bad.operatories[0].dentistId = 99;
  bad.billingTypes[0].id = 2;
  bad.pmsVersion = 'version 21';
  bad.providers = [];
  const errors = validateData(bad).join('\n');
  assert.match(errors, /Operatories: id 1 is used twice/);
  assert.match(errors, /points at provider 99/);
  assert.match(errors, /Definitions .* id 2 is used twice/);
  assert.match(errors, /PMS version/);
  assert.match(errors, /at least one provider/);
});

test('rows for a table the web app did not ask for are reported instead of silently dropped', () => {
  const { summary } = build({ tables: TABLES.filter((t) => t.table !== 'appointmenttype') });
  assert.deepEqual(summary.unused, ['appointmenttype']);
});

// ---- against a fake web app

async function fakeWebApp({ lastUpdateAfter = 1, schemaStatus = 'full', practicePms = 'opendental' } = {}) {
  const seen = [];
  let uploaded = null;
  let polls = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization, contentType: req.headers['content-type'] });
      res.setHeader('Content-Type', 'application/json');
      if (url.pathname === '/data_sync/get_schema') {
        if (url.searchParams.has('force_update')) return res.end(JSON.stringify({ last_update: null, update_type: schemaStatus, schema_version: 3, management_system: practicePms, tables: schemaStatus === 'full' ? TABLES : undefined }));
        // Plain polls: the practice's last update only appears after the upload has been "processed".
        const done = uploaded && ++polls >= lastUpdateAfter;
        return res.end(JSON.stringify({ last_update: done ? '2026-01-02T03:05:00' : null, update_type: done ? 'none' : 'full', management_system: practicePms }));
      }
      if (url.pathname === '/data_sync/update_practice' && req.method === 'PUT') {
        uploaded = Buffer.concat(chunks);
        return res.end(JSON.stringify({ status: 'OK', length: uploaded.length }));
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, seen, uploaded: () => uploaded, close: () => server.close() };
}

const profileFor = (baseUrl) => ({ name: 'p', pms: 'opendental', env: 'local', baseUrl, wsUrl: 'ws://localhost:8766', token: 'tok', httpAuthScheme: 'Token' });
const allow = () => ({ ok: true });

test('the first sync asks for the schema, uploads the file as one PUT, and waits until the web app reports a last update', async () => {
  const web = await fakeWebApp({ lastUpdateAfter: 2 });
  try {
    const steps = [];
    const result = await runFirstSync({ profile: profileFor(web.baseUrl), data: presetData(), guard: allow, onStep: (s) => steps.push(`${s.id}:${s.status}`), pollMs: 5, waitMs: 2000 });
    assert.equal(result.ok, true);
    assert.equal(result.confirmed, true);
    assert.equal(result.lastUpdate, '2026-01-02T03:05:00');
    assert.deepEqual(steps.filter((s) => !s.endsWith(':running')), ['state:ok', 'schema:ok', 'build:ok', 'upload:ok', 'process:ok']);

    const put = web.seen.find((r) => r.method === 'PUT');
    assert.equal(put.path, '/data_sync/update_practice');
    assert.equal(put.auth, 'Token tok');
    assert.equal(put.contentType, 'application/octet-stream');
    const schemaCall = web.seen.filter((r) => r.path === '/data_sync/get_schema').find((r) => 'force_update' in r.query);
    assert.deepEqual(schemaCall.query, { pms_version: '21.1.0.0', update_type: 'full', force_update: '1' });

    const db = open(web.uploaded());
    assert.equal(db.prepare('SELECT count(*) AS n FROM operatory').get().n, 6);
    assert.equal(db.prepare("SELECT ValueString FROM preference WHERE PrefName = 'PracticeTitle'").get().ValueString, 'Simulated Dental');
  } finally { web.close(); }
});

test('a first sync the web app never finishes is reported as uploaded but unconfirmed, not as a failure', async () => {
  const web = await fakeWebApp({ lastUpdateAfter: 999 });
  try {
    const result = await runFirstSync({ profile: profileFor(web.baseUrl), data: presetData(), guard: allow, pollMs: 5, waitMs: 40 });
    assert.equal(result.ok, true);
    assert.equal(result.confirmed, false);
    assert.equal(result.steps.at(-1).status, 'warn');
    assert.match(result.steps.at(-1).detail, /Celery/);
  } finally { web.close(); }
});

test('nothing is uploaded when the guard refuses, the data is invalid, the PMS is unsupported, or the web app has no table list', async () => {
  const web = await fakeWebApp();
  const profile = profileFor(web.baseUrl);
  try {
    const refused = await runFirstSync({ profile, data: presetData(), guard: () => ({ ok: false, reason: 'no', needsApproval: true, hosts: ['h'] }) });
    assert.equal(refused.ok, false);
    assert.equal(refused.needsApproval, true);

    const invalid = await runFirstSync({ profile, data: { ...presetData(), providers: [] }, guard: allow });
    assert.match(invalid.error, /at least one provider/);

    assert.match((await runFirstSync({ profile: { ...profile, pms: 'eaglesoft' }, data: presetData(), guard: allow })).error, /only built for opendental/);
    assert.match((await runFirstSync({ profile: { ...profile, token: '' }, data: presetData(), guard: allow })).error, /no API token/);
    assert.equal(web.seen.length, 0);

    web.close();
    const inactive = await fakeWebApp({ schemaStatus: 'none' });
    const none = await runFirstSync({ profile: profileFor(inactive.baseUrl), data: presetData(), guard: allow });
    assert.equal(none.failedAt, 'schema');
    assert.match(none.error, /inactive|in progress/);
    assert.equal(inactive.seen.some((r) => r.method === 'PUT'), false);
    inactive.close();

    const eagle = await fakeWebApp({ practicePms: 'eaglesoft16' });
    const wrong = await runFirstSync({ profile: profileFor(eagle.baseUrl), data: presetData(), guard: allow });
    assert.match(wrong.error, /not OpenDental/);
    assert.equal(eagle.seen.some((r) => r.method === 'PUT'), false);
    eagle.close();
  } finally { web.close(); }
});

// ---- HTTP routes

async function api(app, method, route, body) {
  await new Promise((r) => (app.server.listening ? r() : app.server.listen(0, '127.0.0.1', r)));
  const res = await fetch(`http://127.0.0.1:${app.server.address().port}${route}`, { method, headers: { 'Content-Type': 'application/json', 'X-PMS-Sim': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

test('the first-sync routes serve the preset until something is saved, save per profile, and reset back to the preset', async () => {
  const web = await fakeWebApp();
  const app = createApp({ dataDir: tmp() });
  try {
    app.store.saveProfile('p', { env: 'local', pms: 'opendental', baseUrl: web.baseUrl, wsUrl: 'ws://localhost:8766', token: 'tok' });
    const first = await api(app, 'GET', '/api/first-sync');
    assert.equal(first.body.saved, false);
    assert.equal(first.body.supported, true);
    assert.equal(first.body.data.operatories.length, 6);

    const edited = { ...first.body.data, operatories: first.body.data.operatories.slice(0, 2) };
    assert.deepEqual((await api(app, 'PUT', '/api/first-sync', edited)).body.errors, []);
    const again = await api(app, 'GET', '/api/first-sync');
    assert.equal(again.body.saved, true);
    assert.equal(again.body.data.operatories.length, 2);

    assert.equal((await api(app, 'DELETE', '/api/first-sync')).body.data.operatories.length, 6);
    assert.equal((await api(app, 'GET', '/api/first-sync')).body.saved, false);
  } finally { app.server.close(); web.close(); }
});

test('the preview route returns the rows that would be sent for the lists it is given, and the validation errors', async () => {
  const app = createApp({ dataDir: tmp() });
  try {
    const data = presetData();
    data.operatories = [{ ...data.operatories[0], name: 'Only op' }];
    data.providers = [];
    const { body } = await api(app, 'POST', '/api/first-sync/preview', data);
    assert.deepEqual(body.rows.operatory.map((r) => r.opname), ['Only op']);
    assert.equal(body.rows.provider.length, 0);
    assert.match(body.errors.join(' '), /at least one provider/);
  } finally { app.server.close(); }
});

test('the run route uploads the saved data, logs each step, and refuses a second run while one is going', async () => {
  const web = await fakeWebApp({ lastUpdateAfter: 8 });
  const app = createApp({ dataDir: tmp(), firstSyncPollMs: 20 });
  try {
    app.store.saveProfile('p', { env: 'local', pms: 'opendental', baseUrl: web.baseUrl, wsUrl: 'ws://localhost:8766', token: 'tok' });
    const data = presetData();
    data.operatories = data.operatories.slice(0, 3);
    await api(app, 'PUT', '/api/first-sync', data);

    const running = api(app, 'POST', '/api/first-sync/run');
    await new Promise((r) => setTimeout(r, 60));
    const second = await api(app, 'POST', '/api/first-sync/run');
    assert.equal(second.status, 400);
    assert.match(second.body.error, /already running/);
    const run = await running;
    assert.equal(run.status, 200);
    assert.equal(run.body.ok, true);
    assert.equal(open(web.uploaded()).prepare('SELECT count(*) AS n FROM operatory').get().n, 3);
    const log = (await api(app, 'GET', '/api/log')).body.filter((e) => e.kind === 'first-sync').map((e) => `${e.id}:${e.status}`);
    assert.deepEqual(log.reverse(), ['state:ok', 'schema:ok', 'build:ok', 'upload:ok', 'process:ok']);
  } finally { app.server.close(); web.close(); }
});

test('the run route says what to fix when the profile points at a disallowed environment', async () => {
  const app = createApp({ dataDir: tmp() });
  try {
    app.store.saveProfile('p', { env: 'prod', pms: 'opendental', baseUrl: 'http://localhost:1', wsUrl: 'ws://localhost:1', token: 'tok' });
    const run = await api(app, 'POST', '/api/first-sync/run');
    assert.equal(run.status, 200);
    assert.equal(run.body.ok, false);
    assert.match(run.body.error, /not allowed/);
  } finally { app.server.close(); }
});

// ---- the real web app's schema, when it is checked out next to this tool

const REAL_SCHEMA = 'C:/PbN/practicenumbers_webapp/data_sync/data_mappings/practice_management/opendental_21_1/schema.yml';
test('every table and column the simulator fills exists in the web app\'s OpenDental schema', { skip: !fs.existsSync(REAL_SCHEMA) }, () => {
  const docs = fs.readFileSync(REAL_SCHEMA, 'utf8').replace(/\r/g, '').split(/^---\s*$/m);
  const schema = {};
  let current = null;
  for (const d of docs) {
    const table = d.match(/^table:\s*(\S+)/m)?.[1];
    if (table) current = schema[table.toLowerCase()] = new Set();
    const block = d.match(/^fields:\n([\s\S]*?)(?=^fields_unused:|^\w+:|$(?![\s\S]))/m)?.[1];
    if (current && block) for (const m of block.matchAll(/-\s+name:\s*(\S+)/g)) current.add(m[1].toLowerCase());
  }
  for (const [table, rows] of Object.entries(openDentalRows(presetData()))) {
    assert.ok(schema[table], `table ${table} is not in the web app schema`);
    for (const column of new Set(rows.flatMap((r) => Object.keys(r)))) assert.ok(schema[table].has(column), `${table}.${column} is not in the web app schema`);
  }
});
