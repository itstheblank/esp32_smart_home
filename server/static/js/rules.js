const OPERATORS = [
  { v: "eq", label: "== equals" },
  { v: "neq", label: "!= not equals" },
  { v: "gt", label: "> greater than" },
  { v: "gte", label: ">= greater or equal" },
  { v: "lt", label: "< less than" },
  { v: "lte", label: "<= less or equal" },
  { v: "contains", label: "contains" },
  { v: "not_contains", label: "does not contain" },
  { v: "exists", label: "exists" },
  { v: "not_exists", label: "does not exist" }
];

let rules = [];
let events = [];
let editingId = null;

// ---------------------------------------------------------------------------
// Task 4: optional Bearer token for protected write endpoints.
// The token lives in sessionStorage only ("smarthome_api_token"): it is never
// logged, never written to localStorage, and never sent when the server runs
// without SERVER_AUTH_TOKEN (zero-auth deployments behave exactly as before).
// NOTE: keep this helper block in sync with server/static/js/app.js.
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

let authPollPaused = false;

// fetch() wrapper for authenticated GET reads on /rules (prevents 401/audit
// floods during hardened polling when no token is stored yet).
async function fetchAuthedGet(url) {
  let res = await fetch(url, { headers: withAuthHeaders({}) });
  if (res.status === 401) {
    authPollPaused = true;
    const token = await ensureApiToken(true);
    if (token) {
      res = await fetch(url, { headers: withAuthHeaders({}) });
      if (res.ok) authPollPaused = false;
    }
  } else if (res.ok) {
    authPollPaused = false;
  }
  return res;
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
  setTimeout(() => { t.style.display = "none"; }, 2600);
}

// ---------------------------------------------------------------------------
// Builder: conditions
// ---------------------------------------------------------------------------
function addConditionRow(cond) {
  const list = document.getElementById("conditionsList");
  const row = document.createElement("div");
  row.className = "cond-row";

  const field = document.createElement("input");
  field.className = "cond-field";
  field.placeholder = "field, e.g. data.temperature";
  field.value = cond?.field ?? "";

  const op = document.createElement("select");
  op.className = "cond-op";
  OPERATORS.forEach(o => {
    const opt = document.createElement("option");
    opt.value = o.v;
    opt.textContent = o.label;
    if (cond?.operator === o.v) opt.selected = true;
    op.appendChild(opt);
  });

  const value = document.createElement("input");
  value.className = "cond-value";
  value.placeholder = "value";
  value.value = cond?.value ?? "";
  if (cond?.operator === "exists" || cond?.operator === "not_exists") value.disabled = true;
  op.addEventListener("change", () => {
    value.disabled = op.value === "exists" || op.value === "not_exists";
  });

  const del = document.createElement("button");
  del.className = "btn btn-small btn-danger";
  del.textContent = "✕";
  del.onclick = () => row.remove();

  row.appendChild(field);
  row.appendChild(op);
  row.appendChild(value);
  row.appendChild(del);
  list.appendChild(row);
}

// ---------------------------------------------------------------------------
// Builder: actions
// ---------------------------------------------------------------------------
function addActionRow(action) {
  const list = document.getElementById("actionsList");
  const type = action?.type ?? "command";
  const row = document.createElement("div");
  row.className = "action-row";

  const typeSel = document.createElement("select");
  typeSel.className = "action-type";
  [
    ["command", "MQTT Command"],
    ["notify", "Notification (log entry)"],
    ["webhook", "Webhook (HTTP POST)"]
  ].forEach(([v, label]) => {
    const opt = document.createElement("option");
    opt.value = v;
    opt.textContent = label;
    if (type === v) opt.selected = true;
    typeSel.appendChild(opt);
  });

  // command fields
  const cmdSpan = document.createElement("span");
  cmdSpan.className = "action-fields action-fields-command";
  cmdSpan.innerHTML = `
    <select class="cmd-device">
      <option value="LIGHT">LIGHT</option>
      <option value="DOOR">DOOR</option>
    </select>
    <input type="number" class="cmd-id" value="1" min="0" max="255" title="Device ID">
    <input type="text" class="cmd-action" placeholder="e.g. ON" title="Action">
    <input type="text" class="cmd-data" value="{}" title='Data (JSON)'>
    <input type="number" class="cmd-duration" placeholder="sec" min="0" step="0.5" title="Auto-revert after N seconds (empty = stays on)">
    <input type="text" class="cmd-off" placeholder="off cmd (OFF/CLOSE)" title="Revert command sent after the duration">`;
  cmdSpan.querySelector(".cmd-device").value = (action?.device === "DOOR" || action?.device === "LIGHT") ? action.device : "LIGHT";
  if (action?.id !== undefined && action?.id !== null) cmdSpan.querySelector(".cmd-id").value = action.id;
  cmdSpan.querySelector(".cmd-action").value = action?.action ?? "";
  cmdSpan.querySelector(".cmd-data").value = JSON.stringify(action?.data ?? {});
  if (action?.durationSec) cmdSpan.querySelector(".cmd-duration").value = action.durationSec;
  cmdSpan.querySelector(".cmd-off").value = action?.offAction ?? "";

  // notify fields
  const notifySpan = document.createElement("span");
  notifySpan.className = "action-fields action-fields-notify";
  notifySpan.innerHTML = `<input type="text" class="notify-msg flex-grow" placeholder="message shown in the log stream">`;
  notifySpan.querySelector(".notify-msg").value = action?.message ?? "";

  // webhook fields
  const hookSpan = document.createElement("span");
  hookSpan.className = "action-fields action-fields-webhook";
  hookSpan.innerHTML = `
    <input type="text" class="hook-url flex-grow" placeholder="https://example.com/hook">
    <input type="text" class="hook-payload" value="{}" placeholder='Payload JSON e.g. {"source":"smarthome"}' title="Webhook Payload (JSON)">`;
  hookSpan.querySelector(".hook-url").value = action?.url ?? "";
  hookSpan.querySelector(".hook-payload").value = JSON.stringify(action?.payload ?? {});

  const del = document.createElement("button");
  del.className = "btn btn-small btn-danger";
  del.textContent = "✕";
  del.onclick = () => row.remove();

  typeSel.addEventListener("change", () => syncActionFields(row));
  row.appendChild(typeSel);
  row.appendChild(cmdSpan);
  row.appendChild(notifySpan);
  row.appendChild(hookSpan);
  row.appendChild(del);
  syncActionFields(row);
  list.appendChild(row);
}

function syncActionFields(row) {
  const type = row.querySelector(".action-type").value;
  row.querySelector(".action-fields-command").style.display = type === "command" ? "flex" : "none";
  row.querySelector(".action-fields-notify").style.display = type === "notify" ? "flex" : "none";
  row.querySelector(".action-fields-webhook").style.display = type === "webhook" ? "flex" : "none";
}

// ---------------------------------------------------------------------------
// Builder: collect / fill / reset
// ---------------------------------------------------------------------------
function collectRule() {
  const matchIdRaw = document.getElementById("matchId").value.trim();
  let matchId = null;
  if (matchIdRaw !== "") {
    if (!/^\d+$/.test(matchIdRaw)) {
      throw new Error("Match Device ID must be a non-negative integer");
    }
    matchId = Number(matchIdRaw);
  }
  return {
    name: document.getElementById("ruleName").value.trim(),
    enabled: document.getElementById("ruleEnabled").checked,
    cooldownSec: parseFloat(document.getElementById("ruleCooldown").value) || 0,
    match: {
      device: document.getElementById("matchDevice").value,
      id: matchId
    },
    logic: document.getElementById("ruleLogic").value,
    conditions: [...document.querySelectorAll("#conditionsList .cond-row")].map(row => ({
      field: row.querySelector(".cond-field").value.trim(),
      operator: row.querySelector(".cond-op").value,
      value: row.querySelector(".cond-value").value
    })),
    actions: [...document.querySelectorAll("#actionsList .action-row")].map(row => {
      const type = row.querySelector(".action-type").value;
      if (type === "command") {
        const cmdIdRaw = row.querySelector(".cmd-id").value.trim();
        if (!/^\d+$/.test(cmdIdRaw)) {
          throw new Error("Command device ID must be an integer between 0 and 255");
        }
        const cmdId = Number(cmdIdRaw);
        if (!Number.isInteger(cmdId) || cmdId < 0 || cmdId > 255) {
          throw new Error("Command device ID must be between 0 and 255");
        }
        let data = {};
        try { data = JSON.parse(row.querySelector(".cmd-data").value || "{}"); }
        catch (e) { throw new Error("Invalid JSON in command Data field"); }
        if (typeof data !== "object" || data === null || Array.isArray(data)) {
          throw new Error("Command Data must be a JSON object");
        }
        return {
          type,
          device: row.querySelector(".cmd-device").value,
          id: cmdId,
          action: row.querySelector(".cmd-action").value.trim(),
          data,
          durationSec: parseFloat(row.querySelector(".cmd-duration").value) || 0,
          offAction: row.querySelector(".cmd-off").value.trim()
        };
      }
      if (type === "notify") {
        return { type, message: row.querySelector(".notify-msg").value };
      }
      let payload = {};
      try { payload = JSON.parse(row.querySelector(".hook-payload").value || "{}"); }
      catch (e) { throw new Error("Invalid JSON in webhook Payload field"); }
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
        throw new Error("Webhook Payload must be a JSON object");
      }
      return { type, url: row.querySelector(".hook-url").value.trim(), payload };
    })
  };
}

function fillBuilder(rule) {
  resetBuilder();
  editingId = rule.id;
  document.getElementById("ruleName").value = rule.name ?? "";
  document.getElementById("ruleEnabled").checked = rule.enabled ?? true;
  document.getElementById("ruleCooldown").value = rule.cooldownSec ?? 0;
  document.getElementById("matchDevice").value = rule.match?.device ?? "";
  document.getElementById("matchId").value = rule.match?.id ?? "";
  document.getElementById("ruleLogic").value = rule.logic ?? "AND";
  (rule.conditions ?? []).forEach(c => addConditionRow(c));
  (rule.actions ?? []).forEach(a => addActionRow(a));
  updateBuilderBadge();
  document.getElementById("testSample").value = JSON.stringify(
    { device: "MOTION_SENSOR", id: 1, action: "MOTION_DETECTED", data: { temperature: 31.5 } }, null, 2
  );
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function resetBuilder() {
  editingId = null;
  document.getElementById("ruleName").value = "";
  document.getElementById("ruleEnabled").checked = true;
  document.getElementById("ruleCooldown").value = 0;
  document.getElementById("matchDevice").value = "";
  document.getElementById("matchId").value = "";
  document.getElementById("ruleLogic").value = "AND";
  document.getElementById("conditionsList").innerHTML = "";
  document.getElementById("actionsList").innerHTML = "";
  document.getElementById("testResult").classList.add("hidden");
  updateBuilderBadge();
}

function updateBuilderBadge() {
  const badge = document.getElementById("builderMode");
  badge.textContent = editingId ? "EDIT" : "NEW";
  badge.className = editingId ? "tag tag-edit" : "tag tag-cmd";
}

// ---------------------------------------------------------------------------
// API operations
// ---------------------------------------------------------------------------
async function saveRule() {
  let payload;
  try {
    payload = collectRule();
  } catch (e) {
    showToast(`Error: ${e.message}`);
    return;
  }
  if (!payload.name) { showToast("Error: Rule name is required"); return; }
  if (payload.actions.length === 0) { showToast("Error: Add at least one action"); return; }

  try {
    const url = editingId ? `/api/rules/${encodeURIComponent(editingId)}` : "/api/rules";
    const method = editingId ? "PUT" : "POST";
    const res = await fetchWrite(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const result = await res.json().catch(() => ({}));
    if (res.ok && result.status === "ok") {
      showToast(editingId ? "Rule updated" : "Rule created");
      resetBuilder();
      loadRules();
    } else {
      showToast(`Error: ${result.message || `HTTP ${res.status}`}`);
    }
  } catch (err) {
    showToast("Network Error: Could not reach web server");
  }
}

async function toggleRule(id) {
  try {
    const res = await fetchWrite(`/api/rules/${encodeURIComponent(id)}/toggle`, { method: "POST" });
    const result = await res.json().catch(() => ({}));
    if (!res.ok || result.status !== "ok") {
      showToast(`Error: ${result.message || `HTTP ${res.status}`}`);
    }
    await loadRules();
  } catch (err) {
    showToast("Network Error: Could not reach web server");
  }
}

async function deleteRule(id) {
  const rule = rules.find(r => r.id === id);
  const name = rule ? rule.name : id;
  if (!confirm(`Delete rule "${name}"?`)) return;
  try {
    const res = await fetchWrite(`/api/rules/${encodeURIComponent(id)}`, { method: "DELETE" });
    const result = await res.json().catch(() => ({}));
    if (!res.ok || result.status !== "ok") {
      showToast(`Error: ${result.message || `HTTP ${res.status}`}`);
      await loadRules();
      return;
    }
    if (editingId === id) resetBuilder();
    showToast("Rule deleted");
    await loadRules();
  } catch (err) {
    showToast("Network Error: Could not reach web server");
  }
}

function editRule(id) {
  const rule = rules.find(r => r.id === id);
  if (rule) fillBuilder(rule);
}

async function testRule() {
  const resultBox = document.getElementById("testResult");
  let sample;
  try {
    sample = JSON.parse(document.getElementById("testSample").value);
  } catch (e) {
    showToast("Error: Sample log is not valid JSON");
    return;
  }
  let payload;
  try {
    payload = collectRule();
  } catch (e) {
    showToast(`Error: ${e.message}`);
    return;
  }

  try {
    const res = await fetchWrite("/api/rules/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rule: payload, sample })
    });
    const result = await res.json().catch(() => ({}));
    if (!res.ok || result.status !== "ok") {
      showToast(`Error: ${result.message || `HTTP ${res.status}`}`);
      return;
    }
    const r = result.result;
    resultBox.classList.remove("hidden");
    resultBox.className = r.matched ? "test-ok" : "test-fail";
    const condLines = r.conditionResults.map(c =>
      `  ${c.passed ? "✔" : "✘"} ${c.field} ${c.operator} ${JSON.stringify(c.expected)}  (actual: ${JSON.stringify(c.actual)})`
    ).join("\n");
    resultBox.textContent =
      `${r.matched ? "✔ RULE WOULD FIRE" : "✘ Rule would NOT fire"}\n` +
      `match-block ok: ${r.matchBlockOk}\nconditions:\n${condLines || "  (none - always matches)"}`;
  } catch (err) {
    showToast("Network Error: Could not reach web server");
  }
}

function toggleTestArea() {
  document.getElementById("testArea").classList.toggle("hidden");
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function describeMatch(rule) {
  const parts = [];
  parts.push(rule.match?.device ? rule.match.device : "any device");
  if (rule.match?.id !== null && rule.match?.id !== undefined) parts.push(`#${rule.match.id}`);
  return parts.join(" ");
}

function describeCondition(c) {
  const val = c.operator.includes("exists") ? "" : ` ${JSON.stringify(c.value)}`;
  return `${c.field} ${c.operator}${val}`;
}

function describeAction(a) {
  if (a.type === "command") {
    const timed = a.durationSec > 0 ? ` (${a.durationSec}s → ${a.offAction})` : "";
    return `MQTT: ${a.device} ${a.id} → ${a.action}${timed}`;
  }
  if (a.type === "notify") return `Notify: ${a.message || "(no message)"}`;
  return `Webhook: ${a.url}`;
}

function renderRules() {
  const tbody = document.getElementById("rulesBody");
  if (rules.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No rules defined yet. Create one above.</td></tr>';
    return;
  }

  tbody.innerHTML = rules.map(r => {
    const whenParts = [`on ${esc(describeMatch(r))}`];
    if (r.conditions?.length) {
      const joiner = r.logic === "OR" ? " OR " : " AND ";
      whenParts.push(r.conditions.map(c => esc(describeCondition(c))).join(joiner));
    }
    const then = (r.actions ?? []).map(a => esc(describeAction(a))).join("<br>");

    return `<tr>
      <td><b>${esc(r.name)}</b><br><small style="color:#666;">cooldown ${esc(r.cooldownSec ?? 0)}s</small></td>
      <td>${whenParts.join("<br>")}</td>
      <td>${then}</td>
      <td>${esc(r.triggerCount ?? 0)}</td>
      <td>
        <label class="switch-label">
          <input type="checkbox" class="rule-toggle" data-rule-id="${esc(r.id)}" ${r.enabled ? "checked" : ""}>
          ${r.enabled ? "on" : "off"}
        </label>
      </td>
      <td class="row-actions">
        <button class="btn btn-small rule-edit-btn" data-rule-id="${esc(r.id)}">Edit</button>
        <button class="btn btn-small btn-danger rule-delete-btn" data-rule-id="${esc(r.id)}">Delete</button>
      </td>
    </tr>`;
  }).join("");
}

function renderEvents() {
  const tbody = document.getElementById("eventsBody");
  if (events.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-state">No rules triggered yet.</td></tr>';
    return;
  }

  tbody.innerHTML = events.map(ev => {
    const trigger = ev.trigger ?? {};
    const dataStr = trigger.data && Object.keys(trigger.data).length > 0
      ? ` <code>${esc(JSON.stringify(trigger.data))}</code>` : "";
    const actionsHtml = (ev.actions ?? []).map(a => {
      const cls = a.status === "ok" || a.status === "sent" ? "status-ok" : "status-fail";
      const detail = a.detail ? ` <small style="color:#666;">${esc(a.detail)}</small>` : "";
      return `<div><span class="${cls}">●</span> ${esc(a.type)} (${esc(a.status)})${detail}</div>`;
    }).join("");

    return `<tr>
      <td>${esc(ev.time)}</td>
      <td><b>${esc(ev.ruleName)}</b></td>
      <td>${esc(trigger.device ?? "-")} ${trigger.id !== null && trigger.id !== undefined && trigger.id !== "" ? esc(trigger.id) : ""}
          <code>${esc(trigger.action ?? "-")}</code>${dataStr}</td>
      <td>${actionsHtml}</td>
    </tr>`;
  }).join("");
}

// ---------------------------------------------------------------------------
// RFID whitelist
// ---------------------------------------------------------------------------
let rfidCards = [];

async function loadRfidCards() {
  try {
    const res = await fetchAuthedGet("/api/rfid");
    if (!res.ok) {
      showToast(`Error loading RFID cards (HTTP ${res.status})`);
      return;
    }
    const data = await res.json();
    if (!Array.isArray(data)) return;
    rfidCards = data;
    renderRfidCards();
  } catch (e) { /* server unreachable */ }
}

function renderRfidCards() {
  const tbody = document.getElementById("rfidBody");
  if (rfidCards.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No cards registered yet. Add one below or from the Mobile app.</td></tr>';
    return;
  }

  tbody.innerHTML = rfidCards.map(card => `
    <tr>
      <td><code>${esc(card.uid)}</code></td>
      <td><b>${esc(card.cardName)}</b><br><small style="color:#666;">${esc(card.registeredAt ?? "")}</small></td>
      <td>${esc(card.ownerName ?? "-")}</td>
      <td><span class="${card.isActive ? "status-ok" : "status-fail"}">●</span> ${card.isActive ? "active" : "disabled"}</td>
      <td class="row-actions">
        <button class="btn btn-small rfid-toggle-btn" data-rfid-uid="${esc(card.uid)}">${card.isActive ? "Disable" : "Enable"}</button>
        <button class="btn btn-small btn-danger rfid-delete-btn" data-rfid-uid="${esc(card.uid)}">Delete</button>
      </td>
    </tr>`).join("");
}

async function addRfidCard() {
  const uid = document.getElementById("rfidUid").value.trim();
  const cardName = document.getElementById("rfidName").value.trim();
  const ownerName = document.getElementById("rfidOwner").value.trim();
  if (!uid) { showToast("Error: Card UID is required"); return; }
  if (!cardName) { showToast("Error: Card Name is required"); return; }

  try {
    const res = await fetchWrite("/api/rfid", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uid, cardName, ownerName: ownerName || undefined, isActive: true })
    });
    const result = await res.json().catch(() => ({}));
    if (!res.ok || result.status !== "ok") {
      showToast(`Error: ${result.message || `HTTP ${res.status}`}`);
      return;
    }
    document.getElementById("rfidUid").value = "";
    document.getElementById("rfidName").value = "";
    document.getElementById("rfidOwner").value = "";
    showToast("Card registered");
    await loadRfidCards();
  } catch (err) {
    showToast("Network Error: Could not reach web server");
  }
}

async function toggleRfidCard(uid) {
  const card = rfidCards.find(c => c.uid === uid);
  if (!card) return;
  try {
    const res = await fetchWrite(`/api/rfid/${encodeURIComponent(uid)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isActive: !card.isActive })
    });
    const result = await res.json().catch(() => ({}));
    if (!res.ok || result.status !== "ok") {
      showToast(`Error: ${result.message || `HTTP ${res.status}`}`);
    }
    await loadRfidCards();
  } catch (err) {
    showToast("Network Error: Could not reach web server");
  }
}

async function deleteRfidCard(uid) {
  if (!confirm(`Delete RFID card "${uid}" from the whitelist?`)) return;
  try {
    const res = await fetchWrite(`/api/rfid/${encodeURIComponent(uid)}`, { method: "DELETE" });
    const result = await res.json().catch(() => ({}));
    if (!res.ok || result.status !== "ok") {
      showToast(`Error: ${result.message || `HTTP ${res.status}`}`);
      await loadRfidCards();
      return;
    }
    showToast("Card deleted");
    await loadRfidCards();
  } catch (err) {
    showToast("Network Error: Could not reach web server");
  }
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------
async function loadRules() {
  try {
    const res = await fetchAuthedGet("/api/rules");
    if (!res.ok) {
      showToast(`Error loading rules (HTTP ${res.status})`);
      return;
    }
    const data = await res.json();
    if (!Array.isArray(data)) return;
    rules = data;
    renderRules();
  } catch (e) { /* server unreachable */ }
}

async function loadEvents() {
  try {
    const res = await fetchAuthedGet("/api/rules/events");
    if (!res.ok) {
      showToast(`Error loading events (HTTP ${res.status})`);
      return;
    }
    const data = await res.json();
    if (!Array.isArray(data)) return;
    events = data;
    renderEvents();
  } catch (e) { /* server unreachable */ }
}

window.onload = () => {
  const rulesBody = document.getElementById("rulesBody");
  rulesBody.addEventListener("change", (ev) => {
    const toggle = ev.target.closest(".rule-toggle");
    if (toggle) toggleRule(toggle.dataset.ruleId);
  });
  rulesBody.addEventListener("click", (ev) => {
    const editBtn = ev.target.closest(".rule-edit-btn");
    if (editBtn) {
      editRule(editBtn.dataset.ruleId);
      return;
    }
    const delBtn = ev.target.closest(".rule-delete-btn");
    if (delBtn) deleteRule(delBtn.dataset.ruleId);
  });

  const rfidBody = document.getElementById("rfidBody");
  rfidBody.addEventListener("click", (ev) => {
    const toggleBtn = ev.target.closest(".rfid-toggle-btn");
    if (toggleBtn) {
      toggleRfidCard(toggleBtn.dataset.rfidUid);
      return;
    }
    const delBtn = ev.target.closest(".rfid-delete-btn");
    if (delBtn) deleteRfidCard(delBtn.dataset.rfidUid);
  });

  resetBuilder();
  addConditionRow();
  addActionRow();
  loadRules();
  loadEvents();
  loadRfidCards();
  setInterval(() => {
    if (authPollPaused) return;
    loadRules();
    loadEvents();
    loadRfidCards();
  }, 5000);
};
