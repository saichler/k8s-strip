'use strict';

const ALL_NAMESPACES = '*';
const REFRESH_MS = 2000;
const HTTP_UNAUTHORIZED = 401;

const byId = (id) => document.getElementById(id);

let status = null;
let refreshTimer = 0;

class LoginRequired extends Error {}

async function call(method, path, body) {
  const options = { method };
  if (body !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  const text = await response.text();
  const result = text ? JSON.parse(text) : null;
  if (response.ok) return result;
  if (response.status === HTTP_UNAUTHORIZED && path !== '/api/login') throw new LoginRequired(result.error);
  throw new Error(result.error);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function listOf(texts) {
  const list = element('ul');
  list.append(...texts.map((text) => element('li', '', text)));
  return list;
}

// --- Views ---

function showLogin() {
  clearTimeout(refreshTimer);
  status = null;
  if (byId('confirm').open) byId('confirm').close();
  byId('app-view').hidden = true;
  byId('login-view').hidden = false;
  byId('username').focus();
}

function showApp() {
  byId('login-view').hidden = true;
  byId('app-view').hidden = false;
}

function render() {
  byId('applying').hidden = !status.applying;
  byId('errors').replaceChildren(...status.errors.map((text) => element('div', 'banner error', text)));
  renderEntries();
  renderNamespaces();
}

function renderEntries() {
  // Keep the buttons, and with them the keyboard focus, when nothing changed.
  const key = JSON.stringify(status.entries);
  if (byId('entries').dataset.key === key) return;
  byId('entries').dataset.key = key;
  if (status.entries.length === 0) {
    byId('entries').replaceChildren(element('li', 'empty', 'No namespaces yet. Nothing is stripped.'));
    return;
  }
  byId('entries').replaceChildren(...status.entries.map((entry) => {
    const item = element('li');
    item.dataset.entry = entry;
    const name = entry === ALL_NAMESPACES ? '* (all except system namespaces)' : entry;
    const button = element('button', '', 'Remove');
    button.type = 'button';
    button.setAttribute('aria-label', `Remove ${entry}`);
    button.addEventListener('click', () => attempt('entries-error', () => confirmRemove(entry)));
    item.append(element('span', '', name), button);
    return item;
  }));
}

function renderNamespaces() {
  if (status.namespaces.length === 0) {
    byId('namespaces').replaceChildren(element('p', 'empty', 'Add a namespace to see its pods here.'));
    return;
  }
  byId('namespaces').replaceChildren(...status.namespaces.map(renderNamespace));
}

function renderNamespace(namespace) {
  const node = element('div', 'namespace');
  node.dataset.namespace = namespace.name;
  const summary = element('div', 'summary');
  const count = namespace.exists ? `${namespace.stripped} of ${namespace.pods} stripped` : 'Not created yet';
  summary.append(element('h3', '', namespace.name), element('span', 'count', count));
  node.append(summary);
  addIssue(node, 'conflicts', 'Conflict', namespace.conflicts);
  addIssue(node, 'manual-restart', 'Needs manual restart', namespace.manualRestart);
  addIssue(node, 'notes', 'Not fully stripped', namespace.notes);
  return node;
}

function addIssue(node, kind, title, texts) {
  if (texts.length === 0) return;
  const issue = element('div', `issue ${kind}`, title);
  issue.append(listOf(texts));
  node.append(issue);
}

// --- Data ---

async function refresh() {
  clearTimeout(refreshTimer);
  try {
    status = await call('GET', '/api/status');
    byId('connection-error').hidden = true;
    showApp();
    render();
  } catch (error) {
    if (error instanceof LoginRequired) {
      showLogin();
      return;
    }
    showApp();
    byId('connection-error').textContent = `Cannot load the status: ${error.message}`;
    byId('connection-error').hidden = false;
  }
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, REFRESH_MS);
}

async function loadCandidates() {
  const { namespaces } = await call('GET', '/api/cluster-namespaces');
  const available = [ALL_NAMESPACES, ...namespaces].filter((name) => !status.entries.includes(name));
  byId('candidates').replaceChildren(...available.map((name) => {
    const option = element('option');
    option.value = name;
    return option;
  }));
}

// Runs a user action and shows its error where the user is looking.
async function attempt(errorId, action) {
  byId(errorId).textContent = '';
  try {
    await action();
  } catch (error) {
    if (error instanceof LoginRequired) {
      showLogin();
      return;
    }
    byId(errorId).textContent = error.message;
  }
}

// --- Changes ---

function confirmChange(title, button, namespaces, change) {
  byId('confirm-title').textContent = title;
  byId('confirm-text').textContent = namespaces.length > 0
    ? 'The pods in these namespaces will restart now:'
    : 'No existing namespace is affected, so no pods will restart.';
  byId('confirm-namespaces').replaceChildren(...namespaces.map((name) => element('li', '', name)));
  byId('confirm-error').textContent = '';
  const ok = byId('confirm-ok');
  ok.textContent = button;
  ok.disabled = false;
  ok.onclick = async () => {
    ok.disabled = true;
    await attempt('confirm-error', async () => {
      await change();
      byId('confirm').close();
      await refresh();
    });
    ok.disabled = false;
  };
  byId('confirm').showModal();
}

async function confirmAdd(name) {
  if (status.entries.includes(name)) throw new Error(`"${name}" is already in the list`);
  const { namespaces } = await call('GET', `/api/affected-namespaces?add=${encodeURIComponent(name)}`);
  confirmChange(`Add ${name}?`, 'Add and restart', namespaces, async () => {
    await call('POST', '/api/namespaces', { name });
    byId('add-form').reset();
  });
}

async function confirmRemove(entry) {
  const { namespaces } = await call('GET', '/api/affected-namespaces');
  confirmChange(`Remove ${entry}?`, 'Remove and restart', namespaces,
    () => call('DELETE', `/api/namespaces/${encodeURIComponent(entry)}`));
}

// --- Events ---

byId('login-form').addEventListener('submit', (event) => {
  event.preventDefault();
  attempt('login-error', async () => {
    await call('POST', '/api/login', { username: byId('username').value, password: byId('password').value });
    byId('login-form').reset();
    await refresh();
  });
});

byId('logout').addEventListener('click', () => attempt('add-error', async () => {
  await call('POST', '/api/logout');
  showLogin();
}));

byId('add-name').addEventListener('focus', () => attempt('add-error', loadCandidates));

// Safari does not submit a field that has suggestions when Enter is pressed.
// Do it when Enter neither submitted the form nor picked a suggestion.
let enterUnanswered = false;
byId('add-name').addEventListener('keydown', (event) => { enterUnanswered = event.key === 'Enter' && !event.isComposing; });
byId('add-name').addEventListener('input', () => { enterUnanswered = false; });
byId('add-name').addEventListener('keyup', (event) => {
  if (event.key !== 'Enter' || !enterUnanswered) return;
  enterUnanswered = false;
  byId('add-form').requestSubmit();
});

byId('add-form').addEventListener('submit', (event) => {
  event.preventDefault();
  enterUnanswered = false;
  attempt('add-error', () => confirmAdd(byId('add-name').value.trim()));
});

byId('confirm-cancel').addEventListener('click', () => byId('confirm').close());

refresh();
