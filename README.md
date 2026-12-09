# WebDrop

A personal, self-hosted cloud clipboard and file vault. A shared text box syncs live between all your devices, and a file vault lets you upload, download and delete files from any of them, using whatever disk space the host has.

It is one static page served by a small Node.js server with **zero dependencies**, reached privately over a [Tailscale](https://tailscale.com/) tailnet.

## How it works

* **Frontend:** `public/index.html` + `public/script.js`, plain HTML/CSS and vanilla JavaScript. No framework, no build step.
* **Backend:** `server.js`, Node.js standard library only.
  * **Text sync:** edits are POSTed to the server and pushed to every open page over Server-Sent Events. The text is saved to `data/clip.txt`, so it survives a restart.
  * **Files:** stored on disk in `data/uploads/`. Uploads stream to a temp file first and are moved into place only once complete, so an interrupted upload can't damage an existing file. Every upload or delete tells all open pages to refresh their file list. Uploads are refused if they would leave less than 2 GB free on the disk, so the vault can't fill up the operating system's space.
* **Access control:** the server listens on `127.0.0.1` only and is exposed to your tailnet with `tailscale serve`. There is no login: any device on your tailnet can use it, and nothing outside it can reach it.

## Running it

Requirements: Node.js 18+ and Tailscale on the host machine.

```sh
git clone https://github.com/VerestiucAndrei/WebDrop.git
cd WebDrop
node server.js                # serves on http://127.0.0.1:8080
tailscale serve --bg 8080     # HTTPS on your tailnet: https://<machine>.<tailnet>.ts.net
```

Then open the `ts.net` address from any device signed in to the same tailnet. All data lives in `data/` (gitignored), so back that folder up.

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

This starts the server on a random port and checks the text round trip, upload, list, download, delete, and that path-traversal file names are rejected. It writes to the real `data/` folder (it overwrites the clipboard text), so don't run it on a server holding data you care about.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` / `POST` | `/api/clip` | Read / replace the shared text |
| `GET` | `/api/clip/stream` | SSE stream of text updates, plus `files` events when the file list changes |
| `GET` | `/api/files` | List files with sizes, plus `totalBytes` and `maxBytes` (used + remaining upload space) |
| `PUT` | `/api/files/:name` | Upload a file; the request body is the raw file bytes |
| `GET` / `DELETE` | `/api/files/:name` | Download / delete a file |

## License

This project is licensed under the terms of the MIT license.
