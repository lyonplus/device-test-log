# Device Test Log

A single-page app for logging tested devices, their grades and issues. After it has been opened once online, it launches offline, including from an iPhone Home Screen icon.

Open it at https://lyonplus.github.io/device-test-log/

Entries are stored only in your own browser (IndexedDB). Use Export to back them up. Nothing is uploaded. There is no server account.

`index.html` and `device-test-log.html` are the same app. GitHub Pages serves `index.html`. The named file is kept as an identical copy so an older direct link still opens the full app, including from a `file://` URL. Edit `index.html`, then run `npm run sync-html`. Tests fail if the two files differ.

The page does not load scripts, styles, or fonts from a CDN. Type uses the system font stack, so an offline launch does not wait on a network.

## Install on iPhone

1. Open the site in **Safari**. Add to Home Screen is not available from Chrome on iOS.
2. Tap the Share button, then **Add to Home Screen**.
3. Leave the name as **Test Log** (or edit it) and tap **Add**.
4. Open **Test Log** from the Home Screen. It launches full screen, without Safari's toolbar.

The first open needs a network so the phone can save the app shell. After that, turn on Airplane Mode and open the icon again. Saved entries are still there, and new entries save on the device. Export and Import still move a backup file by hand. They do not sync to a server.

A small **Online** / **Offline** pill sits next to the title. When a newer copy of the app has been downloaded, an **Update available** bar offers **Reload**.

## Try offline on a computer

Service workers do not run from a `file://` URL. From this folder:

```bash
python3 -m http.server 8080
```

Open http://127.0.0.1:8080/ once (so the service worker can install), then in DevTools set the network to **Offline** and reload. The app should open, and the pill should say **Offline**. Entries you add stay in IndexedDB.

The same files also work at the site root (`/`) or under `/device-test-log/`. Manifest paths are relative (`./`), so either host is fine.

## Tests

```bash
npm test
```

Checks the manifest, icon files and pixel size, the PWA tags and relative paths, that the two HTML files match, and service worker install, cache cleanup, and offline fetch.

Regenerate icons with `npm run icons` (needs Pillow). When you ship a shell change, bump the footer version and `CACHE` in `sw.js` together.
