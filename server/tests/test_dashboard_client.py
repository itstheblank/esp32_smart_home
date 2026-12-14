"""Dashboard client auth flow (server/static/js/app.js) — Phase 5C review H1.

The dashboard is plain browser JS served by the Python server, and the repo
has no JS runner under server/, so these tests exercise app.js directly with
`node` inside a stubbed browser sandbox (skipped when node is unavailable):

- Startup asks /api/auth/status BEFORE any authenticated request and prompts
  once when authRequired and no token is stored (gated reads/stream hold
  while no token is available).
- The SSE stream is opened with fetch("/api/stream") carrying
  Authorization: Bearer <token> headers — never raw EventSource (which
  cannot send headers and would 401-reconnect forever in hardened mode) —
  and the token never appears in a URL.
- A 401 from the stream drops the stale token and prompts once, and NEVER
  schedules an automatic reconnect loop.
- Gated reads (refreshInfo -> /api/info, initial /api/logs) send
  authHeaders() and handle 401 by prompting once and retrying exactly once.

Source-contract tests (no JS runtime needed) pin the structural facts.
"""

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

SERVER_DIR = Path(__file__).resolve().parents[1]
APP_JS = SERVER_DIR / "static" / "js" / "app.js"
TOKEN_KEY = "smarthome_api_token"

NODE_AVAILABLE = shutil.which("node") is not None

# Browser sandbox driving app.js under `node`. Reports all fetches, prompts
# and scheduled timers as one JSON blob prefixed with REPORT on stdout.
NODE_HARNESS = r"""
"use strict";
const fs = require("fs");
const vm = require("vm");

const appPath = process.argv[2];
const scenario = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
const src = fs.readFileSync(appPath, "utf8");

const fetchCalls = [];
let promptCalls = 0;
const timeoutDelays = [];
const intervalDelays = [];
const storage = new Map();
Object.entries(scenario.storage || {}).forEach(([k, v]) => storage.set(k, v));

const MAX_CALLS = 60;

const elements = {};
function getEl(id) {
  if (!elements[id]) {
    elements[id] = {
      id,
      innerText: "",
      className: "",
      value: id === "filterDevice" ? "ALL" : "",
      innerHTML: "",
      style: {},
    };
  }
  return elements[id];
}

const encoder = new TextEncoder();
function statusFor(url) {
  for (const [prefix, seq] of Object.entries(scenario.statusSeq || {})) {
    if (url.startsWith(prefix)) {
      const callNo = fetchCalls.filter((c) => c.url.startsWith(prefix)).length;
      return seq[Math.min(callNo - 1, seq.length - 1)];
    }
  }
  return 200;
}

function makeResponse(status, url) {
  if (url.startsWith("/api/stream") && status === 200) {
    const chunks = [
      "data: " + JSON.stringify(
        scenario.streamEvent || {
          device: "LIGHT", id: 3, action: "ON", success: true,
          topic: "smarthome/logs", time: "12:00:00", data: {},
        }
      ) + "\n\n",
    ];
    let i = 0;
    return {
      ok: true,
      status,
      headers: { "Content-Type": "text/event-stream" },
      body: {
        getReader() {
          return {
            read: async () => {
              if (i < chunks.length) {
                return { value: encoder.encode(chunks[i++]), done: false };
              }
              return new Promise(() => {}); // server keeps the stream open
            },
          };
        },
      },
      json: async () => { throw new Error("stream has no json body"); },
    };
  }
  let body = {};
  if (url.startsWith("/api/auth/status")) body = { authRequired: !!scenario.authRequired };
  else if (url.startsWith("/api/info")) body = { broker: "broker.local", port: 1883, connected: true };
  else if (url.startsWith("/api/logs")) body = [];
  return {
    ok: status < 400,
    status,
    headers: { "Content-Type": "application/json" },
    body: null,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

async function fakeFetch(url, options) {
  options = options || {};
  if (fetchCalls.length >= MAX_CALLS) {
    process.stderr.write("TOO MANY FETCHES: reconnect/401 loop suspected\n");
    process.exit(3);
  }
  fetchCalls.push({ url: String(url), headers: Object.assign({}, options.headers || {}) });
  return makeResponse(statusFor(String(url)), String(url));
}

const sandbox = {
  window: {
    sessionStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    prompt: () => {
      promptCalls += 1;
      return scenario.promptValue === undefined ? null : scenario.promptValue;
    },
  },
  document: { getElementById: getEl },
  fetch: fakeFetch,
  setTimeout: (fn, ms) => { timeoutDelays.push(ms); return 0; },
  setInterval: (fn, ms) => { intervalDelays.push(ms); return 0; },
  clearTimeout() {},
  clearInterval() {},
  console: { error() {}, log() {}, warn() {}, debug() {} },
  alert() {},
  AbortController,
  TextDecoder,
  TextEncoder,
};

vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: "app.js" });

(async () => {
  await sandbox.window.onload();
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  const report = {
    fetchCalls,
    promptCalls,
    timeoutDelays,
    intervalDelays,
    sseStatus: getEl("sseStatus").innerText,
    badge: getEl("statusBadge").innerText,
    storedToken: storage.get("smarthome_api_token") || null,
    logsBodyHtml: getEl("logsBody").innerHTML,
  };
  process.stdout.write("REPORT" + JSON.stringify(report));
  process.exit(0);
})().catch((err) => {
  process.stderr.write("HARNESS ERROR: " + ((err && err.stack) || err) + "\n");
  process.exit(2);
});
"""


class TestDashboardSourceContract:
    """Structural facts that need no JS runtime."""

    def setup_method(self):
        self.source = APP_JS.read_text(encoding="utf-8")

    def test_no_raw_eventsource_anywhere(self):
        # EventSource cannot send Authorization headers; against the hardened
        # profile it 401-reconnects forever (finding H1).
        assert "new EventSource" not in self.source

    def test_stream_uses_fetch_with_auth_headers(self):
        match = re.search(r'fetch\("/api/stream"\s*,\s*\{', self.source)
        assert match, "the SSE stream must be opened with fetch()"
        call = self.source[match.start():match.start() + 300]
        assert "authHeaders(" in call, "the stream fetch must attach authHeaders()"

    def test_startup_checks_auth_status(self):
        assert 'fetch("/api/auth/status"' in self.source
        assert "authRequired" in self.source

    def test_gated_reads_send_auth_headers(self):
        info_match = re.search(r'fetch\("/api/info"\s*,\s*\{', self.source)
        assert info_match, "/api/info must be fetched with an options object"
        assert "authHeaders(" in self.source[info_match.start():info_match.start() + 200]

        logs_match = re.search(r"fetch\(`/api/logs\?limit=", self.source)
        assert logs_match, "initial /api/logs must be fetched"
        assert "authHeaders(" in self.source[logs_match.start():logs_match.start() + 200]

    def test_token_never_appended_to_urls(self):
        assert "?token=" not in self.source


@pytest.mark.skipif(not NODE_AVAILABLE, reason="node is not installed")
class TestDashboardAuthFlowBehavior:
    """Behavioral scenarios executed against the real app.js source."""

    def _run_scenario(self, tmp_path, scenario):
        harness = tmp_path / "harness.js"
        scenario_file = tmp_path / "scenario.json"
        harness.write_text(NODE_HARNESS, encoding="utf-8")
        scenario_file.write_text(json.dumps(scenario), encoding="utf-8")
        proc = subprocess.run(
            ["node", str(harness), str(APP_JS), str(scenario_file)],
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert proc.returncode == 0, f"harness failed:\n{proc.stderr}"
        assert "REPORT" in proc.stdout
        return json.loads(proc.stdout.split("REPORT", 1)[1])

    def _urls(self, report):
        return [call["url"] for call in report["fetchCalls"]]

    def _calls_for(self, report, prefix):
        return [c for c in report["fetchCalls"] if c["url"].startswith(prefix)]

    def test_hardened_prompts_once_before_any_gated_request(self, tmp_path):
        report = self._run_scenario(tmp_path, {
            "authRequired": True,
            "promptValue": "tok123",
        })
        urls = self._urls(report)
        # 1. /api/auth/status first (pre-check, sent without a token)...
        assert urls[0].startswith("/api/auth/status")
        assert "Authorization" not in report["fetchCalls"][0]["headers"]
        # 2. ...then exactly one prompt BEFORE any gated request...
        assert report["promptCalls"] == 1
        # 3. ...then the stream/info/logs reads all carry the fresh token.
        gated = [c for c in report["fetchCalls"] if not c["url"].startswith("/api/auth/status")]
        assert len(gated) >= 3
        for call in gated:
            assert call["headers"].get("Authorization") == "Bearer tok123"
        # The token is only sent in the header, never in a URL.
        assert all("tok123" not in url for url in urls)
        assert report["storedToken"] == "tok123"
        assert report["sseStatus"] == "Live"
        # No reconnect timers scheduled on a healthy start.
        assert report["timeoutDelays"] == []

    def test_hardened_cancelled_prompt_holds_all_gated_work(self, tmp_path):
        report = self._run_scenario(tmp_path, {
            "authRequired": True,
            "promptValue": None,
        })
        # Only the auth/status pre-check runs; stream + reads are held.
        urls = self._urls(report)
        assert urls == [urls[0]] and urls[0].startswith("/api/auth/status")
        assert report["promptCalls"] == 1
        assert "Paused" in report["sseStatus"]
        assert report["badge"] == "Auth Required"
        assert report["timeoutDelays"] == []

    def test_hardened_stale_stream_token_prompts_once_and_retries(self, tmp_path):
        report = self._run_scenario(tmp_path, {
            "authRequired": True,
            "storage": {TOKEN_KEY: "stale"},
            "statusSeq": {"/api/stream": [401, 200]},  # stale 401, fresh 200
            "promptValue": "fresh",
        })
        stream_calls = self._calls_for(report, "/api/stream")
        assert len(stream_calls) == 2
        assert stream_calls[0]["headers"].get("Authorization") == "Bearer stale"
        assert stream_calls[1]["headers"].get("Authorization") == "Bearer fresh"
        assert report["promptCalls"] == 1
        assert report["storedToken"] == "fresh"
        assert report["sseStatus"] == "Live"
        # Finding H1: a 401 must never schedule the reconnect loop.
        assert report["timeoutDelays"] == []
        assert all("stale" not in c["url"] and "fresh" not in c["url"]
                   for c in report["fetchCalls"])

    def test_hardened_persistent_stream_401_never_loops(self, tmp_path):
        # Even when the prompt keeps handing back a token the server rejects,
        # the stream must give up after one prompt + one retry (Paused), not
        # loop prompts/reconnects like the old EventSource did every ~3s.
        report = self._run_scenario(tmp_path, {
            "authRequired": True,
            "statusSeq": {"/api/stream": [401]},
            "promptValue": "always-wrong",
        })
        # Exactly one retry: the startup prompt + one stream-401 prompt, and
        # the stream stops at its second attempt instead of looping forever.
        assert len(self._calls_for(report, "/api/stream")) == 2
        assert report["promptCalls"] == 2
        assert "Paused" in report["sseStatus"]
        assert report["timeoutDelays"] == []

    def test_hardened_stream_401_with_cancel_never_reconnects(self, tmp_path):
        report = self._run_scenario(tmp_path, {
            "authRequired": True,
            "storage": {TOKEN_KEY: "stale"},
            "statusSeq": {"/api/stream": [401]},
            "promptValue": None,
        })
        assert len(self._calls_for(report, "/api/stream")) == 1
        assert report["promptCalls"] == 1
        assert "Paused" in report["sseStatus"]
        # The old code reconnected every ~3s here, forever.
        assert report["timeoutDelays"] == []

    def test_hardened_info_401_prompts_once_and_retries_once(self, tmp_path):
        report = self._run_scenario(tmp_path, {
            "authRequired": True,
            "storage": {TOKEN_KEY: "stale"},
            "statusSeq": {"/api/info": [401, 200]},
            "promptValue": "fresh2",
        })
        info_calls = self._calls_for(report, "/api/info")
        assert len(info_calls) == 2
        assert info_calls[0]["headers"].get("Authorization") == "Bearer stale"
        assert info_calls[1]["headers"].get("Authorization") == "Bearer fresh2"
        assert report["promptCalls"] == 1
        assert report["badge"] == "MQTT Connected"
        assert report["timeoutDelays"] == []

    def test_legacy_profile_needs_no_prompt_or_header(self, tmp_path):
        report = self._run_scenario(tmp_path, {"authRequired": False})
        assert report["promptCalls"] == 0
        stream_calls = self._calls_for(report, "/api/stream")
        assert len(stream_calls) == 1
        assert "Authorization" not in stream_calls[0]["headers"]
        assert len(self._calls_for(report, "/api/info")) == 1
        assert len(self._calls_for(report, "/api/logs")) == 1
        assert report["sseStatus"] == "Live"

    def test_stream_events_are_parsed_and_rendered(self, tmp_path):
        report = self._run_scenario(tmp_path, {
            "authRequired": False,
            "streamEvent": {
                "device": "LIGHT", "id": 7, "action": "ON",
                "success": True, "topic": "smarthome/logs",
                "time": "12:00:00", "data": {},
            },
        })
        assert "LIGHT" in report["logsBodyHtml"]
        assert report["sseStatus"] == "Live"
