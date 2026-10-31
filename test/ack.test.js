import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { Client } from '../src/client.js';
import { Listener } from '../src/listener.js';

// Command shapes below are what data_sync/.../pms_writer/*.py build for each PMS, and the assertions mirror what each
// *_acknowledgement_received method requires. A stand-in web app records every request the simulator makes.
async function harness(pms, queue = []) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(req.url.startsWith('/data_sync/get_pms_updates') ? { update_pms_commands: queue } : { status: 'OK' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'pms-sim-ack-')));
  store.saveProfile('local', { env: 'local', pms, baseUrl: `http://127.0.0.1:${server.address().port}`, wsUrl: 'ws://127.0.0.1:1', token: 'tok' });
  const listener = new Listener({ store, client: new Client(store) });
  listener.profileName = 'local';
  listener.configure({ echoDelayMs: 0 });
  const acks = () => requests.filter((r) => r.url === '/data_sync/confirm_pms_write').map((r) => r.body);
  const syncs = () => requests.filter((r) => r.url !== '/data_sync/confirm_pms_write');
  return { listener, store, requests, acks, syncs, close: () => server.close() };
}

const insertAppointment = (operationId, row = {}, item = {}) => ({
  schemas: [{ operation: 'insert_appointment', table: null, fields: null }],
  data: [{ operation_id: operationId, ...item, data: [{ patient_id: '2425', start_time: '2026-10-24 08:15:00', end_time: '2026-10-24 08:45:00', location_id: '4', provider_id: 'HD', appointment_type_id: 1, appointment_notes: 'note', date_appointed: '2026-10-23 21:14:45', created_by: 'AA', description: '', clinic_num: '0', ...row }] }],
});
const insertPatient = (operationId, row = {}) => ({
  schemas: [{ operation: 'insert_patient', table: null, fields: null }],
  data: [{ operation_id: operationId, data: [{ first_name: 'Ana', last_name: 'Lopez', birth_date: '1990-02-03 00:00:00', sex: 'F', email: 'ana@example.test', cell_phone: '2125550101', receives_sms: true, receives_email: false, clinic_num: '0', ...row }] }],
});

for (const pms of ['opendental', 'dentrix', 'eaglesoft']) {
  test(`${pms}: a new appointment is acked with exactly one element and its own new appointment id`, async () => {
    const h = await harness(pms);
    try {
      await h.listener.ack(insertAppointment(100));
      await h.listener.ack(insertAppointment(101, { patient_id: '3001' }));
      const [first, second] = h.acks();
      assert.equal(first.elements.length, 1);
      assert.equal(first.elements[0].num_rows_modified, 1);
      assert.equal(typeof first.elements[0].inserted_primary_key, 'string', 'the web app looks a patient id up in a text column');
      assert.ok(Number(first.elements[0].inserted_primary_key) > 0);
      assert.notEqual(first.elements[0].inserted_primary_key, second.elements[0].inserted_primary_key);
    } finally { h.close(); }
  });
}

test('an appointment with no patient first works through the queued new-patient write, then is refused instead of booked for nobody', async () => {
  const held = insertAppointment(300, { patient_id: null });
  const patient = insertPatient(299, { first_name: 'John', last_name: 'Doe' });
  const h = await harness('opendental', [patient, held]);
  try {
    await h.listener.ack(held);
    const [patientAck, appointmentAck] = h.acks();
    assert.equal(patientAck.operation_id, 299, 'the patient is answered before the held appointment');
    assert.ok(Number(patientAck.elements[0].inserted_primary_key) > 0);
    assert.equal(appointmentAck.operation_id, 300);
    assert.equal(appointmentAck.elements[0].inserted_primary_key, '', 'no id, so the web app does not record an appointment for nobody');
    assert.equal(h.acks().length, 2, 'the held appointment is not answered twice');
    const synced = h.syncs().filter((r) => r.url === '/data_sync/update/patient');
    assert.equal(synced[0].body[0].first_name, 'John');
    assert.equal(synced[0].body[0].patient_id, patientAck.elements[0].inserted_primary_key);
  } finally { h.close(); }
});

test('the sync-back waits for echoDelayMs, so it cannot reach the web app before the ack has been processed', async () => {
  const h = await harness('opendental');
  try {
    h.listener.configure({ echoDelayMs: 150 });
    await h.listener.ack(insertPatient(400));
    assert.equal(h.syncs().length, 0, 'nothing is synced back while the ack is still being processed');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(h.syncs().length, 1);
    assert.equal(h.syncs()[0].url, '/data_sync/update/patient');
  } finally { h.close(); }
});

test('a resent writeback gets the id it got the first time, so the web app never sees two ids for one appointment', async () => {
  const h = await harness('opendental');
  try {
    await h.listener.ack(insertAppointment(100));
    await h.listener.ack(insertAppointment(100));
    const [first, again] = h.acks();
    assert.equal(first.elements[0].inserted_primary_key, again.elements[0].inserted_primary_key);
  } finally { h.close(); }
});

test('the ack never echoes a clinic_num taken from a row, because the web app looks up a clinic by any truthy value', async () => {
  const h = await harness('opendental');
  try {
    await h.listener.ack(insertAppointment(100, { clinic_num: '0' }));
    assert.equal(h.acks()[0].clinic_num, '');
  } finally { h.close(); }
});

test('the ack echoes clinic_num when the command item itself carries it (clinics mode)', async () => {
  const h = await harness('opendental');
  try {
    await h.listener.ack(insertAppointment(100, {}, { clinic_num: 3 }));
    assert.equal(h.acks()[0].clinic_num, 3);
  } finally { h.close(); }
});

test('appointment ids and patient ids come from separate sequences that the normal sync templates also use', async () => {
  const h = await harness('opendental');
  try {
    await h.listener.ack(insertPatient(200));
    await h.listener.ack(insertAppointment(201));
    const [patientAck, appointmentAck] = h.acks();
    assert.equal(patientAck.elements[0].inserted_primary_key, '9000001');
    assert.equal(appointmentAck.elements[0].inserted_primary_key, '9000001');
    assert.equal(h.store.nextSeq('local', 'patient_id', 9000000), 9000002, 'a later sync-template patient id continues after the acked one');
  } finally { h.close(); }
});

test('after a new patient is acked, the patient is synced back with that patient\'s own values under the id the ack returned', async () => {
  const h = await harness('opendental');
  try {
    await h.listener.ack(insertPatient(200, { first_name: 'Ana', last_name: 'Lopez' }));
    await h.listener.ack(insertPatient(201, { first_name: 'Ben', last_name: 'Cho', email: null, receives_email: true }));
    const [ana, ben] = h.syncs().map((r) => r.body[0]);
    assert.equal(h.syncs()[0].url, '/data_sync/update/patient');
    assert.equal(ana.patient_id, h.acks()[0].elements[0].inserted_primary_key);
    assert.deepEqual([ana.first_name, ana.last_name, ana.email, ana.cell_phone, ana.receives_email], ['Ana', 'Lopez', 'ana@example.test', '2125550101', false]);
    assert.deepEqual([ben.first_name, ben.last_name, ben.email, ben.receives_email], ['Ben', 'Cho', null, true]);
    assert.notEqual(ana.patient_id, ben.patient_id);
  } finally { h.close(); }
});

test('after a new appointment is acked, it is synced back with that appointment\'s own patient, times, provider and notes', async () => {
  const h = await harness('dentrix');
  try {
    await h.listener.ack(insertAppointment(100, { patient_id: '3001', start_time: '2026-11-02 09:00:00', provider_id: 'DR2', appointment_notes: 'first visit' }));
    const sync = h.syncs()[0];
    assert.equal(sync.url, '/data_sync/update/appointment');
    const [appointment] = sync.body;
    assert.equal(appointment.appointment_id, h.acks()[0].elements[0].inserted_primary_key);
    assert.deepEqual([appointment.patient_id, appointment.start_time, appointment.notes, appointment.status], ['3001', '2026-11-02 09:00:00', 'first visit', '']);
    assert.deepEqual(appointment.appointment_providers, [{ provider_id: 'DR2' }]);
    assert.equal('clinic_num' in appointment, false);
  } finally { h.close(); }
});

test('nothing is synced back when the ack fails or the echo is turned off', async () => {
  const h = await harness('opendental');
  try {
    h.listener.configure({ ackMode: 'fail' });
    await h.listener.ack(insertPatient(200));
    h.listener.configure({ ackMode: 'ok', echoSync: false });
    await h.listener.ack(insertPatient(201));
    assert.equal(h.syncs().length, 0);
  } finally { h.close(); }
});

test('eaglesoft appointment confirmation is acked with two elements, one per schema, because the web app rejects any other count', async () => {
  const h = await harness('eaglesoft');
  try {
    await h.listener.ack({
      schemas: [{ operation: 'update', table: 'appointment' }, { operation: 'insert', table: 'appt_log' }],
      data: [{ operation_id: 300, data: [{ values: [1, '2026-10-31 10:00:00'], conditions: [55] }, { values: ['U1', 55, 'R'] }] }],
    });
    const { elements } = h.acks()[0];
    assert.equal(elements.length, 2);
    assert.equal(elements[0].num_rows_modified, 1);
  } finally { h.close(); }
});

for (const pms of ['opendental', 'dentrix']) {
  test(`${pms}: appointment confirmation is acked with exactly one element`, async () => {
    const h = await harness(pms);
    try {
      const schemas = pms === 'opendental' ? [{ operation: 'update', table: 'appointment' }] : [{ operation: 'update_appointment_status', table: null }];
      await h.listener.ack({ schemas, data: [{ operation_id: 300, data: [{ values: [1], conditions: [55] }] }] });
      assert.equal(h.acks()[0].elements.length, 1);
      assert.equal(h.acks()[0].elements[0].num_rows_modified, 1);
    } finally { h.close(); }
  });
}

test('a command whose item carries several rows is still acked with one element when the PMS operation is named (patient alerts)', async () => {
  const h = await harness('opendental');
  try {
    await h.listener.ack({
      schemas: [{ operation: 'update_patient_alerts', table: null }],
      data: [{ operation_id: 400, data: [{ patient_id: '7', patient_alerts: [] }, { patient_id: '7', patient_alerts: [] }] }],
    });
    assert.equal(h.acks()[0].elements.length, 1);
  } finally { h.close(); }
});

test('a patient note ack carries a note id, and no sync back is sent for it', async () => {
  const h = await harness('opendental');
  try {
    await h.listener.ack({ schemas: [{ operation: 'insert_patient_note' }], data: [{ operation_id: 500, data: [{ note: 'hello', patient_id: '2447' }] }] });
    assert.ok(Number(h.acks()[0].elements[0].inserted_primary_key) > 0);
    assert.equal(h.syncs().length, 0);
  } finally { h.close(); }
});
