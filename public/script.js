// WebDrop frontend — talks to the local self-hosted server (no Firebase, no auth).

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
const stream = new EventSource('/api/clip/stream');
stream.onmessage = (e) => {
    const incoming = JSON.parse(e.data);
    if (textArea.value !== incoming) textArea.value = incoming;
};

// ---- Files ----
window.deleteFile = function (fileName) {
    if (!confirm(`Are you sure you want to delete ${fileName}?`)) return;

    fetch('/api/files/' + encodeURIComponent(fileName), { method: 'DELETE' })
        .then((res) => {
            if (!res.ok) throw new Error('delete failed');
            loadFiles();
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
            nameSpan.textContent = file.name;

            // Button Group
            const buttonGroup = document.createElement('div');
            buttonGroup.style.display = "flex";
            buttonGroup.style.gap = "10px";

            // Create download button
            const downloadButton = document.createElement('button');
            downloadButton.textContent = "Download";
            downloadButton.onclick = () => {
                window.open('/api/files/' + encodeURIComponent(file.name), '_blank');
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
            loadFiles();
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

// Update the "Total Usage" bar.
function updateUsage(totalBytes, maxBytes) {
    const gb = (totalBytes / (1024 * 1024 * 1024)).toFixed(4);
    document.getElementById('usageStat').innerText = gb + " GB";
    document.getElementById('usageBar').style.width = (totalBytes / maxBytes * 100) + "%";
}

loadFiles();
