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

### One-time schedules

Hold setpoints on whole buildings and/or single thermostats from a start to an end time; afterwards they go back to their
schedule and the one-time schedule is deleted. Upcoming and running ones are in `GET /api/state` as `oneTimeSchedules`.

| Request | Body | Does |
|---|---|---|
| `POST /api/one-time` | `{ "businessId": "...", "name": "Open house", "heat": 68, "cool": 74, "start": 1793850000000, "end": 1793878800000, "buildingIds": ["..."], "thermostatIds": ["..."] }` | Creates one. It starts within a minute of `start` (at once if `start` has passed). Up to 31 days long. |
| `PUT /api/one-time/<id>` | same, without `businessId` | Changes one that hasn't started yet. |
| `DELETE /api/one-time/<id>` | none | Deletes it; if running, its thermostats go back to their schedule. |

## Example

```
curl -H "Authorization: Bearer thk_..." https://thermohub-api.thermohub-api.workers.dev/api/state
curl -X POST -H "Authorization: Bearer thk_..." -H "Content-Type: application/json" \
  -d '{"heat":68,"cool":74}' https://thermohub-api.thermohub-api.workers.dev/api/thermostats/<id>/hold
```
