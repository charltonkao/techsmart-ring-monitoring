# Techsmart Ring Cameras — Fleet Dashboard

A self-hosted dashboard for monitoring the **battery level**, **signal strength**, and **connectivity** of a fleet of Ring cameras across many locations — with historical time-series charts.

Built for ~60 cameras across ~12 locations. Runs in Docker on a Mac mini, Raspberry Pi 4, Synology NAS, or any Linux box.

---

## How it works

```
 ┌────────────────────┐   on schedule    ┌─────────────────┐
 │ ring-client-api    │ ───────────────► │ SQLite database │
 │ (your Ring account)│                  │  ./data/*.db    │
 └────────────────────┘                  └────────┬────────┘
                                                  │  JSON
                                                  ▼
                                          ┌─────────────────┐
                                          │ Express + HTML  │
                                          │ http://:3030    │
                                          └─────────────────┘
```

1. A one-time `npm run auth` step exchanges your Ring email/password/2FA for a **refresh token** stored in `.env`. Your password is never written to disk.
2. The Node process polls Ring on a schedule (default every 15 minutes, configurable in-app). Each poll captures battery, signal strength, Wi-Fi network, and firmware for every camera, then writes a snapshot row to SQLite.
3. The Express server serves the dashboard and a small JSON API.
4. The dashboard re-reads from SQLite every minute; the **⚙ Settings** button lets you change the poll interval live without restarting.

> ⚠️ **Important caveat about Ring.** Ring shut down their public developer API. This project uses [`ring-client-api`](https://github.com/dgreif/ring), the same unofficial library that powers Home Assistant's Ring integration. It's well-maintained but uses Ring's private endpoints, which Ring could change.
>
> **Historical data starts the moment you turn this on.** Ring does not expose historical data. The charts are built from snapshots this poller records over time.

---

## Quickstart — Docker (recommended)

Works identically on Mac mini, Raspberry Pi 4 (64-bit), and Synology DSM. Requires Docker + the Docker Compose plugin.

```bash
cd "Techsmart Ring Cameras"
cp .env.example .env

# One-time Ring login (interactive: email, password, 2FA code).
# This writes RING_REFRESH_TOKEN to the .env file on your host.
docker compose run --rm ring-dashboard npm run auth

# Start the dashboard
docker compose up -d

# Open http://<host-ip>:3030
```

Useful commands:

```bash
docker compose logs -f ring-dashboard      # tail logs
docker compose restart ring-dashboard      # restart
docker compose down                        # stop
docker compose up -d --build               # rebuild after pulling new code
```

Data lives in `./data` on the host; the Ring token lives in `./.env`. Back those up and you can move the whole thing to a new machine.

### Platform-specific notes

**Mac mini.** Install Docker Desktop. Run the commands above from the project folder in Terminal. The container will auto-start at every boot (`restart: unless-stopped`).

**Raspberry Pi 4 (64-bit Pi OS).** Make sure you're on 64-bit Pi OS (`uname -m` reports `aarch64`). On a fresh image:

```bash
sudo apt update && sudo apt install -y docker.io docker-compose-plugin
sudo usermod -aG docker $USER   # log out + back in after this
```

Then `cd` into the project and follow the quickstart. The first `docker compose up --build` takes 5-10 minutes on a Pi because `better-sqlite3` may compile from source.

**Synology DSM 7+.** Install the **Container Manager** package from Package Center. Copy the project folder to a shared folder (e.g. `/volume1/docker/ring-cameras/`). Two paths:

- *GUI:* In Container Manager → Project → Create. Point it at the folder; it will pick up `docker-compose.yml`. Before pressing Build, set the bind-mount path for `.env` and `./data` to the folder above.
- *SSH:* Enable SSH in DSM, then run the quickstart commands above. You'll likely need `sudo docker compose …`.

The Synology firewall blocks port 3030 by default — open it in **Control Panel → Security → Firewall**, or change the host-side port in `docker-compose.yml` to `"80:3030"` and reach it via the NAS hostname.

---

## Quickstart — without Docker

If you'd rather run Node directly:

### Prerequisites
- Node.js 18 or newer (`node --version`)
- Build tools for `better-sqlite3`: Xcode CLT on macOS (`xcode-select --install`), or `build-essential python3` on Debian/Ubuntu

### Steps
```bash
cd "Techsmart Ring Cameras"
npm install
npm run auth         # one-time email + password + 2FA
npm start            # http://localhost:3030
```

You can also fire a single poll without starting the server: `npm run poll-once`.

---

## Dashboard features

- **Top-line summary**: total cameras, locations, count of low-battery / weak-signal / offline devices, time of most recent successful snapshot.
- **Filter + search** by location, status, or free-text camera name.
- **Sort** by battery (lowest first), signal (weakest first), or alphabetical.
- **Click any camera card** to open a modal with:
  - Battery level over time (24h / 7d / 30d / 90d / 1y)
  - Signal strength (dBm) over time
  - Wi-Fi network, firmware version, camera ID
- **⚙ Settings** button (top-right) lets you change the poll interval live:
  every 15 min, 30 min, 1 hour, 4 hours, 8 hours, or once a day. Changes
  reschedule the poller immediately — no restart.
- Cards are color-coded:
  - Green = healthy
  - Amber = stale / mid-battery / mid-signal
  - Red = offline / low battery (<25%) / weak signal (≤ −75 dBm)
- Auto-refreshes from local DB every minute. **Poll now** button forces an immediate fresh hit to Ring.

---

## Configuration

A few things still live in `.env` (set them once and forget):

| Variable | Default | Meaning |
| --- | --- | --- |
| `RING_REFRESH_TOKEN` | _(set by `npm run auth`)_ | Long-lived auth token. Rotated automatically; the server writes the new one back here. |
| `PORT` | `3030` | Port the dashboard listens on. |
| `HISTORY_RETENTION_DAYS` | `365` | Older snapshots are pruned nightly at 03:17. Set to `0` to keep forever. |

Everything else — including **poll interval** — is configured from the **⚙ Settings** button in the dashboard and stored in SQLite.

---

## File tree

```
Techsmart Ring Cameras/
├── README.md
├── Dockerfile
├── docker-compose.yml
├── .dockerignore
├── package.json
├── .env.example
├── .gitignore
├── data/                       # SQLite DB lives here (gitignored)
├── public/                     # Dashboard frontend (no build step)
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── scripts/
│   └── auth.js                 # One-time Ring 2FA flow → writes refresh token
└── server/
    ├── index.js                # Express app + cron scheduler + settings API
    ├── ring.js                 # ring-client-api wrapper
    ├── poller.js               # Fetch + insert snapshots
    └── db.js                   # SQLite schema + queries + settings helpers
```

---

## API

The dashboard frontend talks to these endpoints; you can also hit them directly (curl, Home Assistant, automations, etc.):

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/api/health` | Server status, DB row counts, whether `RING_REFRESH_TOKEN` is set, current poll interval |
| GET | `/api/cameras` | All cameras grouped by location, with the most recent snapshot for each |
| GET | `/api/cameras/:id/history?days=7` | Time-series snapshots for a single camera over N days (max 365) |
| POST | `/api/poll` | Trigger an immediate poll and wait for it to complete |
| GET | `/api/settings` | Current settings + list of allowed poll-interval choices |
| PUT | `/api/settings` | Update settings (`{ "poll_interval": "1h" }`); the cron job re-schedules immediately |

Snapshot fields: `ts`, `battery_level`, `battery_level_2`, `battery_status`, `signal_strength_dbm`, `signal_category`, `wifi_network`, `firmware`, `is_offline`.

Poll-interval choices: `15m`, `30m`, `1h`, `4h`, `8h`, `1d`.

---

## Troubleshooting

**"RING_REFRESH_TOKEN is not set"**
You haven't run `npm run auth` yet, or `.env` got deleted. In Docker: `docker compose run --rm ring-dashboard npm run auth`.

**Auth fails / hangs**
Try the fallback CLI: `npx -p ring-client-api ring-auth-cli`, then paste the token into `.env` as `RING_REFRESH_TOKEN=…`.

**Some cameras show "—" for battery**
That camera is hard-wired and reports no battery — expected. The card will say "Wired".

**Camera shows "Offline"**
The Ring health endpoint returned an error or the device is genuinely offline. The poller still writes a snapshot row with `is_offline = 1` so you can see *when* it went offline in the history view.

**Docker build is very slow on Pi**
`better-sqlite3` is compiling from source. Expect 5–10 minutes on a Pi 4. It only happens on the initial `docker compose build`.

**Synology can't reach port 3030**
Synology's built-in firewall blocks new ports by default. Open it in Control Panel → Security → Firewall, or remap the host port in `docker-compose.yml`.

**`docker compose run` says "the input device is not a TTY"**
You're running through a non-interactive shell (e.g. a Synology cron job, or `ssh -t` missing). Run from a real terminal, or use the fallback CLI on a machine that has one and paste the token into `.env`.

**Poll takes a long time**
For 60 cameras across 12 locations, expect 20–60 seconds per poll. Ring throttles health-endpoint requests; the poller fetches sequentially per location to stay polite.

---

## Privacy notes

- Your Ring email + password are only used during `npm run auth` and are not persisted anywhere on disk.
- Only the refresh token is saved, in `.env`, with mode `600`.
- The SQLite database stays on the machine you're running this on. No telemetry, no cloud calls except to Ring.
- The dashboard has **no built-in authentication**. If you expose it to the internet, put it behind Tailscale, Cloudflare Access, or a reverse proxy with basic auth.
