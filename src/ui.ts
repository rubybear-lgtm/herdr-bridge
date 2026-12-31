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
    appInfo: { name: 'herdr-bridge', version: '0.1.0' },
    appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] },
  }).then(function () {
    window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }, '*');
  }).catch(function () {});
}
`;

const CSS = `
body { font-family: system-ui, sans-serif; margin: 12px; color: #161616; background: #fff; }
h1 { font-size: 15px; margin: 0 0 8px; }
table { border-collapse: collapse; width: 100%; }
th, td { border: 1px solid #ddd; padding: 4px 8px; text-align: left; font-size: 13px; vertical-align: top; }
button { margin: 2px; cursor: pointer; }
.mono { font-family: ui-monospace, monospace; }
pre { background: #141414; color: #eee; padding: 8px; overflow: auto; max-height: 320px; font-size: 12px; white-space: pre-wrap; }
textarea { box-sizing: border-box; width: 100%; min-height: 56px; }
.notice { color: #555; font-size: 12px; min-height: 14px; }
.k { font-weight: 600; display: inline-block; min-width: 96px; }
.row { font-size: 13px; margin: 2px 0; }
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
  if (!sessions.length) { wrap.appendChild(el('p', '', 'No sessions.')); return; }
  var table = document.createElement('table');
  var head = document.createElement('thead');
  var hr = document.createElement('tr');
  ['Name', 'Kind', 'Mode', 'State', 'Cwd', 'Id', ''].forEach(function (h) { hr.appendChild(el('th', '', h)); });
  head.appendChild(hr);
  table.appendChild(head);
  var body = document.createElement('tbody');
  sessions.forEach(function (s) {
    var tr = document.createElement('tr');
    tr.appendChild(el('td', '', s.name || ''));
    tr.appendChild(el('td', '', s.kind || ''));
    tr.appendChild(el('td', '', s.mode || ''));
    tr.appendChild(el('td', '', s.liveState || ''));
    tr.appendChild(el('td', '', s.cwd || ''));
    tr.appendChild(el('td', 'mono', s.id ? String(s.id).slice(0, 8) : ''));
    var actions = document.createElement('td');
    var focusBtn = el('button', '', 'Focus');
    focusBtn.addEventListener('click', function () {
      callTool('herdr_focus_session', { id: s.id }).then(function () {
        showNotice('Focused ' + (s.name || s.id) + '.');
      }, function (e) { showNotice('Focus failed: ' + e.message); });
    });
    var closeBtn = el('button', '', 'Close');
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
  row.appendChild(el('span', '', String(value)));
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
<div><button id="refresh" type="button">Refresh</button></div>
<p class="notice" id="notice"></p>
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
<div>
<button id="send" type="submit">Send</button>
<button id="refreshOutput" type="button">Refresh output</button>
<button id="focus" type="button">Focus</button>
<button id="close" type="button">Close</button>
</div>
</form>
<script>${BRIDGE}${SESSION_PAGE}</script>
</body>
</html>
`;
