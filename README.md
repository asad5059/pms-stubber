# PMS Simulator

Internal developer tool, not part of the PbN product. It plays the PMS sync client's side of the conversation with a PbN **dev** environment:

- **PMS -> web app** (HTTP): patient, appointment, patient-flow status and schedule-block updates.
- **Web app -> PMS** (WebSocket): receives writeback commands and acks them with `confirm_pms_write`; can also pull pending commands over HTTP.

## Run

```
cd C:\Tools\pms-simulator
npm install
npm start          # http://127.0.0.1:4590 (loopback only)
npm test
```

Data (profiles with tokens, contract overrides, flows, id counters) is stored as JSON in `data/` (git-ignored). Override with `PMS_SIM_DATA`, port with `PORT`.

## First use

1. **Setup**: three steps. (1) Web app: environment and the two URLs; a new profile starts with the local defaults (`http://localhost:8000`, and `ws://localhost:8766?pms_version=1.0` for the `pms_sync_websocket_server`; 8765 is the browser socket). (2) Sign in with your own web app email and password. (3) Click **Load practices** and pick your test practice. On save the simulator fetches the practice's API token and your user token; the password is used for those requests only and is never stored. Profile name, PMS, generated-data defaults and "paste a token / practice UID" (for logins that do not work, e.g. 2FA) are under **Advanced**. Use your **own** test practice on a shared environment.
2. **Test**: click **Run test**. It checks, in order: the profile is complete and allowed; the web app accepts the practice token (and that it belongs to the chosen practice); the sync server accepts the socket; and the web app's own Sync Status reports the "2-way connection" (`/api/<practice id>/settings/pms_sync_info/`, the same data as the Settings panel). The optional round trip asks the web app to send "Request Data Update Now" and checks it arrives here; it leaves a queued data request on the practice.
3. **Connect / Disconnect** (top right) opens or closes the socket. The pill beside it always shows the state, and the Test tab mirrors the web app's panel. If the connection drops, a red banner stays up until it is back, the page title gets a warning mark, the Test tab's history records it, and (if ticked) a desktop notification pops up. The socket reconnects on its own.
4. **Send**: run the "Visit" scenario (new patient, appointment, check-in, seated, completed), or send a single message. A body that breaks its schema is blocked unless you tick "send anyway", because the web app answers `OK` before processing and fails silently in Celery.
5. **Receive**: writebacks the web app pushes appear here and are acknowledged (success / error / none, optional delay).
6. **Advanced**: edit any message format (JSON schema + body template, with history and "Reset to built-in"), run the format self-test after pulling new backend code, edit the scenario, and set the safety settings.

### What "connected" means

The sync server accepts **any** socket and silently ignores a token that is not the practice's API user token, so an open socket alone proves nothing. The simulator only reports **Connected** when the web app itself says the connection exists and belongs to the simulator (`pms-simulator` user agent). Other outcomes it reports: *Taken over* (a different client, such as a real PMS agent, already holds the practice's connection), *Not registered* (socket open but the web app never shows it), *Open, unconfirmed* (the web app could not be asked, e.g. no permission for that login).

### Acks: what the web app expects back

The web app answers every ack and sync with 200 and then processes it in a Celery worker, so a bad one fails silently. The simulator builds each ack the way the web app reads it (`pms_writer/*_acknowledgement_received`, see `src/ack.js`):

- A new patient, appointment, note or document gets **one element with its own new id**, as a **string**. Ids come from the same counters as the sync templates, so they never collide, and a resent writeback gets the id it got the first time. A failure carries no id (the web app treats any id as success).
- EagleSoft appointment confirmation needs **two elements** (the update and the `appt_log` insert); Dentrix and OpenDental need one.
- `clinic_num` is echoed only when the command item itself carries it (clinics mode). A stray `"0"` makes the web app look up a clinic that does not exist and the whole ack is lost.
- After a new patient or appointment is acked, the simulator syncs it back (`update_patient` / `update_appointment`) with the values of that written row, under the id it returned. The checkbox on the Receive tab turns this off.
- PMS patient ids are strings everywhere (`{{str:...}}` in the templates). A JSON number is accepted with 200 and then fails in the worker.

**Local workers.** Acks are consumed from the `pms_confirm_write` queue and syncs from `pms_write_update`. `docker-compose.yml` has a service for the second one only, so locally run both or nothing is ever applied:

```
docker compose --profile workers up -d celery_pms_write_update
docker compose --profile workers run -d --no-deps --name pbn_pms_confirm_write_worker celery_main celery -A practicenumbers worker --pool=threads --concurrency=1 --loglevel=info --queues=pms_confirm_write -Ofair
```

Template placeholders: `{{now}}`, `{{now+2h}}`, `{{seq:name}}`, `{{uuid}}`, `{{pick:a|b}}`, `{{rand:1-9}}`, `{{faker:first|last|email|phone|birthdate}}`, `{{var:name}}`, `{{str:var:name}}` (as text), `{{profile.field}}`, and fallbacks `{{var:x || profile.y || 1}}`.

## Safety

- Only talks to profiles whose `env` is allowed and whose hosts do not match a deny pattern (Connection > settings; edit the patterns to match your production host names). First use of a remote host asks for confirmation.
- Generated emails use `@example.test` and phones use the reserved 555-01xx range.
- Never point it at production.

## Not built yet

Practice Setup (operatories/chairs, providers, appointment types, PMS-status mappings, readiness checklist), Send+Verify against the database, day simulator, fault injection. See the plan in `~/.claude/plans/20261027_1040--NOJIRA-pms-simulator-desktop-app.md`.

## Running the web app's sync server on Windows

`manage.py pms_sync_ws_server` is written for Linux and dies on Windows (`signal.SIGHUP` and `loop.add_signal_handler` do not exist there). `scripts/start-sync-server.py` supplies both without touching the web app's code. From the web app's root, in its virtualenv:

```
.\pbnenv\Scripts\python.exe C:\Tools\pms-simulator\scripts\start-sync-server.py
```

It listens on port 8766 (`PMS_WEBSOCKET_SERVER_PORT`) and needs Redis on 6379. Stop it with Ctrl-C; killing it any other way can leave a stale `pms_sync:practice:<id>` Redis key if a client was connected.
