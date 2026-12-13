# Piano Repertoire

A small web app to keep a child's piano sheet music in one place. Add the (cropped) photos the teacher sends, give each piece a title, composer and tags, and the app cleans the photos up so they look like a scan. View them on a tablet or print them.

Plain HTML, CSS and JavaScript: no build step, no server, no account.

## Features

- **Library** with search (title, composer, tag), tag filters and sorting.
- **Multi-page pieces**: add several photos at once, reorder, rotate or remove pages.
- **Automatic clean-up** per page: *Clean up* (evens out shadows, whitens the paper, darkens the notes), *Black & white* (stronger, for very poor photos) or *Original photo*. Tap a page to compare with the original.
- **Full screen** for lessons: fills the screen (or its half in split screen next to a video call), whole page or full width, keeps the screen awake. Turn pages with the on-screen arrows, the keyboard (arrows, Page Up/Down, space) or a Bluetooth page-turner pedal. In full-width mode the pedal first scrolls down, then turns the page.
- **Print** a piece: one sheet per page, without any app buttons.
- **Saved on the device** in the browser's IndexedDB, so nothing is lost when the app or device restarts. Works offline once opened.
- **Backup**: download a `.zip` with everything, and import it on another device.

## Where is the data?

Only in the browser on the device you use; nothing is uploaded. To keep it safe:

- Install it: on iPhone/iPad open the site in Safari → Share → *Add to Home Screen*; on Android/desktop Chrome or Edge use *Install app*. (Safari may clear data of websites that are not visited for weeks, but not of Home Screen apps.)
- Download a backup now and then (*Storage & backup* screen, the database icon at the top right).

## Run locally

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000.

## Publish on GitHub Pages

Settings → Pages → Build and deployment → Source: **Deploy from a branch**, Branch: `main`, folder `/ (root)`. The app will be at `https://<user>.github.io/piano/`.

When you change `app.js` or `styles.css`, bump `CACHE` in `sw.js` (e.g. `repertoire-v2`) so installed copies pick up the new files.
