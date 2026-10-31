// Built-in contracts: what the PbN web app reads from a PMS sync client.
// Source of truth in the webapp: data_sync/views.py and data_sync/data_mappings/practice_management/pms_update_data.py.
// Everything here can be overridden from the Contracts screen without touching code.

const nullableString = { type: ['string', 'null'] };
const id = { type: ['integer', 'string'] };

export const DEFAULT_SETTINGS = {
  allowedEnvs: ['local', 'dev', 'qa', 'staging'],
  // Safety net only: edit to match your real production host names.
  denyHostPatterns: ['(^|[.-])prod([.-]|$)', '^app\\.'],
};

export const DEFAULT_PROFILE = {
  env: 'local',
  pms: 'opendental',
  // Local Django runserver, and the pms_sync_websocket_server (PMS_WEBSOCKET_SERVER_PORT; 8765 is the browser socket).
  baseUrl: 'http://localhost:8000',
  wsUrl: 'ws://localhost:8766?pms_version=1.0',
  token: '',
  // HTTP header is `Authorization: <scheme> <token>`; the websocket sends the bare token.
  httpAuthScheme: 'Token',
  practiceId: null,
  clinicNum: '0',
  idBase: 9000000,
  defaultChairNum: '1',
  defaultProviderId: '1',
  defaultAppointmentTypeId: 1,
  // PMS arrival-status ids as mapped in pn_patient_flow_state_transition.pms_status_id
  // (EagleSoft uses the fixed codes 2 = check-in, 3 = seated).
  statusIds: { check_in: 2, seated: 3 },
};

// PMS patient ids are strings: the web app maps them through a text column, and a number fails that lookup in the worker after the 200 OK.
const patientId = { type: 'string' };

const patientProperties = {
  patient_id: patientId,
  first_name: { type: 'string' },
  last_name: { type: 'string' },
  middle_initial: nullableString,
  preferred_name: nullableString,
  birth_date: nullableString,
  sex: nullableString,
  address_1: nullableString,
  address_2: nullableString,
  city: nullableString,
  state: nullableString,
  zipcode: nullableString,
  email: nullableString,
  cell_phone: nullableString,
  home_phone: nullableString,
  work_phone: nullableString,
  drivers_license: nullableString,
  social_security: nullableString,
  receives_sms: { type: 'boolean' },
  receives_email: { type: 'boolean' },
};

export const DEFAULT_CONTRACTS = [
  {
    id: 'update_patient',
    label: 'Update patient',
    method: 'PUT',
    path: '/data_sync/update/patient',
    pms: '*',
    description: 'Real-time patient upsert. update_patient_data reads every key with [] so none may be missing. Max 50 entries per call.',
    schema: {
      type: 'array',
      minItems: 1,
      maxItems: 50,
      items: { type: 'object', required: Object.keys(patientProperties), properties: patientProperties },
    },
    template: [{
      patient_id: '{{str:var:patient_id || str:seq:patient_id}}',
      first_name: '{{var:first_name || faker:first}}',
      last_name: '{{var:last_name || faker:last}}',
      middle_initial: null,
      preferred_name: null,
      birth_date: '{{var:birth_date || faker:birthdate}}',
      sex: '{{var:sex || pick:M|F}}',
      address_1: '1 Test Street',
      address_2: null,
      city: 'Testville',
      state: 'NY',
      zipcode: '10001',
      email: '{{var:email || faker:email}}',
      cell_phone: '{{var:cell_phone || faker:phone}}',
      home_phone: null,
      work_phone: null,
      drivers_license: null,
      social_security: null,
      receives_sms: true,
      receives_email: true,
    }],
  },
  {
    id: 'update_appointment',
    label: 'Update appointment',
    method: 'POST',
    path: '/data_sync/update/appointment',
    pms: '*',
    description: "status is '' for a scheduled appointment, 'C' completed, 'X' cancelled, 'F' failed. A new appointment is broadcast to patient flow; an unknown patient_id is created only on clinics practices.",
    schema: {
      type: 'array',
      minItems: 1,
      maxItems: 50,
      items: {
        type: 'object',
        required: ['appointment_id', 'start_time', 'end_time', 'patient_id', 'location_id', 'appointment_type_id', 'notes', 'status', 'date_appointed', 'date_modified'],
        properties: {
          appointment_id: id,
          start_time: { type: 'string' },
          end_time: { type: 'string' },
          patient_id: patientId,
          location_id: id,
          appointment_type_id: id,
          notes: nullableString,
          status: { type: 'string', enum: ['', 'C', 'X', 'F'] },
          date_appointed: { type: 'string' },
          date_modified: { type: 'string' },
          clinic_num: id,
          confirmation_status: {},
          appointment_providers: {
            type: 'array',
            items: { type: 'object', required: ['provider_id'], properties: { provider_id: id } },
          },
          appointment_details: {
            type: 'array',
            items: {
              type: 'object',
              required: ['provider_id', 'service_code', 'surface', 'tooth', 'fee'],
              properties: { provider_id: id, service_code: { type: 'string' }, surface: nullableString, tooth: nullableString, fee: { type: ['number', 'string', 'null'] } },
            },
          },
        },
      },
    },
    template: [{
      appointment_id: '{{var:appointment_id || seq:appointment_id}}',
      patient_id: '{{str:var:patient_id}}',
      start_time: '{{var:start_time || now+1h}}',
      end_time: '{{var:end_time || now+2h}}',
      location_id: '{{var:location_id || profile.defaultChairNum || 1}}',
      appointment_type_id: '{{var:appointment_type_id || profile.defaultAppointmentTypeId || 1}}',
      notes: 'Created by pms-simulator',
      status: '{{var:status || \'\'}}',
      date_appointed: '{{now}}',
      date_modified: '{{now}}',
      clinic_num: '{{var:clinic_num || profile.clinicNum || 0}}',
      appointment_providers: [{ provider_id: '{{var:provider_id || profile.defaultProviderId || 1}}' }],
      appointment_details: [],
    }],
  },
  {
    id: 'update_appointment_status',
    label: 'Update appointment status (patient flow)',
    method: 'POST',
    path: '/data_sync/update_appointment_status',
    pms: '*',
    description: "pms_arrival_status is looked up in pn_patient_flow_state_transition.pms_status_id; no matching row means the update is silently ignored. status 'C' is the completed branch. Max 50 entries.",
    schema: {
      type: 'array',
      minItems: 1,
      maxItems: 50,
      items: {
        type: 'object',
        required: ['appointment_id', 'status'],
        properties: {
          appointment_id: id,
          status: { type: ['string', 'null'] },
          pms_arrival_status: { type: ['integer', 'string', 'null'] },
          operatory_id: { type: ['integer', 'string', 'null'] },
          clinic_num: { type: ['integer', 'string', 'null'] },
        },
      },
    },
    template: [{
      appointment_id: '{{var:appointment_id}}',
      status: '{{var:status || \'\'}}',
      pms_arrival_status: '{{var:pms_arrival_status || null}}',
      operatory_id: '{{var:operatory_id || var:location_id || profile.defaultChairNum || 1}}',
      clinic_num: '{{var:clinic_num || profile.clinicNum || 0}}',
    }],
  },
  {
    id: 'update_schedule_block',
    label: 'Update schedule block (OpenDental only)',
    method: 'POST',
    path: '/data_sync/update/schedule_block',
    pms: 'opendental',
    description: 'Ignored for non OpenDental practices. is_deleted removes the block.',
    schema: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['schedule_block_id', 'start_time', 'end_time', 'location_id', 'block_type'],
        properties: {
          schedule_block_id: id,
          description: nullableString,
          start_time: { type: 'string' },
          end_time: { type: 'string' },
          location_id: id,
          block_type: { type: ['string', 'null'] },
          date_modified: nullableString,
          is_deleted: { type: 'boolean' },
        },
      },
    },
    template: [{
      schedule_block_id: '{{var:schedule_block_id || seq:schedule_block_id}}',
      description: 'Lunch',
      start_time: '{{var:start_time || now+3h}}',
      end_time: '{{var:end_time || now+4h}}',
      location_id: '{{var:location_id || profile.defaultChairNum || 1}}',
      block_type: '{{var:block_type || \'Lunch\'}}',
      date_modified: '{{now}}',
      is_deleted: false,
    }],
  },
  {
    id: 'confirm_pms_write',
    label: 'Confirm PMS write (ack)',
    method: 'POST',
    path: '/data_sync/confirm_pms_write',
    pms: '*',
    description: 'Acknowledges a writeback command. One element per row of the command; inserts report the id the PMS assigned in inserted_primary_key. Built by the Writebacks listener from elementTemplate.',
    schema: {
      type: 'object',
      required: ['operation_id', 'elements'],
      properties: {
        operation_id: id,
        clinic_num: id,
        elements: {
          type: 'array',
          items: { type: 'object', required: ['num_rows_modified'], properties: { num_rows_modified: { type: 'integer' } } },
        },
      },
    },
    template: {
      operation_id: '{{op.operation_id}}',
      clinic_num: '{{op.clinic_num || \'\'}}',
      elements: '{{op.elements}}',
    },
    elementTemplate: {
      num_rows_modified: '{{ack.rows_modified}}',
      inserted_primary_key: '{{ack.pk}}',
      result_code: '{{ack.result}}',
      exception_full: '{{ack.error}}',
    },
  },
  {
    id: 'get_pms_updates',
    label: 'Pull pending writebacks',
    method: 'GET',
    path: '/data_sync/get_pms_updates',
    pms: '*',
    description: 'Fallback used when the websocket is down. Returns { update_pms_commands: [ { schemas, data: [ { operation_id, data: [rows] } ] } ] }.',
    schema: {},
    template: null,
  },
];

export const DEFAULT_FLOWS = [
  {
    id: 'visit-lifecycle',
    name: 'Visit: new patient, appointment, check-in, seated, completed',
    continueOnError: false,
    steps: [
      { label: 'Create patient', contract: 'update_patient', delayMs: 1000 },
      { label: 'Create appointment', contract: 'update_appointment', delayMs: 2000 },
      { label: 'Check-in', contract: 'update_appointment_status', vars: { pms_arrival_status: '{{profile.statusIds.check_in}}' }, delayMs: 3000 },
      { label: 'Seated', contract: 'update_appointment_status', vars: { pms_arrival_status: '{{profile.statusIds.seated}}' }, delayMs: 3000 },
      { label: 'Completed', contract: 'update_appointment_status', vars: { status: 'C' }, delayMs: 0 },
    ],
  },
  {
    id: 'status-only',
    name: 'Existing appointment: check-in, seated, completed (needs appointment_id)',
    continueOnError: false,
    steps: [
      { label: 'Check-in', contract: 'update_appointment_status', vars: { pms_arrival_status: '{{profile.statusIds.check_in}}' }, delayMs: 3000 },
      { label: 'Seated', contract: 'update_appointment_status', vars: { pms_arrival_status: '{{profile.statusIds.seated}}' }, delayMs: 3000 },
      { label: 'Completed', contract: 'update_appointment_status', vars: { status: 'C' }, delayMs: 0 },
    ],
  },
];

export const SAMPLE_VARS = { appointment_id: 1, patient_id: 1 };
