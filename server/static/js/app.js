// Keep in sync with MAX_LOG_HISTORY in server/config.py: caps the initial
// dashboard fetch so a full SQLite history (10k+ rows) is never re-rendered.
const INITIAL_LOG_LIMIT = 300;
// Delay before reconnecting the SSE stream after a non-401 failure (network
// error or a server-side close). 401 responses NEVER schedule a reconnect.
const STREAM_RECONNECT_MS = 5000;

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

// Phase 5C (review H1): Bearer-attached headers for gated GETs and the SSE
// stream. The token is sent only in this header — never in a URL.
function authHeaders(extra) {
  return withAuthHeaders(Object.assign({ Accept: "application/json" }, extra || {}));
}

// fetch() wrapper for write requests: attaches the stored Bearer token when
// present and re-prompts once on HTTP 401 before retrying the request.
// (Dashboard-specific: a fresh token also resumes the held SSE stream and
// gated reads; rules.js keeps the simpler shared version of this helper.)
async function fetchWrite(url, options) {
  options.headers = withAuthHeaders(options.headers || {});
  let res = await fetch(url, options);
  if (res.status === 401) {
    const token = await ensureApiToken(true);
    if (token) {
      // A usable token now exists: resume any gated reads/stream that were
      // held while the dashboard had no token (Phase 5C, review H1).
      authHold = gateHoldActive();
      if (!authHold) connectStream();
      options.headers["Authorization"] = "Bearer " + token;
      res = await fetch(url, options);
    }
  }
  return res;
}

// ---------------------------------------------------------------------------
// Phase 5C (review H1): hardened-mode auth flow.
// On startup the dashboard asks /api/auth/status whether the server gates
// reads behind Bearer auth. While auth is required and no token is stored,
// gated work (SSE stream, /api/info, /api/logs) is HELD — never retried in a
// loop — and the token prompt happens once per failure episode. On a 401 the
// stale token is dropped, the user is prompted once, and the caller retries
// at most once with the fresh token.
// ---------------------------------------------------------------------------
let authRequired = false;       // /api/auth/status said reads are Bearer-gated
let authHold = false;           // true while gated reads/stream wait for a token
let tokenPromptPromise = null;  // dedupes concurrent 401 handlers to one prompt
let sseController = null;       // aborts a superseded stream connection

function hasApiToken() {
  return !!getApiToken();
}

function gateHoldActive() {
  return authRequired && !hasApiToken();
}

function setSseStatus(text) {
  const el = document.getElementById("sseStatus");
  if (el) el.innerText = text;
}

function setAuthBadgeOffline() {
  const badge = document.getElementById("statusBadge");
  if (badge) {
    badge.className = "badge badge-offline";
    badge.innerText = "Auth Required";
  }
}

async function detectAuthRequirement() {
  try {
    const res = await fetch("/api/auth/status");
    if (res.ok) {
      const status = await res.json().catch(() => ({}));
      authRequired = !!status.authRequired;
    }
  } catch (e) {
    authRequired = false;
  }
}

// Drop the stale token and prompt once. Concurrent 401 handlers share one
// prompt; callers retry at most once with the returned token or hold.
async function promptForFreshToken() {
  if (!tokenPromptPromise) {
    tokenPromptPromise = ensureApiToken(true).finally(() => {
      tokenPromptPromise = null;
    });
  }
  const token = await tokenPromptPromise;
  authHold = gateHoldActive();
  return token;
}

async function connectStream(retried) {
  if (gateHoldActive()) {
    setSseStatus("Paused: token required");
    return;
  }
  if (sseController) {
    try { sseController.abort(); } catch (e) {}
  }
  const controller = new AbortController();
  sseController = controller;
  try {
    // fetch() instead of EventSource (review H1): EventSource cannot send
    // headers, so in hardened mode it would 401-reconnect forever. With
    // fetch the `Authorization: Bearer <token>` header is sent and the
    // token never leaks into a URL.
    const res = await fetch("/api/stream", {
      headers: authHeaders({ Accept: "text/event-stream" }),
      signal: controller.signal,
    });
    if (res.status === 401) {
      // Stale or missing token: drop it, prompt once, retry at most once —
      // a 401 never schedules the automatic reconnect loop.
      if (retried) {
        setSseStatus("Paused: token required");
        return;
      }
      const token = await promptForFreshToken();
      if (token) {
        connectStream(true);
      } else {
        setSseStatus("Paused: token required");
      }
      return;
    }
    if (!res.ok || !res.body) {
      setSseStatus("Reconnecting...");
      setTimeout(connectStream, STREAM_RECONNECT_MS);
      return;
    }
    setSseStatus("Live");
    await readStreamEvents(res.body);
    // The server closed the stream cleanly: reconnect after a pause.
    setSseStatus("Reconnecting...");
    setTimeout(connectStream, STREAM_RECONNECT_MS);
  } catch (err) {
    if (controller.signal.aborted) return; // superseded by a newer stream
    setSseStatus("Reconnecting...");
    setTimeout(connectStream, STREAM_RECONNECT_MS);
  }
}

async function readStreamEvents(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary;
    while ((boundary = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data) handleStreamEntry(data);
    }
  }
}

function handleStreamEntry(raw) {
  try {
    const entry = JSON.parse(raw);
    logs.unshift(entry);
    if (logs.length > INITIAL_LOG_LIMIT) logs.pop();
    renderLogs();
  } catch (err) {
    console.error("SSE parse error:", err);
  }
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

async function refreshInfo(retried) {
  const badge = document.getElementById("statusBadge");
  if (gateHoldActive()) {
    setAuthBadgeOffline();
    return;
  }
  try {
    const res = await fetch("/api/info", { headers: authHeaders() });
    if (res.status === 401) {
      // Stale token: prompt once and retry at most once (never a loop).
      if (retried) {
        setAuthBadgeOffline();
        return;
      }
      const token = await promptForFreshToken();
      if (token) await refreshInfo(true);
      else setAuthBadgeOffline();
      return;
    }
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

async function loadInitialLogs(retried) {
  if (gateHoldActive()) return;
  try {
    const res = await fetch(`/api/logs?limit=${INITIAL_LOG_LIMIT}`, {
      headers: authHeaders(),
    });
    if (res.status === 401) {
      // Stale token: prompt once and retry at most once (never a loop).
      if (retried) return;
      const token = await promptForFreshToken();
      if (token) await loadInitialLogs(true);
      return;
    }
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && logs.length === 0) {
        // Never clobber entries the live stream already delivered while
        // this history fetch was in flight.
        logs = data;
        renderLogs();
      }
    }
  } catch (e) {}
}

window.onload = async () => {
  await detectAuthRequirement();
  if (gateHoldActive()) {
    // Prompt BEFORE issuing any authenticated read or opening the stream.
    const token = await promptForFreshToken();
    if (!token) {
      setAuthBadgeOffline();
      setSseStatus("Paused: token required");
    }
  }
  connectStream();
  await refreshInfo();
  setInterval(refreshInfo, 5000);
  await loadInitialLogs();
};
