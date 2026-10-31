import { EventEmitter } from 'node:events';
import { fetchSyncInfo, OUR_USER_AGENT, webappAuthorization } from './webapp.js';

const POLL_MS = 15_000;
const VERIFYING_POLL_MS = 2_000;
// After the socket opens the sync server needs a moment to authenticate and write its Redis key.
const REGISTER_GRACE_MS = 12_000;
const HISTORY_LIMIT = 30;

// Why a socket that never became healthy keeps failing, in terms of what to fix.
function connectHint({ lastClose, lastError }) {
  if (!lastClose || lastClose.openMs >= 5000) return '';
  if (lastError && /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT/.test(lastError)) {
    return 'Nothing is answering at that address: is the sync server running (python manage.py pms_sync_ws_server, port 8766 locally) and is the URL right? ';
  }
  if (lastClose.opened) {
    return 'The server closed the socket right after opening, so it is probably not the PMS sync server. Locally that is port 8766; 8765 is the browser socket. ';
  }
  return '';
}

// The one place that decides what the connection means. `socket` is the listener's view, `webapp` is what the
// web app's own Sync Status says (null = not asked yet). Contract: only a web app that reports OUR socket counts
// as connected; an open socket the web app does not know about is a failure, not a success.
export function judge({ socket, webapp, now = Date.now() }) {
  if (socket.state === 'stopped') return { state: 'stopped', level: 'idle', message: 'Not connected. Use Connect to open the 2-way connection.' };
  if (socket.state === 'connecting') return { state: 'connecting', level: 'wait', message: 'Connecting to the sync server...' };
  if (socket.state !== 'open') {
    return { state: 'dropped', level: 'bad', message: `${socket.lastDetail ?? 'socket closed'}. ${connectHint(socket)}Reconnecting automatically.` };
  }

  if (webapp?.unavailable) {
    return { state: 'unverified', level: 'warn', message: `The socket is open, but the web app could not confirm it: ${webapp.error}.` };
  }
  if (!webapp) return { state: 'verifying', level: 'wait', message: 'Socket open. Asking the web app whether it sees the connection...' };

  if (webapp.info) {
    const ours = String(webapp.info.user_agent ?? '').includes(OUR_USER_AGENT);
    if (ours) return { state: 'connected', level: 'good', message: `2-way connection since ${webapp.info.joined_at} from ${webapp.info.ip}` };
    return {
      state: 'taken-over', level: 'bad',
      message: `The web app shows a different client holding this practice's connection (${webapp.info.user_agent || 'unknown client'} from ${webapp.info.ip}). The simulator's socket is open but will receive nothing.`,
    };
  }

  const openFor = now - (socket.connectedAt ?? now);
  if (openFor < REGISTER_GRACE_MS) return { state: 'verifying', level: 'wait', message: 'Socket open. Waiting for the web app to register the connection...' };
  return {
    state: 'not-registered', level: 'bad',
    message: 'The socket is open but the web app does not show a 2-way connection. The sync server accepts any socket and silently ignores a token that is not this practice\'s API user token. Check the token, or whether the sync server is running against this web app.',
  };
}

// Watches the 2-way connection and reports every change: the listener's socket state is instant, and a poll of
// the web app's Sync Status confirms the web app really sees us (and notices when it stops seeing us).
export class ConnectionMonitor extends EventEmitter {
  constructor({ store, listener, fetchInfo = fetchSyncInfo, pollMs = POLL_MS, verifyingPollMs = VERIFYING_POLL_MS }) {
    super();
    this.store = store;
    this.listener = listener;
    this.fetchInfo = fetchInfo;
    this.pollMs = pollMs;
    this.verifyingPollMs = verifyingPollMs;
    this.webapp = null;
    this.verdict = judge({ socket: this.socketView(), webapp: null });
    this.since = Date.now();
    this.history = [];
    this.drops = 0;
    this.lastDrop = null;
    this.timer = null;
    this.polling = false;
    this.started = false;
    this.failing = false;
  }

  socketView() {
    const s = this.listener.status();
    return { state: s.state, connectedAt: s.connectedAt, lastClose: s.lastClose, lastError: s.lastError, lastDetail: this.listener.lastDetail };
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.listener.on('log', (entry) => {
      if (entry.kind !== 'socket') return;
      // A new socket has not been confirmed yet, and a closed one invalidates the last answer.
      if (entry.state === 'open' || entry.state === 'connecting' || entry.state === 'stopped') this.webapp = null;
      this.evaluate();
      this.schedule(0);
    });
    this.schedule(this.pollMs);
  }

  stop() {
    this.started = false;
    clearTimeout(this.timer);
  }

  schedule(delay) {
    clearTimeout(this.timer);
    if (!this.started) return;
    this.timer = setTimeout(() => this.poll().finally(() => this.schedule(this.nextDelay())), delay);
    this.timer.unref?.();
  }

  nextDelay() {
    return ['verifying', 'connecting'].includes(this.verdict.state) ? this.verifyingPollMs : this.pollMs;
  }

  // Only asks the web app while a socket is wanted; an idle tool sends nothing to the environment.
  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      if (this.listener.state === 'open') {
        const profile = this.store.getProfile(this.listener.profileName ?? undefined);
        const authorization = profile && webappAuthorization(profile);
        this.webapp = authorization
          ? { ...(await this.fetchInfo({ baseUrl: profile.baseUrl, practiceId: profile.practiceId, authorization })), checkedAt: new Date().toISOString() }
          : { unavailable: true, error: 'no token is stored for this profile' };
      }
      this.evaluate();
    } finally {
      this.polling = false;
    }
  }

  evaluate() {
    const next = judge({ socket: this.socketView(), webapp: this.webapp });
    const previous = this.verdict;
    this.verdict = next;
    if (next.state !== previous.state) {
      this.since = Date.now();
      this.record(previous, next);
    }
    this.emit('status', this.status());
  }

  record(previous, next) {
    // While a connection keeps failing, the states cycle connecting / verifying / dropped on every retry.
    // The first failure is reported; the repeats are not new news until it connects or is stopped.
    const attempting = (s) => ['connecting', 'verifying', 'dropped'].includes(s);
    if (attempting(previous.state) && attempting(next.state)) {
      if (this.failing) return;
      if (next.state === 'dropped') this.failing = true;
    }
    if (next.state === 'dropped') this.failing = true;
    if (next.state === 'connected' || next.state === 'stopped') this.failing = false;
    const at = new Date().toISOString();
    const dropped = previous.state === 'connected' && next.state !== 'stopped';
    if (dropped) {
      this.drops += 1;
      this.lastDrop = { at, reason: next.message };
    }
    const recovered = next.state === 'connected' && this.lastDrop && !this.lastDrop.recoveredAt;
    if (recovered) this.lastDrop.recoveredAt = at;

    const entry = { at, state: next.state, level: next.level, message: dropped ? `Connection dropped: ${next.message}` : recovered ? `Reconnected. ${next.message}` : next.message };
    this.history.unshift(entry);
    this.history.length = Math.min(this.history.length, HISTORY_LIMIT);
    this.emit('log', { kind: 'connection', ...entry });
  }

  status() {
    return {
      ...this.verdict,
      since: new Date(this.since).toISOString(),
      drops: this.drops,
      lastDrop: this.lastDrop,
      webapp: this.webapp ? { checkedAt: this.webapp.checkedAt, info: this.webapp.info ?? null, error: this.webapp.error ?? null } : null,
      history: this.history,
    };
  }
}
