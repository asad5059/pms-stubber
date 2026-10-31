// What the web app reads back from a confirm_pms_write ack. Source: the *_acknowledgement_received methods in
// data_sync/data_mappings/practice_management/pms_writer/ (base_pms_writer.py and the EagleSoft, Dentrix, OpenDental writers).
//
//  - insert command: exactly ONE element with a non-empty, positive inserted_primary_key. The web app stores that id as the PMS
//    record id and builds the patient or appointment row from it, so it must be new and unique per record, and a resend of the
//    same operation must get the same id back.
//  - update command: num_rows_modified > 0 (exactly 1 for status, confirmation and form summary updates).
//  - table command (EagleSoft and OpenDental appointment confirmation, schemas carry a table): one element per schema, in order.
//    EagleSoft sends two (the appointment update and the appt_log insert) and rejects the ack unless both are there.
//  - clinic_num: echoed only when the command item itself carries it, which the web app does in clinics mode only. It looks up a
//    child practice by any truthy value, so a stray "0" taken from a row makes the whole ack fail with "no row found".
//
// The id sequence name matches the one the update_patient / update_appointment templates use, so an id handed out in an ack can
// never collide with an id the simulator sends in a normal sync.
const ENTITY_SEQUENCE = {
  insert_patient: 'patient_id',
  insert_appointment: 'appointment_id',
  insert_patient_note: 'note_id',
  insert_document: 'document_id',
  insert_form_document: 'document_id',
  insert_patient_photo: 'image_id',
  insert_image: 'image_id',
  insert_payment: 'payment_id',
  insert_refund: 'refund_id',
  insert_clinical_note: 'clinical_note_id',
  update_patient_referral: 'referral_id',
};

// The web app reports a referral source id in inserted_primary_key although the command is named update_*.
const RETURNS_ID = new Set(['update_patient_referral']);

export function planItem(schemas) {
  const list = Array.isArray(schemas) ? schemas : [];
  const first = list[0] ?? {};
  if (first.table) {
    return list.map((schema, index) => ({ index, operation: schema.operation, returnsId: schema.operation === 'insert', sequence: `${schema.table}_id` }));
  }
  const operation = first.operation ?? '';
  return [{ index: 0, operation, returnsId: operation.startsWith('insert') || RETURNS_ID.has(operation), sequence: ENTITY_SEQUENCE[operation] ?? `${operation}_id` }];
}

// Values for one ack element. A failure carries no id: the web app treats any id as success.
export function ackValues({ entry, ok, store, profile, operationId }) {
  if (!ok) return { rows_modified: 0, pk: '', result: 'E', error: 'Simulated failure from pms-simulator' };
  // A string, as a SQL scalar read by a real PMS client is: the web app looks a new patient id up in a text column and a number fails that query.
  const pk = entry.returnsId ? String(store.assignedId(profile.name, `${operationId}:${entry.index}`, entry.sequence, profile.idBase)) : '0';
  return { rows_modified: 1, pk, result: 'S', error: null };
}

// After a PMS accepts a new patient or appointment it syncs that record back on its normal schedule. These bodies carry exactly the
// values of the written row (nothing invented), under the id the ack handed out, so the web app ends up with the patient's own data.
export function patientSyncBody(row, id) {
  const text = (v) => (v === undefined ? null : v);
  return [{
    patient_id: String(id),
    first_name: row.first_name ?? '',
    last_name: row.last_name ?? '',
    middle_initial: text(row.middle_initial),
    preferred_name: text(row.preferred_name),
    birth_date: text(row.birth_date),
    sex: text(row.sex),
    address_1: text(row.address_1),
    address_2: text(row.address_2),
    city: text(row.city),
    state: text(row.state),
    zipcode: text(row.zipcode),
    email: text(row.email),
    cell_phone: text(row.cell_phone),
    home_phone: text(row.home_phone),
    work_phone: text(row.work_phone),
    drivers_license: text(row.drivers_license),
    social_security: text(row.social_security),
    receives_sms: row.receives_sms ?? true,
    receives_email: row.receives_email ?? true,
  }];
}

export function appointmentSyncBody(row, id, { clinicNum, now = new Date() } = {}) {
  const stamp = now.toISOString();
  const body = {
    appointment_id: id,
    patient_id: String(row.patient_id),
    start_time: row.start_time,
    end_time: row.end_time,
    location_id: row.location_id,
    appointment_type_id: row.appointment_type_id,
    notes: row.appointment_notes ?? null,
    status: '',
    date_appointed: row.date_appointed ?? stamp,
    date_modified: stamp,
    appointment_providers: row.provider_id ? [{ provider_id: row.provider_id }] : [],
    appointment_details: [],
  };
  if (clinicNum !== undefined) body.clinic_num = clinicNum;
  return [body];
}
