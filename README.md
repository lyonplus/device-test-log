# Device Test Log

A single-page app for logging tested devices, their grades and issues. After it has been opened once online, it launches offline, including from an iPhone Home Screen icon.

Open it at https://lyonplus.github.io/device-test-log/

Entries are stored in this browser (IndexedDB) and the app works with no server. Export and Import still copy a backup file by hand. Optionally, Sync settings can point at the in-house server in this repository so a few devices share one log. There is no user account. If you set `API_TOKEN`, every client sends that same bearer token.

`index.html` and `device-test-log.html` are the same app. GitHub Pages serves `index.html`. The named file is kept as an identical copy so an older direct link still opens the full app, including from a `file://` URL. Edit `index.html`, then run `npm run sync-html`. Tests fail if the two files differ.

The page does not load scripts, styles, or fonts from a CDN. Type uses the system font stack, so an offline launch does not wait on a network.

## Install on iPhone

1. Open the site in **Safari**. Add to Home Screen is not available from Chrome on iOS.
2. Tap the Share button, then **Add to Home Screen**.
3. Leave the name as **Test Log** (or edit it) and tap **Add**.
4. Open **Test Log** from the Home Screen. It launches full screen, without Safari's toolbar.

The first open needs a network so the phone can save the app shell. After that, turn on Airplane Mode and open the icon again. Saved entries are still there, and new entries save on the device. Export and Import still move a backup file by hand.

A small **Online** / **Offline** pill sits next to the title, next to a sync pill (**Local only**, **Synced**, a pending count, **Syncing…**, **Offline**, or **Sync error**). When a newer copy of the app has been downloaded, an **Update available** bar offers **Reload**.

## Try offline on a computer

Service workers do not run from a `file://` URL. From this folder:

```bash
python3 -m http.server 8080
```

Open http://127.0.0.1:8080/ once (so the service worker can install), then in DevTools set the network to **Offline** and reload. The app should open, and the pill should say **Offline**. Entries you add stay in IndexedDB. Sync stays **Local only**, because this tiny file server has no API.

The same files also work at the site root (`/`) or under `/device-test-log/`. Manifest paths are relative (`./`), so either host is fine.

## Sync

Sync is off until a server answers. On the GitHub Pages copy, open **Sync settings**, paste the cluster address (for example `https://testlog.example.com`), and the bearer token if the server has one. Leave the address blank when the page is already opened from the Go server: the app calls `/healthz` on that same origin and, if it gets `{"status":"ok"}`, syncs there.

The phone keeps working with no network. Changes are marked pending and upload when the device is online again:

- once, when the app starts
- when the browser fires `online`
- about 1.5 seconds after a local save, edit, import, or delete
- when you tap **Sync now**

Deletes are tombstones (`deletedAt`), not hard removals, so other devices drop the row on the next pull. Two edits of the same id: the later `updatedAt` wins. If the clocks are equal, the copy already stored on the server stays. The pull cursor is a server `syncRev`, so a slow clock still receives every change.

The token is saved in this browser's localStorage, next to the entries. Clearing site data clears both.

IndexedDB stays `amDeviceTestLog` / `entries`. Opening this version upgrades a v1 database in place (version 2). Existing rows are kept and marked pending so the first sync can upload them.

## Server

The API is a small Go process. It is the same shape a future iOS client can call.

| | |
| --- | --- |
| `GET /healthz` | `{"status":"ok","db":"ok"}` when Postgres answers. `503` otherwise. No token required, so kube probes can call it. |
| `GET /api/v1/sync?since=0&limit=500` | Rows with `syncRev` greater than `since`, including tombstones. `cursor` is the `syncRev` to send next time. `hasMore` means call again. |
| `POST /api/v1/sync` | `{"entries":[ ... ]}`. Upsert by `id`. Replay of the same `updatedAt` and body is `unchanged` and does not move the cursor. |

A push response is not a cursor. Advance the cursor only from a pull, or a row another device wrote earlier can be skipped.

```json
{
  "id": "6f1c...",
  "company": "Samsung",
  "productName": "Galaxy Watch 6",
  "model": "SM-R930",
  "serial": "SN 1",
  "screenSize": "",
  "appearance": "Normal",
  "functionality": "Fully functional",
  "lockState": "Unlocked",
  "hardwareState": ["Normal"],
  "missingParts": "",
  "missingNone": true,
  "finalGrade": "Like New",
  "startTime": "2026-12-21T09:00",
  "finishTime": "2026-12-21T09:12",
  "notes": "",
  "createdAt": "2026-12-21T03:00:00Z",
  "updatedAt": "2026-12-21T03:04:00Z",
  "deletedAt": null
}
```

`startTime` and `finishTime` are the local strings the form already stores, not UTC instants. `hardwareState` is omitted when empty. There is no photo field; the page does not store one. `notes` is the issues text.

Auth: set `API_TOKEN` and clients send `Authorization: Bearer <token>`. When `API_TOKEN` is unset or empty, the API is open. That is for a laptop. Set a long random token on the cluster.

CORS: `CORS_ALLOWED_ORIGINS` is a comma-separated list, or `*`. Leave it empty for same-origin only. The GitHub Pages origin is `https://lyonplus.github.io`.

`STATIC_DIR` serves the PWA from the same process, so the page and the API share one origin. Leave it unset to run the API alone.

`ADDR` defaults to `:8080`. `PORT` is used when `ADDR` is unset.

### Run it locally

Postgres has to be reachable. The process creates its tables on startup (and creating them again is safe).

```bash
export DATABASE_URL='postgres://postgres:dev@127.0.0.1:5432/device_test_log?sslmode=disable'
export API_TOKEN=''          # empty disables the bearer check
export STATIC_DIR="$(pwd)"   # serve this folder
export ADDR=:8080
go run ./server
```

Open http://127.0.0.1:8080/ . The sync pill should leave **Local only** on its own. Add an entry and it should land in `entries`.

From another folder (or the GitHub Pages site), set the server address to `http://127.0.0.1:8080` in Sync settings. For that cross-origin case, start the server with `CORS_ALLOWED_ORIGINS` set to the page's origin.

## Docker

```bash
docker build -t device-test-log:local .
docker run --rm -p 8080:8080 \
  -e DATABASE_URL='postgres://postgres:dev@host.docker.internal:5432/device_test_log?sslmode=disable' \
  -e API_TOKEN='' \
  device-test-log:local
```

The image runs as uid 65532 and already contains the PWA (`STATIC_DIR=/srv`). Pass `DATABASE_URL`. Pass `API_TOKEN` when you want the bearer check.

## k3s

The manifests in `k8s/` expect a cluster that already runs PostgreSQL and Traefik (k3s does the second by default). They do not start a database. Create a database and user on the existing server. The app user needs to be able to `CREATE` tables in that database. The server migrates itself on boot.

Build the image on the node (or push it to a registry and change `image` in the Deployment):

```bash
docker build -t device-test-log:local .
docker save device-test-log:local | sudo k3s ctr images import -
```

Create the Secret with the real connection string and token. Do not commit those values. `k8s/secret.example.yaml` shows the shape and is not meant to be applied as-is.

```bash
kubectl apply -f k8s/namespace.yaml
kubectl -n device-test-log create secret generic device-test-log \
  --from-literal=DATABASE_URL='postgres://USER:PASSWORD@postgres.NAMESPACE.svc.cluster.local:5432/device_test_log?sslmode=disable' \
  --from-literal=API_TOKEN="$(openssl rand -hex 32)"
kubectl apply -f k8s/configmap.yaml
kubectl apply -f k8s/deployment.yaml
kubectl apply -f k8s/service.yaml
```

Edit the host in `k8s/ingress.yaml`, then:

```bash
kubectl apply -f k8s/ingress.yaml
```

`CORS_ALLOWED_ORIGINS` in the ConfigMap includes `https://lyonplus.github.io` so the public page can sync to the cluster. Same-origin use (the Ingress host) does not need to be listed.

In-cluster Postgres often does not use TLS on the pod network, so `sslmode=disable` is the usual setting. If yours requires TLS, use `sslmode=require`.

Readiness and liveness both call `/healthz`, which checks Postgres. A database that is down keeps the pod out of the Service and, if it stays down, restarts it. The container listens on 8080, runs as a non-root user, and has a CPU and memory limit.

## Tests

```bash
npm test
go test ./...
```

`npm test` checks the manifest, icons, PWA tags, that the two HTML files match, service worker install and offline fetch, that `/api/*` and `/healthz` are not cached, the v1 IndexedDB upgrade, and the sync merge rules.

`go test ./...` checks push, pull, last-write-wins, tombstones, idempotent upserts, auth, CORS, static files, and handlers without a database you already run. If `initdb` is on `PATH` or under `/usr/lib/postgresql`, the SQL tests also start a temporary Postgres, apply the migration twice, and run the same sync cases against it. Without those binaries, that part is skipped and the rest still pass.

Regenerate icons with `npm run icons` (needs Pillow). When you ship a shell change, bump the footer version and `CACHE` in `sw.js` together.
