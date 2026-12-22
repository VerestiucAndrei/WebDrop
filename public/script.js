// WebDrop frontend — talks to the self-hosted server over fetch + SSE (no auth; access is the tailnet).

// Unique per-browser id so the server can skip echoing our own text edits back.
const clientId = crypto.randomUUID();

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

// ---- Text sync ----
// The box holds unsent text while `version` is ahead of `savedVersion`. Until the server
// confirms it, incoming text never replaces it: unsent local text wins.
let version = 0;
let savedVersion = 0;
let saving = false;
let saveTimer;
let awaitingSnapshot = false; // from a (re)connect until the stream's first message

function scheduleSave(delay) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, delay);
}

function endSnapshotWait() {
    if (!awaitingSnapshot) return;
    awaitingSnapshot = false;
    scheduleSave(200); // confirms a send made while waiting; does nothing if all is saved
}

// One POST at a time: parallel ones could arrive in the wrong order.
async function save() {
    if (saving || version === savedVersion) return;
    saving = true;
    clearTimeout(saveTimer); // this send covers whatever that timer was for
    const sentVersion = version;
    let ok = false;
    try {
        const res = await fetch('/api/clip', {
            method: 'POST',
            headers: { 'X-Client-Id': clientId },
            body: textArea.value,
            // A stalled mobile connection would otherwise block every later save. The extra
            // time per character lets a big paste finish on a slow link. `?.` because
            // Safari < 16 has no timeout(), and throwing here would mean never sending.
            signal: AbortSignal.timeout?.(30000 + Math.ceil(textArea.value.length / 10)),
        });
        ok = res.ok;
    } catch {
        // Unreachable or timed out; retried below.
    }
    saving = false;
    // A connection's first message can be older than this send and, if large, still be
    // downloading, so the text stays unsent until that message has been refused. Don't
    // repeat it meanwhile: every repeat would overwrite other devices' edits.
    if (ok && awaitingSnapshot && version === sentVersion) return; // endSnapshotWait() resumes
    if (ok && !awaitingSnapshot) savedVersion = sentVersion;
    if (version !== savedVersion) scheduleSave(ok ? 200 : 2000);
}

// Debounced so we POST once typing pauses, not per keystroke.
textArea.addEventListener('input', () => {
    version++;
    scheduleSave(200);
});

// ---- Copy and links ----
const copyButton = document.getElementById('copyButton');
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
    clearTimeout(copyLabelTimer);
    copyLabelTimer = setTimeout(() => copyButton.textContent = 'Copy', 1500);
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

function setDisconnected() {
    connectionStatus.textContent = 'Reconnecting…';
    connectionStatus.classList.add('disconnected');
    connectionStatus.hidden = false;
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
        endSnapshotWait();
        const incoming = JSON.parse(e.data);
        if (textArea.value === incoming) return;
        if (version !== savedVersion) {
            // Refused. Counting it as a change makes a POST already in flight send again,
            // in case the server took this write after ours.
            version++;
            return;
        }
        const { selectionStart, selectionEnd } = textArea;
        textArea.value = incoming;
        // ponytail: naive caret restore — clamps to new length, doesn't re-map offsets
        // across the edit. Fine for a personal 2-device tool; diff-remap if it annoys.
        textArea.setSelectionRange(
            Math.min(selectionStart, incoming.length),
            Math.min(selectionEnd, incoming.length)
        );
        showLinks(); // assigning .value fires no input event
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
        connectionStatus.hidden = true;
        connectionStatus.textContent = '';
        connectionStatus.classList.remove('disconnected');
        awaitingSnapshot = true;
        loadFiles();
        save(); // the server is reachable again, so don't wait for the retry timer
    };
    es.onerror = () => {
        if (es !== stream) return;
        endSnapshotWait(); // a dropped connection's first message can't arrive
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

connect();

// ---- Files ----
window.deleteFile = function (fileName) {
    if (!confirm(`Are you sure you want to delete ${fileName}?`)) return;

    // No success message: the server's `files` event removes the row on every open page.
    fetch('/api/files/' + encodeURIComponent(fileName), { method: 'DELETE' })
        .then((res) => {
            if (!res.ok) throw new Error('delete failed');
        })
        .catch((err) => alert("Error deleting: " + err.message));
};

window.loadFiles = function () {
    const fileListContainer = document.getElementById('fileList');

    const loadingMessage = document.createElement('li');
    loadingMessage.textContent = "Loading files";
    fileListContainer.replaceChildren(loadingMessage);

    fetch('/api/files').then((res) => res.json()).then((data) => {
        fileListContainer.removeChild(loadingMessage);

        // Update usage bar from the same response (no separate counter).
        updateUsage(data.totalBytes, data.maxBytes);

        if (data.files.length === 0) {
            const emptyMessage = document.createElement('li');
            emptyMessage.textContent = "No files uploaded";
            fileListContainer.appendChild(emptyMessage);
            return;
        }

        data.files.forEach((file) => {
            const line = document.createElement('li');
            line.className = 'file-row';

            const fileUrl = '/api/files/' + encodeURIComponent(file.name);

            const nameSpan = document.createElement('span');
            nameSpan.className = 'file-name';
            const meta = Number.isFinite(file.mtime)
                ? `${formatSize(file.size)} · ${formatDate(file.mtime)}`
                : formatSize(file.size);
            const nameLink = document.createElement('a');
            nameLink.href = fileUrl + '?inline=1';
            nameLink.textContent = file.name;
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
            deleteButton.onclick = () => window.deleteFile(file.name);

            buttonGroup.appendChild(downloadButton);
            buttonGroup.appendChild(deleteButton);

            line.appendChild(nameSpan);
            line.appendChild(buttonGroup);
            fileListContainer.appendChild(line);
        });
    }).catch((err) => {
        loadingMessage.textContent = "Error loading files: " + err.message;
    });
};

window.uploadFile = function () {
    const fileInput = document.getElementById('filePicker');
    const statusText = document.getElementById('status');
    const file = fileInput.files[0];

    if (!file) return alert("Pick a file first!");

    // XMLHttpRequest (not fetch) so we get upload progress for the status text.
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', '/api/files/' + encodeURIComponent(file.name));

    xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
            const progress = (e.loaded / e.total) * 100;
            statusText.innerText = `Uploading: ${Math.round(progress)}%`;
        }
    };

    xhr.onload = () => {
        if (xhr.status === 204) {
            // Status line only: a blocking alert() would also pause the SSE handler,
            // so the new file wouldn't appear in the list until it was dismissed.
            statusText.innerText = "Upload complete";
            fileInput.value = "";
        } else {
            statusText.innerText = "Error: " + (xhr.responseText || xhr.status);
            if (xhr.status === 413) alert("Upload blocked: Not enough free space");
        }
    };

    xhr.onerror = () => statusText.innerText = "Error: upload failed";
    xhr.send(file);
};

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
