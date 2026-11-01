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
5. **Receive**: writebacks the web app pushes appear here and are acknowledged (success / error / none, optional delay). Each command shows whether its ack went through (Acked, Acked as error, Ack rejected, Not acked), and can be filtered by that, by source (socket / pull), by operation, or by free-text search. The tab badge counts commands that arrived while you were elsewhere.
6. **Log**: everything the simulator sent, received or noticed, one line per entry with a category (Sent, Received, Acks, Socket, Connection, Tests, System) and a severity colour. Filter by severity (Errors / Warnings / OK / Info), by category (a red dot marks categories with errors), or search the full content; open a row for the request, response and a Copy JSON button. The tab badge counts errors that arrived while you were elsewhere.
7. **First sync**: for a brand-new practice, build and upload the PMS reference data (operatories, providers, appointment types, ...). See below.
8. **Appointments**: list the practice's appointments for a day and move them between states with a dropdown, reviewing and editing the JSON before it is sent. See below.
9. **Advanced**: edit any message format (JSON schema + body template, with history and "Reset to built-in"), run the format self-test after pulling new backend code, edit the scenario, and set the safety settings.

### What "connected" means

The sync server accepts **any** socket and silently ignores a token that is not the practice's API user token, so an open socket alone proves nothing. The simulator only reports **Connected** when the web app itself says the connection exists and belongs to the simulator (`pms-simulator` user agent). Other outcomes it reports: *Taken over* (a different client, such as a real PMS agent, already holds the practice's connection), *Not registered* (socket open but the web app never shows it), *Open, unconfirmed* (the web app could not be asked, e.g. no permission for that login).

### Acks: what the web app expects back

The web app answers every ack and sync with 200 and then processes it in a Celery worker, so a bad one fails silently. The simulator builds each ack the way the web app reads it (`pms_writer/*_acknowledgement_received`, see `src/ack.js`):

- A new patient, appointment, note or document gets **one element with its own new id**, as a **string**. Ids come from the same counters as the sync templates, so they never collide, and a resent writeback gets the id it got the first time. A failure carries no id (the web app treats any id as success).
- EagleSoft appointment confirmation needs **two elements** (the update and the `appt_log` insert); Dentrix and OpenDental need one.
- `clinic_num` is echoed only when the command item itself carries it (clinics mode). A stray `"0"` makes the web app look up a clinic that does not exist and the whole ack is lost.
- After a new patient or appointment is acked, the simulator syncs it back (`update_patient` / `update_appointment`) with the values of that written row, under the id it returned. The checkbox on the Receive tab turns this off.
- PMS patient ids are strings everywhere (`{{str:...}}` in the templates). A JSON number is accepted with 200 and then fails in the worker.

**Local workers.** Acks are consumed from the `pms_confirm_write` queue and syncs from `pms_write_update`. Run both or nothing is ever applied: the web app answers every ack with 200 whether or not a worker is listening, so a missing `pms_confirm_write` worker looks like "the appointment for a new patient never reaches the PMS" (the patient's ack is never processed, so the web app never re-queues the appointment with the patient's id). Both services are in the web app's compose files and are lost whenever the stack is recreated:

```
docker compose --profile workers up -d --no-deps celery_pms_write_update celery_pms_confirm_write
```

To check which queues have a consumer: `docker exec practicenumbers_webapp-django-1 celery -A practicenumbers inspect active_queues`.

Template placeholders: `{{now}}`, `{{now+2h}}`, `{{seq:name}}`, `{{uuid}}`, `{{pick:a|b}}`, `{{rand:1-9}}`, `{{faker:first|last|email|phone|birthdate}}`, `{{var:name}}`, `{{str:var:name}}` (as text), `{{profile.field}}`, and fallbacks `{{var:x || profile.y || 1}}`.

## Safety

- Only talks to profiles whose `env` is allowed and whose hosts do not match a deny pattern (Connection > settings; edit the patterns to match your production host names). First use of a remote host asks for confirmation.
- Generated emails use `@example.test` and phones use the reserved 555-01xx range.
- Never point it at production.

## First sync (new practice)

A new practice has no operatories, providers, appointment types or confirmation statuses until the PMS client uploads its database once. The **First sync** tab does that for Open Dental:

1. Edit the lists (a standard 6-operatory, 3-provider practice is preloaded; saved per profile). Block types, billing types, payment types and fee schedules are under "Other lists".
2. **Send first sync** asks `GET /data_sync/get_schema?pms_version=...&update_type=full&force_update=1` which tables the web app wants, builds a SQLite file with a `PN_Metadata` row and **every** requested table (the loader fails the whole sync on a missing one; unfilled tables are empty), uploads it with one `PUT /data_sync/update_practice`, then polls `get_schema` until the practice's `last_update` appears.
3. The web app then creates its chairs, patient-flow locations and team-messaging users from the operatories. It does **not** create the patient-flow state to PMS status mapping; set that in the web app (the confirmation status ids 2 and 3 match the Setup defaults for check-in and seated).

Things that bite:

- A `micro` upload cannot do this: it only carries patients, appointments, procedures and schedules, and its transform skips the reference data. Only a `full` file populates operatories and providers.
- Every column is sent as text. The loader calls string methods on each value, so a number fails in Celery after the 200.
- The upload is answered before it is processed. "Uploaded, not confirmed" usually means no Celery worker is consuming the default queue (the `workers` profile in the README above only starts the writeback queues).
- On a web app that is not in DEBUG mode, the first sync emails and texts the practice owner and posts to Slack. Use your own test practice and a harmless owner contact.
- Re-sending replaces the practice's PMS data with the file's contents, which is only the lists above.
- Needs Node 22.13 or later (built-in `node:sqlite`). Provider hours (`schedule`, `scheduleop`) are not generated yet.

## Appointments (move a visit along without writing JSON)

The **Appointments** tab lists the connected practice's appointments for a day, from `GET /patient_flow/api/v2/<practice id>/patient_flow_appointments/?query_date=MM/DD/YYYY` (the list the Patient Flow board uses; it falls back to the older `/patient_flow/api/<practice id>/...` path when a branch has no v2 list). This is a user endpoint, so it needs your own user token: sign in on Setup so the profile stores it. The practice's API token is refused.

1. Pick a state in the **Move to** dropdown. It offers each PMS status (from the First sync confirmation statuses; the profile's check-in and seated codes are marked) and **Completed** (`status: "C"`). The **Operatory** dropdown is for seating.
2. **Review & send** opens a modal with the exact JSON built from the `update_appointment_status` message format. Edit it freely, or press "Rebuild from the dropdown" to start over. Nothing is sent until you press Send, and invalid JSON blocks the send. A body that fails the schema is blocked unless you tick "send anyway".
3. The web app answers before it processes, so the list reloads a moment after a successful send; the state it shows is what the worker has applied so far.

The modal sends whatever is in the box, and the body comes from the message format on the Advanced tab, so a changed web app payload needs no code change here. Cancelling, breaking or rescheduling an appointment is not in the dropdown yet: those go through `update_appointment`, which needs the full appointment body.

## Not built yet

Practice Setup beyond the first sync (PMS-status mappings, readiness checklist), first sync for EagleSoft and Dentrix, provider hours, Send+Verify against the database, day simulator, fault injection. See the plan in `~/.claude/plans/20261027_1040--NOJIRA-pms-simulator-desktop-app.md`.

## Running the web app's sync server on Windows

`manage.py pms_sync_ws_server` is written for Linux and dies on Windows (`signal.SIGHUP` and `loop.add_signal_handler` do not exist there). `scripts/start-sync-server.py` supplies both without touching the web app's code. From the web app's root, in its virtualenv:

```
.\pbnenv\Scripts\python.exe C:\Tools\pms-simulator\scripts\start-sync-server.py
```

It listens on port 8766 (`PMS_WEBSOCKET_SERVER_PORT`) and needs Redis on 6379. Stop it with Ctrl-C; killing it any other way can leave a stale `pms_sync:practice:<id>` Redis key if a client was connected.
