# WebDrop

[![Self-test](https://github.com/VerestiucAndrei/WebDrop/actions/workflows/selftest.yml/badge.svg)](https://github.com/VerestiucAndrei/WebDrop/actions/workflows/selftest.yml)

A personal, self-hosted cloud clipboard and file vault. A shared text box syncs live between all your devices, and a file vault lets you upload (choose, drop or paste several files at once), download and delete files from any of them, using whatever disk space the host has. Tapping a file name opens PDFs, plain text and common photo, audio and video formats in the browser, where the browser can display them. A Copy button takes the whole text, and any `http(s)` links in it are listed under the box, ready to tap.

It is one static page served by a small Node.js server with **zero dependencies**, reached privately over a [Tailscale](https://tailscale.com/) tailnet.

![Text typed on a laptop appears on an iPhone, and a file uploaded from the iPhone appears on the laptop without a refresh](docs/demo.gif)

*Left: laptop browser. Right: iPhone. Text typed on the laptop shows up on the phone as you type, and a file uploaded from the phone appears on the laptop the moment the upload finishes.*

## How it works

* **Frontend:** `public/index.html` + `public/script.js`, plain HTML/CSS and vanilla JavaScript. No framework, no build step. `manifest.json` and `icon.png` give it an icon on a phone's home screen.
* **Backend:** `server.js`, Node.js standard library only.
  * **Text sync:** edits are POSTed to the server and pushed to every open page over Server-Sent Events. The text is saved to `data/clip.txt`, so it survives a restart.
  * **Files:** stored on disk in `data/uploads/`. Uploads stream to a temp file first and are linked into place only once complete, so an interrupted upload never shows up as a file, and an upload with a taken name becomes a numbered copy instead of replacing the old one (the `data/` folder needs a filesystem with hard links, so not FAT or exFAT). Every upload or delete tells all open pages to refresh their file list. Uploads are refused if they would leave less than 2 GB free on the disk, so the vault can't fill up the operating system's space.
* **Access control:** the server listens on `127.0.0.1` only and is exposed to your tailnet with `tailscale serve`. There is no login: any device on your tailnet can use it, and nothing outside it can reach it. Text edits must carry an `X-Client-Id` header, which a browser won't let another website send, so a page open on one of your devices can't overwrite your text.

## Running it

Requirements: Node.js 20+ and Tailscale on the host machine.

```sh
git clone https://github.com/VerestiucAndrei/WebDrop.git
cd WebDrop
node server.js                # serves on http://127.0.0.1:8080
tailscale serve --bg 8080     # HTTPS on your tailnet: https://<machine>.<tailnet>.ts.net
```

Then open the `ts.net` address from any device signed in to the same tailnet (on a phone, "Add to Home Screen" gives it its own icon and window). All data lives in `data/` (gitignored), so back that folder up.

### Keep it running (Linux, systemd)

Create `/etc/systemd/system/webdrop.service`, adjusting the user and path:

```ini
[Unit]
Description=WebDrop
After=network-online.target
Wants=network-online.target

[Service]
User=webdrop
WorkingDirectory=/opt/webdrop
ExecStart=/usr/bin/node server.js
Restart=always

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now webdrop
```

To update: `git pull && sudo systemctl restart webdrop`.

### Self-test

```sh
node server.js --selftest
```

This starts the server on a random port with a throwaway data folder and checks, end to end:

* text round trip, and that a text edit without `X-Client-Id` is refused;
* that a text edit sent again after a lost reply isn't applied over later edits, also after a restart;
* upload, list, download and delete, including a file name with diacritics and an emoji;
* that only allow-listed types are shown in the browser, so HTML and SVG uploads always download;
* byte ranges (valid, invalid and past the end), and that a replaced or deleted file can't be resumed;
* that uploading a taken name, even several at once, keeps every file;
* that an upload bigger than the free disk space is refused before any of it is read;
* that path-traversal file names and malformed URLs are rejected without crashing the server;
* that links in the text are picked out without the punctuation around them.

It never touches the real `data/` folder, so it's safe to run anywhere. CI runs it on every push and pull request.

## Design decisions and limitations

* **No login, on purpose.** It is a single-user tool, and Tailscale already authenticates every device. Adding accounts would add attack surface without adding protection.
* **Zero dependencies.** There is no `package.json` and nothing to `npm install`. Nothing needs auditing or patching, and deploying is just `git pull` and a restart.
* **Last writer wins.** Every edit sends the whole text, debounced by 200 ms. If two devices edit at the same moment, the later edit wins. Text that hasn't reached the server yet stays in the box and is retried until it does, then replaces whatever other devices wrote in the meantime. It is also kept in the browser's local storage until the server has it, so it survives a reload or closing the page: the next time the page is opened, it is put back in the box and sent the same way. A page hidden or closed while the server is reachable sends what's left at once. Text that did reach the server counts as sent even if the reply got lost: sending it again changes nothing, and a late message never replaces newer text. That's fine for one person moving text between devices; real-time collaboration would need OT or CRDTs.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` / `POST` | `/api/clip` | Read / replace the shared text. `POST` needs an `X-Client-Id` header and answers with the text's revision number in `X-Clip-Rev`. A sender that may retry can add `X-Clip-Seq`, a number it raises with every edit: a repeat of an applied one is then ignored |
| `GET` | `/api/clip/stream` | SSE stream of text updates, each with its revision number as the event `id`, plus `files` events when the file list changes |
| `GET` | `/api/files` | List files newest first with sizes, modification times (`mtime`, ms since epoch) and whether each can be shown in the browser (`inline`), plus `totalBytes` and `maxBytes` (used + remaining upload space) |
| `PUT` | `/api/files/:name` | Upload a file; the request body is the raw file bytes. Nothing is overwritten: if the name is taken, the file is stored as `name (1).ext`, `name (2).ext` and so on (a very long name is shortened to fit the number) |
| `GET` | `/api/files/:name` | Download a file. With `?inline=1`, PDFs, plain text and common image, audio and video formats are sent for the browser to show; every other type, HTML and SVG included, still downloads. A single byte `Range` is answered with `206`, so an interrupted download can resume: send the `ETag` back in `If-Range` (a changed file is then sent whole) or `If-Match` (a changed file is then refused with `412`). `If-None-Match` with the current `ETag` is answered with `304` |
| `DELETE` | `/api/files/:name` | Delete a file |

## License

This project is licensed under the terms of the MIT license.
