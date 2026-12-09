// WebDrop self-hosted server — zero dependencies (Node stdlib only).
// Files on local disk, live text sync via SSE, usage summed from the folder.
// Access control is the network (Tailscale), not app auth.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = 8080;
const HOST = '127.0.0.1'; // localhost only; exposed to the tailnet via `tailscale serve`
const PUBLIC = path.join(__dirname, 'public');
const DATA = path.join(__dirname, 'data');
const UPLOADS = path.join(DATA, 'uploads');
const CLIP_FILE = path.join(DATA, 'clip.txt');
// Uploads are refused once they'd leave less than this free on the disk, so a full
// vault can never starve the OS (logs, tailscaled) of space on the shared volume.
const RESERVE_BYTES = 2 * 1024 ** 3;

fs.mkdirSync(UPLOADS, { recursive: true });

// In-memory clip cache, written through to disk so text survives a restart.
let clipText = fs.existsSync(CLIP_FILE) ? fs.readFileSync(CLIP_FILE, 'utf8') : '';
const sseClients = new Set(); // { res, id }

const CONTENT_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.svg': 'image/svg+xml',
};

// Reject anything that could escape UPLOADS (path traversal is a trust boundary).
function safeName(raw) {
    let name;
    try {
        name = decodeURIComponent(raw);
    } catch {
        return null;
    }
    if (name.includes('/') || name.includes('\\') || name.includes('\0')) return null;
    if (name !== path.basename(name) || name === '' || name === '.' || name === '..') return null;
    return name;
}

// Space uploads may still use: the disk's free space minus the OS reserve.
function spareBytes() {
    const { bavail, bsize } = fs.statfsSync(DATA);
    return Math.max(0, bavail * bsize - RESERVE_BYTES);
}

function sendJson(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(body);
}

function broadcast(payload, exceptId) {
    for (const client of sseClients) {
        if (client.id !== exceptId) client.res.write(payload);
    }
}

// Tells open pages to re-fetch the file list (uploads also arrive from outside the
// page, e.g. the iOS share-sheet Shortcut). The data line is required: EventSource
// silently drops events whose data is empty.
function broadcastFilesChanged() {
    broadcast('event: files\ndata: changed\n\n');
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

function serveStatic(req, res) {
    let urlPath = decodeURIComponent(req.url.split('?')[0]);
    if (urlPath === '/') urlPath = '/index.html';
    // Resolve inside PUBLIC and confirm it didn't escape.
    const filePath = path.join(PUBLIC, urlPath);
    if (!filePath.startsWith(PUBLIC)) {
        res.writeHead(403).end('Forbidden');
        return;
    }
    fs.stat(filePath, (err, stat) => {
        if (err || !stat.isFile()) {
            res.writeHead(404).end('Not found');
            return;
        }
        res.writeHead(200, { 'Content-Type': CONTENT_TYPES[path.extname(filePath)] || 'application/octet-stream' });
        fs.createReadStream(filePath).pipe(res);
    });
}

const server = http.createServer(async (req, res) => {
    const url = req.url.split('?')[0];

    // ---- Clipboard text ----
    if (url === '/api/clip' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(clipText);
        return;
    }

    if (url === '/api/clip' && req.method === 'POST') {
        const body = await readBody(req);
        clipText = body.toString('utf8');
        fs.writeFile(CLIP_FILE, clipText, () => {});
        broadcast(`data: ${JSON.stringify(clipText)}\n\n`, req.headers['x-client-id']);
        res.writeHead(204).end();
        return;
    }

    if (url === '/api/clip/stream' && req.method === 'GET') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
        });
        // EventSource can't send headers, so the stream carries clientId in the query
        // string; matching it against the POST's X-Client-Id is what suppresses self-echo.
        const streamId = new URL(req.url, `http://${HOST}`).searchParams.get('clientId');
        const client = { res, id: streamId || crypto.randomUUID() };
        sseClients.add(client);
        res.write(`data: ${JSON.stringify(clipText)}\n\n`); // send current state immediately
        const keepAlive = setInterval(() => res.write(': ping\n\n'), 25000);
        req.on('close', () => {
            clearInterval(keepAlive);
            sseClients.delete(client);
        });
        return;
    }

    // ---- Files ----
    if (url === '/api/files' && req.method === 'GET') {
        const files = fs.readdirSync(UPLOADS).map((name) => ({
            name,
            size: fs.statSync(path.join(UPLOADS, name)).size,
        }));
        const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
        sendJson(res, 200, { files, totalBytes, maxBytes: totalBytes + spareBytes() });
        return;
    }

    if (url.startsWith('/api/files/')) {
        const name = safeName(url.slice('/api/files/'.length));
        if (!name) {
            res.writeHead(400).end('Bad file name');
            return;
        }
        const filePath = path.join(UPLOADS, name);

        if (req.method === 'PUT') {
            const incoming = Number(req.headers['content-length']) || 0;
            if (incoming > spareBytes()) {
                res.writeHead(413).end('Not enough free space');
                return;
            }
            // Write to a temp file and rename on success so an interrupted upload
            // can't truncate/destroy an existing same-name file (rename within one
            // filesystem is atomic). Temp lives in DATA, not UPLOADS, so a crash-
            // orphaned temp never shows up in the listing or usage total.
            const tmpPath = path.join(DATA, `.upload-${crypto.randomUUID()}.tmp`);
            const out = fs.createWriteStream(tmpPath);
            const cleanup = () => fs.unlink(tmpPath, () => {});
            let aborted = false;
            req.pipe(out);
            req.on('aborted', () => { aborted = true; out.destroy(); cleanup(); });
            out.on('error', () => { cleanup(); res.writeHead(500).end('Write failed'); });
            out.on('finish', () => {
                // 'finish' also fires when the client aborts (out closes cleanly);
                // the abort flag tells a truncated stream apart from a complete one.
                if (aborted) { cleanup(); return; }
                fs.rename(tmpPath, filePath, (err) => {
                    if (err) { cleanup(); res.writeHead(500).end('Write failed'); return; }
                    res.writeHead(204).end();
                    broadcastFilesChanged();
                });
            });
            return;
        }

        if (req.method === 'GET') {
            fs.stat(filePath, (err, stat) => {
                if (err || !stat.isFile()) {
                    res.writeHead(404).end('Not found');
                    return;
                }
                res.writeHead(200, {
                    'Content-Type': 'application/octet-stream',
                    'Content-Disposition': `attachment; filename="${name}"`,
                    'Content-Length': stat.size,
                });
                fs.createReadStream(filePath).pipe(res);
            });
            return;
        }

        if (req.method === 'DELETE') {
            fs.unlink(filePath, (err) => {
                if (err) {
                    res.writeHead(404).end('Not found');
                    return;
                }
                res.writeHead(204).end();
                broadcastFilesChanged();
            });
            return;
        }
    }

    // ---- Static frontend ----
    if (req.method === 'GET') {
        serveStatic(req, res);
        return;
    }

    res.writeHead(404).end('Not found');
});

if (process.argv.includes('--selftest')) {
    selftest();
} else {
    server.listen(PORT, HOST, () => {
        console.log(`WebDrop running at http://${HOST}:${PORT}`);
        console.log(`Expose to your tailnet with:  tailscale serve --bg ${PORT}`);
    });
}

// ---- Self-check: boots on an ephemeral port and exercises the API end-to-end. ----
function selftest() {
    server.listen(0, '127.0.0.1', async () => {
        const base = `http://127.0.0.1:${server.address().port}`;
        // Close the server and let sockets settle before exiting; otherwise libuv
        // asserts on a handle mid-close (Windows + fetch keep-alive sockets).
        const finish = (code) => {
            server.close();
            process.exitCode = code;
            setTimeout(() => process.exit(code), 200).unref();
        };
        const assert = (cond, msg) => {
            if (!cond) {
                console.error('FAIL:', msg);
                finish(1);
            }
            console.log('ok:', msg);
        };
        try {
            // clip round-trip
            await fetch(`${base}/api/clip`, { method: 'POST', body: 'hello world' });
            assert((await (await fetch(`${base}/api/clip`)).text()) === 'hello world', 'clip POST/GET round-trips');

            // file upload -> list -> download -> delete
            const payload = crypto.randomBytes(1024);
            await fetch(`${base}/api/files/selftest.bin`, { method: 'PUT', body: payload });
            const list = await (await fetch(`${base}/api/files`)).json();
            const entry = list.files.find((f) => f.name === 'selftest.bin');
            assert(entry && entry.size === 1024, 'uploaded file appears in list with correct size');
            const got = Buffer.from(await (await fetch(`${base}/api/files/selftest.bin`)).arrayBuffer());
            assert(got.equals(payload), 'download returns identical bytes');
            await fetch(`${base}/api/files/selftest.bin`, { method: 'DELETE' });
            const after = await (await fetch(`${base}/api/files`)).json();
            assert(!after.files.some((f) => f.name === 'selftest.bin'), 'delete removes the file');

            // upload bigger than the disk's spare space is refused before any body is read
            const tooBig = await new Promise((resolve, reject) => {
                const r = http.request(`${base}/api/files/huge.bin`, { method: 'PUT', headers: { 'Content-Length': String(1e15) } }, (res) => {
                    resolve(res.statusCode);
                    r.destroy();
                });
                r.on('error', reject);
                // Without the guard the server would wait for 1 PB of body, so time out instead of hanging.
                r.setTimeout(2000, () => r.destroy(new Error('no 413: oversized upload was accepted')));
                r.end();
            });
            assert(tooBig === 413, 'upload larger than free disk space rejected');
            assert(after.maxBytes >= after.totalBytes, 'maxBytes reports used + spare space');

            // path traversal rejected
            assert((await fetch(`${base}/api/files/..%2f..%2fserver.js`)).status === 400, 'traversal name rejected');

            console.log('\nAll self-tests passed.');
            finish(0);
        } catch (err) {
            console.error('Self-test error:', err);
            finish(1);
        }
    });
}
