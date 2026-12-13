# ThermoHub status

Last updated 2026-10-29. Read this first when picking the project up on another PC.

## Live

| Piece | Where |
|---|---|
| Dashboard | https://thermohub-web.thermohub-api.workers.dev (Cloudflare Worker `thermohub-web`, static files) |
| API | https://thermohub-api.thermohub-api.workers.dev (Worker `thermohub-api`, `backend/`) |
| Database | Cloudflare D1 `thermohub` (`ac11b553-ed30-4db4-b2de-2fe50d270159`) |
| Sign-in | Entra app "ThermoHub", client `c9e15178-c466-40ad-a771-5caf5fbbef74`, tenant `a00aac50-8304-4dfc-af43-11f2b9f679ad` (pipelineequipment.com), multitenant, SPA redirect URIs `http://localhost:8788/` and the dashboard URL |
| Code | https://github.com/justinpipelineequipment/thermohub (private) |

Platform admin: justin@pipelineequipment.com. Signed in successfully 2026-10-29.
Also platform admins: justin@triplehtech.com, justin@squareonecompassion.com (added and deployed 2026-12-11).

## Deploying

- API: `cd backend; npx wrangler deploy` (settings in `backend/wrangler.toml`).
- Hub installer download (public): https://thermohub-web.thermohub-api.workers.dev/downloads/ThermoHubHubSetup.exe
  (also linked from Setup → Download hub installer). It's served by the dashboard Worker, so every dashboard deploy
  must include `downloads/ThermoHubHubSetup.exe` (copy of `hub/Output/ThermoHubHubSetup.exe`) or the link breaks.
  After building a new hub version, redeploy the dashboard to publish it.
- Dashboard: it is **not** linked to GitHub. Copy `index.html`, `assets/`, `js/` and `downloads/` into an empty folder,
  then `npx wrangler deploy --config <toml>` with a toml of:
  ```toml
  name = "thermohub-web"
  compatibility_date = "2025-06-01"
  [assets]
  directory = "<that folder>"
  ```
  Don't run `wrangler pages ...` from `backend/`: it now goes to Workers and uploads the API under another name.
- New PC: install Git and Node LTS (`winget install Git.Git OpenJS.NodeJS.LTS`), `npm install` in `backend/`,
  `npx wrangler login`.

## Hub (`hub/`)

Windows service, no VM. Pairs ecobees over HomeKit, runs schedules/motion/recovery locally, syncs every 15 s.
See `hub/README.md` for install and development steps. Build the installer with `hub/build.ps1` â†’
`hub/Output/ThermoHubHubSetup.exe` (not in git; a built copy is in the OneDrive folder).

Tested: rule unit tests; end-to-end against a local backend with simulated thermostats (discovery report,
schedule, manual hold, resume, mode, cloud outage); packaged exe runs.
**Not yet tested:** real ecobee pairing/control and the service install. Do those first, onsite, with one thermostat.

## Next steps

Progress 2026-10-29: hub installed on JUSTIN-PC (10.5.4.153), connected. First ecobee paired as `climate.pod1`
(10.5.4.150; it only appeared after **Set up HomeKit** on the thermostat). Hub is controlling it on a schedule.
Deployed: changes at the thermostat screen become a temporary hold (per profile, default 60 min, Â±3Â° of
schedule; mode changes always put back), and thermostats can be renamed/moved on their page.
Still to confirm on pod1: a change at its screen shows "Changed at thermostat" and reverts after 60 min;
Hold Action set to "Until I change it". Idea not built yet: pair thermostats from the dashboard.
2026-10-30: hub reads ecobee's own alert text (HomeKit vendor field) every 30 min and at startup; shown on the dashboard.
A thermostat that misses 2 polls in a row (~30 s) shows "Not responding" (logged, and logged again when it recovers).
Overview "Alerts" tile counts both. build.ps1 now builds outside OneDrive (it was silently packaging an old exe).
Hub, API and dashboard all deployed.
pod1 has a live alert: "There may be a problem with the Cooling systemâ€¦" (cooling running, room ~81Â°F).
Overview tiles are clickable (`#/list/<filter>` shows the matching thermostats).
Motion history: `motion` table (periods, kept 1 year), 24-h timeline on hover and on the thermostat page.
Sign-in: users from other M365 orgs allowed when their org owns their email domain; justin@triplehtech.com is a
platform admin. Matt@squareonecompassion.com added; admin consent for squareonecompassion.com being checked.
2026-11-04: API keys for outside systems (Users page â†’ API keys; a key acts as a user with a role and buildings, can't
manage users/keys/hubs). Integrator guide: `docs/API.md`. Deployed; SquareOne's integrator is the first to need one.
One-time schedules (Schedules page): setpoints on buildings/thermostats from start to end. The API's every-minute cron
(`backend/src/one-time.js`) puts a manual hold (until the end) on each target at the start and deletes the schedule
after it ends. Local test: `npx wrangler dev --test-scheduled`, then GET `/cdn-cgi/handler/scheduled`.
For an integrator (Interactive, booking sync): externalRef (upsert/delete by ref), `recover` early start, ISO times,
`GET /api/one-time`; notes in `docs/API.md`. Hub 0.2.0 gets upcoming one-offs in its config and starts them itself when
it can't reach the cloud (`engine.py _one_times`). Installed 2026-11-04 at both sites; SquareOne's hub is paired
(no thermostats yet).
Hub 0.2.1 (built 2026-11-04): reports the real model; pod1 is an ecobee Smart Thermostat Premium, ECB501, firmware
4.10.330052. Installed on JUSTIN-PC 2026-11-05; SquareOne still on 0.2.0 â€” install it there before pairing their
thermostats.
Hub 0.2.2 (built 2026-12-11 on JUSTINROCKS11, venv in %LOCALAPPDATA%\ThermoHubBuildVenv): the local page and hub
events use the dashboard's thermostat names. Installed on one hub 2026-12-11.
Hub 0.2.3 (built 2026-12-11): Find thermostats re-queries the network (mDNS PTR + TXT, 3x over ~5 s), so a thermostat
put into pairing mode shows on the first try even if its announcement was missed. Built with --distpath
%LOCALAPPDATA%\ThermoHubDist (OneDrive locks hub\dist). Installed 2026-12-11 at SquareOne (9 thermostats paired there 2026-12-11, no schedule profiles yet).
Pipeline Equipment's hub upgraded to 0.2.3 2026-12-11; both hubs now on 0.2.3.
Hub 0.2.4 (built 2026-12-11): reminder to set Hold Action to "Until I change it" after pairing. Installed at SquareOne 2026-12-11; Pipeline Equipment still 0.2.3 (optional).
Hub 0.2.5 (built 2026-12-12; published at the download link): pairing still took 2-10 HomeKit tries. Find thermostats
now reads the paired/unpaired flag straight from the zeroconf cache, lists every thermostat this hub hasn't paired
(ones still saying "paired" can be tried anyway; the thermostat refuses if really paired), refreshes itself every 4 s
(`/discover.json`), and a failed pair returns to the search page with a plain error. Wording everywhere is now:
After pairing, Main Menu → Preferences → Hold Action → "Until You change it". Installed at SquareOne 2026-12-12; Pipeline Equipment still 0.2.3.
Hub 0.2.6 (built 2026-12-12): reports what each thermostat is set to (`state.setting` = {mode, heat, cool}; API keeps
it, `thermostatOut.setting`). Dashboard shows it as "Set to" (Overview tiles/lists, building table, thermostat page);
"Hub target" is the schedule/hold target. Before this, `mode` was only the dashboard's own mode (default auto).
Buildings/thermostats without a schedule profile show "No schedule" (not "After hours"). Not yet installed at either site.
Next (later): Rovsun 3-zone mini split (Tuya-based). Plan: re-pair the 3 heads into Smart Life, get local keys via a
Tuya IoT developer account, then add a Tuya local driver to the hub (each head = one thermostat, no motion).
Ideas: email on new alert (paused; sender will be Microsoft 365 via Graph, recipients/triggers not decided); hub-side detection (running a long time without the temperature moving).

1. Dashboard: add the business, its Business Admin, the 10 buildings; **Setup â†’ Pair a hub** and save the token.
2. On the site's admin PC (same VLAN as the thermostats): run the installer, paste the token, pair **one** ecobee
   (HomeKit code: Main Menu â†’ Settings â†’ HomeKit; remove it from Apple Home first). Set its Hold Action to
   "Until I change it".
3. Assign it a building and schedule in the dashboard, then confirm readings, setpoint changes, holds and motion.
   Send `C:\ProgramData\ThermoHub\hub.log` if anything misbehaves.
4. Then pair the rest.

Later: code-sign the installer (removes the SmartScreen warning); ecobee cloud API if ecobee grants access.
Hub 0.2.7 (built 2026-12-12): Setup → Disable thermostats. Disabled (`thermostats.disabled`, migration
2026-12-12-thermostat-disabled.sql applied): hub keeps it Off, ignores schedule/holds/motion/one-time; disabling removes
its profile and hold; API refuses mode/hold/assign on it. Enable leaves it Off. Not yet installed at either site.
Decision 2026-12-12: keep all thermostats in Auto (profiles have heat and cool setpoints). PartyZoneEast/West are broken.
