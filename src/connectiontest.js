import { fetchPractices } from './login.js';
import { fetchSyncInfo, OUR_USER_AGENT, requestDataUpdate, webappAuthorization } from './webapp.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, timeoutMs, everyMs = 250) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(everyMs);
  }
  return null;
}

// Proves the simulator is connected to the real web app the way the web app itself decides it: the Sync Status
// panel's "2-way connection" (pms_sync_socket_info). Steps run in order and stop at the first failure.
// `roundTrip` also asks the web app to push a command down the socket, which has a side effect (a queued data
// request for the practice), so it only runs when asked for.
export async function runConnectionTest({ store, client, listener, roundTrip = false, onStep = () => {}, deps = {} }) {
  const { listPractices = fetchPractices, syncInfo = fetchSyncInfo, pushToSocket = requestDataUpdate, registerWaitMs = 15_000, openWaitMs = 10_000, settleMs = 1500, deliverWaitMs = 10_000 } = deps;
  const steps = [];
  let profile = null;

  const stages = [
    ['profile', 'Profile is complete and allowed', async () => {
      profile = client.requireProfile();
      const missing = ['baseUrl', 'wsUrl', 'token', 'practiceId'].filter((k) => !profile[k]);
      if (missing.length) return { status: 'fail', detail: `Setup is missing: ${missing.join(', ')}. Finish Setup (load the practices and save).` };
      const target = client.guard(profile);
      if (!target.ok) throw Object.assign(new Error(target.reason), { needsApproval: target.needsApproval, hosts: target.hosts });
      return { status: 'ok', detail: `${profile.name} -> ${profile.baseUrl}` };
    }],

    ['http', 'Web app accepts the practice token', async () => {
      let practices;
      try {
        practices = await listPractices({ baseUrl: profile.baseUrl, authorization: `${profile.httpAuthScheme || 'Token'} ${profile.token}` });
      } catch (e) {
        return { status: 'fail', detail: e.message };
      }
      const mine = practices.find((p) => p.uid === profile.practiceUid || p.id === profile.practiceId);
      if (mine) return { status: 'ok', detail: `Token belongs to ${mine.name} (id ${mine.id})` };
      return {
        status: 'fail',
        detail: practices.length
          ? `The token is accepted but belongs to a different practice (${practices.map((p) => `${p.name}, id ${p.id}`).join('; ')}), so the socket would register that practice instead. Save the profile with this practice's token.`
          : 'The token is accepted but is not linked to any practice.',
      };
    }],

    ['socket', 'Sync server accepts the socket', async () => {
      const startedAt = Date.now();
      const closedSince = () => listener.lastClose && Date.parse(listener.lastClose.at) >= startedAt - 5;
      const why = (last) => `${last ? ` (code ${last.code}${last.reason ? `: ${last.reason}` : ''})` : ''}`;
      if (listener.state !== 'open') {
        listener.start(profile.name);
        // React to the close itself: a wrong server opens the socket and drops it within milliseconds, too fast to poll for "open".
        await waitFor(() => listener.state === 'open' || closedSince(), openWaitMs, 50);
        const last = listener.lastClose;
        if (listener.state !== 'open' && !closedSince()) {
          return { status: 'fail', detail: `No answer from ${profile.wsUrl} within ${Math.round(openWaitMs / 1000)} s. Is the sync server running, and is the URL and port right?` };
        }
        if (closedSince() && !last.opened) {
          return { status: 'fail', detail: `Could not open ${profile.wsUrl}${why(last)}${listener.lastError ? `: ${listener.lastError}` : ''}. Is the sync server running (python manage.py pms_sync_ws_server, port 8766), and is the URL and port right?` };
        }
      }
      // The sync server answers any client, and a wrong server (e.g. the browser socket) opens then drops us at once.
      await sleep(settleMs);
      if (listener.state !== 'open') {
        return { status: 'fail', detail: `The server closed the connection right after opening it${why(listener.lastClose)}, so ${profile.wsUrl} is probably not the PMS sync server. Locally that is ws://localhost:8766; port 8765 is the browser socket.` };
      }
      return { status: 'ok', detail: `Connected to ${profile.wsUrl}` };
    }],

    ['registered', 'Web app shows "2-way connection"', async () => {
      const authorization = webappAuthorization(profile);
      let last = null;
      const registered = await waitFor(async () => {
        last = await syncInfo({ baseUrl: profile.baseUrl, practiceId: profile.practiceId, authorization });
        return last.unavailable || last.info ? last : null;
      }, registerWaitMs, 1500);
      if (!registered || (!registered.unavailable && !registered.info)) {
        return { status: 'fail', detail: 'The socket is open, but the web app never showed a 2-way connection. The sync server ignores a token that is not this practice\'s API user token without closing the socket. Check the token and that the sync server uses the same web app and Redis.' };
      }
      if (registered.unavailable) return { status: 'warn', detail: `Could not ask the web app: ${registered.error}. The socket is open but this is unconfirmed. Re-save the profile with your password so your user token is stored.` };
      const { joined_at: joinedAt, ip, user_agent: agent } = registered.info;
      if (!String(agent ?? '').includes(OUR_USER_AGENT)) {
        return { status: 'fail', detail: `Another client holds this practice's connection (${agent || 'unknown client'} from ${ip}). The simulator's socket is open but receives nothing. Stop that client first.` };
      }
      return { status: 'ok', detail: `2-way connection since ${joinedAt} from ${ip} ${agent}` };
    }],

    ['roundtrip', 'Web app can send a command to the simulator', async () => {
      if (!roundTrip) return { status: 'skip', detail: 'Optional. Tick "Also check the web app can send to the simulator" to include it.' };
      const authorization = webappAuthorization(profile);
      const startedAt = Date.now();
      try {
        await pushToSocket({ baseUrl: profile.baseUrl, practiceId: profile.practiceId, authorization });
      } catch (e) {
        return { status: 'fail', detail: `The web app did not accept the request: ${e.message}` };
      }
      const received = await waitFor(() => listener.commands.find((c) => c.source === 'socket' && c.message?.command === 'request_data' && Date.parse(c.at) >= startedAt), deliverWaitMs);
      return received
        ? { status: 'ok', detail: `Received "request_data" from the web app after ${Date.now() - startedAt} ms` }
        : { status: 'fail', detail: 'The web app accepted the request, but nothing arrived on the socket within 10 s. The message path (Redis channel to sync server) is broken.' };
    }],
  ];

  for (const [id, label, run] of stages) {
    const failed = steps.find((s) => s.status === 'fail');
    const step = { id, label, status: 'running', detail: '' };
    steps.push(step);
    if (failed) {
      Object.assign(step, { status: 'skip', detail: 'Not run because an earlier step failed.' });
      onStep({ ...step });
      continue;
    }
    onStep({ ...step });
    try {
      Object.assign(step, await run());
    } catch (e) {
      if (e.needsApproval) throw e;
      Object.assign(step, { status: 'fail', detail: e.message });
    }
    onStep({ ...step });
  }

  return { ok: !steps.some((s) => s.status === 'fail'), confirmed: steps.every((s) => s.status === 'ok' || s.status === 'skip'), steps };
}
