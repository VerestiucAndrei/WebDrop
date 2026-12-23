// WebDrop frontend — talks to the self-hosted server over fetch + SSE (no auth; access is the tailnet).

// Names this page's sends, and lets the server skip echoing its text edits back to it. A page
// that sends on what a closed one left takes over that one's id.
let clientId = crypto.randomUUID();

window.refreshApp = function () {
    const btn = document.getElementById('refreshButton');

    if (btn) {
        btn.style.opacity = "0.5";
        btn.disabled = true;
    }

    setTimeout(() => {
        window.location.href = window.location.href.split('#')[0];
    }, 50);
};

const textArea = document.getElementById('clip');

// ---- Unsent text, kept on the device ----
// Until the server confirms it, the text is also stored, one entry per page, with the client id
// and edit number it is sent with. A page opened later sends on what a closed one left, under
// the same id and number, so the server ignores what it already has.
const UNSENT = 'unsent:'; // + client id
let unstored = false; // the box holds text that storage would not take

// Storage can be full or blocked. Neither may get in the way of typing or sending.
function keepText() {
    try {
        // ponytail: rewrites the whole text on every keystroke; fine up to the few MB that fit.
        localStorage.setItem(UNSENT + clientId, JSON.stringify({ seq: version, at: Date.now(), text: textArea.value }));
        unstored = false;
    } catch {
        unstored = true;
        dropText(clientId); // an older copy must not come back in place of what's in the box now
    }
}

function dropText(id) {
    try { localStorage.removeItem(UNSENT + id); } catch {}
}

// A page holds the lock named by its id for as long as it is open, so an id whose lock can be
// had has no page left to send its text.
const releases = [];
let departures = 0; // times the page was left; that voids what it was granted before

// A signal that aborts after `ms`. Safari < 16 has no AbortSignal.timeout().
function giveUpAfter(ms) {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), ms);
    return abort.signal;
}

function lockId(id, departure, options) {
    return new Promise((resolve) => {
        navigator.locks.request('webdrop-' + id, options, (lock) => {
            // A grant that comes after the page was left is not kept: nothing would release it.
            const keep = !!lock && departure === departures;
            resolve(keep);
            return keep && new Promise((release) => releases.push(release));
        }).catch(() => resolve(false));
    });
}

// Asks for a free lock without a timer: a busy page's timer can run out before it hears of
// the grant. The wait is for a page that is just going away.
async function claim(id) {
    const departure = departures;
    return await lockId(id, departure, { ifAvailable: true })
        || lockId(id, departure, { signal: giveUpAfter(500) });
}
claim(clientId);

// A page that is left lets go at once, also if the browser keeps it for Back: engines differ
// on what happens to a kept page's locks.
window.addEventListener('pagehide', () => {
    departures++;
    releases.splice(0).forEach((release) => release());
});

// Takes over the newest text a closed page left. Older ones of closed pages are deleted: the
// newer text replaces the shared one anyway. Open pages' texts are theirs to send.
async function takeUnsent(departure) {
    // Left while waiting for its turn: claim nothing, or the restore `pageshow` started couldn't.
    if (departure !== departures) return;
    const ids = Object.keys(localStorage)
        .filter((key) => key.startsWith(UNSENT))
        .map((key) => key.slice(UNSENT.length));
    const closed = await Promise.all(ids.map((id) => claim(id)));
    if (departure !== departures) return; // left meanwhile: `pageshow` starts this again
    // Read only now: until its page is gone, a stored text may still change or be confirmed.
    const [newest, ...older] = ids.filter((_, i) => closed[i])
        .map((id) => ({ id, ...JSON.parse(localStorage.getItem(UNSENT + id)) }))
        .filter((left) => left.seq) // none if it was confirmed meanwhile
        .sort((a, b) => b.at - a.at);
    older.forEach(({ id }) => dropText(id));
    return newest;
}

// Puts that text back in the box, without waiting for the server, to be sent like any edit.
async function restore() {
    const departure = departures;
    textArea.readOnly = true; // or what is typed meanwhile would be lost to the restored text
    // Chromium grants a prerendered page no locks until it is shown: the wait below would run out.
    if (document.prerendering) {
        await new Promise((shown) => document.addEventListener('prerenderingchange', shown, { once: true }));
    }
    try {
        // One page at a time: two opening together could each take one of two leftovers, and
        // send the older one last.
        const left = await navigator.locks.request('webdrop-restore', { signal: giveUpAfter(3000) },
            () => takeUnsent(departure));
        if (left && departure === departures) {
            clientId = left.id;
            version = left.seq;
            savedVersion = version - 1;
            textArea.value = left.text;
            showLinks();
        }
    } catch {
        // Storage or locks are blocked: nothing can be restored.
    }
    // If the page was left meanwhile, the restore `pageshow` started unlocks the box.
    if (departure === departures) textArea.readOnly = false;
}

// ---- Text sync ----
// The box holds unsent text while `version` is ahead of `savedVersion`. Until the server
// confirms it, incoming text never replaces it: unsent local text wins.
let version = 0; // counts local edits; with clientId it names a send
let savedVersion = 0;
let saving = false;
let saveTimer;
// The server numbers every version of the text. `shownRev` is the one the box is up to date
// with, so a message with a lower number is late and must not replace anything.
let shownRev = 0;
let remote = null; // the stream's latest message, until the box can take it

function scheduleSave(delay) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, delay);
}

function showRemote() {
    // It waits while the box holds unsent text: the reply to that send then says whether the
    // server took this message's text before ours (drop it) or after (show it).
    if (!remote || version !== savedVersion) return;
    const { rev, text } = remote;
    remote = null;
    if (rev < shownRev) return;
    shownRev = rev;
    if (textArea.value === text) return;
    const { selectionStart, selectionEnd } = textArea;
    textArea.value = text;
    // ponytail: naive caret restore — clamps to new length, doesn't re-map offsets
    // across the edit. Fine for a personal 2-device tool; diff-remap if it annoys.
    textArea.setSelectionRange(
        Math.min(selectionStart, text.length),
        Math.min(selectionEnd, text.length)
    );
    showLinks(); // assigning .value fires no input event
}

// POSTs the box as it is now. Sends may overlap: the server applies a page's edit numbers only
// upwards, so an older one arriving late changes nothing.
async function send(leaving) {
    const sender = clientId;
    const sentVersion = version;
    const text = textArea.value;
    try {
        const res = await fetch('/api/clip', {
            method: 'POST',
            // A retry carries the same number, so if only the reply was lost the server
            // won't apply the text a second time, over other devices' later edits.
            headers: { 'X-Client-Id': sender, 'X-Clip-Seq': sentVersion },
            body: text,
            // Lets the request outlive the page. Browsers refuse that for more than 64 KiB;
            // longer text is left to the stored copy if the page does go.
            keepalive: leaving && new Blob([text]).size <= 65536,
            // A stalled mobile connection would otherwise block every later save. The extra
            // time per character lets a big paste finish on a slow link. `?.` because
            // Safari < 16 has no timeout(), and throwing here would mean never sending.
            signal: AbortSignal.timeout?.(30000 + Math.ceil(text.length / 10)),
        });
        if (!res.ok) return false;
        if (sender !== clientId) return true; // the page has started over since (see `pageshow`)
        savedVersion = Math.max(savedVersion, sentVersion);
        shownRev = Math.max(shownRev, Number(res.headers.get('X-Clip-Rev')));
        if (savedVersion === version) dropText(clientId);
        return true;
    } catch {
        return false; // unreachable or timed out
    }
}

// One POST at a time, retried until it gets through.
async function save() {
    if (saving || version === savedVersion) return;
    saving = true;
    clearTimeout(saveTimer); // this send covers whatever that timer was for
    const ok = await send();
    saving = false;
    if (version !== savedVersion) scheduleSave(ok ? 200 : 2000);
    else showRemote();
}

// The page is being hidden or closed, so send at once, even beside a send already under way.
function flush() {
    if (version !== savedVersion) send(true).then(showRemote);
}
// A hidden tab may be dropped without another event; pagehide covers closing and reloading.
window.addEventListener('pagehide', flush);
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
});

// Debounced so we POST once typing pauses, not per keystroke.
textArea.addEventListener('input', () => {
    version++;
    keepText();
    scheduleSave(200);
});

// ---- Copy and links ----
const copyButton = document.getElementById('copyButton');
const copyStatus = document.getElementById('copyStatus');
const linkList = document.getElementById('linkList');
let copyLabelTimer;
let shownLinks = '';

// writeText has to be called straight from the tap: iOS Safari refuses it after an await.
window.copyText = async function () {
    // An empty box (e.g. before the first message arrives) must not wipe the device's clipboard.
    if (!textArea.value) return;
    let label = 'Copied';
    try {
        await navigator.clipboard.writeText(textArea.value);
    } catch {
        label = 'Copy failed'; // e.g. plain http, where navigator.clipboard doesn't exist
    }
    copyButton.textContent = label;
    copyStatus.textContent = label;
    clearTimeout(copyLabelTimer);
    copyLabelTimer = setTimeout(() => {
        copyButton.textContent = 'Copy';
        copyStatus.textContent = '';
    }, 1500);
};

// http(s) only, so a `javascript:` or `data:` URL in the text never becomes a link.
// The self-test runs this function from the file's source, so it must stay self-contained.
function findLinks(text) {
    const links = new Set();
    // "](" is split apart first: it is where a Markdown link's label ends and its URL starts.
    for (const match of text.replaceAll('](', '] (').match(/https?:\/\/[^\s<>"`]+/gi) ?? []) {
        // Trim the sentence's punctuation off the end. A closing bracket stays if the URL
        // itself opened it, as in .../Foo_(bar). Brackets are counted once per URL, so a
        // long run of them can't freeze the page.
        const count = (c) => match.split(c).length - 1;
        const extra = { ')': count(')') - count('('), ']': count(']') - count('['), '}': count('}') - count('{') };
        let end = match.length;
        for (; end > 0; end--) {
            const last = match[end - 1];
            if (extra[last] > 0) extra[last]--;
            // The curly quotes are what iOS types for straight ones.
            else if (!/[.,;:!?'*‘’“”»…]/.test(last)) break;
        }
        const url = match.slice(0, end);
        if (/\/\/./.test(url)) links.add(url);
    }
    return [...links];
}

function showLinks() {
    const links = findLinks(textArea.value);
    // Rebuilding an unchanged list would drop a tap that is halfway through, e.g. while
    // another device is still typing.
    if (links.join('\n') === shownLinks) return;
    shownLinks = links.join('\n');
    linkList.hidden = links.length === 0;
    linkList.replaceChildren();
    for (const url of links) {
        const a = document.createElement('a');
        a.href = url;
        a.textContent = url;
        a.target = '_blank';
        a.rel = 'noreferrer'; // don't tell the linked site this server's address
        linkList.appendChild(document.createElement('li')).appendChild(a);
    }
}

textArea.addEventListener('input', showLinks);

const connectionStatus = document.getElementById('connectionStatus');
let stream;
let reconnectTimer;

// The indicator stays rendered (empty when all is well): screen readers often miss text that
// appears together with its live region.
function setDisconnected() {
    // onerror repeats on every retry, and rewriting the same words would announce them again.
    if (connectionStatus.classList.contains('disconnected')) return;
    connectionStatus.textContent = 'Reconnecting…';
    connectionStatus.classList.add('disconnected');
}

function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
    }, 3000);
}

// Receive remote edits (and the initial value) via Server-Sent Events.
// clientId rides in the query string, not a header: EventSource can't set headers,
// so this is the only way the server can skip echoing our own edits back to us.
// EventSource stops retrying permanently (readyState === CLOSED) on non-200 replies
// such as a proxy's 502 during a server restart, so recreate it until the server is back.
function connect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    stream?.close();

    const es = new EventSource('/api/clip/stream?clientId=' + clientId);
    stream = es;

    es.onmessage = (e) => {
        if (es !== stream) return;
        remote = { rev: Number(e.lastEventId), text: JSON.parse(e.data) };
        showRemote();
    };
    // The file list refreshes only from the server: on every upload/delete (from any
    // device, including the iOS Shortcut) and on every (re)connect, which also covers
    // iOS resuming a suspended tab and any events missed while disconnected.
    es.addEventListener('files', () => {
        if (es !== stream) return;
        loadFiles();
    });
    es.onopen = () => {
        if (es !== stream) return;
        connectionStatus.textContent = '';
        connectionStatus.classList.remove('disconnected');
        loadFiles();
        save(); // the server is reachable again, so don't wait for the retry timer
    };
    es.onerror = () => {
        if (es !== stream) return;
        setDisconnected();
        if (es.readyState === EventSource.CLOSED) scheduleReconnect();
    };
}

// Don't wait out a background-throttled timer when returning to the tab or regaining network.
window.addEventListener('online', () => {
    if (stream?.readyState === EventSource.CLOSED) connect();
});
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && stream?.readyState === EventSource.CLOSED) connect();
});

restore().then(connect); // connect() sends what was restored

// Back from the back/forward cache, where it held no lock, another page may have taken over
// this one's id and text. So it starts over as a new page does, without needing the server.
window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    // Text that was never stored can't have been taken over: carry on with it.
    if (unstored) return void claim(clientId);
    clientId = crypto.randomUUID();
    claim(clientId);
    version = savedVersion = 0;
    restore().then(connect);
});

// ---- Files ----
// Isolate a file name's text direction so an RTL name can't pull adjacent size, percentage,
// punctuation or error text into its run (or let an LTR container split its own parentheses).
function bdi(text) {
    const el = document.createElement('bdi');
    el.textContent = text;
    return el;
}

window.deleteFile = function (fileName) {
    // Plain-text equivalent of <bdi> (FSI…PDI) for the native confirm dialog.
    if (!confirm(`Are you sure you want to delete \u2068${fileName}\u2069?`)) return;

    // No success message: the server's `files` event removes the row on every open page.
    fetch('/api/files/' + encodeURIComponent(fileName), { method: 'DELETE' })
        .then((res) => {
            if (!res.ok) throw new Error('delete failed');
        })
        .catch((err) => alert("Error deleting: " + err.message));
};

const fileList = document.getElementById('fileList');
let listRequest = 0;

function listMessage(text) {
    const item = document.createElement('li');
    item.textContent = text;
    return item;
}

function fileRow(file) {
    const line = document.createElement('li');
    line.className = 'file-row';
    line.dataset.name = file.name; // how showList finds the same file again

    const fileUrl = '/api/files/' + encodeURIComponent(file.name);

    const nameSpan = document.createElement('span');
    nameSpan.className = 'file-name';
    const meta = Number.isFinite(file.mtime)
        ? `${formatSize(file.size)} · ${formatDate(file.mtime)}`
        : formatSize(file.size);
    const nameLink = document.createElement('a');
    nameLink.href = fileUrl + '?inline=1';
    nameLink.appendChild(bdi(file.name));
    // The server says which types it will show. Those open in a new tab, so this page
    // (and any unsent text) stays put; the rest download without a blank tab.
    if (file.inline) {
        nameLink.target = '_blank';
        nameLink.rel = 'noopener';
    } else {
        nameLink.download = file.name;
    }
    nameSpan.append(nameLink, ` — ${meta}`);

    const buttonGroup = document.createElement('div');
    buttonGroup.className = 'file-actions';

    const downloadButton = document.createElement('button');
    downloadButton.textContent = "Download";
    // Out of context (a screen reader's list of buttons), "Download" alone names no file.
    downloadButton.setAttribute('aria-label', `Download ${file.name}`);
    downloadButton.onclick = () => {
        // Anchor + download attr instead of window.open('_blank') so no blank
        // tab flashes; server sends Content-Disposition: attachment.
        const a = document.createElement('a');
        a.href = fileUrl;
        a.download = file.name;
        a.click();
    };

    const deleteButton = document.createElement('button');
    deleteButton.textContent = "Delete";
    deleteButton.className = 'danger';
    deleteButton.setAttribute('aria-label', `Delete ${file.name}`);
    deleteButton.onclick = () => window.deleteFile(file.name);

    buttonGroup.appendChild(downloadButton);
    buttonGroup.appendChild(deleteButton);

    line.appendChild(nameSpan);
    line.appendChild(buttonGroup);
    return line;
}

// Replacing the list's items takes focus away from a focused link or button, which drops a
// keyboard or screen reader user at the top of the page. So give it back: to the same control
// of the same file, or, if that file is gone, of the next one down, else of the nearest one
// above, else to the file picker. If nothing in a row had focus, it isn't touched.
function showList(items) {
    const focused = document.activeElement;
    const rows = [...fileList.querySelectorAll('.file-row')];
    const at = rows.findIndex((row) => row.contains(focused));
    fileList.replaceChildren(...items);
    if (at < 0) return;

    const control = [...rows[at].querySelectorAll('a, button')].indexOf(focused);
    const shown = new Map(items.map((item) => [item.dataset.name, item]));
    const row = [...rows.slice(at), ...rows.slice(0, at).reverse()]
        .map((old) => shown.get(old.dataset.name))
        .find(Boolean);
    const target = row ? row.querySelectorAll('a, button')[control] : filePicker;
    target.focus({ preventScroll: true });
}

// The old rows stay until the new ones are here, so the page neither flickers nor jumps.
window.loadFiles = function () {
    const request = ++listRequest;
    fetch('/api/files').then((res) => res.json()).then((data) => {
        if (request !== listRequest) return; // a later request's answer is the current one

        // Update usage bar from the same response (no separate counter).
        updateUsage(data.totalBytes, data.maxBytes);
        showList(data.files.length ? data.files.map(fileRow) : [listMessage("No files uploaded")]);
    }).catch((err) => {
        if (request !== listRequest) return;
        showList([listMessage("Error loading files: " + err.message), ...fileList.querySelectorAll('.file-row')]);
    });
};

// ---- Uploads ----
const statusText = document.getElementById('status');
const statusPercent = document.getElementById('statusPercent');
const filePicker = document.getElementById('filePicker');
const uploadQueue = []; // the files of the current run, kept until its last one is done
let uploading = false;

// What the disk can still take, by the server's own figures. If they can't be fetched,
// send anyway: the server refuses what doesn't fit.
async function freeBytes() {
    try {
        const res = await fetch('/api/files', { signal: AbortSignal.timeout?.(10000) });
        const { totalBytes, maxBytes } = await res.json();
        return maxBytes - totalBytes;
    } catch {
        return Infinity;
    }
}

function putFile(file, onProgress) {
    return new Promise((resolve, reject) => {
        // XMLHttpRequest (not fetch) so we get upload progress for the status text.
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', '/api/files/' + encodeURIComponent(file.name));
        let quietTicks = 0;
        xhr.upload.onprogress = (e) => {
            quietTicks = 0;
            if (e.lengthComputable) onProgress(Math.round(e.loaded / e.total * 100));
        };
        // loadend also covers an abort, a dropped connection and an unreadable file (status 0).
        xhr.onloadend = () => {
            clearInterval(stallTimer);
            if (xhr.status === 204) resolve();
            else reject(new Error(xhr.responseText || xhr.status || 'upload failed'));
        };
        xhr.send(file);
        // A dead mobile connection may never end by itself, and the whole queue waits behind
        // it, so give up after two minutes of silence (`xhr.timeout` would cap large uploads
        // instead). Counted in ticks: a single long timer would be overdue the moment a
        // suspended browser resumes, and kill an upload that was about to carry on.
        const stallTimer = setInterval(() => {
            if (++quietTicks === 12) xhr.abort();
        }, 10000);
    });
}

// Sends files one at a time. A call made during a run only lengthens its queue.
async function uploadFiles(files) {
    uploadQueue.push(...files); // copied now: the picker and the paste/drop data empty later
    if (uploading || !uploadQueue.length) return;
    uploading = true;
    const failed = [];
    // The length is read again on every pass, so files added meanwhile are sent and counted.
    for (let i = 0; i < uploadQueue.length; i++) {
        const file = uploadQueue[i];
        const showProgress = (percent) => {
            const prefix = `${i + 1} of ${uploadQueue.length}: `;
            // Screen readers announce every write to this text, so write it only when it changes.
            if (statusText.textContent !== prefix + file.name) {
                statusText.replaceChildren(prefix, bdi(file.name));
            }
            statusPercent.textContent = `, ${percent}%`;
        };
        showProgress(0);
        try {
            if (file.size > await freeBytes()) throw new Error('not enough free space');
            await putFile(file, showProgress);
        } catch (err) {
            failed.push({ name: file.name, reason: err.message });
        }
    }
    // Status line only: a blocking alert() would also pause the SSE handler.
    statusPercent.textContent = '';
    if (failed.length) {
        const parts = [`Uploaded ${uploadQueue.length - failed.length} of ${uploadQueue.length}. Failed: `];
        failed.forEach(({ name, reason }, idx) => {
            if (idx) parts.push(', ');
            parts.push(bdi(name), ` (${reason})`);
        });
        statusText.replaceChildren(...parts);
    } else {
        statusText.textContent = 'Upload complete';
    }
    uploadQueue.length = 0;
    uploading = false;
}

filePicker.addEventListener('change', () => {
    uploadFiles(filePicker.files);
    filePicker.value = ''; // so choosing the same file again still fires `change`
});

// A drag of files, as opposed to one that carries text headed for the text box.
function isFileDrag(e) {
    const { types } = e.dataTransfer;
    return types.includes('Files') && !(e.target === textArea && types.includes('text/plain'));
}

// Left alone, the browser opens a dropped file in place of the page.
document.addEventListener('dragover', (e) => {
    if (isFileDrag(e)) e.preventDefault();
});
document.addEventListener('drop', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    uploadFiles(e.dataTransfer.files);
});

document.addEventListener('paste', (e) => {
    const { types, files } = e.clipboardData;
    // Some apps add a picture of the copied text to the clipboard: that pastes as text.
    if (types.includes('text/plain') || !files.length) return;
    e.preventDefault();
    uploadFiles(files);
});

// Human-readable byte count for the file list.
function formatSize(bytes) {
    const units = ['B', 'KB', 'MB', 'GB'];
    let n = bytes, i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}

// Human-readable upload date; includes the year only for files from another year.
function formatDate(ms) {
    const d = new Date(ms);
    const opts = { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' };
    if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
    return d.toLocaleString(undefined, opts);
}

// Update the usage bar. maxBytes = used + what the disk can still take, so it moves
// with real free space rather than a fixed cap.
function updateUsage(totalBytes, maxBytes) {
    document.getElementById('usageStat').innerText = formatSize(totalBytes);
    document.getElementById('usageMax').innerText = formatSize(maxBytes);
    document.getElementById('usageBar').style.width = (maxBytes ? totalBytes / maxBytes * 100 : 100) + "%";
}
