// MCP Apps UI resources (spec 2026-01-26, SEP-1865): two self-contained
// HTML cards served over resources/read and linked from tools via
// _meta.ui.resourceUri. The cards speak to the host with a hand-written
// postMessage JSON-RPC bridge; there is no bundled JS build and no
// external asset. All dynamic text goes through textContent, never
// innerHTML, so session data cannot inject markup into the host page.
export const SESSIONS_URI = 'ui://herdr-bridge/sessions.html';
export const SESSION_URI = 'ui://herdr-bridge/session.html';
export const RESOURCE_MIME = 'text/html;profile=mcp-app';

// Shared client bridge. Written with string concatenation only: this is a
// TS template literal, so client code must not contain backticks or ${.
const BRIDGE = `
var pending = {};
var nextId = 1;
function rpc(method, params) {
  var resolvers = Promise.withResolvers();
  if (window.parent === window) { resolvers.reject(new Error('not inside a host')); return resolvers.promise; }
  var id = nextId++;
  pending[id] = resolvers;
  window.parent.postMessage({ jsonrpc: '2.0', id: id, method: method, params: params }, '*');
  return resolvers.promise;
}
function callTool(name, args) {
  return rpc('tools/call', { name: name, arguments: args });
}
function extractStructured(params) {
  if (!params || typeof params !== 'object') return null;
  if (params.structuredContent && typeof params.structuredContent === 'object') return params.structuredContent;
  var c = params.content;
  if (Array.isArray(c) && c.length && typeof c[0].text === 'string') {
    try {
      var parsed = JSON.parse(c[0].text);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (e) {}
  }
  return null;
}
function el(tag, cls, text) {
  var node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}
function pillFor(state) {
  var label = state ? String(state) : 'unknown';
  var key = String(label).trim().toLowerCase();
  var cls = 'pill pill-unknown';
  if (key === 'idle') cls = 'pill pill-idle';
  else if (key === 'working') cls = 'pill pill-working';
  else if (key === 'blocked') cls = 'pill pill-blocked';
  else if (key === 'done') cls = 'pill pill-done';
  return el('span', cls, label);
}
function tagFor(text) {
  return el('span', 'tag', text);
}
window.addEventListener('message', function (ev) {
  var m = ev.data;
  if (!m || typeof m !== 'object') return;
  if (m.id !== undefined && m.id !== null && pending[m.id]) {
    var entry = pending[m.id];
    delete pending[m.id];
    if (m.error) entry.reject(new Error((m.error && m.error.message) || 'call failed'));
    else entry.resolve(m.result);
    return;
  }
  if (m.method === 'ui/notifications/tool-result') {
    if (typeof onToolResult === 'function') onToolResult(m.params);
  } else if (m.method === 'ui/notifications/tool-input') {
    if (typeof onToolInput === 'function') onToolInput(m.params);
  }
});
function handshake() {
  rpc('ui/initialize', {
    protocolVersion: '2026-01-26',
    appInfo: { name: 'herdr-bridge', version: '0.2.0' },
    appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] },
  }).then(function () {
    window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }, '*');
  }).catch(function () {});
}
`;

const CSS = `
:root {
  --bg: #0c0e12;
  --surface: #161a22;
  --surface-2: #1f2531;
  --border: #2a3140;
  --text: #e8ecf3;
  --muted: #8b96a8;
  --accent: #3ec79c;
  --accent-ink: #06231a;
  --accent-border: #3ec79c;
  --ring: rgba(62, 199, 156, 0.28);
  --success: #45c58e;
  --success-bg: rgba(69, 197, 142, 0.15);
  --success-border: rgba(69, 197, 142, 0.35);
  --warning: #f2b63d;
  --warning-bg: rgba(242, 182, 61, 0.16);
  --warning-border: rgba(242, 182, 61, 0.38);
  --danger: #f27070;
  --danger-bg: rgba(242, 112, 112, 0.15);
  --danger-border: rgba(242, 112, 112, 0.38);
  --info: #63a8ff;
  --info-bg: rgba(99, 168, 255, 0.15);
  --info-border: rgba(99, 168, 255, 0.35);
  --term-bg: #0d1117;
  --term-text: #d6deeb;
  --term-border: #232a36;
  color-scheme: dark;
}
@media (prefers-color-scheme: light) {
  :root {
    --bg: #f3f5f8;
    --surface: #ffffff;
    --surface-2: #edf0f4;
    --border: #d5dce5;
    --text: #17202c;
    --muted: #5d6a7d;
    --accent: #0e7c5c;
    --accent-ink: #ffffff;
    --accent-border: #0e7c5c;
    --ring: rgba(14, 124, 92, 0.22);
    --success: #137a4a;
    --success-bg: rgba(19, 122, 74, 0.12);
    --success-border: rgba(19, 122, 74, 0.32);
    --warning: #8a5a00;
    --warning-bg: rgba(217, 164, 32, 0.18);
    --warning-border: rgba(180, 134, 20, 0.4);
    --danger: #b42323;
    --danger-bg: rgba(180, 35, 35, 0.1);
    --danger-border: rgba(180, 35, 35, 0.32);
    --info: #1d5fc4;
    --info-bg: rgba(29, 95, 196, 0.11);
    --info-border: rgba(29, 95, 196, 0.3);
    --term-border: #1c2330;
    color-scheme: light;
  }
}
* { box-sizing: border-box; }
body {
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  margin: 0;
  padding: 16px;
  color: var(--text);
  background: var(--bg);
  font-size: 14px;
  line-height: 1.45;
}
h1 { font-size: 16px; font-weight: 600; letter-spacing: 0.01em; margin: 0 0 12px; }
button {
  font: inherit;
  font-size: 13px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  cursor: pointer;
  transition: background 0.12s ease, border-color 0.12s ease, transform 0.12s ease;
}
button:hover:not(:disabled) { background: var(--surface-2); border-color: var(--muted); transform: translateY(-1px); }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
button:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-primary { background: var(--accent); border-color: var(--accent-border); color: var(--accent-ink); font-weight: 600; }
.btn-primary:hover:not(:disabled) { background: var(--accent); border-color: var(--accent-border); filter: brightness(1.08); }
.btn-close:hover:not(:disabled) { background: var(--danger-bg); border-color: var(--danger); color: var(--danger); }
.actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 10px; }
.toolbar { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; margin-bottom: 12px; }
.toolbar .notice { margin: 0; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.notice { color: var(--muted); font-size: 12px; min-height: 16px; margin: 8px 0 12px; }
.empty { color: var(--muted); margin: 0; padding: 16px; font-size: 13px; }
#list {
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
}
table { border-collapse: collapse; width: 100%; }
th {
  color: var(--muted);
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  text-align: left;
  padding: 10px 8px;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}
td { padding: 8px; border-bottom: 1px solid var(--border); font-size: 13px; vertical-align: middle; }
tbody tr:last-child td { border-bottom: none; }
tbody tr { transition: background 0.12s ease; }
tbody tr:hover { background: var(--surface-2); }
td.name { font-weight: 600; white-space: nowrap; }
td.actions-cell { white-space: nowrap; }
td.actions-cell button { padding: 5px 8px; font-size: 12.5px; }
td.trunc { max-width: 115px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); }
.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid transparent;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
}
.pill::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex: none; }
.pill-idle { color: var(--success); background: var(--success-bg); border-color: var(--success-border); }
.pill-working { color: var(--warning); background: var(--warning-bg); border-color: var(--warning-border); }
.pill-working::before { animation: pill-pulse 1.6s ease-in-out infinite; }
.pill-blocked { color: var(--danger); background: var(--danger-bg); border-color: var(--danger-border); }
.pill-done { color: var(--info); background: var(--info-bg); border-color: var(--info-border); }
.pill-unknown { color: var(--muted); background: var(--surface-2); border-color: var(--border); }
@keyframes pill-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
.tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.6;
  white-space: nowrap;
}
#fields {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 12px 16px;
  margin-bottom: 12px;
}
.row { display: flex; gap: 12px; padding: 3px 0; font-size: 13.5px; align-items: baseline; }
.k {
  color: var(--muted);
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  min-width: 104px;
  flex: none;
  padding-top: 2px;
}
.val { overflow-wrap: anywhere; }
pre {
  background: var(--term-bg);
  color: var(--term-text);
  border: 1px solid var(--term-border);
  border-radius: 10px;
  padding: 12px;
  margin: 0 0 12px;
  overflow: auto;
  max-height: 320px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.55;
  white-space: pre-wrap;
}
pre:empty { display: none; }
textarea {
  width: 100%;
  min-height: 56px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 13.5px;
  resize: vertical;
  transition: border-color 0.12s ease, box-shadow 0.12s ease;
}
textarea::placeholder { color: var(--muted); }
textarea:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--ring); }
textarea:disabled { opacity: 0.5; }
@media (prefers-reduced-motion: reduce) {
  .pill-working::before { animation: none; }
  button, tbody tr, textarea { transition: none; }
}
`;

const SESSIONS_PAGE = `
var received = false;
var preview = false;
var refreshInFlight = false;
function showNotice(msg) { document.getElementById('notice').textContent = msg || ''; }
function renderSessions(sessions) {
  var wasPreview = preview;
  preview = false;
  received = true;
  if (wasPreview) showNotice('');
  var wrap = document.getElementById('list');
  wrap.textContent = '';
  if (!sessions.length) { wrap.appendChild(el('p', 'empty', 'No sessions.')); return; }
  var table = document.createElement('table');
  var head = document.createElement('thead');
  var hr = document.createElement('tr');
  ['Name', 'Kind', 'Mode', 'State', 'Cwd', 'Id', ''].forEach(function (h) { hr.appendChild(el('th', '', h)); });
  head.appendChild(hr);
  table.appendChild(head);
  var body = document.createElement('tbody');
  sessions.forEach(function (s) {
    var tr = document.createElement('tr');
    tr.appendChild(el('td', 'name', s.name || ''));
    var kindCell = document.createElement('td');
    if (s.kind) kindCell.appendChild(tagFor(s.kind));
    tr.appendChild(kindCell);
    var modeCell = document.createElement('td');
    if (s.mode) modeCell.appendChild(tagFor(s.mode));
    tr.appendChild(modeCell);
    var stateCell = document.createElement('td');
    stateCell.appendChild(pillFor(s.liveState));
    tr.appendChild(stateCell);
    var cwdCell = el('td', 'mono trunc', s.cwd || '');
    cwdCell.title = s.cwd || '';
    tr.appendChild(cwdCell);
    var idCell = el('td', 'mono trunc', s.id ? String(s.id).slice(0, 8) : '');
    idCell.title = s.id ? String(s.id) : '';
    tr.appendChild(idCell);
    var actions = el('td', 'actions-cell', '');
    var focusBtn = el('button', 'btn', 'Focus');
    focusBtn.addEventListener('click', function () {
      callTool('herdr_focus_session', { id: s.id }).then(function () {
        showNotice('Focused ' + (s.name || s.id) + '.');
      }, function (e) { showNotice('Focus failed: ' + e.message); });
    });
    var closeBtn = el('button', 'btn btn-close', 'Close');
    closeBtn.addEventListener('click', function () {
      callTool('herdr_close_session', { id: s.id }).then(function () {
        showNotice('Closed ' + (s.name || s.id) + '.');
        refresh();
      }, function (e) { showNotice('Close failed: ' + e.message); });
    });
    actions.appendChild(focusBtn);
    actions.appendChild(document.createTextNode(' '));
    actions.appendChild(closeBtn);
    tr.appendChild(actions);
    body.appendChild(tr);
  });
  table.appendChild(body);
  wrap.appendChild(table);
}
function refresh() {
  if (refreshInFlight) return;
  refreshInFlight = true;
  callTool('herdr_list_sessions', {}).then(function (res) {
    refreshInFlight = false;
    var sc = res && res.structuredContent;
    if (sc && Array.isArray(sc.sessions)) renderSessions(sc.sessions);
    else showNotice('Unexpected list result.');
  }, function (e) {
    refreshInFlight = false;
    showNotice('List failed: ' + e.message);
  });
}
function onToolResult(params) {
  var sc = extractStructured(params);
  if (!sc) return;
  if (sc.closed === true) { showNotice('Session closed.'); refresh(); return; }
  if (Array.isArray(sc.sessions)) renderSessions(sc.sessions);
}
function onToolInput(params) {}
var DEMO_SESSIONS = [
  { id: 'demo-id-0001', name: 'demo-omp', kind: 'omp', mode: 'poteto', cwd: '/home/user/project', liveState: 'idle' },
  { id: 'demo-id-0002', name: 'demo-claude', kind: 'claude', mode: 'plain', cwd: '/home/user/other', liveState: 'working' },
];
document.getElementById('refresh').addEventListener('click', refresh);
handshake();
setTimeout(function () {
  if (!received) {
    preview = true;
    renderSessions(DEMO_SESSIONS);
    showNotice('(preview data)');
  }
}, 900);
`;

const SESSION_PAGE = `
var currentId = '';
var received = false;
var preview = false;
function showNotice(msg) { document.getElementById('notice').textContent = msg || ''; }
function field(parent, key, value) {
  if (value === undefined || value === null || value === '') return;
  var row = el('div', 'row', '');
  row.appendChild(el('span', 'k', key));
  if (key === 'Live state') {
    row.appendChild(pillFor(value));
  } else if (key === 'Kind' || key === 'Mode') {
    row.appendChild(tagFor(String(value)));
  } else if (key === 'Id' || key === 'Cwd' || key === 'Workspace' || key === 'Pane') {
    row.appendChild(el('span', 'val mono', String(value)));
  } else {
    row.appendChild(el('span', 'val', String(value)));
  }
  parent.appendChild(row);
}
function renderSession(sc) {
  var wasPreview = preview;
  preview = false;
  received = true;
  if (wasPreview) showNotice('');
  if (typeof sc.id === 'string' && sc.id) currentId = sc.id;
  document.getElementById('title').textContent = sc.name || 'Session';
  var fields = document.getElementById('fields');
  fields.textContent = '';
  field(fields, 'Id', sc.id);
  field(fields, 'Name', sc.name);
  field(fields, 'Kind', sc.kind);
  field(fields, 'Mode', sc.mode);
  field(fields, 'Cwd', sc.cwd);
  field(fields, 'Label', sc.label);
  field(fields, 'Workspace', sc.workspaceId);
  field(fields, 'Pane', sc.paneId);
  field(fields, 'Live state', sc.liveState || (sc.live && sc.live.state));
  if (sc.blocked) field(fields, 'Blocked', JSON.stringify(sc.blocked));
  if (Array.isArray(sc.warnings) && sc.warnings.length) field(fields, 'Warnings', sc.warnings.join(', '));
  if (typeof sc.text === 'string') document.getElementById('output').textContent = sc.text;
}
function refreshOutput() {
  if (!currentId) return;
  callTool('herdr_read_output', { id: currentId }).then(function (res) {
    var sc = res && res.structuredContent;
    if (sc && typeof sc.text === 'string') document.getElementById('output').textContent = sc.text;
  }, function (e) { showNotice('Read failed: ' + e.message); });
}
function markClosed() {
  showNotice('Session closed.');
  document.getElementById('promptText').disabled = true;
  document.getElementById('send').disabled = true;
  document.getElementById('refreshOutput').disabled = true;
  document.getElementById('focus').disabled = true;
  document.getElementById('close').disabled = true;
}
function onToolResult(params) {
  var sc = extractStructured(params);
  if (!sc) return;
  if (sc.closed === true) {
    if (typeof sc.id === 'string' && sc.id) currentId = sc.id;
    received = true;
    markClosed();
    return;
  }
  renderSession(sc);
}
function onToolInput(params) {
  var args = params && params.arguments;
  if (args && typeof args.id === 'string' && args.id) currentId = args.id;
}
document.getElementById('refreshOutput').addEventListener('click', refreshOutput);
document.getElementById('focus').addEventListener('click', function () {
  if (!currentId) return;
  callTool('herdr_focus_session', { id: currentId }).then(function () {
    showNotice('Focused.');
  }, function (e) { showNotice('Focus failed: ' + e.message); });
});
document.getElementById('close').addEventListener('click', function () {
  if (!currentId) return;
  callTool('herdr_close_session', { id: currentId }).then(markClosed, function (e) {
    showNotice('Close failed: ' + e.message);
  });
});
document.getElementById('promptForm').addEventListener('submit', function (ev) {
  ev.preventDefault();
  var box = document.getElementById('promptText');
  var text = box.value;
  if (!text || !currentId) return;
  callTool('herdr_prompt', { id: currentId, text: text }).then(function () {
    box.value = '';
    refreshOutput();
  }, function (e) { showNotice('Prompt failed: ' + e.message); });
});
var DEMO_SESSION = {
  id: 'demo-id-0001', name: 'demo-omp', kind: 'omp', mode: 'poteto',
  cwd: '/home/user/project', label: 'Demo session', workspaceId: 'w-demo', paneId: 'p-demo',
  text: '$ omp\\nhello from the preview session\\nready.\\n',
};
handshake();
setTimeout(function () {
  if (!received) {
    preview = true;
    renderSession(DEMO_SESSION);
    showNotice('(preview data)');
  }
}, 900);
`;

export const SESSIONS_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Herdr Bridge Sessions</title>
<style>${CSS}</style>
</head>
<body>
<h1>Herdr Bridge Sessions</h1>
<div class="toolbar"><button id="refresh" class="btn-primary" type="button">Refresh</button><p class="notice" id="notice"></p></div>
<div id="list"></div>
<script>${BRIDGE}${SESSIONS_PAGE}</script>
</body>
</html>
`;

export const SESSION_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Herdr Bridge Session</title>
<style>${CSS}</style>
</head>
<body>
<h1 id="title">Session</h1>
<div id="fields"></div>
<p class="notice" id="notice"></p>
<pre id="output"></pre>
<form id="promptForm">
<textarea id="promptText" placeholder="Prompt this session"></textarea>
<div class="actions">
<button id="send" class="btn-primary" type="submit">Send</button>
<button id="refreshOutput" type="button">Refresh output</button>
<button id="focus" type="button">Focus</button>
<button id="close" class="btn-close" type="button">Close</button>
</div>
</form>
<script>${BRIDGE}${SESSION_PAGE}</script>
</body>
</html>
`;
