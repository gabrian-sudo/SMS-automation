# Blackbear Creative — API Backend

Vercel serverless API for the home service contractor automation platform. Handles job tracking, Google Calendar sync, and client management backed by Firebase Firestore.

---

## Project structure

```
/api
  /jobs
    completed.js        GET  — query completed jobs (the core polling endpoint)
    [jobId].js          GET  — single job by ID
  /calendar
    sync.js             GET/POST — pull Google Calendar events into Firestore
    webhook.js          POST — Google Calendar push notification receiver
  /clients
    [clientId].js       GET/POST — read or upsert a contractor client record
  /cron
    follow-ups.js        GET — Vercel Cron target; sends due SMS follow-ups
/lib
  firebase.js           Firebase Admin SDK init + CRUD helpers
  googleCalendar.js     Google Calendar API client (service account JWT)
  twilio.js              Twilio REST client (raw fetch, no SDK dependency)
  messaging.js           Message templating + opt-in disclosure footer
  auth.js                x-api-key middleware + security headers + rate limiting
  rateLimit.js            Firestore-backed fixed-window rate limiter
vercel.json              Cron schedule + function config
```

---

## Setup

### 1. Firebase project

1. Go to [console.firebase.google.com](https://console.firebase.google.com) and create a project.
2. Enable **Firestore** in Native mode (not Datastore).
3. Go to **Project Settings → Service Accounts → Generate new private key**. Download the JSON file.
4. Copy these values from the JSON into your env vars:
   - `FIREBASE_PROJECT_ID` — `project_id` field
   - `FIREBASE_CLIENT_EMAIL` — `client_email` field
   - `FIREBASE_PRIVATE_KEY` — `private_key` field (the whole `-----BEGIN…-----END…` block)

### 2. Google Calendar API

1. In [Google Cloud Console](https://console.cloud.google.com), open the same project (or create one).
2. Enable the **Google Calendar API**.
3. Create a **Service Account** (IAM & Admin → Service Accounts → Create).
4. Download a JSON key for that service account.
5. Copy `client_email` → `GOOGLE_SERVICE_ACCOUNT_EMAIL` and `private_key` → `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY`.
6. **Share each contractor's Google Calendar** with the service account email (give it "See all event details" / Reader access at minimum). The service account email looks like `name@project-id.iam.gserviceaccount.com`.

> **Domain-wide delegation** is only needed if you want the service account to impersonate a G Suite user. Sharing the calendar directly is simpler and sufficient here.

### 3. Twilio (per client)

Each contractor client sends from their own Twilio subaccount and number — set this up once per client and store the credentials via `POST /api/clients/{clientId}`:

1. In the [Twilio Console](https://console.twilio.com), go to **Account → Subaccounts → Create subaccount** for the contractor.
2. Switch into that subaccount and buy/configure a phone number capable of SMS.
3. Copy that **subaccount's** Account SID and Auth Token (not your main account's — sending must authenticate as the subaccount).
4. `POST` them to the client record:
   ```bash
   curl -X POST http://localhost:3000/api/clients/client-001 \
     -H "x-api-key: your-key" -H "Content-Type: application/json" \
     -d '{ "twilioSubaccountSid": "ACxxxx", "twilioAuthToken": "xxxx", "twilioFromNumber": "+15555550100" }'
   ```

`twilioAuthToken` is write-only — it's stored in Firestore alongside the rest of the client record but is stripped from every API response (GET and POST) so it never round-trips back to a caller. For production hardening beyond this scaffold, consider moving it to a dedicated secrets manager rather than a Firestore field.

### 4. Vercel project

```bash
npm install -g vercel
vercel login
vercel link         # link to a new or existing Vercel project
```

Add each env var in the Vercel dashboard (Settings → Environment Variables), or via CLI:

```bash
vercel env add FIREBASE_PROJECT_ID
vercel env add FIREBASE_CLIENT_EMAIL
vercel env add FIREBASE_PRIVATE_KEY
vercel env add GOOGLE_SERVICE_ACCOUNT_EMAIL
vercel env add GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY
vercel env add INTERNAL_API_KEY
vercel env add CRON_SECRET
```

For `FIREBASE_PRIVATE_KEY` and `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY`, paste the full key including `-----BEGIN…-----END…` with literal `\n` characters (Vercel stores them escaped; `lib/firebase.js` and `lib/googleCalendar.js` both call `.replace(/\\n/g, '\n')` at init time).

`CRON_SECRET` can be any random string (`openssl rand -hex 32`). Once it's set on the project, Vercel automatically attaches `Authorization: Bearer <CRON_SECRET>` to the requests it makes when triggering `/api/cron/follow-ups` on schedule — that's what the handler checks instead of `x-api-key`.

### Vercel Cron — how it's wired up

The cron job isn't a separate process; it's just the `crons` array in [vercel.json](vercel.json), each entry pointing at a normal API route plus a cron schedule string:

```json
{ "crons": [{ "path": "/api/cron/follow-ups", "schedule": "0 14 * * *" }] }
```

Vercel calls that route via HTTP once a day at 14:00 UTC. Since `sequences.steps[].delayDays` is denominated in whole days, daily granularity is all that's needed — no minute-level cron required, so this stays compatible with the Hobby plan's cron limits. `vercel.json` also sets `maxDuration: 60` for that function since it loops over a batch of jobs each making a Twilio API call; adjust that value (and the `BATCH_SIZE` constant in [api/cron/follow-ups.js](api/cron/follow-ups.js)) to fit your plan's actual function timeout.

---

## Local development

```bash
cp .env.example .env.local
# Fill in .env.local with real values

npm install
vercel dev
```

`vercel dev` runs all `/api` routes on `http://localhost:3000`.

---

## Testing each endpoint

All endpoints require the `x-api-key` header matching `INTERNAL_API_KEY`.

### Create / update a client

```bash
curl -X POST http://localhost:3000/api/clients/client-001 \
  -H "x-api-key: your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "businessName": "Acme HVAC",
    "trade": "hvac",
    "contactEmail": "owner@acmehvac.com",
    "contactPhone": "+15555550100",
    "googleCalendarId": "acmehvac@group.calendar.google.com"
  }'
```

### Fetch a client

```bash
curl http://localhost:3000/api/clients/client-001 \
  -H "x-api-key: your-key"
```

### Sync a client's calendar

```bash
curl -X POST http://localhost:3000/api/calendar/sync \
  -H "x-api-key: your-key" \
  -H "Content-Type: application/json" \
  -d '{ "clientId": "client-001" }'

# Optional date range:
# "since": "2024-06-01T00:00:00Z", "until": "2024-06-15T23:59:59Z"
```

### Query completed jobs

```bash
# All completed jobs
curl "http://localhost:3000/api/jobs/completed" \
  -H "x-api-key: your-key"

# Filter by client, trade, since a date
curl "http://localhost:3000/api/jobs/completed?clientId=client-001&trade=hvac&since=2024-06-01T00:00:00Z" \
  -H "x-api-key: your-key"

# Only jobs that still have pending follow-up steps
curl "http://localhost:3000/api/jobs/completed?followUpActive=true&limit=25" \
  -H "x-api-key: your-key"

# Paginate using the nextCursor from the previous response
curl "http://localhost:3000/api/jobs/completed?startAfter=<lastJobId>" \
  -H "x-api-key: your-key"
```

### Fetch a single job

```bash
curl http://localhost:3000/api/jobs/<jobId> \
  -H "x-api-key: your-key"
```

### Run the follow-up cron manually

`vercel dev` doesn't trigger scheduled crons on its own — simulate Vercel's call with the bearer token instead:

```bash
curl http://localhost:3000/api/cron/follow-ups \
  -H "Authorization: Bearer your-cron-secret"
```

Returns a summary: `{ "processed": 3, "sent": 2, "skipped": 1, "errors": 0 }`.

---

## Firestore data model

### `clients/{clientId}`
| Field | Type | Notes |
|---|---|---|
| businessName | string | |
| trade | string | hvac \| plumbing \| roofing \| landscaping \| treeService \| pressureWashing \| mechanic |
| contactEmail | string | |
| contactPhone | string | E.164 format |
| twilioSubaccountSid | string | This client's Twilio subaccount Account SID |
| twilioAuthToken | string | Write-only — never returned by GET/POST responses |
| twilioFromNumber | string | E.164 number purchased under that subaccount |
| googleCalendarId | string | Calendar ID to sync (shared with service account) |
| createdAt | timestamp | |

### `jobs/{jobId}`
| Field | Type | Notes |
|---|---|---|
| clientId | string | FK → clients |
| customerName | string | |
| customerPhone | string | E.164 — **not yet populated by calendar sync, see note below** |
| customerEmail | string | |
| trade | string | Inherited from client |
| jobType | string | From Calendar event title |
| scheduledAt | timestamp | |
| completedAt | timestamp | Set when event end time passes |
| status | string | scheduled \| in_progress \| completed \| cancelled |
| googleCalendarEventId | string | Unique — used as upsert key |
| followUp.active | bool | True while any sequence step might still be due; cron clears it once nothing remains pending |
| followUp.stepsSent | array | `["<sequenceId>:<stepIndex>", ...]` — which steps have already gone out |
| createdAt | timestamp | |
| updatedAt | timestamp | |

> **Known gap:** `/api/calendar/sync.js` doesn't currently extract `customerPhone`/`customerName` from the Calendar event (Calendar events have no structured "customer phone" field). Until that's populated — e.g. by parsing the event description, mapping attendee emails, or a manual job-edit endpoint — the cron will skip jobs with no `customerPhone` rather than send to nothing.

### `sequences/{sequenceId}`
| Field | Type | Notes |
|---|---|---|
| trade | string | Which trade this sequence targets |
| name | string | |
| steps | array | `[{ delayDays, messageTemplate, type }]` |

### `smsConsent/{clientId}_{phone}`
| Field | Type | Notes |
|---|---|---|
| clientId | string | Scoped per client — opting out of one contractor's texts doesn't silence another's |
| phone | string | E.164 |
| optInDisclosureSentAt | timestamp | Set the first time the opt-in/compliance footer was included in a message to this number |
| optedOut | bool | Defaults false; only flipped by inbound STOP handling (not yet built — see "What's next") |

### `watchChannels/{channelId}`
| Field | Type | Notes |
|---|---|---|
| clientId | string | |
| googleCalendarId | string | |
| expiration | timestamp | Renew before this date |

---

## Registering a Google Calendar watch channel

This is a one-time setup step per client calendar. Run this snippet (e.g. in a setup script or from a temporary admin route):

```js
const { getCalendarClient } = require('./lib/googleCalendar');
const { db } = require('./lib/firebase');
const { v4: uuidv4 } = require('uuid');

const calendar = getCalendarClient();
const channelId = uuidv4();
const clientId = 'client-001';
const googleCalendarId = 'acmehvac@group.calendar.google.com';

const res = await calendar.events.watch({
  calendarId: googleCalendarId,
  requestBody: {
    id: channelId,
    type: 'web_hook',
    address: 'https://your-vercel-domain.vercel.app/api/calendar/webhook',
    token: process.env.INTERNAL_API_KEY,
    expiration: String(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days
  },
});

// Store channel → client mapping so the webhook knows which client to sync
await db.collection('watchChannels').doc(channelId).set({
  clientId,
  googleCalendarId,
  expiration: new Date(Number(res.data.expiration)),
});
```

Channels expire (max ~30 days). Build a Vercel Cron job to renew them before expiry.

---

## Opt-in disclosure & follow-up sending

[lib/messaging.js](lib/messaging.js) defines `OPT_IN_DISCLOSURE`, a default compliance footer:

> Msg & data rates may apply. Reply STOP to unsubscribe, HELP for help.

The cron ([api/cron/follow-ups.js](api/cron/follow-ups.js)) appends this once — to the **first** message ever sent to a given `(clientId, phone)` pair — rather than on every message, to keep most follow-ups within a single SMS segment. Whether that disclosure has gone out is tracked in `smsConsent/{clientId}_{phone}.optInDisclosureSentAt`, checked once per job per cron run. If you'd rather include it on every message instead of just the first, that's a one-line change (drop the `hasDisclosureBeenSent` check in the cron handler).

[lib/twilio.js](lib/twilio.js) sends via a raw `fetch` POST to Twilio's REST API (Basic Auth with the client's subaccount SID + auth token) rather than the `twilio` npm package, keeping the dependency list at just `firebase-admin` and `googleapis`.

---

## What's next

- **Inbound STOP/HELP handling** — the opt-in disclosure above is only half of TCPA compliance. `smsConsent.optedOut` exists in the schema and the cron already checks it, but nothing sets it to `true` yet — that needs a Twilio inbound-message webhook that parses `STOP`/`UNSUBSCRIBE`/`HELP` replies and calls a (yet-to-be-built) `markOptedOut(clientId, phone)` helper.
- **Populate `customerPhone`/`customerName` from the calendar sync** — see the note in the `jobs` schema above; without this the cron has no destination number for newly synced jobs.
- **Watch channel renewal cron** — query `watchChannels` where `expiration < now + 3 days`, re-register.
