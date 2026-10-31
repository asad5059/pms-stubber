// Talks to the web app with the developer's own login. Two calls, both read-only for the practice data:
//   GET /data/practices                              the practices this login can access (with practice_uid)
//   GET /accounts/upload_api_key?practice_uid=...    the practice's API token, as the repo's simulate_pms_* scripts do
// The password is used for these requests only and is never stored or logged.
export const withSlash = (baseUrl) => (baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);

export const basicAuth = (email, password) => `Basic ${Buffer.from(`${email}:${password}`).toString('base64')}`;

async function call(url, authorization) {
  let response;
  try {
    response = await fetch(url, { headers: { Authorization: authorization, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  } catch (e) {
    throw new Error(`Could not reach ${url.origin}: ${e.message}`);
  }
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { response, text, body };
}

const refusal = (status, text, serverErrorHint) => {
  const reason = status === 401 || status === 403
    ? 'check the email and password; if this account uses 2FA or Basic auth is turned off, paste a token instead'
    : status === 500 ? serverErrorHint : text.slice(0, 200);
  return `(HTTP ${status}): ${reason}`;
};

export async function fetchApiToken({ baseUrl, email, password, practiceUid }) {
  const url = new URL('accounts/upload_api_key', withSlash(baseUrl));
  url.searchParams.set('practice_uid', practiceUid);
  const { response, text, body } = await call(url, basicAuth(email, password));
  if (response.ok && body?.token) return { token: body.token, status: response.status };
  throw new Error(`Could not get the API token ${refusal(response.status, text, 'the web app errored, which usually means no practice has this practice UID')}`);
}

export async function fetchPractices({ baseUrl, authorization }) {
  const { response, text, body } = await call(new URL('data/practices', withSlash(baseUrl)), authorization);
  if (!response.ok || !Array.isArray(body)) throw new Error(`Could not load practices ${refusal(response.status, text, 'the web app errored')}`);
  return body.map((p) => ({ uid: p.practice_uid, id: p.id, name: p.name, pms: p.management_system_name ?? null }));
}

// The developer's own token (not the practice's). The practice-settings endpoints that report the 2-way
// connection need a real user with access to the practice; the practice's API user has no such permission.
export async function fetchUserToken({ baseUrl, email, password }) {
  const { response, text, body } = await call(new URL('accounts/user_api_key', withSlash(baseUrl)), basicAuth(email, password));
  if (response.ok && body?.token) return { token: body.token };
  throw new Error(`Could not get your user token ${refusal(response.status, text, 'the web app errored')}`);
}
