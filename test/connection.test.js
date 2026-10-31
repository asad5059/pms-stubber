import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { EventEmitter } from 'node:events';
import { Store } from '../src/store.js';
import { Client } from '../src/client.js';
import { Listener } from '../src/listener.js';
import { ConnectionMonitor, judge } from '../src/monitor.js';
import { runConnectionTest } from '../src/connectiontest.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pms-conn-'));
const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('timed out waiting for condition');
};

// A stand-in for the web app plus its PMS sync server, reproducing the behaviour the simulator has to cope with:
// the sync server accepts ANY socket, but only registers (writes the Redis key the Sync Status panel reads) a
// socket whose token is the practice's API user token and only when no other client already holds the practice.
async function fakeWebApp({ socketTokenAccepted = true, foreignClient = false, closeImmediately = false } = {}) {
  const state = { registered: foreignClient ? { joined_at: '2026-10-31T10:00:00-04:00', ip: '10.0.0.9', user_agent: 'PbN-PMS/2.0.40.0', socket: null } : null, sockets: new Set() };
  const httpServer = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const send = (status, body) => { res.statusCode = status; res.end(JSON.stringify(body)); };
    if (req.url === '/data/practices') {
      return req.headers.authorization === 'Token api-tok'
        ? send(200, [{ id: 7, practice_uid: 'p_abc', name: 'Test Dental', management_system_name: 'opendental' }])
        : send(401, { detail: 'no' });
    }
    if (req.headers.authorization !== 'Token user-tok') return send(403, { detail: 'no permission' });
    if (req.url === '/api/7/settings/pms_sync_info/') {
      const { socket, ...info } = state.registered ?? {};
      return send(200, { pms_sync_socket_info: state.registered ? info : null, pms_sync_versions: null, pms_sync: {} });
    }
    if (req.url === '/api/7/settings/pms_sync_now/' && req.method === 'POST') {
      state.registered?.socket?.send(JSON.stringify({ practice_id: 7, command: 'request_data', param: { update_type: 'incremental' } }));
      return send(200, { status: 'success' });
    }
    return send(404, {});
  });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.on('listening', r));
  wss.on('connection', (socket, req) => {
    // What the browser-socket server on port 8765 does with a client it does not recognise.
    if (closeImmediately) { socket.close(1000); return; }
    state.sockets.add(socket);
    if (socketTokenAccepted && req.headers.authorization === 'api-tok' && !state.registered) {
      state.registered = { joined_at: new Date().toISOString(), ip: '127.0.0.1', user_agent: req.headers['user-agent'], socket };
    }
    socket.on('close', () => {
      state.sockets.delete(socket);
      if (state.registered?.socket === socket) state.registered = null;
    });
  });

  return {
    state,
    baseUrl: `http://127.0.0.1:${httpServer.address().port}`,
    wsUrl: `ws://127.0.0.1:${wss.address().port}?pms_version=1.0`,
    dropClients: () => state.sockets.forEach((s) => s.terminate()),
    close: () => { wss.clients.forEach((c) => c.terminate()); wss.close(); httpServer.close(); },
  };
}

function setup(backend) {
  const store = new Store(tmp());
  store.saveProfile('p', { env: 'local', baseUrl: backend.baseUrl, wsUrl: backend.wsUrl, token: 'api-tok', userToken: 'user-tok', practiceId: 7, practiceUid: 'p_abc', httpAuthScheme: 'Token' });
  const client = new Client(store);
  const listener = new Listener({ store, client });
  return { store, client, listener };
}

test('judge treats an open socket as connected only when the web app reports this simulator as the connection', () => {
  const open = { state: 'open', connectedAt: 0 };
  const ours = { info: { joined_at: 'T', ip: '1.1.1.1', user_agent: 'pms-simulator' } };
  assert.equal(judge({ socket: { state: 'stopped' }, webapp: null }).state, 'stopped');
  assert.equal(judge({ socket: open, webapp: ours, now: 100 }).state, 'connected');
  assert.equal(judge({ socket: open, webapp: { info: { ...ours.info, user_agent: 'PbN-PMS/2.0' } }, now: 100 }).state, 'taken-over');
  assert.equal(judge({ socket: open, webapp: { info: null }, now: 1000 }).state, 'verifying');
  assert.equal(judge({ socket: open, webapp: { info: null }, now: 60_000 }).state, 'not-registered');
  assert.equal(judge({ socket: open, webapp: { unavailable: true, error: 'x' } }).state, 'unverified');
  assert.equal(judge({ socket: { state: 'reconnecting', lastDetail: 'closed (code 1006)' }, webapp: null }).state, 'dropped');
});

test('connection test passes only when the web app shows the 2-way connection, and the round trip delivers a command', async () => {
  const backend = await fakeWebApp();
  const { store, client, listener } = setup(backend);
  try {
    const seen = [];
    const result = await runConnectionTest({ store, client, listener, roundTrip: true, onStep: (s) => seen.push(`${s.id}:${s.status}`) });
    assert.deepEqual(result.steps.map((s) => s.status), ['ok', 'ok', 'ok', 'ok', 'ok']);
    assert.equal(result.ok, true);
    assert.match(result.steps[3].detail, /2-way connection since .* pms-simulator/);
    assert.match(result.steps[4].detail, /request_data/);
    assert.ok(seen.includes('registered:running') && seen.includes('registered:ok'));
  } finally { listener.stop(); backend.close(); }
});

test('connection test fails when the socket opens but the sync server never registers the practice (token not the API user)', async () => {
  const backend = await fakeWebApp({ socketTokenAccepted: false });
  const { store, client, listener } = setup(backend);
  try {
    const result = await runConnectionTest({ store, client, listener, deps: { registerWaitMs: 1000 } });
    assert.deepEqual(result.steps.map((s) => s.status), ['ok', 'ok', 'ok', 'fail', 'skip']);
    assert.match(result.steps[3].detail, /never showed a 2-way connection/);
    assert.equal(result.ok, false);
  } finally { listener.stop(); backend.close(); }
});

test('connection test fails when another client already holds the practice connection', async () => {
  const backend = await fakeWebApp({ foreignClient: true });
  const { store, client, listener } = setup(backend);
  try {
    const result = await runConnectionTest({ store, client, listener });
    assert.equal(result.steps[3].status, 'fail');
    assert.match(result.steps[3].detail, /Another client holds this practice's connection \(PbN-PMS/);
  } finally { listener.stop(); backend.close(); }
});

test('connection test stops at the token step when the token belongs to a different practice', async () => {
  const backend = await fakeWebApp();
  const { store, client, listener } = setup(backend);
  store.saveProfile('p', { ...store.getProfile('p'), practiceUid: 'p_other', practiceId: 99 });
  try {
    const result = await runConnectionTest({ store, client, listener });
    assert.equal(result.steps[1].status, 'fail');
    assert.match(result.steps[1].detail, /different practice/);
    assert.deepEqual(result.steps.slice(2).map((s) => s.status), ['skip', 'skip', 'skip']);
  } finally { listener.stop(); backend.close(); }
});

test('monitor reports a dropped connection once and reports the recovery when the socket comes back', async () => {
  const backend = await fakeWebApp();
  const { store, listener } = setup(backend);
  const monitor = new ConnectionMonitor({ store, listener, pollMs: 150, verifyingPollMs: 60 });
  const logs = [];
  monitor.on('log', (e) => logs.push(e));
  monitor.start();
  try {
    listener.start('p');
    await until(() => monitor.status().state === 'connected');

    backend.dropClients();
    await until(() => monitor.status().state === 'dropped');
    assert.equal(monitor.status().drops, 1);
    assert.match(logs.find((l) => l.level === 'bad').message, /^Connection dropped:/);

    await until(() => monitor.status().state === 'connected');
    assert.ok(monitor.status().lastDrop.recoveredAt);
    assert.equal(monitor.status().drops, 1);
    assert.match(logs.at(-1).message, /^Reconnected\./);
  } finally { monitor.stop(); listener.stop(); backend.close(); }
});

test('stopping the connection on purpose is reported as stopped, not as a drop', async () => {
  const backend = await fakeWebApp();
  const { store, listener } = setup(backend);
  const monitor = new ConnectionMonitor({ store, listener, pollMs: 150, verifyingPollMs: 60 });
  monitor.start();
  try {
    listener.start('p');
    await until(() => monitor.status().state === 'connected');
    listener.stop();
    await until(() => monitor.status().state === 'stopped');
    assert.equal(monitor.status().drops, 0);
  } finally { monitor.stop(); listener.stop(); backend.close(); }
});

test('connection test fails with a pointer to the right server when the URL opens a socket that is closed straight away (the browser socket, not the sync server)', async () => {
  const backend = await fakeWebApp({ closeImmediately: true });
  const { store, client, listener } = setup(backend);
  try {
    const result = await runConnectionTest({ store, client, listener, deps: { settleMs: 400 } });
    assert.equal(result.steps[2].status, 'fail');
    assert.match(result.steps[2].detail, /closed the connection right after opening it \(code 1000\).*8766.*8765 is the browser socket/);
    assert.deepEqual(result.steps.slice(3).map((s) => s.status), ['skip', 'skip']);
  } finally { listener.stop(); backend.close(); }
});

test('connection test fails with a clear step when nothing is listening at the WebSocket URL', async () => {
  const backend = await fakeWebApp();
  const { store, client, listener } = setup(backend);
  const free = http.createServer();
  await new Promise((r) => free.listen(0, '127.0.0.1', r));
  const deadPort = free.address().port;
  await new Promise((r) => free.close(r));
  store.saveProfile('p', { ...store.getProfile('p'), wsUrl: `ws://127.0.0.1:${deadPort}` });
  try {
    const result = await runConnectionTest({ store, client, listener, deps: { openWaitMs: 800 } });
    assert.equal(result.steps[2].status, 'fail');
    assert.match(result.steps[2].detail, /Could not open ws:\/\/127\.0\.0\.1:\d+.*Is the sync server running/);
  } finally { listener.stop(); backend.close(); }
});

test('monitor explains a socket that opens and is dropped at once, and reports a failing retry loop once instead of on every retry', () => {
  const listener = new EventEmitter();
  Object.assign(listener, { state: 'stopped', profileName: 'p', lastDetail: undefined, lastClose: null, lastError: null, connectedAt: null });
  listener.status = () => ({ state: listener.state, connectedAt: listener.connectedAt, lastClose: listener.lastClose, lastError: listener.lastError, settings: {}, received: 0, retry: 0 });
  const set = (state, detail) => { listener.state = state; listener.lastDetail = detail; listener.emit('log', { kind: 'socket', state, detail }); };
  const monitor = new ConnectionMonitor({ store: new Store(tmp()), listener, pollMs: 1e9 });
  monitor.start();
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      set('connecting');
      listener.connectedAt = Date.now();
      set('open');
      listener.connectedAt = null;
      listener.lastClose = { code: 1000, reason: '', opened: true, openMs: 0 };
      set('reconnecting', 'closed (code 1000), retry 1 in 2s');
    }
    const status = monitor.status();
    assert.equal(status.state, 'dropped');
    assert.match(status.message, /probably not the PMS sync server.*8766.*8765 is the browser socket/);
    assert.equal(status.history.filter((h) => h.level === 'bad').length, 1);

    listener.lastClose = { code: 1006, reason: '', opened: false, openMs: 0 };
    listener.lastError = 'connect ECONNREFUSED 127.0.0.1:8766';
    set('reconnecting', 'closed (code 1006), retry 2 in 4s');
    assert.match(monitor.status().message, /Nothing is answering at that address.*pms_sync_ws_server/);
  } finally { monitor.stop(); }
});
