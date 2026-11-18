import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from './client.js';
import { DEFAULT_PROFILE } from './defaults.js';
import { checkTarget } from './guard.js';
import { basicAuth, fetchApiToken, fetchPractices, fetchUserToken } from './login.js';
import { runConnectionTest } from './connectiontest.js';
import { ConnectionMonitor } from './monitor.js';
import { Listener } from './listener.js';
import { runFlow } from './flow.js';
import { fetchAppointments, operatoryOptions, transitionOptions } from './appointments.js';
import { FIRST_SYNC_PMS, openDentalRows, presetData, runFirstSync, validateData, withDefaults } from './firstsync.js';
import { Store } from './store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = path.join(ROOT, 'ui');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const REALTIME = ['update_patient', 'update_appointment', 'update_appointment_status', 'update_schedule_block'];
const LOG_LIMIT = 500;
// Context the Writebacks listener supplies when it builds an ack, so the ack contract can be validated offline.
const SAMPLE_ACK_CONTEXT = {
  op: { operation_id: 1, clinic_num: '0', elements: [{ num_rows_modified: 1 }] },
  ack: { rows_modified: 1, pk: 1, result: 'S', error: null },
  row: {},
};

export function createApp({ dataDir = process.env.PMS_SIM_DATA ?? path.join(ROOT, 'data'), firstSyncPollMs } = {}) {
  const store = new Store(dataDir);
  const client = new Client(store);
  const listener = new Listener({ store, client });
  const monitor = new ConnectionMonitor({ store, listener });
  const log = [];
  const streams = new Set();
  let firstSyncRunning = false;

  const push = (entry) => {
    log.unshift(entry);
    log.length = Math.min(log.length, LOG_LIMIT);
    for (const res of streams) res.write(`data: ${JSON.stringify(entry)}\n\n`);
  };
  client.on('log', push);
  listener.on('log', push);
  monitor.on('log', push);
  // Status snapshots only go to open pages; storing them would drown the log.
  monitor.on('status', (status) => { for (const res of streams) res.write(`data: ${JSON.stringify({ kind: 'status', status })}

`); });
  monitor.start();

  // Credentials only go to hosts that pass the environment / deny-pattern checks; a new remote host needs approval first.
  const assertTargetAllowed = (profile) => {
    const target = checkTarget(profile, store.getSettings(), store.approvedHosts());
    if (!target.ok) throw Object.assign(new Error(target.reason), { needsApproval: target.needsApproval, hosts: target.hosts });
  };

  const redact = (p) => ({ ...p, token: p.token ? '********' : '', userToken: p.userToken ? '********' : '' });

  const routes = {
    'GET /api/state': () => {
      const active = store.getProfile();
      return {
        active: active?.name ?? null,
        profiles: store.listProfiles().map(redact),
        contracts: active ? store.listContracts(active.pms).map(({ id, label, key, source, method, path: p }) => ({ id, label, key, source, method, path: p })) : [],
        flows: store.listFlows(),
        listener: listener.status(),
        connection: monitor.status(),
        settings: store.getSettings(),
        defaultProfile: DEFAULT_PROFILE,
        approvedHosts: store.approvedHosts(),
      };
    },

    'PUT /api/profiles': async ({ body }) => {
      const existing = store.getProfile(body.name);
      const { login, ...profile } = body;
      const masked = (v) => !v || /^\*+$/.test(v);
      // The UI never receives tokens back, so a blank or masked value means "keep what is stored".
      if (existing && masked(profile.token)) profile.token = existing.token;
      if (existing && masked(profile.userToken)) profile.userToken = existing.userToken;

      // A stored token belongs to one practice; keeping it after switching practice would connect to the wrong one.
      const switchedPractice = existing?.practiceUid && profile.practiceUid && existing.practiceUid !== profile.practiceUid;
      if (switchedPractice && !login?.password && (masked(body.token) || body.token === existing.token)) {
        throw new Error("The practice changed. Enter your password so the new practice's token can be fetched, or paste its token.");
      }

      // `login` carries the password for this request only: it fetches the tokens and is dropped, never saved.
      const warnings = [];
      if (login?.password) {
        assertTargetAllowed(profile);
        const credentials = { baseUrl: profile.baseUrl, email: profile.loginEmail, password: login.password };
        const { token, status } = await fetchApiToken({ ...credentials, practiceUid: profile.practiceUid });
        profile.token = token;
        push({ kind: 'login', at: new Date().toISOString(), detail: `token fetched for ${profile.loginEmail} (HTTP ${status})` });
        // The user token lets the simulator ask the web app whether it sees the 2-way connection.
        try { profile.userToken = (await fetchUserToken(credentials)).token; } catch (e) { warnings.push(`${e.message}. Connection status will rely on the practice token.`); }
        if (!profile.practiceId) {
          try { profile.practiceId = (await fetchPractices({ baseUrl: profile.baseUrl, authorization: basicAuth(credentials.email, login.password) })).find((p) => p.uid === profile.practiceUid)?.id; } catch { /* the id is only needed for the status check */ }
        }
      }
      if (!profile.practiceId) warnings.push('The practice id is unknown, so the web app cannot be asked about the connection. Load the practices and pick it from the list.');
      store.saveProfile(body.name, profile);
      return { ok: true, warnings };
    },

    // Lists the practices the developer's login can access, for the Practice dropdown. A typed password wins;
    // otherwise a pasted token, or the stored token of the profile being edited, is used.
    'POST /api/practices': async ({ body }) => {
      const stored = body.name ? store.getProfile(body.name) : null;
      assertTargetAllowed({ env: body.env, baseUrl: body.baseUrl, wsUrl: body.wsUrl });
      // Fallback order: typed password, a pasted token, then the developer's own user token (sees every practice
      // the login can access). The stored practice token belongs to the practice's API user and sees only that one.
      let authorization;
      if (body.password) authorization = basicAuth(body.email, body.password);
      else if (body.token) authorization = `${stored?.httpAuthScheme ?? 'Token'} ${body.token}`;
      else if (stored?.userToken) authorization = `Token ${stored.userToken}`;
      else if (stored?.token) authorization = `${stored.httpAuthScheme ?? 'Token'} ${stored.token}`;
      else throw new Error('Enter the email and password first.');
      return { practices: await fetchPractices({ baseUrl: body.baseUrl, authorization }) };
    },
    'DELETE /api/profiles': ({ body }) => { store.deleteProfile(body.name); return { ok: true }; },
    'POST /api/profiles/active': ({ body }) => { store.setActiveProfile(body.name); return { ok: true }; },
    'POST /api/hosts/approve': ({ body }) => { store.approveHost(body.host); return { ok: true }; },
    'PUT /api/settings': ({ body }) => { store.saveSettings(body); return { ok: true }; },

    'GET /api/contract': ({ query }) => {
      const profile = store.getProfile();
      const contract = store.getContract(query.get('id'), query.get('pms') ?? profile?.pms);
      return { contract, default: store.defaultContract(query.get('id')), history: store.contractHistory(contract.key) };
    },
    'PUT /api/contract': ({ body }) => { store.saveContract(body.key, body.contract); return { ok: true }; },
    'DELETE /api/contract': ({ body }) => { store.resetContract(body.key); return { ok: true }; },

    'POST /api/render': ({ body }) => {
      const { contract, body: rendered, validation } = client.render(body.contract, { vars: body.vars ?? {} });
      return { path: contract.path, method: contract.method, body: rendered, validation };
    },
    'POST /api/send': async ({ body }) => client.send(body.contract, { vars: body.vars ?? {}, body: body.body, force: Boolean(body.force) }),

    'POST /api/selftest': async ({ body }) => {
      const profile = client.requireProfile();
      const vars = { patient_id: store.nextSeq(profile.name, 'patient_id', profile.idBase), appointment_id: store.nextSeq(profile.name, 'appointment_id', profile.idBase) };
      const results = [];
      for (const contract of store.listContracts(profile.pms)) {
        if (contract.template === null) { results.push({ contract: contract.id, skipped: 'no body' }); continue; }
        try {
          const live = body.live && REALTIME.includes(contract.id);
          const result = live
            ? await client.send(contract.id, { vars })
            : { ...client.render(contract.id, { vars, extra: SAMPLE_ACK_CONTEXT }), response: undefined };
          results.push({ contract: contract.id, valid: result.validation.valid, errors: result.validation.errors, status: result.response?.status, error: result.error });
        } catch (e) {
          results.push({ contract: contract.id, valid: false, errors: [e.message] });
        }
      }
      return { live: Boolean(body.live), results };
    },

    'POST /api/flows/run': async ({ body }) => {
      const flow = store.listFlows().find((f) => f.id === body.flow);
      if (!flow) throw new Error(`Unknown flow "${body.flow}"`);
      return runFlow({ client, store, flow, vars: body.vars ?? {}, timeScale: Number(body.timeScale) || 1, onStep: (s) => push({ kind: 'flow-step', at: new Date().toISOString(), label: s.label, ok: s.ok, contract: s.contract }) });
    },
    'PUT /api/flows': ({ body }) => { store.saveFlow(body); return { ok: true }; },

    'POST /api/connection/test': async ({ body }) => {
      const result = await runConnectionTest({
        store, client, listener, roundTrip: Boolean(body.roundTrip),
        onStep: (step) => push({ kind: 'conn-test', at: new Date().toISOString(), ...step }),
      });
      monitor.poll();
      return result;
    },
    // First sync: the reference data a new practice gets from the PMS (operatories, providers, ...), edited here and uploaded as a SQLite file.
    'GET /api/first-sync': () => {
      const profile = client.requireProfile();
      const saved = store.getFirstSync(profile.name);
      const data = saved ? withDefaults(saved) : presetData();
      return { data, saved: Boolean(saved), supported: FIRST_SYNC_PMS.includes(profile.pms), pms: profile.pms, errors: validateData(data), running: firstSyncRunning };
    },
    'PUT /api/first-sync': ({ body }) => {
      const profile = client.requireProfile();
      store.saveFirstSync(profile.name, body);
      return { errors: validateData(withDefaults(body)) };
    },
    // The rows that would go into the file for the given lists (before the web app's own table list is known).
    'POST /api/first-sync/preview': ({ body }) => ({ errors: validateData(withDefaults(body)), rows: openDentalRows(withDefaults(body)) }),
    'DELETE /api/first-sync': () => {
      store.resetFirstSync(client.requireProfile().name);
      return { data: presetData() };
    },
    'POST /api/first-sync/run': async () => {
      const profile = client.requireProfile();
      if (firstSyncRunning) throw new Error('A first sync is already running');
      firstSyncRunning = true;
      try {
        const result = await runFirstSync({
          profile, data: withDefaults(store.getFirstSync(profile.name) ?? {}), guard: (p) => client.guard(p), pollMs: firstSyncPollMs,
          onStep: (s) => { if (s.status !== 'running') push({ kind: 'first-sync', at: new Date().toISOString(), ...s }); },
        });
        if (result.needsApproval) throw Object.assign(new Error(result.error), { needsApproval: true, hosts: result.hosts });
        if (result.error) push({ kind: 'first-sync', at: new Date().toISOString(), id: 'result', label: 'First sync', status: 'fail', detail: result.error });
        return result;
      } finally { firstSyncRunning = false; }
    },

    // The connected practice's appointments for one day, plus what the Appointments tab's drop-downs offer.
    'GET /api/appointments': async ({ query }) => {
      const profile = client.requireProfile();
      const target = client.guard(profile);
      if (!target.ok) throw Object.assign(new Error(target.reason), { needsApproval: target.needsApproval, hosts: target.hosts });
      const { rows, count } = await fetchAppointments({ profile, date: query.get('date') });
      const lists = FIRST_SYNC_PMS.includes(profile.pms) ? withDefaults(store.getFirstSync(profile.name) ?? {}) : {};
      return {
        rows, count,
        transitions: transitionOptions({ profile, statuses: lists.confirmationStatuses ?? [] }),
        operatories: operatoryOptions({ operatories: lists.operatories ?? [], rows }),
      };
    },

    'POST /api/listener/start': () => { listener.start(); return listener.status(); },
    'POST /api/listener/stop': () => { listener.stop(); return listener.status(); },
    'PUT /api/listener/settings': ({ body }) => ({ settings: listener.configure(body) }),
    'POST /api/listener/pull': async () => { const { count } = await listener.pull(); return { count }; },
    'GET /api/commands': () => listener.commands,
    'GET /api/log': () => log,
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    // The server can send data to dev environments with stored tokens, so refuse DNS-rebinding hosts and
    // cross-site writes: a custom header cannot be sent by another origin without a CORS preflight, which we never answer.
    const hostName = (req.headers.host ?? '').replace(/:\d+$/, '');
    if (!['127.0.0.1', 'localhost'].includes(hostName)) { res.writeHead(403); res.end('Forbidden host'); return; }
    if (req.method !== 'GET' && req.headers['x-pms-sim'] !== '1') { res.writeHead(403); res.end('Missing X-PMS-Sim header'); return; }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      streams.add(res);
      req.on('close', () => streams.delete(res));
      return;
    }

    const handler = routes[`${req.method} ${url.pathname}`];
    if (handler) {
      try {
        const raw = await new Promise((resolve) => {
          const chunks = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => resolve(Buffer.concat(chunks).toString()));
        });
        const result = await handler({ body: raw ? JSON.parse(raw) : {}, query: url.searchParams });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result ?? null));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message, needsApproval: e.needsApproval, hosts: e.hosts }));
      }
      return;
    }

    if (req.method === 'GET') {
      const file = path.normalize(path.join(UI_DIR, url.pathname === '/' ? 'index.html' : url.pathname));
      if (file.startsWith(UI_DIR) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
        fs.createReadStream(file).pipe(res);
        return;
      }
    }
    res.writeHead(404);
    res.end('Not found');
  });

  server.on('close', () => { monitor.stop(); listener.stop(); });

  return { server, store, client, listener, monitor };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 4590);
  const { server } = createApp();
  // Loopback only: the app holds API tokens for your dev environments.
  server.listen(port, '127.0.0.1', () => console.log(`pms-simulator UI: http://127.0.0.1:${port}`));
}
