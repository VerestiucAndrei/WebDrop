// WebDrop self-hosted server — zero dependencies (Node stdlib only).
// Files on local disk, live text sync via SSE, usage summed from the folder.
// Access control is the network (Tailscale), not app auth.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const stream = require('stream');

const PORT = 8080;
const HOST = '127.0.0.1'; // localhost only; exposed to the tailnet via `tailscale serve`
const PUBLIC = path.join(__dirname, 'public');
const SELFTEST = process.argv.includes('--selftest');
// The self-test gets a throwaway data dir so it can never clobber real files or text.
const DATA = SELFTEST ? fs.mkdtempSync(path.join(os.tmpdir(), 'webdrop-selftest-')) : path.join(__dirname, 'data');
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

// The name for the n-th copy: `image.jpg` → `image (1).jpg`. The stem is cut down as far
// as needed to keep the result within the filesystem's 255-byte limit on names.
function numberedName(name, n) {
    if (n === 0) return name;
    let ext = path.extname(name);
    // A very long "extension" is a dot inside a title; keeping it whole could leave no
    // room for the number.
    if (Buffer.byteLength(ext) > 32) ext = '';
    const suffix = ` (${n})${ext}`;
    const stem = Array.from(name.slice(0, name.length - ext.length)); // whole code points
    while (stem.length && Buffer.byteLength(stem.join('') + suffix) > 255) stem.pop();
    return stem.join('') + suffix;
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
        req.on('close', () => {
            if (!req.complete) reject(new Error('aborted'));
        });
    });
}

function serveStatic(req, res) {
    let urlPath;
    try {
        urlPath = decodeURIComponent(req.url.split('?')[0]);
    } catch {
        // Turn malformed percent-escapes into 400 rather than letting them fall through as 500.
        res.writeHead(400).end('Bad URL');
        return;
    }
    if (urlPath === '/') urlPath = '/index.html';
    // Resolve inside PUBLIC and confirm it didn't escape. The trailing separator stops a
    // sibling such as `public-old/` from passing a bare prefix check.
    const filePath = path.join(PUBLIC, urlPath);
    if (!filePath.startsWith(PUBLIC + path.sep)) {
        res.writeHead(403).end('Forbidden');
        return;
    }
    fs.stat(filePath, (err, stat) => {
        if (res.destroyed) return;
        if (err || !stat.isFile()) {
            res.writeHead(404).end('Not found');
            return;
        }
        res.writeHead(200, { 'Content-Type': CONTENT_TYPES[path.extname(filePath)] || 'application/octet-stream' });
        stream.pipeline(fs.createReadStream(filePath), res, () => {});
    });
}

async function handle(req, res) {
    const url = req.url.split('?')[0];

    // ---- Clipboard text ----
    if (url === '/api/clip' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(clipText);
        return;
    }

    if (url === '/api/clip' && req.method === 'POST') {
        // A plain text POST is a "simple" cross-origin request (no CORS preflight), so any
        // website open on a tailnet device could overwrite the text. Requiring a custom
        // header forces a preflight this server never approves. PUT/DELETE are always
        // preflighted, which is why the file routes (and the iOS Shortcut) need no header.
        if (!req.headers['x-client-id']) {
            res.writeHead(403).end('Missing X-Client-Id header');
            return;
        }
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
        // A file can be deleted between readdir and stat (every delete tells open pages to
        // re-fetch the list), so skip entries that vanished rather than throwing ENOENT.
        const files = [];
        for (const name of fs.readdirSync(UPLOADS)) {
            const stat = fs.statSync(path.join(UPLOADS, name), { throwIfNoEntry: false });
            if (stat) files.push({ name, size: stat.size, mtime: stat.mtimeMs });
        }
        files.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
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
            // Write to a temp file and link it into place only on success, so an
            // interrupted upload never appears as a file. Temp lives in DATA, not UPLOADS,
            // so a crash-orphaned temp never shows up in the listing or usage total.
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
                // link claims the name and publishes the file in one atomic step. Unlike
                // rename it fails when the name is taken, so neither an older file nor a
                // simultaneous upload can be overwritten; try the next number instead.
                const store = (n) => {
                    fs.link(tmpPath, path.join(UPLOADS, numberedName(name, n)), (err) => {
                        if (err?.code === 'EEXIST') { store(n + 1); return; }
                        if (err) { cleanup(); res.writeHead(500).end('Write failed'); return; }
                        fs.unlink(tmpPath, () => {
                            res.writeHead(204).end();
                            broadcastFilesChanged();
                        });
                    });
                };
                store(0);
            });
            return;
        }

        if (req.method === 'GET') {
            fs.stat(filePath, (err, stat) => {
                if (res.destroyed) return;
                if (err || !stat.isFile()) {
                    res.writeHead(404).end('Not found');
                    return;
                }
                // RFC 5987 filename*: a raw name with a character outside Latin-1 (ă, emoji)
                // makes Node throw ERR_INVALID_CHAR and takes the whole process down.
                // encodeURIComponent leaves ' ( ) * unescaped, but attr-char forbids them.
                const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
                res.writeHead(200, {
                    'Content-Type': 'application/octet-stream',
                    'Content-Disposition': `attachment; filename*=UTF-8''${encoded}`,
                    'Content-Length': stat.size,
                });
                // pipeline destroys the read stream on client disconnect (closing the fd)
                // and handles read errors instead of letting them crash the process.
                stream.pipeline(fs.createReadStream(filePath), res, () => {});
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
}

// Catch rejections from the async handler so a failed request (e.g. a cut-off
// POST body) can never become an unhandled rejection and take down the process.
const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
        if (res.destroyed || res.writableEnded) return;
        if (!res.headersSent) res.writeHead(500);
        res.end();
    });
});
// Node's default 5-minute requestTimeout covers the whole body and would cut off
// slow or large uploads. Set as a property (not a createServer option) so the
// separate 60-second headersTimeout stays intact for stalled headers.
server.requestTimeout = 0;

// Remove temp files left behind when the server was stopped mid-upload.
// Called after a successful bind, so no other instance holds the port and
// no upload can be in flight.
function cleanupOrphanedUploads() {
    for (const entry of fs.readdirSync(DATA, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.startsWith('.upload-') || !entry.name.endsWith('.tmp')) continue;
        try {
            fs.unlinkSync(path.join(DATA, entry.name));
        } catch (err) {
            if (err.code !== 'ENOENT') console.error(`Failed to remove leftover temp ${entry.name}:`, err.message);
        }
    }
}

function startServer(port, onListen) {
    server.listen(port, HOST, () => {
        cleanupOrphanedUploads();
        onListen();
    });
}

if (SELFTEST) {
    selftest();
} else {
    startServer(PORT, () => {
        console.log(`WebDrop running at http://${HOST}:${PORT}`);
        console.log(`Expose to your tailnet with:  tailscale serve --bg ${PORT}`);
    });
}

// ---- Self-check: boots on an ephemeral port and exercises the API end-to-end. ----
function selftest() {
    const assert = require('assert');
    const net = require('net');
    // Seed leftovers before startup so the startup path itself is exercised:
    // .upload-*.tmp in DATA must be removed, while other files in DATA and UPLOADS stay.
    const orphanTmp1 = path.join(DATA, `.upload-${crypto.randomUUID()}.tmp`);
    const orphanTmp2 = path.join(DATA, `.upload-${crypto.randomUUID()}.tmp`);
    const otherTmp = path.join(DATA, 'keep.tmp');
    const noTmpExt = path.join(DATA, '.upload-keep');
    const uploadedTmp = path.join(UPLOADS, '.upload-userfile.tmp');
    fs.writeFileSync(orphanTmp1, 'partial upload 1');
    fs.writeFileSync(orphanTmp2, 'partial upload 2');
    fs.writeFileSync(otherTmp, 'not an upload temp');
    fs.writeFileSync(noTmpExt, 'not a temp file');
    fs.writeFileSync(uploadedTmp, 'user file');

    // Verify a failed bind (e.g. a second instance while one is already running) leaves
    // in-flight upload temps alone before booting the test server for real.
    const probeBusyBind = new Promise((resolve) => {
        const blocker = net.createServer();
        blocker.listen(0, HOST, () => {
            const onErr = (err) => {
                server.removeAllListeners('listening');
                const kept = err.code === 'EADDRINUSE' && fs.existsSync(orphanTmp1) && fs.existsSync(orphanTmp2);
                blocker.close(() => resolve(kept));
            };
            server.once('error', onErr);
            startServer(blocker.address().port, () => {
                server.off('error', onErr);
                server.close(() => blocker.close(() => resolve(false)));
            });
        });
    });

    probeBusyBind.then((keptOnBusyBind) => startServer(0, async () => {
        const base = `http://127.0.0.1:${server.address().port}`;
        // Close the server and let sockets settle before exiting; otherwise libuv
        // asserts on a handle mid-close (Windows + fetch keep-alive sockets).
        const finish = (code) => {
            server.close();
            fs.rmSync(DATA, { recursive: true, force: true });
            process.exitCode = code;
            setTimeout(() => process.exit(code), 200).unref();
        };
        // assert throws, so the first failure lands in the catch below and stops the run.
        const check = (cond, msg) => {
            assert.ok(cond, msg);
            console.log('ok:', msg);
        };
        const clip = async () => (await fetch(`${base}/api/clip`)).text();
        try {
            // a failed bind must not delete another running instance's in-flight upload temps
            check(keptOnBusyBind, 'failed bind leaves in-flight .upload-*.tmp untouched');

            // startup must clean up leftover upload temps in DATA without touching other files
            check(
                !fs.existsSync(orphanTmp1)
                    && !fs.existsSync(orphanTmp2)
                    && fs.existsSync(otherTmp)
                    && fs.existsSync(noTmpExt)
                    && fs.existsSync(uploadedTmp),
                'leftover .upload-*.tmp is removed on startup without touching other files',
            );
            fs.unlinkSync(otherTmp);
            fs.unlinkSync(noTmpExt);
            fs.unlinkSync(uploadedTmp);

            // clip round-trip
            await fetch(`${base}/api/clip`, { method: 'POST', headers: { 'X-Client-Id': 'selftest' }, body: 'hello world' });
            check((await clip()) === 'hello world', 'clip POST/GET round-trips');

            // A cross-site form/fetch can't set custom headers without a preflight, so a
            // POST lacking X-Client-Id is what another website would send.
            const forged = await fetch(`${base}/api/clip`, { method: 'POST', body: 'overwritten' });
            check(forged.status === 403 && (await clip()) === 'hello world', 'clip POST without X-Client-Id rejected');

            // file upload -> list -> download -> delete
            const put = (name, body) => fetch(`${base}/api/files/${encodeURIComponent(name)}`, { method: 'PUT', body });
            const get = async (name) => (await fetch(`${base}/api/files/${encodeURIComponent(name)}`)).text();
            const payload = crypto.randomBytes(1024);
            const beforeUpload = Date.now();
            await put('selftest.bin', payload);
            const afterUpload = Date.now();
            const list = await (await fetch(`${base}/api/files`)).json();
            const entry = list.files.find((f) => f.name === 'selftest.bin');
            const expectedMtime = fs.statSync(path.join(UPLOADS, 'selftest.bin')).mtimeMs;
            check(entry && entry.size === 1024, 'uploaded file appears in list with correct size');
            check(
                entry && typeof entry.mtime === 'number'
                    && entry.mtime === expectedMtime
                    && entry.mtime >= beforeUpload - 5000 && entry.mtime <= afterUpload + 5000,
                'uploaded file entry includes mtime in ms',
            );
            const got = Buffer.from(await (await fetch(`${base}/api/files/selftest.bin`)).arrayBuffer());
            check(got.equals(payload), 'download returns identical bytes');
            await fetch(`${base}/api/files/selftest.bin`, { method: 'DELETE' });
            const after = await (await fetch(`${base}/api/files`)).json();
            check(!after.files.some((f) => f.name === 'selftest.bin'), 'delete removes the file');

            // listing is sorted newest first by mtime (neither ascending nor descending alphabetical),
            // with an alphabetical tie-break when two files share the same timestamp
            const nowSec = Math.floor(Date.now() / 1000);
            const setMtimeSec = (name, sec) => fs.utimesSync(path.join(UPLOADS, name), sec, sec);
            await put('b-old.txt', '1');
            setMtimeSec('b-old.txt', nowSec - 30);
            await put('z-tie.txt', '2');
            setMtimeSec('z-tie.txt', nowSec - 20);
            await put('a-tie.txt', '3');
            setMtimeSec('a-tie.txt', nowSec - 20);
            await put('m-newest.txt', '4');
            const sorted = (await (await fetch(`${base}/api/files`)).json()).files.map((f) => f.name);
            check(
                JSON.stringify(sorted) === JSON.stringify(['m-newest.txt', 'a-tie.txt', 'z-tie.txt', 'b-old.txt']),
                'file list is sorted newest first with alphabetical tie-break',
            );
            for (const name of sorted) {
                await fetch(`${base}/api/files/${encodeURIComponent(name)}`, { method: 'DELETE' });
            }

            // non-Latin-1 names (diacritics, emoji from a phone) must survive the download header
            const odd = 'poză (1) 📷.txt';
            await put(odd, 'x');
            const dl = await fetch(`${base}/api/files/${encodeURIComponent(odd)}`);
            const sent = decodeURIComponent((dl.headers.get('content-disposition') || '').split("''")[1] || '');
            check(dl.status === 200 && sent === odd, 'non-ASCII file name downloads with its name intact');

            // a taken name must never be overwritten: later uploads become numbered copies
            await put('image.jpg', 'first');
            const dup = await put('image.jpg', 'second');
            await put('image.jpg', 'third');
            check(
                dup.status === 204 && (await dup.text()) === ''
                    && (await get('image.jpg')) === 'first'
                    && (await get('image (1).jpg')) === 'second'
                    && (await get('image (2).jpg')) === 'third',
                'same name uploaded again keeps every copy, answering an empty 204',
            );

            await Promise.all(['a', 'b', 'c'].map((body) => put('same.txt', body)));
            const copies = await Promise.all(['same.txt', 'same (1).txt', 'same (2).txt'].map(get));
            check(copies.sort().join('') === 'abc', 'simultaneous same-name uploads each keep their own file');
            check(!fs.readdirSync(DATA).some((f) => f.endsWith('.tmp')), 'uploads leave no temp file behind');

            // a name near the filesystem's 255-byte limit is shortened so the number still fits
            const long = 'ă'.repeat(125) + '.txt';
            await put(long, 'old');
            const longDup = await put(long, 'new');
            check(
                longDup.status === 204 && (await get(long)) === 'old' && (await get('ă'.repeat(123) + ' (1).txt')) === 'new',
                'long duplicate name is shortened to fit',
            );

            // a dot early in a long title is not an extension, so the end of the name is cut
            const dotted = 'a.' + 'x'.repeat(251);
            await put(dotted, 'old');
            const dottedDup = await put(dotted, 'new');
            check(
                dottedDup.status === 204 && (await get(dotted.slice(0, 251) + ' (1)')) === 'new',
                'long duplicate name with an early dot is shortened to fit',
            );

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
            check(tooBig === 413, 'upload larger than free disk space rejected');
            check(after.maxBytes >= after.totalBytes, 'maxBytes reports used + spare space');

            // whole-request timeout must be disabled so large/slow uploads aren't cut off at 5 minutes,
            // while headersTimeout stays active for connections that stall before sending headers
            check(
                server.requestTimeout === 0 && server.headersTimeout > 0,
                'request timeout is disabled for large uploads while headers timeout stays active',
            );

            // path traversal rejected
            check((await fetch(`${base}/api/files/..%2f..%2fserver.js`)).status === 400, 'traversal name rejected');

            check((await fetch(`${base}/`)).status === 200, 'index page served');

            // the page's link finder is pure, so run the real one straight from its source
            const script = fs.readFileSync(path.join(PUBLIC, 'script.js'), 'utf8');
            const findLinks = new Function(`return ${script.match(/^function findLinks[\s\S]*?^}/m)[0]}`)();
            assert.deepStrictEqual(
                findLinks('See https://a.example/x?q=1. (https://b.example/Foo_(bar)), then HTTP://C.example!\n'
                    + '“https://d.example” <https://e.example> https://a.example/x?q=1\n'
                    + '[https://f.example/p](https://g.example/q) **https://h.example** „https://i.example“\n'
                    + 'javascript:alert(1) data:text/html,x ftp://j.example https://.'),
                ['https://a.example/x?q=1', 'https://b.example/Foo_(bar)', 'HTTP://C.example', 'https://d.example', 'https://e.example',
                    'https://f.example/p', 'https://g.example/q', 'https://h.example', 'https://i.example'],
            );
            check(true, 'links in the text are found, http(s) only, without the punctuation around them');

            // a broken percent-escape must be a 400, not an exception that kills the process
            check((await fetch(`${base}/%E0%A4%A`)).status === 400, 'malformed URL rejected');
            check((await fetch(`${base}/api/clip`)).ok, 'server still up after malformed URL');

            // a truncated text POST must not crash the server or overwrite the saved text
            await new Promise((resolve) => {
                const sock = net.connect(server.address().port, '127.0.0.1', () => {
                    sock.end(
                        'POST /api/clip HTTP/1.1\r\n' +
                        'Host: 127.0.0.1\r\n' +
                        'X-Client-Id: selftest\r\n' +
                        'Content-Length: 1000\r\n' +
                        '\r\n' +
                        'partial'
                    );
                });
                sock.resume();
                sock.setTimeout(2000, () => sock.destroy());
                sock.on('error', () => {});
                sock.on('close', resolve);
            });
            check((await clip()) === 'hello world', 'server still up and clip intact after truncated POST');

            // a file deleted between readdir and stat must be skipped (200), not 500 or crash
            await fetch(`${base}/api/files/vanish.txt`, { method: 'PUT', body: 'bye' });
            const origReaddirSync = fs.readdirSync;
            let vanished = false;
            fs.readdirSync = (...args) => {
                const entries = origReaddirSync(...args);
                if (!vanished && args[0] === UPLOADS && entries.includes('vanish.txt')) {
                    vanished = true;
                    fs.unlinkSync(path.join(UPLOADS, 'vanish.txt'));
                }
                return entries;
            };
            let raceRes;
            try {
                raceRes = await fetch(`${base}/api/files`);
            } finally {
                fs.readdirSync = origReaddirSync;
            }
            const raceList = raceRes.ok ? await raceRes.json() : null;
            check(
                vanished && raceRes.status === 200
                    && !raceList.files.some((f) => f.name === 'vanish.txt')
                    && raceList.totalBytes === raceList.files.reduce((s, f) => s + f.size, 0),
                'listing files while one is deleted returns 200 without it',
            );

            // cancelling a download or static file mid-transfer must close the file stream
            const cancelClosesStream = (urlPath, targetPath) => new Promise((resolve, reject) => {
                const origCreateReadStream = fs.createReadStream;
                let streamOpened = null;
                let settled = false;
                let aborted = false;
                let req = null;
                const restore = () => { fs.createReadStream = origCreateReadStream; };
                const finishCase = (result, err) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    restore();
                    if (req && !req.destroyed) req.destroy();
                    if (streamOpened && !streamOpened.destroyed) streamOpened.destroy();
                    if (err) reject(err); else resolve(result);
                };
                const timer = setTimeout(() => finishCase(false), 5000);

                fs.createReadStream = (p, opts) => {
                    if (p !== targetPath) return origCreateReadStream(p, opts);
                    restore();
                    // Small chunk size + stalling after the first chunk keeps the file open
                    // mid-transfer when the client disconnects, without needing a huge file.
                    const rs = origCreateReadStream(p, { ...opts, highWaterMark: 16 });
                    streamOpened = rs;
                    const origRead = rs._read;
                    let reads = 0;
                    rs._read = function (n) {
                        if (reads++ > 0) return;
                        return origRead.call(this, n);
                    };
                    return rs;
                };

                req = http.get(`${base}${urlPath}`, { agent: false }, (res) => {
                    if (res.statusCode !== 200) { finishCase(false); return; }
                    res.once('data', () => {
                        if (!streamOpened || streamOpened.closed || streamOpened.fd === null) {
                            finishCase(false);
                            return;
                        }
                        streamOpened.once('close', () => finishCase(streamOpened.closed && streamOpened.fd === null));
                        aborted = true;
                        req.destroy();
                    });
                    res.once('end', () => { if (!aborted) finishCase(false); });
                });
                req.on('error', (err) => {
                    if (!aborted) finishCase(false, err);
                });
            });

            await put('cancel.bin', Buffer.alloc(128, 'a'));
            check(
                await cancelClosesStream('/api/files/cancel.bin', path.join(UPLOADS, 'cancel.bin')),
                'cancelling a download closes the file',
            );
            check(
                await cancelClosesStream('/index.html', path.join(PUBLIC, 'index.html')),
                'cancelling a static file request closes the file',
            );

            // a file vanishing between stat and createReadStream must not crash the server
            await put('vanish-download.bin', 'content');
            const origCreateReadStream = fs.createReadStream;
            let unlinkedBeforeRead = false;
            fs.createReadStream = (p, opts) => {
                if (!unlinkedBeforeRead && p === path.join(UPLOADS, 'vanish-download.bin')) {
                    unlinkedBeforeRead = true;
                    fs.unlinkSync(p);
                }
                return origCreateReadStream(p, opts);
            };
            try {
                await fetch(`${base}/api/files/vanish-download.bin`).then((r) => r.arrayBuffer()).catch(() => {});
            } finally {
                fs.createReadStream = origCreateReadStream;
            }
            check(unlinkedBeforeRead && (await fetch(`${base}/api/clip`)).ok, 'server survives a file read error during download');

            console.log('\nAll self-tests passed.');
            finish(0);
        } catch (err) {
            console.error('Self-test error:', err);
            finish(1);
        }
    }));
}
