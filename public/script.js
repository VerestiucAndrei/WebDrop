// WebDrop frontend — talks to the self-hosted server over fetch + SSE (no auth; access is the tailnet).

// Unique per-browser id so the server can skip echoing our own text edits back.
const clientId = crypto.randomUUID();

// Refresh page function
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
// Push local edits (debounced so we POST once typing pauses, not per keystroke).
let saveTimer;
textArea.addEventListener('input', () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        fetch('/api/clip', {
            method: 'POST',
            headers: { 'X-Client-Id': clientId },
            body: textArea.value,
        });
    }, 200);
});

// Receive remote edits (and the initial value) via Server-Sent Events.
// clientId rides in the query string, not a header: EventSource can't set headers,
// so this is the only way the server can skip echoing our own edits back to us.
const stream = new EventSource('/api/clip/stream?clientId=' + clientId);
stream.onmessage = (e) => {
    const incoming = JSON.parse(e.data);
    if (textArea.value === incoming) return;
    const { selectionStart, selectionEnd } = textArea;
    textArea.value = incoming;
    // ponytail: naive caret restore — clamps to new length, doesn't re-map offsets
    // across the edit. Fine for a personal 2-device tool; diff-remap if it annoys.
    textArea.setSelectionRange(
        Math.min(selectionStart, incoming.length),
        Math.min(selectionEnd, incoming.length)
    );
};
// The file list refreshes only from the server: on every upload/delete (from any
// device, including the iOS Shortcut) and on every (re)connect, which also covers
// iOS resuming a suspended tab and any events missed while disconnected.
stream.addEventListener('files', () => loadFiles());
stream.onopen = () => loadFiles();

// ---- Files ----
window.deleteFile = function (fileName) {
    if (!confirm(`Are you sure you want to delete ${fileName}?`)) return;

    fetch('/api/files/' + encodeURIComponent(fileName), { method: 'DELETE' })
        .then((res) => {
            if (!res.ok) throw new Error('delete failed');
            alert("File deleted successfully");
        })
        .catch((err) => alert("Error deleting: " + err.message));
};

window.loadFiles = function () {
    const fileListContainer = document.getElementById('fileList');

    // Clear the list
    while (fileListContainer.firstChild) {
        fileListContainer.removeChild(fileListContainer.firstChild);
    }

    const loadingMessage = document.createElement('li');
    loadingMessage.textContent = "Loading files";
    fileListContainer.appendChild(loadingMessage);

    fetch('/api/files').then((res) => res.json()).then((data) => {
        fileListContainer.removeChild(loadingMessage);

        // Update usage bar from the same response (no separate counter).
        updateUsage(data.totalBytes, data.maxBytes);

        // No files uploaded
        if (data.files.length === 0) {
            const emptyMessage = document.createElement('li');
            emptyMessage.textContent = "No files uploaded";
            fileListContainer.appendChild(emptyMessage);
            return;
        }

        data.files.forEach((file) => {
            // Create line
            const line = document.createElement('li');
            line.style.display = "flex";
            line.style.justifyContent = "space-between";
            line.style.alignItems = "center";

            // Create filename element
            const nameSpan = document.createElement('span');
            nameSpan.textContent = `${file.name} — ${formatSize(file.size)}`;

            // Button Group
            const buttonGroup = document.createElement('div');
            buttonGroup.style.display = "flex";
            buttonGroup.style.gap = "10px";

            // Create download button
            const downloadButton = document.createElement('button');
            downloadButton.textContent = "Download";
            downloadButton.onclick = () => {
                // Anchor + download attr instead of window.open('_blank') so no blank
                // tab flashes; server sends Content-Disposition: attachment.
                const a = document.createElement('a');
                a.href = '/api/files/' + encodeURIComponent(file.name);
                a.download = file.name;
                a.click();
            };

            // Create delete button
            const deleteButton = document.createElement('button');
            deleteButton.textContent = "Delete";
            deleteButton.onclick = () => window.deleteFile(file.name);

            // Add row in list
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
            statusText.innerText = "Upload Complete!";
            alert("File uploaded successfuly");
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

// Update the usage bar. maxBytes = used + what the disk can still take, so it moves
// with real free space rather than a fixed cap.
function updateUsage(totalBytes, maxBytes) {
    document.getElementById('usageStat').innerText = formatSize(totalBytes);
    document.getElementById('usageMax').innerText = formatSize(maxBytes);
    document.getElementById('usageBar').style.width = (maxBytes ? totalBytes / maxBytes * 100 : 100) + "%";
}
