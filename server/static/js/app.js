// Keep in sync with MAX_LOG_HISTORY in server/config.py: caps the initial
// dashboard fetch so a full SQLite history (10k+ rows) is never re-rendered.
const INITIAL_LOG_LIMIT = 300;

let logs = [];

// ---------------------------------------------------------------------------
// Task 4: optional Bearer token for protected write endpoints.
// The token lives in sessionStorage only ("smarthome_api_token"): it is never
// logged, never written to localStorage, and never sent when the server runs
// without SERVER_AUTH_TOKEN (zero-auth deployments behave exactly as before).
// NOTE: keep this helper block in sync with server/static/js/rules.js.
// ---------------------------------------------------------------------------
const API_TOKEN_STORAGE_KEY = "smarthome_api_token";

function getApiToken() {
  try {
    return window.sessionStorage.getItem(API_TOKEN_STORAGE_KEY) || "";
  } catch (e) {
    return "";
  }
}

async function ensureApiToken(forcePrompt) {
  let token = getApiToken();
  if (forcePrompt && token) {
    // The stored token was rejected: drop it and ask for a fresh one.
    try { window.sessionStorage.removeItem(API_TOKEN_STORAGE_KEY); } catch (e) {}
    token = "";
  }
  if (token) return token;
  let entered = null;
  try {
    entered = window.prompt("This server requires an API token (Bearer):");
  } catch (e) {
    return "";
  }
  if (entered === null) return "";
  const trimmed = entered.trim();
  if (trimmed) {
    try { window.sessionStorage.setItem(API_TOKEN_STORAGE_KEY, trimmed); } catch (e) {}
  }
  return trimmed;
}

function withAuthHeaders(headers) {
  const token = getApiToken();
  if (token) headers["Authorization"] = "Bearer " + token;
  return headers;
}

// fetch() wrapper for write requests: attaches the stored Bearer token when
// present and re-prompts once on HTTP 401 before retrying the request.
async function fetchWrite(url, options) {
  options.headers = withAuthHeaders(options.headers || {});
  let res = await fetch(url, options);
  if (res.status === 401) {
    const token = await ensureApiToken(true);
    if (token) {
      options.headers["Authorization"] = "Bearer " + token;
      res = await fetch(url, options);
    }
  }
  return res;
}

function esc(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function showToast(text) {
  const t = document.getElementById("toast");
  t.innerText = text;
  t.style.display = "block";
  setTimeout(() => {
    t.style.display = "none";
  }, 2200);
}

async function sendQuick(device, id, action) {
  await postCommand({ device, id, action, data: {} });
}

async function sendCustom() {
  const device = document.getElementById("custDevice").value;
  const idRaw = document.getElementById("custId").value.trim();
  if (!/^\d+$/.test(idRaw)) {
    alert("Device ID must be an integer between 0 and 255!");
    return;
  }
  const id = Number(idRaw);
  if (!Number.isInteger(id) || id < 0 || id > 255) {
    alert("Device ID must be between 0 and 255!");
    return;
  }
  const action = document.getElementById("custAction").value.trim().toUpperCase();
  if (!action) {
    alert("Action is required!");
    return;
  }
  let data = {};
  try {
    const dataStr = document.getElementById("custData").value.trim();
    if (dataStr) data = JSON.parse(dataStr);
  } catch (e) {
    alert("Invalid JSON in Data field!");
    return;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    alert("Data must be a JSON object!");
    return;
  }
  await postCommand({ device, id, action, data });
}

async function postCommand(payload) {
  try {
    const res = await fetchWrite("/api/cmd", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const result = await res.json().catch(() => ({}));
    if (res.ok && result.status === "ok") {
      showToast(`Sent ${payload.device} -> ${payload.action}`);
    } else {
      showToast(`Error: ${result.message || `HTTP ${res.status}`}`);
    }
  } catch (err) {
    showToast("Network Error: Could not reach web server");
  }
}

async function clearLogs() {
  logs = [];
  renderLogs();
  try {
    const res = await fetchWrite("/api/clear", { method: "POST" });
    if (!res.ok) showToast(`Error clearing logs (HTTP ${res.status})`);
  } catch (err) {
    showToast("Network Error: Could not reach web server");
  }
}

function renderLogs() {
  const filter = document.getElementById("filterDevice").value;
  const tbody = document.getElementById("logsBody");
  const filtered = logs.filter(l => filter === "ALL" || l.device === filter);

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-state">No logs matching filter.</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.map(item => {
    const isCmd = item.topic && item.topic.includes("cmd");
    const topicTag = isCmd
      ? '<span class="tag tag-cmd">CMD</span>'
      : '<span class="tag tag-log">LOG</span>';

    let statusHtml = "-";
    if (item.success === true) statusHtml = '<span class="status-ok">✔ true</span>';
    else if (item.success === false) statusHtml = '<span class="status-fail">✘ false</span>';

    let dataStr = "";
    if (item.data && Object.keys(item.data).length > 0) {
      dataStr = `<code>${esc(JSON.stringify(item.data))}</code>`;
    }

    const idText = (item.id !== undefined && item.id !== null && item.id !== "") ? esc(item.id) : "-";

    return `<tr class="${isCmd ? 'row-cmd' : 'row-log'}">
      <td>${esc(item.time || '')}</td>
      <td>${topicTag} <small style="color:#666;">${esc(item.topic || '')}</small></td>
      <td><b>${esc(item.device || '-')}</b></td>
      <td>${idText}</td>
      <td><code>${esc(item.action || '-')}</code></td>
      <td>${statusHtml}</td>
      <td>${dataStr}</td>
    </tr>`;
  }).join('');
}

async function refreshInfo() {
  const badge = document.getElementById("statusBadge");
  try {
    const res = await fetch("/api/info");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const info = await res.json();
    document.getElementById("brokerInfo").innerText = `${info.broker}:${info.port}`;
    if (info.connected) {
      badge.className = "badge badge-online";
      badge.innerText = "MQTT Connected";
    } else {
      badge.className = "badge badge-offline";
      badge.innerText = "MQTT Disconnected";
    }
  } catch (e) {
    badge.className = "badge badge-offline";
    badge.innerText = "Server Offline";
  }
}

function initSSE() {
  const evtSource = new EventSource("/api/stream");
  const sseStatus = document.getElementById("sseStatus");

  evtSource.onopen = () => {
    if (sseStatus) sseStatus.innerText = "Live";
    refreshInfo();
  };

  evtSource.onerror = () => {
    if (sseStatus) sseStatus.innerText = "Reconnecting...";
  };

  evtSource.onmessage = (event) => {
    try {
      const entry = JSON.parse(event.data);
      logs.unshift(entry);
      if (logs.length > 300) logs.pop();
      renderLogs();
    } catch (err) {
      console.error("SSE parse error:", err);
    }
  };
}

window.onload = async () => {
  initSSE();
  await refreshInfo();
  setInterval(refreshInfo, 5000);

  try {
    const res = await fetch(`/api/logs?limit=${INITIAL_LOG_LIMIT}`);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) {
        logs = data;
        renderLogs();
      }
    }
  } catch (e) {}
};
