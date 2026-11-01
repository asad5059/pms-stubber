import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { withSlash } from './login.js';

// The first sync of a new practice is not the JSON real-time traffic. The PMS client asks
//   GET /data_sync/get_schema?pms_version=...      which tables and columns the web app wants (update_type "full")
// and answers with one
//   PUT /data_sync/update_practice                 a SQLite file: a PN_Metadata row plus one table per requested table
// The web app loads every table in that list (a missing one fails the whole sync), so the file always contains all of
// them and only the reference tables below carry rows. Reading: data_sync/views.py::update_practice_data and
// data_sync/data_mappings/load_practice_data.py in the web app.

export const FIRST_SYNC_PMS = ['opendental'];

// OpenDental stores one id space for every `definition` row, whatever its category, so the ranges below never overlap.
export const DEFINITION_CATEGORY = { adjustment: 1, confirmation: 2, billing: 4, payment: 10, blockout: 25 };

// OpenDental colours are Windows BGR integers.
const rgb = (r, g, b) => (b << 16) + (g << 8) + r;

// What a small test practice looks like. The confirmation status ids 2 and 3 match the profile's check_in / seated status codes.
export function presetData() {
  return {
    pmsVersion: '21.1.0.0',
    practice: { title: 'Simulated Dental', address: '1 Test Street', address2: '', city: 'Testville', state: 'NY', zip: '10001', phone: '5550100' },
    feeSchedules: [{ id: 1, name: 'Standard' }],
    providers: [
      { id: 1, firstName: 'Dana', lastName: 'Dentist', abbr: 'DD', npi: '', hygienist: false, color: rgb(200, 60, 60) },
      { id: 2, firstName: 'Drew', lastName: 'Doctor', abbr: 'DR', npi: '', hygienist: false, color: rgb(60, 120, 200) },
      { id: 3, firstName: 'Hana', lastName: 'Hygienist', abbr: 'HH', npi: '', hygienist: true, color: rgb(60, 170, 90) },
    ],
    // Open Dental logins. The web app's "Write back provider ID" dropdown lists these (userod), not the providers.
    users: [
      { id: 1, username: 'admin', providerId: '' },
      { id: 2, username: 'ddentist', providerId: 1 },
      { id: 3, username: 'hhygienist', providerId: 3 },
    ],
    operatories: [
      { id: 1, name: 'Op 1', abbrev: 'O1', hygiene: false, hidden: false, dentistId: 1, hygienistId: '' },
      { id: 2, name: 'Op 2', abbrev: 'O2', hygiene: false, hidden: false, dentistId: 2, hygienistId: '' },
      { id: 3, name: 'Op 3', abbrev: 'O3', hygiene: false, hidden: false, dentistId: 1, hygienistId: '' },
      { id: 4, name: 'Hyg 1', abbrev: 'H1', hygiene: true, hidden: false, dentistId: '', hygienistId: 3 },
      { id: 5, name: 'Hyg 2', abbrev: 'H2', hygiene: true, hidden: false, dentistId: '', hygienistId: 3 },
      { id: 6, name: 'Consult', abbrev: 'CN', hygiene: false, hidden: false, dentistId: 2, hygienistId: '' },
    ],
    appointmentTypes: [
      { id: 1, name: 'Exam', hidden: false }, { id: 2, name: 'Cleaning', hidden: false }, { id: 3, name: 'Filling', hidden: false },
      { id: 4, name: 'Crown', hidden: false }, { id: 5, name: 'Root canal', hidden: false }, { id: 6, name: 'Extraction', hidden: false },
      { id: 7, name: 'Emergency', hidden: false }, { id: 8, name: 'Consult', hidden: false },
    ],
    confirmationStatuses: [
      { id: 1, name: 'Not confirmed', value: '' }, { id: 2, name: 'Arrived', value: '' }, { id: 3, name: 'Seated', value: '' },
      { id: 4, name: 'Confirmed', value: '' }, { id: 5, name: 'Departed', value: '' },
    ],
    blockTypes: [{ id: 301, name: 'Lunch', value: 'NS', color: rgb(200, 200, 200) }, { id: 302, name: 'Meeting', value: 'NS', color: rgb(230, 190, 120) }],
    // The transform adds its own insurance write-off types after the highest id here, and fails when there is none.
    adjustmentTypes: [{ id: 401, name: 'Courtesy adjustment' }, { id: 402, name: 'Discount' }],
    billingTypes: [{ id: 101, name: 'Standard' }],
    paymentTypes: [{ id: 201, name: 'Cash' }, { id: 202, name: 'Check' }, { id: 203, name: 'Credit card' }],
  };
}

// Lists saved by an older version of this tool lack the keys added since; fill them from the standard practice.
export function withDefaults(saved) {
  return { ...presetData(), ...Object.fromEntries(Object.entries(saved).filter(([, v]) => v !== undefined && v !== null)) };
}

const yesNo = (v) => (v ? '1' : '0');
const timestamp = (now) => now.toISOString().replace('T', ' ').slice(0, 19);

// Rows per OpenDental table, keyed by lower-case table name and then lower-case column name. Anything a column is
// not given becomes NULL in the file.
export function openDentalRows(data, now = new Date()) {
  const stamp = timestamp(now);
  const definitions = [
    ...data.adjustmentTypes.map((s) => ({ defnum: s.id, category: DEFINITION_CATEGORY.adjustment, itemname: s.name })),
    ...data.confirmationStatuses.map((s) => ({ defnum: s.id, category: DEFINITION_CATEGORY.confirmation, itemname: s.name, itemvalue: s.value ?? '' })),
    ...data.billingTypes.map((s) => ({ defnum: s.id, category: DEFINITION_CATEGORY.billing, itemname: s.name })),
    ...data.paymentTypes.map((s) => ({ defnum: s.id, category: DEFINITION_CATEGORY.payment, itemname: s.name })),
    ...data.blockTypes.map((s) => ({ defnum: s.id, category: DEFINITION_CATEGORY.blockout, itemname: s.name, itemvalue: s.value ?? '', itemcolor: s.color })),
  ].map((d, i) => ({ ishidden: '0', itemorder: i, ...d }));

  const pref = (name, value, n) => ({ prefname: name, valuestring: value ?? '', prefnum: n });
  const p = data.practice;
  return {
    operatory: data.operatories.map((o) => ({
      operatorynum: o.id, opname: o.name, abbrev: o.abbrev, ishidden: yesNo(o.hidden), provdentist: o.dentistId || '0', provhygienist: o.hygienistId || '0',
      ishygiene: yesNo(o.hygiene), clinicnum: '0', datetstamp: stamp,
    })),
    provider: data.providers.map((v) => ({
      provnum: v.id, lname: v.lastName, fname: v.firstName, issecondary: yesNo(v.hygienist), feesched: data.feeSchedules[0]?.id ?? '0', abbr: v.abbr,
      nationalprovid: v.npi, provcolor: v.color, datetstamp: stamp,
    })),
    userod: data.users.map((u) => ({ usernum: u.id, username: u.username, employeenum: '0', clinicnum: '0', provnum: u.providerId || '0', ishidden: '0' })),
    appointmenttype: data.appointmentTypes.map((t) => ({ appointmenttypenum: t.id, appointmenttypename: t.name, ishidden: yesNo(t.hidden) })),
    definition: definitions,
    feesched: data.feeSchedules.map((f, i) => ({ feeschednum: f.id, description: f.name, feeschedtype: 0, itemorder: i, ishidden: '0' })),
    preference: [
      pref('PracticeTitle', p.title, 1), pref('PracticeAddress', p.address, 2), pref('PracticeAddress2', p.address2, 3), pref('PracticeCity', p.city, 4),
      pref('PracticeST', p.state, 5), pref('PracticeZip', p.zip, 6), pref('PracticePhone', p.phone, 7),
    ],
  };
}

// Problems that would make the web app reject or silently drop the data. Returned as strings; an empty list is fine to send.
export function validateData(data) {
  const errors = [];
  const need = (cond, message) => { if (!cond) errors.push(message); };
  const dupes = (label, ids) => {
    const seen = new Set();
    for (const id of ids) {
      need(id !== '' && id !== null && id !== undefined && /^\d+$/.test(String(id)), `${label}: id "${id}" must be a whole number`);
      need(!seen.has(String(id)), `${label}: id ${id} is used twice`);
      seen.add(String(id));
    }
  };
  need(/^\d+(\.\d+)*$/.test(data.pmsVersion ?? ''), 'PMS version must look like 21.1.0.0');
  need(Number.parseFloat(String(data.pmsVersion).split('.').slice(0, 2).join('.')) >= 14.3, 'The web app does not support OpenDental older than 14.3 for this tool');
  need(data.practice?.title, 'The practice name is required');
  need(data.operatories.length > 0, 'Add at least one operatory');
  need(data.providers.length > 0, 'Add at least one provider');
  need(data.appointmentTypes.length > 0, 'Add at least one appointment type');
  need(data.feeSchedules.length > 0, 'Add a fee schedule (providers point at the first one)');
  need(data.adjustmentTypes.length > 0, 'Add at least one adjustment type (the web app transform fails without one)');
  dupes('Operatories', data.operatories.map((x) => x.id));
  dupes('Providers', data.providers.map((x) => x.id));
  dupes('Users', data.users.map((x) => x.id));
  dupes('Appointment types', data.appointmentTypes.map((x) => x.id));
  dupes('Fee schedules', data.feeSchedules.map((x) => x.id));
  dupes('Definitions (adjustment, confirmation, billing, payment and block types share one id space)',
    [...data.adjustmentTypes, ...data.confirmationStatuses, ...data.billingTypes, ...data.paymentTypes, ...data.blockTypes].map((x) => x.id));
  const providerIds = new Set(data.providers.map((x) => String(x.id)));
  for (const o of data.operatories) {
    need(o.name, `Operatory ${o.id} needs a name`);
    for (const ref of [o.dentistId, o.hygienistId].filter((v) => v !== '' && v !== null && v !== undefined)) need(providerIds.has(String(ref)), `Operatory ${o.id} points at provider ${ref}, which does not exist`);
  }
  for (const u of data.users) {
    need(u.username, `User ${u.id} needs a user name`);
    need(u.providerId === '' || u.providerId === null || u.providerId === undefined || providerIds.has(String(u.providerId)), `User ${u.id} points at provider ${u.providerId}, which does not exist`);
  }
  for (const v of data.providers) need(v.lastName, `Provider ${v.id} needs a last name`);
  for (const t of data.appointmentTypes) need(t.name, `Appointment type ${t.id} needs a name`);
  return errors;
}

const unquote = (name) => name.replace(/^"|"$/g, '');
const ident = (name) => `"${unquote(name).replace(/"/g, '""')}"`;
const isBinary = (field) => field.type === 'binary';

// Builds the SQLite file for the tables the web app asked for. `rows` is { table: [ { column: value } ] }, all lower-case.
// Every column is TEXT: the web app's loader calls string methods on each value, so a number would fail after the 200.
export function buildSyncFile({ tables, rows, pmsVersion, schemaVersion, now = new Date() }) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pms-first-sync-')), 'sync.db');
  const db = new DatabaseSync(file);
  const summary = { tables: [], populated: [], unused: [] };
  try {
    db.exec('CREATE TABLE PN_Metadata (last_update TEXT, update_type TEXT, schema_version TEXT, pms_version TEXT, update_data TEXT)');
    db.prepare('INSERT INTO PN_Metadata VALUES (?, ?, ?, ?, ?)').run(now.toISOString(), 'full', String(schemaVersion), String(pmsVersion), '{}');

    const baseRows = (table) => rows[unquote(table).toLowerCase()] ?? [];
    for (const table of tables) {
      const name = unquote(table.output_table ?? table.table);
      const fields = table.fields.filter((f) => !isBinary(f));
      db.exec(`CREATE TABLE ${ident(name)} (${table.fields.map((f) => `${ident(f.name)} TEXT`).join(', ')})`);

      // A "<table>_primary_keys" copy lists the keys of the base table, which the web app uses to detect deletions on later syncs.
      const source = baseRows(table.table);
      if (!source.length) { summary.tables.push({ name, rows: 0 }); continue; }
      const insert = db.prepare(`INSERT INTO ${ident(name)} (${fields.map((f) => ident(f.name)).join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`);
      db.exec('BEGIN');
      for (const row of source) {
        insert.run(...fields.map((f) => {
          const v = row[unquote(f.name).toLowerCase()];
          return v === undefined || v === null ? null : String(v);
        }));
      }
      db.exec('COMMIT');
      summary.tables.push({ name, rows: source.length });
      if (!table.output_table) summary.populated.push(name);
    }

    const requested = new Set(tables.filter((t) => !t.output_table).map((t) => unquote(t.table).toLowerCase()));
    summary.unused = Object.keys(rows).filter((t) => rows[t].length && !requested.has(t));
    db.close();
    return { bytes: fs.readFileSync(file), summary };
  } finally {
    try { db.close(); } catch { /* already closed */ }
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
}

async function call(method, url, { authorization, body, contentType, timeoutMs = 60000 }) {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method,
      headers: { Authorization: authorization, Accept: 'application/json', ...(contentType ? { 'Content-Type': contentType } : {}) },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let parsed = text;
    try { parsed = JSON.parse(text); } catch { /* keep text */ }
    return { status: response.status, ok: response.ok, body: parsed, ms: Date.now() - started };
  } catch (e) {
    return { error: `Could not reach ${new URL(url).origin}: ${e.message}` };
  }
}

const authorizationFor = (profile) => `${profile.httpAuthScheme || 'Token'} ${profile.token}`;
const schemaUrl = (profile, params) => {
  const url = new URL('data_sync/get_schema', withSlash(profile.baseUrl));
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url;
};

// Runs the whole first sync: ask what the web app wants, build the file, upload it, then wait for the web app to report
// a last update. Never throws for an expected failure; every step is reported through onStep and the result says where it stopped.
export async function runFirstSync({ profile, data, guard, onStep = () => {}, waitMs = 120000, pollMs = 3000, now = new Date() }) {
  const steps = [];
  const step = (id, label, status, detail, extra = {}) => {
    const entry = { id, label, status, detail, ...extra };
    const i = steps.findIndex((s) => s.id === id);
    if (i >= 0) steps[i] = entry; else steps.push(entry);
    onStep(entry);
    return entry;
  };
  const stop = (message, id) => ({ ok: false, confirmed: false, steps, error: message, failedAt: id });

  if (!FIRST_SYNC_PMS.includes(profile.pms)) return stop(`The first sync is only built for ${FIRST_SYNC_PMS.join(', ')}; this profile uses ${profile.pms}.`, 'prepare');
  if (!profile.token) return stop('The profile has no API token. Sign in on the Setup tab first.', 'prepare');
  const target = guard(profile);
  if (!target.ok) return { ...stop(target.reason, 'prepare'), needsApproval: target.needsApproval, hosts: target.hosts };
  const problems = validateData(data);
  if (problems.length) return stop(`Fix the data first: ${problems.join('; ')}`, 'prepare');
  const authorization = authorizationFor(profile);

  step('state', 'Ask the web app about this practice', 'running');
  const probe = await call('GET', schemaUrl(profile, { pms_version: data.pmsVersion }), { authorization });
  if (probe.error || !probe.ok) {
    step('state', 'Ask the web app about this practice', 'fail', probe.error ?? `HTTP ${probe.status}: ${JSON.stringify(probe.body).slice(0, 300)}`);
    return stop(probe.error ?? `The web app refused get_schema (HTTP ${probe.status}).`, 'state');
  }
  const baseline = probe.body.last_update ?? null;
  step('state', 'Ask the web app about this practice', 'ok', baseline ? `already synced (last update ${baseline}); a full file replaces its PMS data` : 'no data yet, so this is a first sync');

  step('schema', 'Get the table list the web app wants', 'running');
  const schemaResponse = await call('GET', schemaUrl(profile, { pms_version: data.pmsVersion, update_type: 'full', force_update: '1' }), { authorization });
  const tables = schemaResponse.body?.tables;
  if (schemaResponse.error || !schemaResponse.ok || !Array.isArray(tables) || schemaResponse.body.update_type !== 'full') {
    const why = schemaResponse.error
      ?? (!schemaResponse.ok ? `HTTP ${schemaResponse.status}: ${JSON.stringify(schemaResponse.body).slice(0, 300)}`
        : `the web app answered update_type "${schemaResponse.body?.update_type}" with no tables. That means the practice is inactive or an update is already in progress.`);
    step('schema', 'Get the table list the web app wants', 'fail', why);
    return stop(`No table list: ${why}`, 'schema');
  }
  if (!String(schemaResponse.body.management_system ?? '').startsWith('opendental')) {
    const why = `the web app has this practice as "${schemaResponse.body.management_system}", not OpenDental`;
    step('schema', 'Get the table list the web app wants', 'fail', why);
    return stop(`Wrong PMS: ${why}`, 'schema');
  }
  step('schema', 'Get the table list the web app wants', 'ok', `${tables.length} tables, schema version ${schemaResponse.body.schema_version}`);

  step('build', 'Build the SQLite file', 'running');
  let built;
  try {
    built = buildSyncFile({ tables, rows: openDentalRows(data, now), pmsVersion: data.pmsVersion, schemaVersion: schemaResponse.body.schema_version, now });
  } catch (e) {
    step('build', 'Build the SQLite file', 'fail', e.message);
    return stop(`Could not build the file: ${e.message}`, 'build');
  }
  const { summary } = built;
  const missing = ['operatory', 'provider', 'appointmenttype', 'definition', 'preference'].filter((t) => !summary.populated.includes(t));
  step('build', 'Build the SQLite file', missing.length ? 'warn' : 'ok',
    `${built.bytes.length} bytes, ${summary.tables.length} tables, rows in ${summary.populated.join(', ')}${missing.length ? `. The web app did not ask for: ${missing.join(', ')} (that data is not sent)` : ''}${summary.unused.length ? `. Not requested: ${summary.unused.join(', ')}` : ''}`,
    { summary });

  step('upload', 'Upload the file', 'running');
  const uploadUrl = new URL('data_sync/update_practice', withSlash(profile.baseUrl));
  const upload = await call('PUT', uploadUrl, { authorization, body: built.bytes, contentType: 'application/octet-stream', timeoutMs: 120000 });
  if (upload.error || !upload.ok || upload.body?.status === 'Error') {
    const why = upload.error ?? (upload.body?.message ?? `HTTP ${upload.status}: ${JSON.stringify(upload.body).slice(0, 300)}`);
    step('upload', 'Upload the file', 'fail', why);
    return { ...stop(`Upload failed: ${why}`, 'upload'), summary };
  }
  step('upload', 'Upload the file', 'ok', `HTTP ${upload.status}, the web app received ${upload.body?.length ?? built.bytes.length} bytes and processes it in the background`);

  // The upload is answered before processing. The practice's last update only moves once the transform has finished.
  step('process', 'Wait for the web app to process it', 'running');
  const deadline = Date.now() + waitMs;
  let lastUpdate = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    const poll = await call('GET', schemaUrl(profile, { pms_version: data.pmsVersion }), { authorization });
    lastUpdate = poll.body?.last_update ?? null;
    if (poll.ok && lastUpdate && lastUpdate !== baseline) break;
    lastUpdate = null;
  }
  if (!lastUpdate) {
    step('process', 'Wait for the web app to process it', 'warn',
      `no new last update after ${Math.round(waitMs / 1000)} s. The file is uploaded, so it may just be slow. If it never finishes, check that a Celery worker for the default queue is running and read the practice's sync log in the web app.`);
    return { ok: true, confirmed: false, steps, summary };
  }
  step('process', 'Wait for the web app to process it', 'ok', `the web app reports a last update of ${lastUpdate}`);
  return { ok: true, confirmed: true, lastUpdate, steps, summary };
}
