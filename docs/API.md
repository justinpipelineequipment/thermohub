# ThermoHub API for integrators

Base URL: `https://thermohub-api.thermohub-api.workers.dev`

## Authentication

A Business Admin creates a key on the dashboard (**Users → API keys**) and sends it to you. Send it on every request:

```
Authorization: Bearer thk_...
```

The key acts as a user of one business with a role:

- **Viewer**: read only.
- **Building Manager**: read, and control thermostats in its buildings.
- **Business Admin**: all buildings; can also edit schedules and buildings.

Keys can't manage users, keys or hubs. Every change made with a key appears in the business's activity log under the
key's name. A revoked key gets `401` at once. Keep the key on your server; don't put it in a web page or app.

Responses are JSON. Errors are `{"error": "message"}` with status 400 (bad input), 401 (bad key), 403 (not allowed),
404 or 409.

## Reading

`GET /api/me`: the key's business, role and buildings. Use it to check a key works.

`GET /api/state`: everything the key can see:

```
{ businesses: [...], buildings: [{ id, name }], schedules: [{ id, name, occupied, unoccupied, days, ... }],
  thermostats: [{ id, buildingId, scheduleId, name, mode, temp, humidity, occupied, lastMotion, equipment,
                  hold, alert, alertSince, offlineSince, reportedAt }],
  audit: [{ ts, userName, text, thermostatId }], serverTime }
```

Temperatures are °F. Times are milliseconds since 1970 (UTC). `equipment` is `heating`, `cooling` or `idle`.
`hold` is null when the thermostat is on schedule. `offlineSince` is set when it stops responding. Readings update about
every 15 seconds, so polling more often than that gains nothing.

`GET /api/motion?hours=24&thermostat=<id>`: motion periods, `{ since, until, periods: { thermostatId: [[start, end], ...] } }`.
`hours` up to 8784 (one year); `thermostat` is optional.

## Control (Building Manager or Business Admin)

| Request | Body | Does |
|---|---|---|
| `POST /api/thermostats/<id>/hold` | `{ "heat": 68, "cool": 74, "until": 1793850000000 }` | Holds these setpoints. Omit `until` to hold until resumed. Heat 45–90, cool 50–95, cool ≥ heat + 2. |
| `POST /api/thermostats/<id>/resume` | none | Ends the hold, back to schedule. |
| `POST /api/thermostats/<id>/mode` | `{ "mode": "auto" }` | `heat`, `cool`, `auto` or `off`. |
| `POST /api/buildings/<id>/resume` | none | Resumes the schedule on every thermostat in the building. |
| `POST /api/schedules/assign` | `{ "scheduleId": "...", "thermostatIds": ["..."] }` | Puts thermostats on a schedule. |

Changes reach the thermostat within about 15 seconds.

## One-time schedules (one-offs)

Hold setpoints on single thermostats and/or whole buildings from a start to an end time. Afterwards the thermostats go
back to their weekly schedule and the one-off is deleted. Needs a Building Manager or Business Admin key for the
thermostats involved.

### Fields

| Field | |
|---|---|
| `externalRef` | Your own id, e.g. the booking id. Unique within the business. Use it to find, update and delete your entries. Up to 200 characters. |
| `name` | Label shown on the dashboard and in the activity log, e.g. `"Room 2 – Yoga"`. Up to 120 characters. |
| `thermostatIds` | Thermostats to hold (ids from `GET /api/state`). |
| `buildingIds` | Optional: every thermostat in these buildings. At least one thermostat or building is required. |
| `start`, `end` | Epoch milliseconds, or ISO 8601 **with** a time zone: `"2026-11-08T08:00:00-06:00"` or `...Z`. Times without a zone are rejected. Responses use epoch milliseconds. Up to 31 days long. |
| `heat`, `cool` | °F. Heat 45–90, cool 50–95, cool at least 2° above heat. |
| `recover` | Optional, default `false`. `true` = be at temperature by `start`: it starts early, up to 2 hours, using each thermostat's learned heating/cooling rate and its latest temperature (for several thermostats, as early as the slowest needs). |

### Requests

| Request | Does |
|---|---|
| `PUT /api/one-time/ref/<externalRef>` | **Create or update** by your reference, never a duplicate. Body: the fields above (`externalRef` comes from the URL; URL-encode it). Returns `{ "id": "...", "created": true/false }`. Use this for every booking change. |
| `DELETE /api/one-time/ref/<externalRef>` | Delete by your reference (booking cancelled). If it's running, its thermostats go back to their schedule at once. `404` = no such entry (or it already ended): treat as done. |
| `GET /api/one-time` | Upcoming and running one-offs (ended ones are gone). Filters: `?thermostat=<id>` (ones covering it, including through a building), `?externalRef=<ref>`. |
| `POST /api/one-time` | Create (`409` if the `externalRef` is already used). |
| `PUT /api/one-time/<id>` / `DELETE /api/one-time/<id>` | Update / delete by ThermoHub's id. |

Each entry returned: `{ id, externalRef, name, heat, cool, start, end, thermostatIds, buildingIds, recover, started }`.
`started` is true once its holds are on.

Updating works at any time, including while it's running (a booking that moves or runs over): the hold comes off and the
entry starts again when due under the new times.

### Timing

It starts within about a minute of its start time (or of its early start with `recover`), and the setting reaches the
thermostat within about 15 seconds after that. If `start` has already passed when you send it, it starts at once.
It ends at `end`, and is deleted within a minute or so.

### Precedence

A running one-off sets the thermostat's heat/cool setpoints as a hold until its end time:

- It **overrides** the weekly schedule, the motion override and smart recovery.
- Changes made at the thermostat's own screen are undone while it runs.
- **Manual hold vs one-off: the most recent wins.** When a one-off starts, it replaces any hold already on the thermostat.
  A manual hold or **Resume** set during a running one-off replaces it on that thermostat for the rest of the one-off;
  it isn't put back.
- It doesn't change the thermostat's **mode**. In `heat` mode only `heat` matters, in `cool` only `cool`, and a
  thermostat that is `off` stays off.

### Overlaps

Overlapping one-offs on the same thermostat are allowed. The one that started most recently wins. When it ends, any other
still running on that thermostat is put back within a minute.
A `recover` early start never cuts into another one-off still running on the same thermostat; it waits for that one to
end, so back-to-back bookings each get their own settings for their whole slot.
Merging overlapping bookings on your side is still simplest and recommended.

### If the hub is offline at the start time

The site's hub receives each one-off as soon as it's created or changed, and keeps upcoming ones (it also keeps them
through a restart). Normally the cloud starts a one-off. If the hub can't reach the cloud at the start time, the hub
starts it itself, on time and with the same settings, including a `recover` early start based on its own readings. It
then ends it on time.
Changes or cancellations made while the hub is offline reach it when it reconnects. A one-off cancelled during the outage
is then taken off.
(This needs hub software 0.2.0 or later, shown on the dashboard's Setup page.)

### Example

```
curl -X PUT -H "Authorization: Bearer thk_..." -H "Content-Type: application/json" \
  https://thermohub-api.thermohub-api.workers.dev/api/one-time/ref/booking-48213 \
  -d '{"name":"Room 2 – Yoga","thermostatIds":["t-..."],"start":"2026-11-08T08:00:00-06:00",
       "end":"2026-11-08T10:00:00-06:00","heat":70,"cool":74,"recover":true}'

curl -X DELETE -H "Authorization: Bearer thk_..." \
  https://thermohub-api.thermohub-api.workers.dev/api/one-time/ref/booking-48213
```

## Example

```
curl -H "Authorization: Bearer thk_..." https://thermohub-api.thermohub-api.workers.dev/api/state
curl -X POST -H "Authorization: Bearer thk_..." -H "Content-Type: application/json" \
  -d '{"heat":68,"cool":74}' https://thermohub-api.thermohub-api.workers.dev/api/thermostats/<id>/hold
```
