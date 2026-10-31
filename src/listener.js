import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { appointmentSyncBody, ackValues, patientSyncBody, planItem } from './ack.js';
import { renderTemplate } from './template.js';

const MAX_COMMANDS = 200;
// The sync server's websocket library pings every ~20s, so a socket that has been silent this long is dead
// even if the OS never told us (laptop sleep, dropped VPN). Terminating it triggers the normal reconnect.
const IDLE_LIMIT_MS = 70_000;
// A connection that lasted this long counts as healthy, so the next drop starts the retry backoff from the beginning.
const STABLE_MS = 10_000;

function isAppointmentWithoutPatient(schemas, item) {
  if (schemas?.[0]?.operation !== 'insert_appointment') return false;
  const patientId = item.data?.[0]?.patient_id;
  return patientId === null || patientId === undefined || patientId === '';
}

// Plays the PMS sync client's side of the socket: receives writeback commands from the web app and acks them.
// The web app's socket server ignores anything the client sends, so acks go over HTTP (confirm_pms_write).
export class Listener extends EventEmitter {
  constructor({ store, client }) {
    super();
    this.store = store;
    this.client = client;
    this.settings = { ackMode: 'ok', ackDelayMs: 0, echoSync: true, echoDelayMs: 5000 };
    this.commands = [];
    this.state = 'stopped';
    this.socket = null;
    this.retry = 0;
    this.timer = null;
    this.wanted = false;
    this.profileName = null;
    this.connectedAt = null;
    this.lastClose = null;
    this.lastError = null;
    this.lastActivity = 0;
    this.watchdog = null;
    this.draining = false;
  }

  status() {
    return { state: this.state, profile: this.profileName, settings: this.settings, received: this.commands.length, connectedAt: this.connectedAt, lastClose: this.lastClose, lastError: this.lastError, retry: this.retry };
  }

  configure({ ackMode, ackDelayMs, echoSync, echoDelayMs }) {
    if (echoSync !== undefined) this.settings.echoSync = Boolean(echoSync);
    if (echoDelayMs !== undefined) this.settings.echoDelayMs = Math.max(0, Number(echoDelayMs) || 0);
    if (ackMode !== undefined) {
      if (!['ok', 'fail', 'none'].includes(ackMode)) throw new Error('ackMode must be ok, fail or none');
      this.settings.ackMode = ackMode;
    }
    if (ackDelayMs !== undefined) this.settings.ackDelayMs = Math.max(0, Number(ackDelayMs) || 0);
    return this.settings;
  }

  setState(state, detail) {
    this.state = state;
    this.lastDetail = detail;
    this.emit('log', { kind: 'socket', at: new Date().toISOString(), state, detail });
  }

  start(profileName) {
    const profile = this.client.requireProfile(profileName);
    const target = this.client.guard(profile);
    if (!target.ok) throw Object.assign(new Error(target.reason), { needsApproval: target.needsApproval, hosts: target.hosts });
    this.stop();
    this.wanted = true;
    this.profileName = profile.name;
    this.retry = 0;
    this.connect();
  }

  stop() {
    this.wanted = false;
    clearTimeout(this.timer);
    clearInterval(this.watchdog);
    this.connectedAt = null;
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.on('error', () => {});
      this.socket.close();
      this.socket = null;
    }
    if (this.state !== 'stopped') this.setState('stopped');
  }

  connect() {
    const profile = this.client.requireProfile(this.profileName);
    this.setState('connecting', profile.wsUrl);
    // The sync server maps the bare token (no scheme prefix) to the practice's API user.
    const socket = new WebSocket(profile.wsUrl, { headers: { Authorization: profile.token, 'User-Agent': 'pms-simulator' } });
    this.socket = socket;

    const touch = () => { this.lastActivity = Date.now(); };
    socket.on('open', () => {
      this.lastError = null;
      this.connectedAt = Date.now();
      touch();
      clearInterval(this.watchdog);
      this.watchdog = setInterval(() => {
        if (Date.now() - this.lastActivity > IDLE_LIMIT_MS) socket.terminate();
      }, 15_000);
      this.watchdog.unref?.();
      this.setState('open');
    });
    socket.on('ping', touch);
    socket.on('pong', touch);
    socket.on('message', (raw) => { touch(); this.onMessage(raw.toString()).catch((e) => this.emit('log', { kind: 'error', at: new Date().toISOString(), error: e.message })); });
    socket.on('error', (e) => { this.lastError = e.message; this.emit('log', { kind: 'error', at: new Date().toISOString(), error: `socket: ${e.message}` }); });
    socket.on('close', (code, reason) => {
      this.socket = null;
      clearInterval(this.watchdog);
      // `opened` is explicit because a server that drops us in the same millisecond gives openMs 0, which must not read as "never opened".
      const opened = Boolean(this.connectedAt);
      const openMs = opened ? Date.now() - this.connectedAt : 0;
      this.connectedAt = null;
      this.lastClose = { at: new Date().toISOString(), code, reason: reason?.toString() || '', opened, openMs };
      if (!this.wanted) return;
      if (openMs > STABLE_MS) this.retry = 0;
      this.retry += 1;
      const wait = Math.min(30000, 1000 * 2 ** Math.min(this.retry, 5));
      this.setState('reconnecting', `closed (code ${code}${this.lastClose.reason ? `: ${this.lastClose.reason}` : ''}), retry ${this.retry} in ${wait / 1000}s`);
      this.timer = setTimeout(() => this.connect(), wait);
    });
  }

  async onMessage(text) {
    let message;
    try { message = JSON.parse(text); } catch { message = { raw: text }; }
    this.record({ source: 'socket', message });
    if (message.command === 'update_pms' && message.command_data) {
      await this.ack(message.command_data);
    }
  }

  record(entry) {
    const stored = { at: new Date().toISOString(), ...entry };
    this.commands.unshift(stored);
    this.commands.length = Math.min(this.commands.length, MAX_COMMANDS);
    this.emit('log', { kind: 'command', ...stored });
  }

  // Fallback path used when the socket is down: the web app returns the pending commands over HTTP.
  async pull() {
    const result = await this.client.send('get_pms_updates', { profileName: this.profileName ?? undefined });
    const commands = result.response?.body?.update_pms_commands ?? [];
    for (const commandData of commands) {
      this.record({ source: 'pull', message: { command: 'update_pms', command_data: commandData } });
      await this.ack(commandData);
    }
    return { result, count: commands.length };
  }

  // One ack per command item. What each PMS operation needs in its ack is described in ack.js.
  async ack(commandData) {
    const { ackMode, ackDelayMs } = this.settings;
    if (ackMode === 'none') return [];
    if (ackDelayMs) await new Promise((resolve) => setTimeout(resolve, ackDelayMs));

    const profile = this.client.requireProfile(this.profileName ?? undefined);
    const contract = this.store.getContract('confirm_pms_write', profile.pms);
    const results = [];

    for (const item of commandData.data ?? []) {
      // A PMS cannot book an appointment for a patient it does not have. The patient's own write is queued ahead of
      // this one, so work through the queue first; the web app writes the appointment again once the patient is acked.
      const noPatient = isAppointmentWithoutPatient(commandData.schemas, item);
      if (noPatient && !this.draining) await this.drainQueue(item.operation_id);
      const ok = ackMode === 'ok' && !noPatient;
      const plan = planItem(commandData.schemas);
      const rows = item.data ?? [];
      const assigned = [];
      const elements = plan.map((entry) => {
        const ack = ackValues({ entry, ok, store: this.store, profile, operationId: item.operation_id });
        assigned.push(ack.pk);
        return renderTemplate(contract.elementTemplate, this.client.context(profile, {}, { row: rows[entry.index] ?? rows[0], ack }));
      });
      const body = renderTemplate(contract.template, this.client.context(profile, {}, {
        op: { operation_id: item.operation_id, clinic_num: item.clinic_num, elements },
      }));
      const result = await this.client.send('confirm_pms_write', { profileName: profile.name, body });
      results.push(result);
      if (ok && this.settings.echoSync && result.response?.ok) {
        const echo = () => this.echo(plan[0].operation, item, assigned[0]);
        // The web app finishes an ack in a background worker. A sync-back that lands before then inserts the same
        // record the ack is about to insert, and the ack fails on the duplicate key (the booking then shows as deleted).
        // A real PMS syncs back on its own schedule, seconds later, so wait the same way without holding up the next command.
        if (this.settings.echoDelayMs > 0) setTimeout(echo, this.settings.echoDelayMs).unref?.();
        else await echo();
      }
    }
    return results;
  }

  // Processes everything else the web app has queued (the new patient's insert_patient) before the held appointment is answered.
  async drainQueue(heldOperationId) {
    this.draining = true;
    try {
      const result = await this.client.send('get_pms_updates', { profileName: this.profileName ?? undefined });
      for (const commandData of result.response?.body?.update_pms_commands ?? []) {
        const others = (commandData.data ?? []).filter((item) => item.operation_id !== heldOperationId);
        if (!others.length) continue;
        const command = { ...commandData, data: others };
        this.record({ source: 'pull', message: { command: 'update_pms', command_data: command } });
        await this.ack(command);
      }
    } catch (e) {
      this.emit('log', { kind: 'error', at: new Date().toISOString(), error: `queue pull before appointment ${heldOperationId}: ${e.message}` });
    } finally {
      this.draining = false;
    }
  }

  // A real PMS syncs a record it just created back to the web app. Failure here must not undo the ack that already went through.
  async echo(operation, item, id) {
    const row = item.data?.[0];
    if (!row || !id) return;
    let contract;
    let body;
    if (operation === 'insert_patient') {
      contract = 'update_patient';
      body = patientSyncBody(row, id);
    } else if (operation === 'insert_appointment' && row.patient_id) {
      contract = 'update_appointment';
      body = appointmentSyncBody(row, id, { clinicNum: item.clinic_num });
    } else {
      return;
    }
    try {
      await this.client.send(contract, { profileName: this.profileName ?? undefined, body });
    } catch (e) {
      this.emit('log', { kind: 'error', at: new Date().toISOString(), error: `sync back of ${operation} ${id}: ${e.message}` });
    }
  }
}
