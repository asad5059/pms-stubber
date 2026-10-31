import { withSlash } from './login.js';

// The Sync Status panel in the web app shows "2-way connection since ..." from this endpoint's
// pms_sync_socket_info, which the sync server writes to Redis only after it has mapped the socket's token to
// the practice's API user. A socket with a bad token still opens, so "open" alone proves nothing.
export const OUR_USER_AGENT = 'pms-simulator';

async function request(method, url, authorization) {
  try {
    const response = await fetch(url, { method, headers: { Authorization: authorization, Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(15000) });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { response, body, text };
  } catch (e) {
    return { error: `Could not reach ${url.origin}: ${e.message}` };
  }
}

const refused = (status) => (status >= 300 && status < 400) || status === 401 || status === 403
  ? `the web app refused the request (HTTP ${status}); this login may lack the practice-settings permission for the practice`
  : `HTTP ${status}`;

// Returns { info } (info is null when the web app sees no connection) or { unavailable: true, error } when
// the web app could not be asked, which must never be read as "not connected".
export async function fetchSyncInfo({ baseUrl, practiceId, authorization }) {
  if (!practiceId) return { unavailable: true, error: 'the practice id is unknown; load the practices again in Setup and save' };
  const { response, body, error } = await request('GET', new URL(`api/${practiceId}/settings/pms_sync_info/`, withSlash(baseUrl)), authorization);
  if (error) return { unavailable: true, error };
  if (!response.ok || !body) return { unavailable: true, error: refused(response.status) };
  return { info: body.pms_sync_socket_info ?? null, versions: body.pms_sync_versions ?? null };
}

// "Request Data Update Now": the web app publishes a request_data command to the practice's socket.
// Side effect on the web app: it logs a queued data request for the practice.
export async function requestDataUpdate({ baseUrl, practiceId, authorization }) {
  const { response, error } = await request('POST', new URL(`api/${practiceId}/settings/pms_sync_now/`, withSlash(baseUrl)), authorization);
  if (error) throw new Error(error);
  if (!response.ok) throw new Error(refused(response.status));
}

// The token the monitor and the test use for the web app's own endpoints: the developer's user token when
// there is one, otherwise the practice token (which only works if that API user has the permission).
export function webappAuthorization(profile) {
  if (profile.userToken) return `Token ${profile.userToken}`;
  if (profile.token) return `${profile.httpAuthScheme || 'Token'} ${profile.token}`;
  return null;
}
