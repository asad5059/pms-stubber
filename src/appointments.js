import { withSlash } from './login.js';
import { webappAuthorization } from './webapp.js';

// Lists the connected practice's appointments for one day, the way the Patient Flow board loads them:
//   GET /patient_flow/api/v2/<practice id>/patient_flow_appointments/?query_date=MM/DD/YYYY
// and, on branches that still have it, the older /patient_flow/api/<practice id>/... list when v2 answers 404
// (the web app mounts patient_flow.urls under /patient_flow/; the frontend's patientFlow.baseUrl in apiService/config.json)
// It is a user endpoint (the practice's API user has no access), so it needs the developer's user token, which the
// profile keeps when the login works. The rows come back in the web app's own shape; only the fields the
// Appointments tab shows or sends back are kept.

const mdy = (isoDate) => {
  const [y, m, d] = isoDate.split('-');
  return `${m}/${d}/${y}`;
};

export const todayIso = (now = new Date()) => {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};

// An error page from Django is a whole HTML document; its <title> says what happened.
const brief = (text) => (/<html/i.test(text) ? (text.match(/<title>([^<]*)<\/title>/i)?.[1] ?? 'an HTML error page') : text.slice(0, 200)).trim();

export function normalizeAppointment(a) {
  const name = [a.first_name, a.last_name].filter(Boolean).join(' ');
  return {
    appointment_id: a.appointment_id ?? null,
    patient_id: a.patient_id ?? null,
    patient: name || (a.patient_id ? `Patient ${a.patient_id}` : 'Unknown patient'),
    start_time: a.start_time ?? null,
    end_time: a.end_time ?? null,
    appointment_type: a.appointment_type ?? '',
    location_id: a.location_id ?? null,
    location: a.location ?? '',
    operatory_id: a.operatory_id ?? null,
    flow_status: a.status ?? null,
    appointment_status: a.appointment_status ?? null,
  };
}

export async function fetchAppointments({ profile, date }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) throw new Error('Pick a date');
  if (!profile.practiceId) throw new Error('The practice id is unknown. Load the practices on the Setup tab and save the profile.');
  const authorization = webappAuthorization(profile);
  if (!authorization) throw new Error('The profile has no token. Sign in on the Setup tab first.');

  // Branches differ: the new patient flow serves the list at api/v2/, and cleanup branches have dropped the old api/ list.
  let url;
  let response;
  for (const prefix of ['patient_flow/api/v2', 'patient_flow/api']) {
    url = new URL(`${prefix}/${profile.practiceId}/patient_flow_appointments/`, withSlash(profile.baseUrl));
    url.searchParams.set('query_date', mdy(date));
    try {
      response = await fetch(url, { headers: { Authorization: authorization, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new Error(`Could not reach ${url.origin}: ${e.message}`);
    }
    if (response.status !== 404) break;
  }
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  if (!response.ok) {
    const why = [401, 403].includes(response.status)
      ? `the web app refused the request (HTTP ${response.status}). This list needs your own user token with access to the practice, not the practice's API token. Sign in again on the Setup tab so the user token is stored.`
      : `HTTP ${response.status}: ${brief(text)}`;
    throw new Error(`Could not load appointments: ${why}`);
  }
  if (!Array.isArray(body?.appointments)) throw new Error('The web app answered without an appointments list.');

  const rows = body.appointments.map(normalizeAppointment).sort((x, y) => String(x.start_time).localeCompare(String(y.start_time)));
  return { rows, count: body.count ?? rows.length };
}

// What the drop-downs offer. A PMS status becomes `pms_arrival_status`; the web app maps it to a Patient Flow state with
// the mapping in Patient Flow Settings, so the label shows the PMS name and which profile code it is. "Completed" is
// the one state the PMS reports with `status: "C"` instead.
export function transitionOptions({ profile, statuses = [] }) {
  const codes = profile.statusIds ?? {};
  const hint = (id) => [String(codes.check_in) === String(id) ? 'check-in' : null, String(codes.seated) === String(id) ? 'seated' : null].filter(Boolean).join(', ');
  const fromStatuses = statuses.length
    ? statuses.map((s) => ({ id: s.id, name: s.name }))
    : [{ id: codes.check_in, name: 'Check-in' }, { id: codes.seated, name: 'Seated' }].filter((s) => s.id !== undefined && s.id !== '');
  return [
    ...fromStatuses.map((s) => ({ key: `arrival:${s.id}`, label: `${s.name} (PMS status ${s.id}${hint(s.id) ? `, ${hint(s.id)}` : ''})`, vars: { pms_arrival_status: Number.isNaN(Number(s.id)) ? s.id : Number(s.id) } })),
    { key: 'completed', label: 'Completed (status C)', vars: { status: 'C' } },
  ];
}

// Operatories for the "operatory" field: the ones defined in the first-sync lists, plus any the day's appointments are seated in.
export function operatoryOptions({ operatories = [], rows = [] }) {
  const byId = new Map(operatories.map((o) => [String(o.id), o.name]));
  // Only `operatory_id` is a PMS operatory number; `location_id` is the web app's own location row and would send the wrong id.
  for (const r of rows) if (r.operatory_id !== null && r.operatory_id !== undefined && !byId.has(String(r.operatory_id))) byId.set(String(r.operatory_id), r.location || `Operatory ${r.operatory_id}`);
  return [...byId].map(([id, name]) => ({ id, name }));
}
