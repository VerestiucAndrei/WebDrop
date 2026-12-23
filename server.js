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
const STATE_FILE = path.join(DATA, 'clip-state.json'); // { rev, applied }, see below
// ponytail: each page load that edits takes one entry. A resend is recognised until this many
// other page loads have edited since; raise it if that ever happens between two retries.
const APPLIED_MAX = 1000;
// Uploads are refused once they'd leave less than this free on the disk, so a full
// vault can never starve the OS (logs, tailscaled) of space on the shared volume.
const RESERVE_BYTES = 2 * 1024 ** 3;

fs.mkdirSync(UPLOADS, { recursive: true });

// In-memory clip cache, written through to disk so text survives a restart.
let clipText;
// Numbers each version of the text, so a page can tell a late message from a new one.
let clipRev;
// Page's client id -> [edit number, revision] of its last applied send, longest idle first.
let applied;
const sseClients = new Set(); // { res, id }

function loadClip() {
    clipText = fs.existsSync(CLIP_FILE) ? fs.readFileSync(CLIP_FILE, 'utf8') : '';
    // Pages left open across a restart must still see newer text as newer, so numbering goes
    // on from the clock, or from the saved revision if the clock has been set back since.
    clipRev = Date.now();
    try {
        const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        applied = new Map(state.applied);
        clipRev = Math.max(clipRev, state.rev + 1 || 0);
    } catch {
        applied = new Map(); // not written yet; a damaged one only costs the resend check
    }
}
loadClip();

// The revision rides in the SSE `id:` field, so `data:` stays the plain JSON string that
// pages still running an older script expect.
const clipMessage = () => `id: ${clipRev}\ndata: ${JSON.stringify(clipText)}\n\n`;

// Takes a page's new text and returns its revision. A page numbers its edits (`seq`), which
// tells a resend of an applied one (only the reply was lost) from a send that never arrived:
// applying it again would undo what other devices wrote since.
function applyClip(text, clientId, seq) {
    const last = applied.get(clientId);
    if (seq && last && seq <= last[0]) return last[1];
    clipText = text;
    clipRev = Math.max(clipRev + 1, Date.now());
    if (seq) {
        applied.delete(clientId); // re-inserted at the end, away from the eviction below
        applied.set(clientId, [seq, clipRev]);
        if (applied.size > APPLIED_MAX) applied.delete(applied.keys().next().value);
    }
    // Synchronous and text first: the list must never get ahead of the text on disk, or
    // after a restart the resend of a lost text would be refused.
    try {
        fs.writeFileSync(CLIP_FILE, clipText);
        fs.writeFileSync(STATE_FILE, JSON.stringify({ rev: clipRev, applied: [...applied] }));
    } catch (err) {
        console.error('Failed to save the text:', err.message);
    }
    broadcast(clipMessage(), clientId);
    return clipRev;
}

const CONTENT_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.svg': 'image/svg+xml',
};

// Uploads `?inline=1` may show in the browser instead of downloading. This is a security
// boundary: they open on the same origin as the API, so nothing that can run scripts there
// (HTML, SVG, XML) may be added. For the same reason text formats are all sent as plain text.
const TEXT = 'text/plain; charset=utf-8';
const INLINE_TYPES = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
    '.webp': 'image/webp', '.avif': 'image/avif', '.heic': 'image/heic',
    '.pdf': 'application/pdf',
    '.txt': TEXT, '.md': TEXT, '.log': TEXT, '.csv': TEXT, '.json': TEXT,
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
    '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav',
};
const inlineType = (name) => INLINE_TYPES[path.extname(name).toLowerCase()];

const MAX_NAME_BYTES = 255;
const GRAPHEMES = new Intl.Segmenter('und', { granularity: 'grapheme' });

function isSafeName(name) {
    if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false;
    if (name !== path.basename(name) || name === '' || name === '.' || name === '..') return false;
    return true;
}

// Reject anything that could escape UPLOADS (path traversal is a trust boundary).
function safeName(raw) {
    let name;
    try {
        name = decodeURIComponent(raw);
    } catch {
        return null;
    }
    return isSafeName(name) ? name : null;
}

function* graphemes(str) {
    for (const { segment } of GRAPHEMES.segment(str)) yield segment;
}

// Prefix of `units` whose UTF-8 encoding fits in `maxBytes`.
function fitBytes(units, maxBytes) {
    let out = '';
    let bytes = 0;
    for (const unit of units) {
        const len = Buffer.byteLength(unit);
        if (bytes + len > maxBytes) break;
        out += unit;
        bytes += len;
    }
    return out;
}

// The name for the n-th copy: `image.jpg` → `image (1).jpg`, and for n === 0 the name
// itself shortened only when it exceeds the filesystem's 255-byte limit on names.
function numberedName(name, n) {
    if (n === 0 && Buffer.byteLength(name) <= MAX_NAME_BYTES) return name;
    let ext = path.extname(name);
    // A very long "extension" is a dot inside a title; keeping it whole could leave no
    // room for the stem or number.
    if (Buffer.byteLength(ext) > 32) ext = '';
    const suffix = n === 0 ? ext : ` (${n})${ext}`;
    const budget = MAX_NAME_BYTES - Buffer.byteLength(suffix);
    const stemStr = name.slice(0, name.length - ext.length);
    let stem = fitBytes(graphemes(stemStr), budget);
    // A single giant grapheme (e.g. hundreds of combining marks) can leave the stem empty
    // or turn `..a<marks>` into `..`; fall back to whole code points so the result stays safe.
    if ((stem === '' && stemStr !== '' && budget >= 4) || !isSafeName(stem + suffix)) {
        stem = fitBytes(stemStr, budget);
    }
    return stem + suffix;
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

// Explicit Content-Length keeps GET and HEAD error headers identical (without it,
// Node adds Transfer-Encoding: chunked on GET and omits it on HEAD).
function sendText(res, code, text = '') {
    if (res.destroyed) return;
    res.writeHead(code, { 'Content-Length': Buffer.byteLength(text) }).end(text);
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

// One `bytes=` range of a `size`-byte file. null: nothing usable, so send the whole file (a
// server may ignore Range, which also covers several ranges). false: none of it exists.
function parseRange(header, size) {
    const [, first, last] = /^bytes=(\d*)-(\d*)$/.exec(header || '') || [];
    if (!first && !last) return null;
    if (first && last && Number(last) < Number(first)) return null;
    // `bytes=-n` asks for the last n bytes.
    const start = first ? Number(first) : Math.max(0, size - Number(last));
    const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
    return start < size ? { start, end } : false;
}

// Whether an If-Match / If-None-Match header, a list of ETags or `*`, names this one.
const namesTag = (header, etag) => header.split(',').some((tag) => [etag, '*'].includes(tag.trim()));

// Sends an uploaded file, or the byte range asked for so an interrupted download can resume.
function sendFile(req, res, filePath, name) {
    if (res.destroyed) return;
    let fd;
    try {
        fd = fs.openSync(filePath, 'r');
    } catch {
        sendText(res, 404, 'Not found');
        return;
    }
    const closeFd = () => {
        if (fd !== null) {
            const toClose = fd;
            fd = null;
            fs.closeSync(toClose);
        }
    };
    try {
        const reply = (code, headers, body) => { // an answer without the file's bytes
            closeFd();
            if (!res.destroyed) res.writeHead(code, headers).end(body);
        };
        // Everything below describes this open file, so one deleted or replaced mid-request
        // can't have its bytes sent under another file's headers.
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isFile()) {
            closeFd();
            sendText(res, 404, 'Not found');
            return;
        }
        const size = Number(stat.size);
        // Uploads never rewrite a file, so new content under an old name gets a new ETag. There is
        // deliberately no Last-Modified: its one-second resolution would let a resume splice
        // together two files written in the same second.
        const etag = `"${stat.ino}-${stat.size}-${stat.mtimeNs}"`;
        // 'no-cache': the same name may hold a different file next time, so always ask again.
        const caching = { 'ETag': etag, 'Cache-Control': 'no-cache' };
        // Resumed downloads say which content they started with: Firefox in If-Match (refused if
        // it is gone), Chrome in If-Range (answered with the whole current file).
        const ifMatch = req.headers['if-match'];
        if (ifMatch && !namesTag(ifMatch, etag)) return reply(412, { 'Content-Length': 0 });
        // A browser checking its cached copy. This comparison ignores the weak marker.
        const ifNoneMatch = req.headers['if-none-match'];
        if (ifNoneMatch && namesTag(ifNoneMatch.replaceAll('W/', ''), etag)) return reply(304, caching);
        const isHead = req.method === 'HEAD';
        // Range is only defined for GET (RFC 9110 §14.2); HEAD answers as if none was sent.
        const ifRange = req.headers['if-range'];
        const range = !isHead && (!ifRange || ifRange === etag) ? parseRange(req.headers.range, size) : null;
        if (range === false) return reply(416, { 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });

        const type = new URL(req.url, `http://${HOST}`).searchParams.get('inline') === '1' && inlineType(name);
        // RFC 5987 filename*: a raw name with a character outside Latin-1 (ă, emoji)
        // makes Node throw ERR_INVALID_CHAR.
        // encodeURIComponent leaves ' ( ) * unescaped, but attr-char forbids them.
        const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
        const headers = {
            'Content-Type': type || 'application/octet-stream',
            'Content-Disposition': `${type ? 'inline' : 'attachment'}; filename*=UTF-8''${encoded}`,
            'Content-Length': range ? range.end - range.start + 1 : size,
            ...(range && { 'Content-Range': `bytes ${range.start}-${range.end}/${size}` }),
            'X-Content-Type-Options': 'nosniff', // never guess a type other than the one above
            'Accept-Ranges': 'bytes',
            ...caching,
        };
        if (isHead) return reply(200, headers);
        res.writeHead(range ? 206 : 200, headers);
        // pipeline destroys the read stream on client disconnect (closing the fd)
        // and handles read errors instead of letting them crash the process.
        const rs = fs.createReadStream(filePath, { fd, ...range });
        fd = null;
        stream.pipeline(rs, res, () => {});
    } catch (err) {
        closeFd();
        throw err;
    }
}

function serveStatic(req, res) {
    if (res.destroyed) return;
    let urlPath;
    try {
        urlPath = decodeURIComponent(req.url.split('?')[0]);
    } catch {
        // Turn malformed percent-escapes into 400 rather than letting them fall through as 500.
        sendText(res, 400, 'Bad URL');
        return;
    }
    if (urlPath === '/') urlPath = '/index.html';
    // Resolve inside PUBLIC and confirm it didn't escape. The trailing separator stops a
    // sibling such as `public-old/` from passing a bare prefix check.
    const filePath = path.join(PUBLIC, urlPath);
    if (!filePath.startsWith(PUBLIC + path.sep)) {
        sendText(res, 403, 'Forbidden');
        return;
    }
    let fd;
    try {
        fd = fs.openSync(filePath, 'r');
    } catch {
        sendText(res, 404, 'Not found');
        return;
    }
    const closeFd = () => {
        if (fd !== null) {
            const toClose = fd;
            fd = null;
            fs.closeSync(toClose);
        }
    };
    try {
        // Take Content-Length and bytes from the same descriptor so a file replaced mid-request
        // (e.g. during a deploy pull) can never mismatch its header length.
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) {
            closeFd();
            sendText(res, 404, 'Not found');
            return;
        }
        const headers = {
            'Content-Type': CONTENT_TYPES[path.extname(filePath)] || 'application/octet-stream',
            'Content-Length': stat.size,
        };
        if (req.method === 'HEAD') {
            closeFd();
            if (!res.destroyed) res.writeHead(200, headers).end();
            return;
        }
        res.writeHead(200, headers);
        const rs = fs.createReadStream(filePath, { fd });
        fd = null;
        stream.pipeline(rs, res, () => {});
    } catch (err) {
        closeFd();
        throw err;
    }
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
        const seq = Number(req.headers['x-clip-seq']) || 0; // 0: the sender doesn't number its edits
        const rev = applyClip(body.toString('utf8'), req.headers['x-client-id'], seq);
        res.writeHead(204, { 'X-Clip-Rev': rev }).end();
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
        res.write(clipMessage()); // send current state immediately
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
            if (stat) files.push({ name, size: stat.size, mtime: stat.mtimeMs, inline: Boolean(inlineType(name)) });
        }
        files.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
        const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
        sendJson(res, 200, { files, totalBytes, maxBytes: totalBytes + spareBytes() });
        return;
    }

    if (url.startsWith('/api/files/')) {
        const name = safeName(url.slice('/api/files/'.length));
        if (!name) {
            sendText(res, 400, 'Bad file name');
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

        if (req.method === 'GET' || req.method === 'HEAD') {
            sendFile(req, res, filePath, name);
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
    if (req.method === 'GET' || req.method === 'HEAD') {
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

            // names already within 255 bytes are stored unchanged
            const exactAscii = 'b'.repeat(251) + '.txt';
            const exactUtf8 = 'é'.repeat(125) + 'a.txt'; // 255 bytes, 130 chars
            const rExactAscii = await put(exactAscii, 'exact-ascii');
            const rExactUtf8 = await put(exactUtf8, 'exact-utf8');
            check(
                rExactAscii.status === 204 && (await rExactAscii.text()) === ''
                    && rExactUtf8.status === 204 && (await rExactUtf8.text()) === ''
                    && (await get(exactAscii)) === 'exact-ascii'
                    && (await get(exactUtf8)) === 'exact-utf8',
                'names at the 255-byte limit are stored unchanged',
            );

            // names over 255 bytes are shortened to fit while keeping the extension and empty 204
            const overAscii = 'x'.repeat(300) + '.txt';
            const overAsciiShort = 'x'.repeat(251) + '.txt';
            const rOverAscii = await put(overAscii, 'over-ascii');
            check(
                rOverAscii.status === 204 && (await rOverAscii.text()) === ''
                    && Buffer.byteLength(overAsciiShort) === 255
                    && (await get(overAsciiShort)) === 'over-ascii'
                    && (await fetch(`${base}/api/files/${encodeURIComponent(overAscii)}`)).status === 404
                    && (await fetch(`${base}/api/files/${encodeURIComponent(overAscii)}`, { method: 'DELETE' })).status === 404
                    && (await get(overAsciiShort)) === 'over-ascii',
                'overlong ASCII name is shortened with extension intact and empty 204',
            );

            // multi-byte UTF-8 names over 255 bytes (even when < 255 JS chars) never cut a character in half
            const multibyteCases = [
                ['NFC accented', 'ê'.repeat(130) + '.txt', 'ê'.repeat(125) + '.txt'],
                ['NFD accented', 'e\u0301'.repeat(90) + '.txt', 'e\u0301'.repeat(83) + '.txt'],
                ['emoji', '📷'.repeat(70) + '.jpg', '📷'.repeat(62) + '.jpg'],
                ['flag emoji', 'aaaa' + '🇷🇴'.repeat(40) + '.png', 'aaaa' + '🇷🇴'.repeat(30) + '.png'],
                ['ZWJ emoji', 'xx' + '👨‍👩‍👧‍👦'.repeat(12) + '.png', 'xx' + '👨‍👩‍👧‍👦'.repeat(9) + '.png'],
                ['Hebrew', 'ש'.repeat(130) + '.pdf', 'ש'.repeat(125) + '.pdf'],
                ['Hebrew with niqqud', 'שָׁ'.repeat(50) + '.txt', 'שָׁ'.repeat(41) + '.txt'],
            ];
            for (const [label, uploaded, expected] of multibyteCases) {
                const res = await put(uploaded, label);
                const dlRes = await fetch(`${base}/api/files/${encodeURIComponent(expected)}`);
                const dlName = decodeURIComponent((dlRes.headers.get('content-disposition') || '').split("''")[1] || '');
                check(
                    res.status === 204 && (await res.text()) === ''
                        && Buffer.byteLength(expected) <= 255
                        && !expected.includes('\uFFFD')
                        && dlRes.status === 200 && (await dlRes.text()) === label && dlName === expected,
                    `overlong ${label} name shortens on whole character boundaries`,
                );
            }

            // two different long names that shorten to the same name both survive (sequential and simultaneous)
            const rCol1 = await put('c'.repeat(260) + 'A.txt', 'first');
            const rCol2 = await put('c'.repeat(260) + 'B.txt', 'second');
            const rCol3 = await put('c'.repeat(260) + 'C.txt', 'third');
            check(
                rCol1.status === 204 && rCol2.status === 204 && rCol3.status === 204
                    && (await get('c'.repeat(251) + '.txt')) === 'first'
                    && (await get('c'.repeat(247) + ' (1).txt')) === 'second'
                    && (await get('c'.repeat(247) + ' (2).txt')) === 'third',
                'distinct overlong names that shorten alike are numbered without overwriting',
            );
            await Promise.all([
                put('d'.repeat(260) + '1.txt', 'sim1'),
                put('d'.repeat(260) + '2.txt', 'sim2'),
            ]);
            const simCol = await Promise.all([
                get('d'.repeat(251) + '.txt'),
                get('d'.repeat(247) + ' (1).txt'),
            ]);
            check(
                simCol.sort().join(',') === 'sim1,sim2',
                'simultaneous colliding overlong uploads both survive',
            );

            // names with a very long "extension" (over 32 bytes, or over 255 bytes) still shorten and deduplicate
            const longExt1 = 'title.' + 'y'.repeat(300);
            const longExt2 = 'title.' + 'y'.repeat(300) + '2';
            const longUtf8Ext = 'z'.repeat(240) + '.' + 'é'.repeat(20); // 41-byte ext (> 32)
            const maxKeptExt = 'k'.repeat(250) + '.' + 'e'.repeat(31); // 32-byte ext (kept)
            check(
                (await put(longExt1, 'le1')).status === 204
                    && (await put(longExt2, 'le2')).status === 204
                    && (await get('title.' + 'y'.repeat(249))) === 'le1'
                    && (await get('title.' + 'y'.repeat(245) + ' (1)')) === 'le2'
                    && (await put(longUtf8Ext, 'lue')).status === 204
                    && (await get('z'.repeat(240) + '.' + 'é'.repeat(7))) === 'lue'
                    && (await put(maxKeptExt, 'mke')).status === 204
                    && (await get('k'.repeat(223) + '.' + 'e'.repeat(31))) === 'mke',
                'overlong names with very long extensions shorten cleanly',
            );

            // safeName boundary holds for overlong names: bad chars past byte 255 are still rejected,
            // and leading dots or giant combining sequences never shorten to `.`, `..`, or empty
            for (const [label, bad] of [
                ['trailing /..', 'a'.repeat(300) + '%2F..%2Fevil.txt'],
                ['leading ../', '..%2F' + 'a'.repeat(300) + '.txt'],
                ['trailing backslash', 'a'.repeat(300) + '%5Cevil.txt'],
                ['trailing NUL', 'a'.repeat(300) + '%00.txt'],
            ]) {
                check(
                    (await fetch(`${base}/api/files/${bad}`, { method: 'PUT', body: 'x' })).status === 400,
                    `overlong unsafe name rejected (${label})`,
                );
            }
            const dotLead = '..' + 'p'.repeat(300) + '.txt';
            const dotLeadNoExt = '..' + 'q'.repeat(300);
            const zalgoDot = '..a' + '\u0301'.repeat(200);
            const zalgoExt = 'a' + '\u0301'.repeat(200) + '.txt';
            check(
                (await put(dotLead, 'dotlead')).status === 204
                    && (await get('..' + 'p'.repeat(249) + '.txt')) === 'dotlead'
                    && (await put(dotLeadNoExt, 'dotlead2')).status === 204
                    && (await get('..' + 'q'.repeat(253))) === 'dotlead2'
                    && (await put(zalgoDot, 'zalgo1')).status === 204
                    && (await get('..a' + '\u0301'.repeat(126))) === 'zalgo1'
                    && (await put(zalgoExt, 'zalgo2')).status === 204
                    && (await get('a' + '\u0301'.repeat(125) + '.txt')) === 'zalgo2'
                    && fs.readdirSync(UPLOADS).every((f) => isSafeName(f) && Buffer.byteLength(f) <= MAX_NAME_BYTES)
                    && !fs.readdirSync(DATA).some((f) => f.endsWith('.tmp')),
                'shortened overlong dot-prefixed and combining-mark names stay safe with no temp left behind',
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

            // every version of the text is numbered: the number is the stream message's SSE
            // id, and its data stays a plain JSON string for pages running an older script
            const listen = async () => {
                const abort = new AbortController();
                const res = await fetch(`${base}/api/clip/stream`, { signal: abort.signal });
                const reader = res.body.getReader();
                let buffer = '';
                const next = async () => {
                    while (!buffer.includes('\n\n')) buffer += Buffer.from((await reader.read()).value);
                    const end = buffer.indexOf('\n\n') + 2;
                    const [, rev, data] = /^id: (\d+)\ndata: (.*)\n\n$/.exec(buffer.slice(0, end)) || [];
                    buffer = buffer.slice(end);
                    return { rev: Number(rev), text: data && JSON.parse(data) };
                };
                return { next, close: () => abort.abort() };
            };
            const send = async (client, seq, body) => {
                const headers = { 'X-Client-Id': client, ...(seq && { 'X-Clip-Seq': seq }) };
                const res = await fetch(`${base}/api/clip`, { method: 'POST', headers, body });
                return { status: res.status, rev: Number(res.headers.get('x-clip-rev')) };
            };
            const listener = await listen();
            await listener.next();

            const first = await send('A', 1, 'note');
            const pushed = await listener.next();
            check(
                first.status === 204 && first.rev > 0 && pushed.rev === first.rev && pushed.text === 'note',
                'each version of the text is numbered, in the reply and in the stream',
            );
            const later = await send('B', 1, 'note + more');
            check(later.rev > first.rev && (await listener.next()).rev === later.rev, 'a later edit gets a higher number');

            // A never saw its reply and sends again: applying that would undo B's edit
            const resent = await send('A', 1, 'note');
            check(
                resent.status === 204 && resent.rev === first.rev && (await clip()) === 'note + more',
                'a resend of an applied edit is not applied over a later one',
            );
            const newer = await send('A', 2, 'note, and more from A');
            check(
                newer.rev > later.rev && (await listener.next()).text === 'note, and more from A',
                'the same page\'s newer edit is applied, and the refused resend was never pushed',
            );
            await send('B', 2, 'B again');
            await send('A', 1, 'note');
            check((await clip()) === 'B again', 'an old request arriving late is not applied either');
            await send('old', 0, 'from an old page');
            await send('B', 3, 'B once more');
            await send('old', 0, 'from an old page');
            check((await clip()) === 'from an old page', 'a sender that does not number its edits is always applied');
            listener.close();

            // a restart (every deploy) forgets everything that is only in memory
            const restart = async () => {
                await new Promise((resolve) => setTimeout(resolve, 5)); // the clock has to move on
                clipText = '';
                clipRev = 0;
                applied.clear();
                loadClip();
                const after = await listen();
                const message = await after.next();
                after.close();
                return message;
            };
            const beforeRestart = await send('A', 3, 'before the restart');
            const lastBeforeRestart = await send('B', 4, 'B before the restart');
            const restarted = await restart();
            check(
                restarted.text === 'B before the restart' && restarted.rev > lastBeforeRestart.rev,
                'after a restart the text is still there and numbered higher than before',
            );
            const resentAfter = await send('A', 3, 'before the restart');
            check(
                resentAfter.rev === beforeRestart.rev && (await clip()) === 'B before the restart',
                'a resend is still recognised after a restart',
            );
            clipRev = Date.now() + 1e9;
            const ahead = await send('A', 4, 'saved while the clock was ahead');
            check((await restart()).rev > ahead.rev, 'numbering does not go back when the clock does');
            fs.writeFileSync(STATE_FILE, 'not json');
            check(
                (await restart()).text === 'saved while the clock was ahead',
                'a damaged state file does not stop the start',
            );

            // the list is bounded, and it is the longest idle page that drops off
            for (let i = 0; i < APPLIED_MAX; i++) applied.set(`idle-${i}`, [1, 1]);
            await send('newest', 1, 'from the newest page');
            await send('B', 5, 'B on top');
            await send('newest', 1, 'from the newest page');
            check(
                applied.size === APPLIED_MAX && !applied.has('idle-0') && (await clip()) === 'B on top',
                'a full list of applied edits drops the longest idle page, not the newest',
            );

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

            // a read error during a download must not crash the server
            await put('broken-download.bin', 'content');
            const origCreateReadStream = fs.createReadStream;
            let readFailed = false;
            fs.createReadStream = (p, opts) => {
                const rs = origCreateReadStream(p, opts);
                if (p === path.join(UPLOADS, 'broken-download.bin')) {
                    rs._read = () => { readFailed = true; rs.destroy(new Error('read failed')); };
                }
                return rs;
            };
            try {
                await fetch(`${base}/api/files/broken-download.bin`).then((r) => r.arrayBuffer()).catch(() => {});
            } finally {
                fs.createReadStream = origCreateReadStream;
            }
            check(readFailed && (await fetch(`${base}/api/clip`)).ok, 'server survives a file read error during download');

            // `?inline=1` shows allow-listed types in the browser. Files share the API's origin,
            // so anything that could run a script there has to stay an opaque attachment.
            const fileUrl = (name, query = '') => `${base}/api/files/${encodeURIComponent(name)}${query}`;
            const remove = (name) => fetch(fileUrl(name), { method: 'DELETE' });
            const view = async (name, query = '?inline=1') => {
                await put(name, '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
                const res = await fetch(fileUrl(name, query));
                await res.arrayBuffer();
                await remove(name);
                return {
                    type: res.headers.get('content-type'),
                    disposition: res.headers.get('content-disposition').split(';')[0],
                    nosniff: res.headers.get('x-content-type-options') === 'nosniff',
                };
            };
            const viewable = {
                'photo.JPG': 'image/jpeg', 'photo.jpeg': 'image/jpeg', 'shot.png': 'image/png', 'pic.heic': 'image/heic',
                'doc.pdf': 'application/pdf', 'note.txt': 'text/plain; charset=utf-8',
                'data.json': 'text/plain; charset=utf-8', 'clip.mp4': 'video/mp4', 'song.mp3': 'audio/mpeg',
            };
            for (const [name, type] of Object.entries(viewable)) {
                const v = await view(name);
                check(v.type === type && v.disposition === 'inline' && v.nosniff, `${name} is shown in the browser as ${type}`);
            }
            const scriptable = [
                'page.html', 'PAGE.HTM', 'drawing.svg', 'drawing.SVGZ', 'page.xhtml', 'feed.xml', 'app.js',
                'photo.jpg.html', 'noextension',
            ];
            for (const name of scriptable) {
                const v = await view(name);
                check(
                    v.type === 'application/octet-stream' && v.disposition === 'attachment' && v.nosniff,
                    `${name} stays a download with ?inline=1`,
                );
            }
            const plain = await view('photo.jpg', '');
            check(
                plain.type === 'application/octet-stream' && plain.disposition === 'attachment',
                'without ?inline=1 a photo still downloads',
            );
            await put('flag.png', 'x');
            await put('flag.svg', 'x');
            const flagged = (await (await fetch(`${base}/api/files`)).json()).files;
            check(
                flagged.find((f) => f.name === 'flag.png').inline === true
                    && flagged.find((f) => f.name === 'flag.svg').inline === false,
                'file list says which files can be viewed',
            );

            // single byte ranges, so an interrupted download can resume
            const data = crypto.randomBytes(1000);
            await put('range.bin', data);
            const ranged = async (range, extra = {}, name = 'range.bin') => {
                const res = await fetch(fileUrl(name), { headers: { ...(range && { Range: range }), ...extra } });
                return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
            };
            const whole = await ranged();
            const etag = whole.headers.get('etag');
            check(
                whole.status === 200 && whole.headers.get('accept-ranges') === 'bytes' && /^"[^"]+"$/.test(etag || ''),
                'download offers ranges and a strong ETag',
            );
            const slices = [
                ['bytes=0-99', 0, 99], ['bytes=900-', 900, 999], ['bytes=-10', 990, 999],
                ['bytes=900-5000', 900, 999], ['bytes=-5000', 0, 999], ['bytes=999-999', 999, 999],
            ];
            for (const [range, start, end] of slices) {
                const r = await ranged(range);
                check(
                    r.status === 206 && r.headers.get('content-range') === `bytes ${start}-${end}/1000`
                        && r.headers.get('content-length') === String(end - start + 1)
                        && r.headers.get('etag') === etag && r.body.equals(data.subarray(start, end + 1)),
                    `${range} answers 206 with exactly those bytes`,
                );
            }
            for (const range of ['bytes=1000-', 'bytes=2000-3000', 'bytes=-0']) {
                const r = await ranged(range);
                check(r.status === 416 && r.headers.get('content-range') === 'bytes */1000', `${range} is refused with 416`);
            }
            for (const range of ['bytes=5-2', 'bytes=abc', 'bytes=-', 'bytes=0-1,4-5', 'items=0-1']) {
                const r = await ranged(range);
                check(r.status === 200 && r.body.equals(data), `${range} is ignored and the whole file sent`);
            }
            await put('empty.bin', '');
            const empty = await ranged(null, {}, 'empty.bin');
            check(
                empty.status === 200 && empty.body.length === 0 && (await ranged('bytes=0-', {}, 'empty.bin')).status === 416,
                'empty file downloads, and has no range to give',
            );

            // Chrome resumes with If-Range, Firefox with If-Match
            const resumed = await ranged('bytes=500-', { 'If-Range': etag });
            check(resumed.status === 206 && resumed.body.equals(data.subarray(500)), 'If-Range with the current ETag resumes');
            check((await ranged('bytes=500-', { 'If-Match': etag })).status === 206, 'If-Match with the current ETag resumes');
            // a date can't tell apart two files written in the same second, so it never matches
            check(
                (await ranged('bytes=500-', { 'If-Range': new Date().toUTCString() })).status === 200,
                'If-Range with a date sends the whole file',
            );

            // same name and size, new content: a resume must not splice the two together
            const other = crypto.randomBytes(1000);
            await remove('range.bin');
            check((await ranged('bytes=500-', { 'If-Range': etag })).status === 404, 'deleted file cannot be resumed');
            await put('range.bin', other);
            const replaced = await ranged('bytes=500-', { 'If-Range': etag });
            check(
                replaced.status === 200 && replaced.body.equals(other) && replaced.headers.get('etag') !== etag,
                'If-Range against a replaced file sends the whole new one',
            );
            check((await ranged('bytes=500-', { 'If-Match': etag })).status === 412, 'If-Match against a replaced file is refused');
            const current = replaced.headers.get('etag');
            for (const tags of ['*', `"stale", ${current}`]) {
                check((await ranged('bytes=500-', { 'If-Match': tags })).status === 206, `If-Match accepts ${tags}`);
            }

            // a browser re-checking its cached copy gets no body back
            for (const tags of [current, `W/${current}`, `"stale", ${current}`, '*']) {
                const r = await ranged(null, { 'If-None-Match': tags });
                check(
                    r.status === 304 && r.body.length === 0 && r.headers.get('etag') === current,
                    `If-None-Match ${tags} answers 304`,
                );
            }
            const stale = await ranged(null, { 'If-None-Match': etag });
            check(stale.status === 200 && stale.body.equals(other), 'If-None-Match with an old ETag sends the new file');

            // answers without a body must still close the file
            const { openSync, closeSync } = fs;
            const opened = [];
            const closed = [];
            fs.openSync = (...args) => { const fd = openSync(...args); opened.push(fd); return fd; };
            fs.closeSync = (fd) => { closed.push(fd); closeSync(fd); };
            try {
                await ranged('bytes=5000-');
                await ranged(null, { 'If-Match': '"stale"' });
                await ranged(null, { 'If-None-Match': current });
            } finally {
                Object.assign(fs, { openSync, closeSync });
            }
            check(opened.length === 3 && opened.join() === closed.join(), '416, 412 and 304 replies close the file');

            // replaced just before the bytes are read: headers and body still come from one file
            await put('swap.bin', 'old content');
            const swapPath = path.join(UPLOADS, 'swap.bin');
            let swapped = false;
            fs.createReadStream = (p, opts) => {
                if (!swapped && p === swapPath) {
                    swapped = true;
                    fs.unlinkSync(p);
                    fs.writeFileSync(p, 'NEW CONTENT, LONGER');
                }
                return origCreateReadStream(p, opts);
            };
            let swapBody;
            try {
                swapBody = await get('swap.bin');
            } finally {
                fs.createReadStream = origCreateReadStream;
            }
            check(swapped && swapBody === 'old content', 'a file replaced mid-request is served whole from the old one');

            // HEAD answers with the same status and headers as GET, without a body,
            // closing descriptors without reading the file (Range is ignored per RFC 9110 §14.2)
            const rawRequest = (method, reqPath, reqHeaders = {}) => new Promise((resolve, reject) => {
                const sock = net.connect(server.address().port, HOST, () => {
                    const lines = [
                        `${method} ${reqPath} HTTP/1.1`,
                        `Host: ${HOST}`,
                        'Connection: close',
                        ...Object.entries(reqHeaders).map(([k, v]) => `${k}: ${v}`),
                        '',
                        '',
                    ];
                    sock.write(lines.join('\r\n'));
                });
                const chunks = [];
                sock.setTimeout(2000, () => sock.destroy(new Error(`timeout on ${method} ${reqPath}`)));
                sock.on('data', (c) => chunks.push(c));
                sock.on('error', reject);
                sock.on('end', () => {
                    const raw = Buffer.concat(chunks);
                    const sep = raw.indexOf('\r\n\r\n');
                    if (sep === -1) { reject(new Error(`malformed response on ${method} ${reqPath}`)); return; }
                    const lines = raw.subarray(0, sep).toString('latin1').split('\r\n');
                    const status = Number(lines[0].split(' ')[1]);
                    const headers = {};
                    for (const line of lines.slice(1)) {
                        const i = line.indexOf(':');
                        headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
                    }
                    delete headers.date;
                    resolve({ status, headers, body: raw.subarray(sep + 4) });
                });
            });
            const sameHeaders = (a, b) => {
                const keys = Object.keys(a);
                return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
            };
            const headMatchesGet = async (reqPath, reqHeaders = {}) => {
                const g = await rawRequest('GET', reqPath, reqHeaders);
                const h = await rawRequest('HEAD', reqPath, reqHeaders);
                return {
                    get: g,
                    head: h,
                    ok: h.status === g.status && h.body.length === 0 && sameHeaders(h.headers, g.headers),
                };
            };

            const headBytes = crypto.randomBytes(256);
            await put('head-photo.jpg', headBytes);
            await put('head-page.html', '<script>alert(1)</script>');
            await put('head-ă 📷.txt', 'hello');
            await put('head-empty.bin', '');

            const headFile = await headMatchesGet('/api/files/head-photo.jpg');
            const headEtag = headFile.head.headers.etag;
            check(
                headFile.ok && headFile.head.status === 200
                    && headFile.head.headers['content-length'] === '256'
                    && headFile.head.headers['accept-ranges'] === 'bytes'
                    && /^"[^"]+"$/.test(headEtag || '')
                    && headFile.head.headers['content-disposition'] === "attachment; filename*=UTF-8''head-photo.jpg",
                'HEAD on an uploaded file matches GET headers with no body',
            );
            const headInline = await headMatchesGet('/api/files/head-photo.jpg?inline=1');
            check(
                headInline.ok && headInline.head.status === 200
                    && headInline.head.headers['content-type'] === 'image/jpeg'
                    && headInline.head.headers['content-disposition'].startsWith('inline;'),
                'HEAD with ?inline=1 matches GET headers for allow-listed files',
            );
            const headBlockedInline = await headMatchesGet('/api/files/head-page.html?inline=1');
            check(
                headBlockedInline.ok && headBlockedInline.head.status === 200
                    && headBlockedInline.head.headers['content-type'] === 'application/octet-stream'
                    && headBlockedInline.head.headers['content-disposition'].startsWith('attachment;'),
                'HEAD with ?inline=1 keeps scriptable files as attachments',
            );
            const headNonAscii = await headMatchesGet(`/api/files/${encodeURIComponent('head-ă 📷.txt')}`);
            check(headNonAscii.ok && headNonAscii.head.status === 200, 'HEAD on non-ASCII file name matches GET headers');
            const headEmpty = await headMatchesGet('/api/files/head-empty.bin');
            check(
                headEmpty.ok && headEmpty.head.status === 200 && headEmpty.head.headers['content-length'] === '0',
                'HEAD on an empty file matches GET headers with Content-Length 0',
            );

            // conditional HEAD requests
            const head304 = await headMatchesGet('/api/files/head-photo.jpg', { 'If-None-Match': headEtag });
            const head304Weak = await headMatchesGet('/api/files/head-photo.jpg', { 'If-None-Match': `W/${headEtag}` });
            const headStaleInm = await headMatchesGet('/api/files/head-photo.jpg', { 'If-None-Match': '"stale"' });
            const head412 = await headMatchesGet('/api/files/head-photo.jpg', { 'If-Match': '"stale"' });
            const headMatch = await headMatchesGet('/api/files/head-photo.jpg', { 'If-Match': headEtag });
            check(
                head304.ok && head304.head.status === 304 && head304.head.headers.etag === headEtag
                    && head304Weak.ok && head304Weak.head.status === 304
                    && headStaleInm.ok && headStaleInm.head.status === 200
                    && head412.ok && head412.head.status === 412
                    && headMatch.ok && headMatch.head.status === 200,
                'conditional HEAD requests (304, 412, matching/stale ETags) match GET',
            );

            // Range is ignored for HEAD (valid, unsatisfiable and empty-file ranges all answer as plain HEAD)
            for (const [label, reqPath, reqHeaders, expected] of [
                ['valid range', '/api/files/head-photo.jpg', { Range: 'bytes=0-3' }, headFile.head],
                ['valid range with If-Range', '/api/files/head-photo.jpg', { Range: 'bytes=0-3', 'If-Range': headEtag }, headFile.head],
                ['unsatisfiable range', '/api/files/head-photo.jpg', { Range: 'bytes=99999-' }, headFile.head],
                ['empty-file range', '/api/files/head-empty.bin', { Range: 'bytes=0-' }, headEmpty.head],
            ]) {
                const hr = await rawRequest('HEAD', reqPath, reqHeaders);
                check(
                    hr.status === 200 && hr.body.length === 0
                        && !('content-range' in hr.headers)
                        && sameHeaders(hr.headers, expected.headers),
                    `HEAD ignores ${label}`,
                );
            }
            const headRange412 = await rawRequest('HEAD', '/api/files/head-photo.jpg', { Range: 'bytes=0-3', 'If-Match': '"stale"' });
            check(headRange412.status === 412 && headRange412.body.length === 0, 'HEAD with Range still enforces If-Match');

            // missing files, directories, static page and path checks on HEAD
            const headMissing = await headMatchesGet('/api/files/no-such-file.bin');
            check(headMissing.ok && headMissing.head.status === 404, 'HEAD on missing file matches GET 404');
            const headDir = path.join(UPLOADS, 'head-dir');
            fs.mkdirSync(headDir);
            let headDirRes;
            const dirOpened = [];
            const dirClosed = [];
            const { openSync: dirOrigOpen, closeSync: dirOrigClose } = fs;
            fs.openSync = (...args) => { const fd = dirOrigOpen(...args); dirOpened.push(fd); return fd; };
            fs.closeSync = (fd) => { dirClosed.push(fd); dirOrigClose(fd); };
            try {
                headDirRes = await headMatchesGet('/api/files/head-dir');
            } finally {
                Object.assign(fs, { openSync: dirOrigOpen, closeSync: dirOrigClose });
                fs.rmdirSync(headDir);
            }
            check(
                headDirRes.ok && headDirRes.head.status === 404 && dirOpened.join() === dirClosed.join(),
                'HEAD on non-file entry matches GET 404 without leaking a descriptor',
            );

            const indexSize = String(fs.statSync(path.join(PUBLIC, 'index.html')).size);
            const headPage = await headMatchesGet('/');
            const headScript = await headMatchesGet('/script.js');
            const headStatic404 = await headMatchesGet('/no-such-page');
            check(
                headPage.ok && headPage.head.status === 200
                    && headPage.head.headers['content-type'] === 'text/html; charset=utf-8'
                    && headPage.head.headers['content-length'] === indexSize
                    && headScript.ok && headScript.head.status === 200
                    && headStatic404.ok && headStatic404.head.status === 404,
                'HEAD on the page, static assets and missing static paths matches GET headers with no body',
            );

            const headBadFile = await headMatchesGet('/api/files/..%2f..%2fserver.js');
            const headBadEscape = await headMatchesGet('/api/files/%E0%A4%A');
            const headStaticEscape = await headMatchesGet('/..%2fserver.js');
            const headMalformed = await headMatchesGet('/%E0%A4%A');
            check(
                headBadFile.ok && headBadFile.head.status === 400
                    && headBadEscape.ok && headBadEscape.head.status === 400
                    && headStaticEscape.ok && headStaticEscape.head.status === 403
                    && headMalformed.ok && headMalformed.head.status === 400,
                'HEAD enforces the same safeName and static path checks as GET',
            );

            // HEAD must close the file descriptor without reading bytes, including when the client disconnects
            {
                const { openSync: origOpen, closeSync: origClose, createReadStream: origStream, read: origRead, readSync: origReadSync } = fs;
                const headOpened = [];
                const headClosed = [];
                let readOrStreamed = false;
                let destroyOnOpen = null;
                const headCases = [
                    ['/api/files/head-photo.jpg'],
                    ['/api/files/head-photo.jpg?inline=1'],
                    ['/api/files/head-photo.jpg', { Range: 'bytes=0-3' }],
                    ['/api/files/head-photo.jpg', { 'If-None-Match': headEtag }],
                    ['/api/files/head-photo.jpg', { 'If-Match': '"stale"' }],
                    ['/'],
                ];
                const disconnectPaths = ['/api/files/head-photo.jpg', '/'];
                fs.openSync = (...args) => {
                    const fd = origOpen(...args);
                    headOpened.push(fd);
                    if (destroyOnOpen) {
                        const target = destroyOnOpen;
                        destroyOnOpen = null;
                        target.destroy();
                    }
                    return fd;
                };
                fs.closeSync = (fd) => { headClosed.push(fd); origClose(fd); };
                fs.createReadStream = (...args) => { readOrStreamed = true; return origStream(...args); };
                fs.read = (...args) => { readOrStreamed = true; return origRead(...args); };
                fs.readSync = (...args) => { readOrStreamed = true; return origReadSync(...args); };
                try {
                    for (const [reqPath, reqHeaders] of headCases) {
                        await rawRequest('HEAD', reqPath, reqHeaders);
                    }

                    // simulate a disconnect right after openSync returns the fd (for both files and static)
                    for (const reqPath of disconnectPaths) {
                        await new Promise((resolve) => {
                            let settled = false;
                            let sock = null;
                            const done = () => {
                                if (settled) return;
                                settled = true;
                                clearTimeout(timer);
                                if (sock && !sock.destroyed) sock.destroy();
                                resolve();
                            };
                            const timer = setTimeout(done, 2000);
                            server.prependOnceListener('request', (req, res) => {
                                destroyOnOpen = res;
                                res.once('close', done);
                            });
                            sock = net.connect(server.address().port, HOST, () => {
                                sock.write(`HEAD ${reqPath} HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`);
                            });
                            sock.on('error', () => {});
                            sock.on('close', done);
                        });
                    }
                } finally {
                    Object.assign(fs, { openSync: origOpen, closeSync: origClose, createReadStream: origStream, read: origRead, readSync: origReadSync });
                }
                check(
                    headOpened.length === headCases.length + disconnectPaths.length
                        && headOpened.join() === headClosed.join()
                        && !readOrStreamed,
                    'HEAD closes every file descriptor without reading bytes, including on client disconnect',
                );
            }

            // HEAD /api/clip/stream must not open an SSE stream or register a client
            const headStream = await rawRequest('HEAD', '/api/clip/stream?clientId=head-probe');
            check(
                headStream.status === 404 && headStream.body.length === 0 && sseClients.size === 0,
                'HEAD /api/clip/stream answers 404 without registering an SSE client',
            );

            // other methods stay unchanged
            const postFile = await fetch(`${base}/api/files/head-photo.jpg`, { method: 'POST', body: 'nope' });
            const postRoot = await fetch(`${base}/`, { method: 'POST', body: 'nope' });
            const intact = Buffer.from(await (await fetch(`${base}/api/files/head-photo.jpg`)).arrayBuffer());
            check(
                postFile.status === 404 && (await postFile.text()) === 'Not found'
                    && postRoot.status === 404 && (await postRoot.text()) === 'Not found'
                    && intact.equals(headBytes),
                'POST on files and root still answers 404 without modifying files',
            );

            console.log('\nAll self-tests passed.');
            finish(0);
        } catch (err) {
            console.error('Self-test error:', err);
            finish(1);
        }
    }));
}
