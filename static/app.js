'use strict';
const byId = id => document.getElementById(id);
const modes = {tram: 'Tramvaj', metro: 'Metro', bus: 'Autobus / trolejbus'};
const normalize = value => value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const formatDate = value => [value.slice(6), value.slice(4, 6), value.slice(0, 4)].join('.');
const calendarDate = value => /^\d{8}$/.test(value) ? value.replace(/^(....)(..)(..)$/, '$1-$2-$3') : '';
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
function scrollToTop() {
  window.scrollTo({top: 0, left: 0, behavior: 'instant'});
}
window.addEventListener('pageshow', event => {
  if (!event.persisted) scrollToTop();
});
const dateInput = byId('date');
function pragueToday() {
  return new Intl.DateTimeFormat('sv-SE', {timeZone: 'Europe/Prague'}).format(new Date());
}
let currentDay = pragueToday(), dateFollowsToday = true, feedRetry;
dateInput.value = currentDay;
let routes = [], directions = [], selected = null, listRequest = 0, detailRequest = 0;
let routeMap, routeOverlay, routeBounds, sessionProfile;
let selectedMode = '', routeStopMarkers = [];
const routeModeColors = {tram: '#ab3941', metro: '#3c57a5', bus: '#18654d'};
const lineModeButtons = [...document.querySelectorAll('[data-line-mode]')];
let accountPage = 1, accountRequest = 0, accountViewVersion = 0;
const viewLinks = [...document.querySelectorAll('.sidebar a[data-view]')];
let activeView = null, linesLoaded = false, railMap, railLayer, railDraft, railPoint;
let railRequest = 0, railSaving = false, railVectorRequest;
let railTracks = [], railPreviewBearing, railSignalBearing;
let railPublicLayer, railImported = [], railTram, railMetro, railGraph;
let railEditing, railSpeedStart, railSpeedPath;
const accountForm = byId('create-account');
const accountEditor = byId('account-editor');
let editingAccount = null, accountMutation = false;
const roleLabels = {admin: 'Správce', employee: 'Zaměstnanec', user: 'Uživatel'};
const accessRole = profile => profile.access_role || (profile.admin ? 'admin' : profile.role === 'employee' ? 'employee' : 'user');
let grants = new Set(), permissionRequest = 0, permissionSaving = false;
const can = key => grants.has(key);
function applyPermissions() {
  for (const element of document.querySelectorAll('#dashboard [data-permission], #signed-in [data-permission]')) {
    element.classList.toggle('permission-denied', !element.dataset.permission.split('|').some(can));
  }
}
const railPidLive = byId('rail-pid-live');
railPidLive.addEventListener('toggle', () => {
  const frame = byId('rail-pid-frame');
  if (railPidLive.open && can('rail.live') && can('rail.view') && !frame.hasAttribute('src')) {
    frame.src = railPidLive.querySelector('a').href;
  }
});
let presenceTab, presenceTimer, presencePending, presenceVersion = 0;

let contentRequests = 0, contentLoadingTimer;
function updateContentLoading() {
  const indicator = byId('content-loading');
  if (contentRequests && sessionProfile) {
    if (indicator.hidden && !contentLoadingTimer) {
      contentLoadingTimer = setTimeout(() => {
        contentLoadingTimer = undefined;
        indicator.hidden = !contentRequests || !sessionProfile;
      }, 180);
    }
    return;
  }
  clearTimeout(contentLoadingTimer);
  contentLoadingTimer = undefined;
  indicator.hidden = true;
}

const sessionTab = (() => {
  try {
    let tab = sessionStorage.getItem('idriver-session-tab');
    if (!tab) {
      tab = crypto.randomUUID();
      sessionStorage.setItem('idriver-session-tab', tab);
    }
    return tab;
  } catch {
    return '';
  }
})();
let sessionRefresh;

function sessionFetch(resource, options) {
  const headers = new Headers(options?.headers);
  if (sessionTab) headers.set('X-iDriver-Tab', sessionTab);
  const request = () => fetch('/api/' + resource, {...options, headers});
  return ['login', 'logout', 'session-refresh'].includes(resource) && navigator.locks ?
    navigator.locks.request('idriver-session', request) : request();
}

function refreshSession() {
  if (!sessionRefresh) {
    sessionRefresh = sessionFetch('session-refresh', {method: 'POST'}).finally(() => {
      sessionRefresh = undefined;
    });
  }
  return sessionRefresh;
}

async function api(path, options) {
  const resource = path.split('?', 1)[0];
  const track = Boolean(sessionProfile) && !['presence', 'accounts/presence', 'logout'].includes(resource);
  if (track) {
    contentRequests++;
    updateContentLoading();
  }
  try {
    let response = await sessionFetch(path, options);
    if (response.status === 401 && !['login', 'logout', 'config'].includes(resource)) {
      const refreshed = await refreshSession();
      response = refreshed.ok ? await sessionFetch(path, options) : refreshed;
    }
    const data = await response.json().catch(() => null);
    if (!data || !response.ok) {
      const message = data?.error || 'Server iDriveru právě neodpovídá. Zkus to znovu.';
      if (response.status === 401 && resource !== 'login' && sessionProfile) showLogin(message);
      throw Object.assign(new Error(message), {status: response.status, code: data?.code});
    }
    return data;
  } finally {
    if (track) {
      contentRequests--;
      updateContentLoading();
    }
  }
}
function showLogin(message = '') {
  listRequest++;
  clearTimeout(feedRetry);
  detailRequest++;
  byId('session-loading').hidden = true;
  byId('dashboard').hidden = true;
  document.body.classList.remove('is-signed-in', 'is-restoring');
  byId('signed-in').hidden = true;
  byId('header-status').textContent = '';
  byId('signed-in-name').textContent = '';
  byId('user-accounts-link').hidden = true;
  sessionProfile = null;
  document.dispatchEvent(new Event('idriver:logout'));
  updateContentLoading();
  grants.clear();
  permissionRequest++;
  routeMap?.remove();
  routeMap = routeOverlay = routeBounds = undefined;
  stopPresence();
  resetAccountView();
  activeView = null;
  linesLoaded = false;
  railRequest++;
  resetRailForm();
  byId('rail-add').disabled = true;
  railMap?.remove();
  railMap = railLayer = railPublicLayer = railVectorRequest = railTram = railMetro = railGraph = undefined;
  railTracks = [];
  railImported = [];
  byId('login').hidden = false;
  byId('login-status').textContent = message;
}
function showDashboard(profile) {
  sessionProfile = profile;
  grants = new Set(profile.permissions);
  applyPermissions();
  currentDay = pragueToday();
  dateFollowsToday = true;
  dateInput.min = dateInput.max = '';
  dateInput.value = currentDay;
  byId('coverage').textContent = '';
  byId('search').value = '';
  selected = null;
  selectedMode = '';
  for (const button of lineModeButtons) button.setAttribute('aria-pressed', String(!button.dataset.lineMode));
  document.body.classList.add('is-signed-in');
  document.body.classList.remove('is-restoring');
  renderSignedIn(profile);
  byId('session-loading').hidden = true;
  byId('login').hidden = true;
  byId('dashboard').hidden = false;
  byId('dashboard').removeAttribute('inert');
  if (can('presence.self')) startPresence();
  history.replaceState(history.state, '', '#uvod');
  showView();
}
function renderSignedIn(profile) {
  byId('signed-in-name').textContent = profile.name || profile.identifier || 'Přihlášený uživatel';
  byId('employee-badge').hidden = profile.role !== 'employee';
  byId('public-role').hidden = profile.role !== 'public';
  byId('admin-badge').hidden = accessRole(profile) !== 'admin';
  byId('signed-in').hidden = false;
  byId('user-accounts-link').hidden = !profile.admin;
}
function setPresenceBadge(badge, online) {
  badge.dataset.status = online === true ? 'online' : online === false ? 'offline' : 'unknown';
  badge.textContent = online === true ? 'Online' : online === false ? 'Offline' : 'Stav nedostupný';
}
function stopPresence() {
  window.clearInterval(presenceTimer);
  presenceVersion++;
  presencePending = undefined;
  setPresenceBadge(byId('own-presence'), undefined);
}
function startPresence() {
  stopPresence();
  presenceTab ??= crypto.randomUUID();
  updatePresence();
  presenceTimer = window.setInterval(updatePresence, 30000);
}
async function updatePresence() {
  if (!can('presence.self') || !presenceTab || presencePending) return;
  const version = presenceVersion;
  if (!navigator.onLine) {
    setPresenceBadge(byId('own-presence'), false);
    return;
  }
  presencePending = api('presence?tab=' + presenceTab, {method: 'POST'});
  try {
    await presencePending;
    if (version === presenceVersion) setPresenceBadge(byId('own-presence'), navigator.onLine);
  } catch {
    if (version === presenceVersion) setPresenceBadge(byId('own-presence'), navigator.onLine ? undefined : false);
  } finally {
    if (version === presenceVersion) {
      presencePending = undefined;
      refreshAccountPresence();
    }
  }
}
window.addEventListener('online', updatePresence);
window.addEventListener('offline', () => setPresenceBadge(byId('own-presence'), false));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) updatePresence();
});
function requestedView() {
  const requested = location.hash.slice(1);
  if (!sessionProfile) return 'uvod';
  if (requested === 'opravneni' && can('permissions.view')) return requested;
  const available = viewLinks.filter(canOpenWorkspaceLink);
  return available.find(link => link.dataset.view === requested)?.dataset.view
    || available[0]?.dataset.view || 'no-access';
}
function canOpenWorkspaceLink(link) {
  return !link.hidden && (!link.dataset.permission || link.dataset.permission.split('|').some(can));
}
const homeDescriptions = {
  linky: 'Jízdní řády, zastávky a odjezdy',
  koleje: 'Koleje, výhybky a návěstidla',
  tramvaje: 'Katalog vozů a jejich závady',
  'tvorba-smeny': 'Nová směna, koncepty a import',
  'rozpis-smen': 'Naplánovat koncept na konkrétní den',
  'prubeh-smeny': 'Nadcházející směny a přiřazené vozy',
  ucet: 'Profil a údaje o přihlášení',
  uzivatele: 'Uživatelské účty a jejich oprávnění',
  'grapp.open': 'Mapa polohy vlaků',
  'education.open': 'Portál Vzdělávání DPP',
};
function showHome() {
  const frame = byId('home-pid-map');
  if (!frame.hasAttribute('src')) frame.src = byId('home-map-link').href;
  const tiles = [...document.querySelectorAll('.workspace-navigation .sidebar a')]
    .filter(link => link.dataset.view !== 'uvod' && canOpenWorkspaceLink(link))
    .map(link => {
      const tile = link.cloneNode(true);
      tile.removeAttribute('id');
      tile.removeAttribute('aria-current');
      const caption = document.createElement('span');
      caption.className = 'home-link-label';
      const title = tile.querySelector('span');
      const detail = document.createElement('small');
      detail.textContent = homeDescriptions[link.dataset.view || link.dataset.permission];
      title.replaceWith(caption);
      caption.append(title, detail);
      return tile;
    });
  byId('home-links').replaceChildren(...tiles);
  byId('home-shortcuts-title').parentElement.hidden = !tiles.length;
}
const workspaceSearch = byId('workspace-search-dialog');
const workspaceQuery = byId('workspace-query');
function filterWorkspace() {
  const filter = normalize(workspaceQuery.value.trim());
  const links = [...document.querySelectorAll('.workspace-navigation .sidebar a')].filter(link =>
    canOpenWorkspaceLink(link) &&
    normalize(link.querySelector('span').textContent).includes(filter));
  byId('workspace-results').replaceChildren(...links.map(link => {
    const row = document.createElement('li');
    const result = link.cloneNode(true);
    result.removeAttribute('id');
    result.addEventListener('click', () => workspaceSearch.close());
    row.append(result);
    return row;
  }));
  byId('workspace-no-results').hidden = links.length > 0;
}
function openWorkspaceSearch() {
  if (!sessionProfile || workspaceSearch.open || document.querySelector('dialog[open]')) return;
  workspaceQuery.value = '';
  filterWorkspace();
  workspaceSearch.showModal();
  workspaceQuery.focus();
}
byId('workspace-search').addEventListener('click', openWorkspaceSearch);
workspaceQuery.addEventListener('input', filterWorkspace);
workspaceQuery.addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  byId('workspace-results').querySelector('a')?.click();
});
document.addEventListener('keydown', event => {
  if (!sessionProfile || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
  if (document.querySelector('dialog[open]') && !workspaceSearch.open) return;
  event.preventDefault();
  if (workspaceSearch.open) workspaceSearch.close();
  else openWorkspaceSearch();
});
document.addEventListener('idriver:logout', () => {
  if (workspaceSearch.open) workspaceSearch.close();
  byId('home-pid-map').removeAttribute('src');
  byId('home-links').replaceChildren();
});

function displayView(view) {
  const root = view === 'opravneni' ? 'uzivatele' : view;
  byId('view-no-access').hidden = root !== 'no-access';
  byId('account-overview').hidden = view !== 'uzivatele';
  byId('permission-view').hidden = view !== 'opravneni';
  byId('accounts-tab').setAttribute('aria-current', view === 'uzivatele' ? 'page' : 'false');
  byId('permissions-tab').setAttribute('aria-current', view === 'opravneni' ? 'page' : 'false');
  for (const link of viewLinks) {
    const current = link.dataset.view === root;
    byId('view-' + link.dataset.view).hidden = !current;
    if (current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}
function showView() {
  if (!sessionProfile) return;
  const view = requestedView();
  if (view === activeView) return;
  if (activeView === 'uzivatele') resetAccountView();
  if (activeView === 'opravneni') permissionRequest++;
  activeView = view;
  displayView(view);
  document.dispatchEvent(new CustomEvent('idriver:view', {detail: view}));
  if (view === 'uvod') {
    showHome();
  } else if (view === 'linky') {
    if (!linesLoaded) {
      linesLoaded = true;
      loadRoutes();
    } else {
      syncServiceDay();
    }
    if (!routeMap) showRouteMap();
    routeMap?.invalidateSize();
  } else if (view === 'koleje') {
    loadRail();
  } else if (view === 'ucet') {
    renderProfile(sessionProfile);
  } else if (view === 'uzivatele') {
    loadAccounts(1);
  } else if (view === 'opravneni') {
    loadPermissionSettings();
  }
}
window.addEventListener('hashchange', showView);
byId('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  byId('login-status').textContent = 'Přihlašování…';
  try {
    const session = await api('login', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        identifier: byId('identifier').value,
        password: byId('password').value,
        remember: byId('remember-session').checked,
      }),
    });
    byId('password').value = '';
    await showDashboard(session);
  } catch (error) {
    byId('login-status').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
byId('logout').addEventListener('click', async event => {
  const button = event.currentTarget;
  const status = byId('header-status');
  button.disabled = true;
  status.textContent = '';
  try {
    if (presenceTab) {
      sessionFetch('presence?tab=' + presenceTab, {method: 'DELETE', keepalive: true}).catch(() => {});
    }
    await api('logout', {method: 'POST'});
    showLogin();
    byId('identifier').focus({preventScroll: true});
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

function accountType(profile) {
  return roleLabels[accessRole(profile)];
}
const profileDate = value => value
  ? new Intl.DateTimeFormat('cs-CZ', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Prague'}).format(new Date(value))
  : '—';

async function loadAccounts(page) {
  const request = ++accountRequest;
  const previous = byId('accounts-prev');
  const next = byId('accounts-next');
  previous.disabled = next.disabled = true;
  const status = byId('account-status');
  status.textContent = 'Načítám účty…';
  try {
    const result = await api('accounts?page=' + page);
    if (request !== accountRequest) return;
    accountPage = page;
    byId('account-list').replaceChildren(...result.accounts.map(profile => {
      const item = document.createElement('li');
      item.dataset.accountId = profile.id;
      const title = document.createElement('strong');
      title.textContent = profile.name || profile.identifier || profile.id;
      const description = document.createElement('span');
      description.textContent = [profile.name && profile.identifier, accountType(profile)].filter(Boolean).join(' · ');
      const summary = document.createElement('div');
      summary.className = 'account-summary';
      summary.append(title, description);
      const actions = document.createElement('div');
      actions.className = 'account-row-actions';
      const presence = document.createElement('span');
      presence.className = 'presence-badge';
      setPresenceBadge(presence, undefined);
      actions.append(presence);
      const edit = document.createElement('button');
      edit.className = 'secondary';
      edit.textContent = 'Upravit';
      edit.addEventListener('click', () => openAccountForm(profile));
      if (can('accounts.edit')) actions.append(edit);
      if (can('accounts.delete') && profile.id !== sessionProfile.id && !profile.admin) {
        const remove = document.createElement('button');
        remove.className = 'secondary';
        remove.textContent = 'Smazat';
        remove.addEventListener('click', () => deleteAccount(profile));
        actions.append(remove);
      }
      item.append(summary, actions);
      return item;
    }));
    status.textContent = result.accounts.length ? '' : 'Na této stránce nejsou žádné účty iDriver.';
    previous.disabled = page === 1;
    next.disabled = !result.has_more;
    refreshAccountPresence();
  } catch (error) {
    if (request === accountRequest) {
      status.textContent = error.message;
      previous.disabled = accountPage === 1;
    }
  }
}
async function refreshAccountPresence() {
  if (activeView !== 'uzivatele' || !sessionProfile?.admin) return;
  const rows = [...byId('account-list').querySelectorAll('[data-account-id]')];
  if (!rows.length) return;
  const ids = rows.map(row => row.dataset.accountId);
  const badges = rows.map(row => row.querySelector('.presence-badge'));
  try {
    const {online} = await api('accounts/presence?' + new URLSearchParams({ids: ids.join(',')}));
    const present = new Set(online);
    badges.forEach((badge, index) => setPresenceBadge(badge, present.has(ids[index])));
  } catch {
    badges.forEach(badge => setPresenceBadge(badge, undefined));
  }
}
function renderProfile(profile) {
  byId('profile').replaceChildren(...[
    ['Jméno', profile.name],
    [profile.role === 'employee' ? 'Osobní číslo' : 'Uživatelské jméno', profile.identifier],
    ['Typ účtu', accountType(profile)],
    ['Účet založen', profileDate(profile.created_at)],
    ['Poslední přihlášení', profileDate(profile.last_sign_in_at)],
  ].flatMap(([label, value]) => {
    const term = document.createElement('dt');
    const definition = document.createElement('dd');
    term.textContent = label;
    definition.textContent = value || '—';
    return [term, definition];
  }));
}
function resetAccountView() {
  accountRequest++;
  accountViewVersion++;
  byId('account-list').replaceChildren();
  closeAccountForm();
  byId('create-account-status').textContent = '';
}
byId('accounts-prev').addEventListener('click', () => loadAccounts(accountPage - 1));
byId('accounts-next').addEventListener('click', () => loadAccounts(accountPage + 1));
function closeAccountForm() {
  accountForm.reset();
  byId('account-editor-status').textContent = '';
  if (accountEditor.open) accountEditor.close();
  editingAccount = null;
}
function openAccountForm(profile = null) {
  if (accountMutation) return;
  editingAccount = profile;
  accountForm.reset();
  byId('account-form-title').textContent = profile ? 'Upravit účet' : 'Založit účet';
  byId('save-account').textContent = profile ? 'Uložit změny' : 'Založit účet';
  byId('account-password-label').textContent = profile
    ? 'Nové heslo (volitelné, alespoň 6 znaků)' : 'Počáteční heslo (alespoň 6 znaků)';
  byId('new-name').value = profile?.name || '';
  const identifier = byId('new-identifier');
  identifier.value = profile?.identifier || '';
  identifier.required = !profile || Boolean(profile.identifier);
  byId('new-password').required = !profile;
  const role = byId('account-access-role');
  role.options[0].hidden = Boolean(profile);
  role.value = profile ? accessRole(profile) : 'auto';
  role.disabled = profile?.id === sessionProfile.id;
  byId('assign-role').hidden = !profile || role.disabled;
  byId('assign-role').disabled = true;
  byId('create-account-status').textContent = '';
  byId('account-editor-status').textContent = '';
  if (!accountEditor.open) accountEditor.showModal();
  identifier.focus({preventScroll: true});
}
byId('account-access-role').addEventListener('change', event => {
  byId('assign-role').disabled = !editingAccount || event.target.value === accessRole(editingAccount);
});
byId('assign-role').addEventListener('click', () => {
  if (!editingAccount || !can('permissions.assign')) return;
  return changeAccount('permissions/role', {
    method: 'PUT', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({id: editingAccount.id, access_role: byId('account-access-role').value}),
  }, 'Role byla uložena.', accountPage);
});
byId('new-account').addEventListener('click', () => openAccountForm());
accountEditor.addEventListener('cancel', event => {
  event.preventDefault();
  if (!accountMutation) closeAccountForm();
});
byId('cancel-account').addEventListener('click', () => {
  if (!accountMutation) closeAccountForm();
});
accountForm.addEventListener('submit', async event => {
  event.preventDefault();
  const edit = editingAccount;
  await changeAccount(edit ? 'accounts/' + edit.id : 'accounts', {
    method: edit ? 'PUT' : 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(Object.fromEntries(new FormData(accountForm))),
  }, edit ? 'Změny byly uloženy.' : 'Účet byl založen.', edit ? accountPage : 1);
});
async function deleteAccount(profile) {
  if (accountMutation) return;
  const label = profile.identifier || profile.name || profile.id;
  if (!window.confirm('Trvale smazat účet „' + label + '“?')) return;
  await changeAccount('accounts/' + profile.id, {method: 'DELETE'}, 'Účet byl smazán.', 1);
}
async function changeAccount(path, options, message, page) {
  if (accountMutation) return;
  const version = accountViewVersion;
  const pageStatus = byId('create-account-status');
  const status = accountEditor.open ? byId('account-editor-status') : pageStatus;
  accountMutation = true;
  byId('save-account').disabled = true;
  byId('assign-role').disabled = true;
  status.textContent = 'Zpracovávám požadavek…';
  try {
    const result = await api(path, options);
    if (result.id && result.id === sessionProfile?.id) {
      sessionProfile = {...sessionProfile, ...result};
      renderSignedIn(sessionProfile);
      renderProfile(sessionProfile);
    }
    if (version !== accountViewVersion || activeView !== 'uzivatele') return;
    closeAccountForm();
    pageStatus.textContent = message;
    await loadAccounts(page);
  } catch (error) {
    if (version === accountViewVersion && activeView === 'uzivatele') status.textContent = error.message;
  } finally {
    accountMutation = false;
    byId('save-account').disabled = false;
    byId('assign-role').disabled = !editingAccount || byId('account-access-role').value === accessRole(editingAccount);
  }
}

async function loadPermissionSettings() {
  const request = ++permissionRequest;
  const rows = byId('permission-rows');
  const status = byId('permission-status');
  rows.replaceChildren();
  byId('save-permissions').disabled = true;
  status.textContent = 'Načítám oprávnění…';
  try {
    const {catalog, roles} = await api('permissions');
    if (request !== permissionRequest) return;
    let group;
    for (const permission of catalog) {
      if (permission.group !== group) {
        group = permission.group;
        const heading = rows.insertRow().insertCell();
        heading.colSpan = 4;
        heading.className = 'permission-group';
        heading.textContent = group;
      }
      const row = rows.insertRow();
      const label = document.createElement('th');
      label.scope = 'row';
      label.textContent = permission.label;
      row.append(label);
      for (const [role, name] of Object.entries(roleLabels)) {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = role === 'admin' || roles[role].includes(permission.key);
        input.disabled = role === 'admin' || Boolean(permission.access);
        input.dataset.role = role;
        input.dataset.key = permission.key;
        input.dataset.saved = String(input.checked);
        input.setAttribute('aria-label', name + ' · ' + permission.label);
        row.insertCell().append(input);
      }
    }
    status.textContent = '';
  } catch (error) {
    if (request === permissionRequest) status.textContent = error.message;
  }
}
function changedPermissions() {
  return [...byId('permission-rows').querySelectorAll('input:not(:disabled)')]
    .filter(input => input.dataset.saved !== String(input.checked));
}
byId('permission-rows').addEventListener('change', () => {
  byId('save-permissions').disabled = permissionSaving || !changedPermissions().length;
});
byId('save-permissions').addEventListener('click', async () => {
  if (permissionSaving || !can('permissions.save')) return;
  const inputs = changedPermissions();
  if (!inputs.length) return;
  const request = permissionRequest;
  const changes = inputs.map(input => ({
    access_role: input.dataset.role, permission_key: input.dataset.key, allowed: input.checked,
  }));
  const status = byId('permission-status');
  permissionSaving = true;
  byId('save-permissions').disabled = true;
  status.textContent = 'Ukládám oprávnění…';
  try {
    await api('permissions', {
      method: 'PUT', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({changes}),
    });
    inputs.forEach((input, index) => { input.dataset.saved = String(changes[index].allowed); });
    if (request === permissionRequest) status.textContent = 'Oprávnění byla uložena.';
  } catch (error) {
    if (request === permissionRequest) status.textContent = error.message;
  } finally {
    permissionSaving = false;
    byId('save-permissions').disabled = !changedPermissions().length;
  }
});

function resetDetail(route, message) {
  detailRequest++;
  const name = route && (route.number || route.id);
  byId('detail-title').textContent = route ? 'Linka ' + name : 'Mapa Prahy';
  byId('line-detail-meta').textContent = route ? [route.name, route.agency].filter(Boolean).join(' · ') : '';
  const badge = byId('line-detail-badge');
  badge.hidden = !route;
  badge.textContent = name || '';
  badge.className = 'badge' + (route ? ' ' + route.mode : '');
  byId('line-detail').dataset.mode = route?.mode || '';
  byId('detail-status').textContent = message;
  byId('direction-label').hidden = true;
  byId('line-journey').hidden = true;
  byId('line-fit').hidden = true;
  byId('map-note').textContent = '';
  byId('stops').replaceChildren();
  byId('times').replaceChildren();
  routeBounds = undefined;
  routeStopMarkers = [];
  routeOverlay?.clearLayers();
}
async function loadRoutes() {
  clearTimeout(feedRetry);
  const id = ++listRequest;
  if (!can('lines.date')) dateInput.value = pragueToday();
  const previouslySelected = selected;
  routes = [];
  selected = null;
  const list = byId('routes');
  list.setAttribute('aria-busy', 'true');
  renderRoutes();
  resetDetail(null, 'Vyberte linku ze seznamu.');
  if (routeMap && previouslySelected) showRouteMap();
  if (!dateInput.value) {
    list.setAttribute('aria-busy', 'false');
    byId('status').textContent = 'Vyberte datum provozu.';
    return;
  }
  byId('status').textContent = 'Načítám linky…';
  try {
    const data = await api('routes?' + new URLSearchParams({date: dateInput.value}));
    if (id !== listRequest) return;
    routes = data.routes;
    const [start, end] = data.coverage;
    dateInput.min = calendarDate(start);
    dateInput.max = calendarDate(end);
    byId('coverage').textContent = start && end
      ? 'Platnost dat ' + [start, end].map(formatDate).join('–') : '';
    renderRoutes();
    if (data.outside_coverage) {
      byId('status').textContent = 'Pro zvolené datum zatím nemáme platná data PID.';
      if (dateFollowsToday) feedRetry = setTimeout(loadRoutes, 60000);
    }
    const matching = routes.find(route => route.id === previouslySelected);
    if (matching) loadDetails(matching);
  } catch (error) {
    if (id !== listRequest) return;
    byId('status').textContent = error.message;
    if (error.code === 'feed_loading') feedRetry = setTimeout(loadRoutes, 15000);
  } finally {
    if (id === listRequest) list.setAttribute('aria-busy', 'false');
  }
}
function filteredRoutes() {
  const term = !can('lines.search') ? '' : normalize(byId('search').value.trim());
  const results = routes.filter(route => (!selectedMode || selectedMode === route.mode) &&
    normalize([route.number, route.name, route.agency,
      route.agency.includes('Dopravní podnik hl. m. Prahy') ? 'DPP' : ''].join(' ')).includes(term));
  if (!term) return results;
  // Keep the feed order within exact matches, number prefixes and other matches.
  const rank = route => {
    const number = normalize(route.number || route.id);
    return number === term ? 0 : number.startsWith(term) ? 1 : 2;
  };
  return results.sort((a, b) => rank(a) - rank(b));
}
function renderRoutes() {
  const visible = filteredRoutes();
  const list = byId('routes');
  list.replaceChildren(...visible.map(route => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'route';
    button.setAttribute('aria-pressed', route.id === selected);
    const number = document.createElement('span');
    number.className = 'badge ' + route.mode;
    number.textContent = route.number || route.id;
    const description = document.createElement('span');
    description.className = 'line-row-description';
    const name = document.createElement('strong');
    name.textContent = route.name || modes[route.mode];
    const agency = document.createElement('small');
    agency.textContent = route.agency || modes[route.mode];
    description.append(name, agency);
    button.append(number, description);
    button.dataset.route = route.id;
    button.disabled = !can('lines.detail');
    button.addEventListener('click', () => loadDetails(route));
    item.append(button);
    return item;
  }));
  const count = byId('line-result-count');
  count.hidden = !routes.length;
  count.textContent = visible.length;
  if (routes.length) byId('status').textContent = visible.length ? '' : 'Filtru neodpovídá žádná linka.';
  else if (byId('coverage').textContent) byId('status').textContent = 'Pro zvolené datum nejsou k dispozici žádné linky.';
}
async function loadDetails(route) {
  if (!can('lines.detail')) return;
  selected = route.id;
  for (const button of byId('routes').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', button.dataset.route === selected);
  }
  resetDetail(route, 'Načítám trasu…');
  const id = detailRequest;
  try {
    const data = await api('patterns?' + new URLSearchParams({date: dateInput.value, route: route.id}));
    if (id !== detailRequest) return;
    directions = mainDirections(data.patterns);
    if (!directions.length) {
      byId('detail-status').textContent = 'Pro tuto linku nejsou dostupné trasy.';
      return;
    }
    byId('direction').replaceChildren(...directions.map((pattern, index) =>
      new Option(pattern.stops[0].name + ' → ' + pattern.stops.at(-1).name, index)));
    byId('direction-label').hidden = directions.length === 1;
    byId('detail-status').textContent = '';
    renderDirection();
  } catch (error) {
    if (id === detailRequest) byId('detail-status').textContent = error.message;
  }
}
function mainDirections(patterns) {
  const byEndpoints = new Map();
  for (const pattern of patterns) {
    const names = pattern.stops.map(stop => stop.name);
    const endpoints = [names[0], names.at(-1)];
    const key = JSON.stringify(endpoints);
    if (!byEndpoints.has(key)) {
      byEndpoints.set(key, {endpoints, count: 0, byStops: new Map()});
    }
    const direction = byEndpoints.get(key);
    const count = pattern.trip_count ?? pattern.departures.length;
    direction.count += count;
    const stopKey = pattern.stop_key ?? JSON.stringify(names);
    if (!direction.byStops.has(stopKey)) {
      direction.byStops.set(stopKey, {representative: pattern, departures: [], count: 0});
    }
    const group = direction.byStops.get(stopKey);
    group.count += count;
    if (count > (group.representative.trip_count ?? group.representative.departures.length)) group.representative = pattern;
    group.departures.push(...pattern.departures);
  }
  const main = [...byEndpoints.values()].sort((a, b) => b.count - a.count)[0];
  if (!main) return [];
  const [from, to] = main.endpoints;
  const reverse = from === to ? null : byEndpoints.get(JSON.stringify([to, from]));
  return (reverse ? [main, reverse] : [main]).map(direction => {
    const group = [...direction.byStops.values()].sort((a, b) =>
      b.count - a.count ||
      (b.representative.stop_count ?? b.representative.stops.length) -
      (a.representative.stop_count ?? a.representative.stops.length))[0];
    return {...group.representative, departures: group.departures};
  });
}
function renderDirection() {
  const pattern = directions[Number(byId('direction').value)];
  showRouteMap(pattern);
  const first = pattern.stops[0].name;
  const stops = byId('stops');
  stops.replaceChildren(...pattern.stops.map((stop, index) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = stop.name;
    button.disabled = !can('lines.stop_focus') || !routeStopMarkers[index];
    button.addEventListener('click', () => focusRouteStop(index));
    item.append(button);
    return item;
  }));
  stops.scrollTop = 0;
  byId('line-stop-count').textContent = pattern.stops.length;

  const departures = pattern.departures.filter(Boolean).map(time => time.replace(/:\d\d$/, ''))
    .sort((a, b) => a.localeCompare(b, 'cs', {numeric: true}));
  const times = byId('times');
  times.replaceChildren(...departures.map(time => {
    const item = document.createElement('li');
    item.textContent = time;
    return item;
  }));
  times.scrollTop = 0;
  byId('line-origin').textContent = first;
  byId('line-departure-count').textContent = departures.length;
  byId('line-no-departures').hidden = departures.length > 0;
  byId('line-journey').hidden = !can('lines.stops') && !can('lines.departures');
}
function focusRouteStop(index) {
  const marker = routeStopMarkers[index];
  if (!marker) return;
  routeMap.setView(marker.getLatLng(), Math.max(routeMap.getZoom(), 16), {animate: false});
  marker.openTooltip();
}
function fitLineRoute() {
  if (routeBounds) routeMap.fitBounds(routeBounds, {padding: [32, 32], maxZoom: 16, animate: false});
}
function showRouteMap(pattern) {
  if (!can('lines.map')) return;
  const container = byId('map');
  const status = byId('map-status');
  byId('map-note').textContent = !pattern ? '' : pattern.shape.length
    ? 'Plánovaná trasa z jízdního řádu PID.'
    : 'Orientační spojnice zastávek.';
  if (!window.L) {
    status.textContent = 'Interaktivní mapu se nepodařilo načíst.';
    return;
  }
  if (!routeMap) {
    const tiles = addPragueBasemap(routeMap = L.map(container, mapOptions('lines.zoom')), can('lines.zoom'));
    tiles.on('tileerror', () => { status.textContent = 'Část mapového podkladu se nepodařilo načíst.'; });
    tiles.on('loading', () => { status.textContent = ''; });
    routeOverlay = L.layerGroup().addTo(routeMap);
  }
  routeOverlay.clearLayers();
  routeStopMarkers = [];
  routeMap.invalidateSize();
  if (!pattern) {
    routeBounds = undefined;
    routeMap.setView([50.085, 14.425], 12, {animate: false});
    return;
  }
  const stops = pattern.stops.map(stop => [stop.lat, stop.lon]);
  const line = pattern.shape.length ? pattern.shape.map(([lon, lat]) => [lat, lon]) : stops;
  const color = routeModeColors[byId('line-detail').dataset.mode] || routeModeColors.bus;
  L.polyline(line, {color: '#fff', weight: 9, opacity: .9, interactive: false}).addTo(routeOverlay);
  L.polyline(line, {color, weight: 5, dashArray: pattern.shape.length ? null : '8 6',
    interactive: false}).addTo(routeOverlay);
  routeStopMarkers = pattern.stops.map((stop, index) => {
    const label = document.createElement('span');
    label.textContent = (index + 1) + '. ' + stop.name;
    return L.circleMarker(stops[index], {
      radius: index === 0 || index === stops.length - 1 ? 6 : 4,
      color, fillColor: '#fff', fillOpacity: 1, weight: 2,
    }).bindTooltip(label).addTo(routeOverlay);
  });
  routeBounds = L.latLngBounds(line).extend(L.latLngBounds(stops));
  byId('line-fit').hidden = false;
  fitLineRoute();
}

function mapOptions(permission) {
  const zoom = can(permission);
  return {zoomControl: false, scrollWheelZoom: zoom, touchZoom: zoom, doubleClickZoom: zoom,
    boxZoom: zoom, keyboard: zoom, tapHold: zoom};
}
function addPragueBasemap(map, zoom, className = '') {
  if (zoom) L.control.zoom({zoomInTitle: 'Přiblížit', zoomOutTitle: 'Oddálit'}).addTo(map);
  return L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    className,
    referrerPolicy: 'strict-origin-when-cross-origin',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">přispěvatelé OpenStreetMap</a>',
  }).addTo(map);
}

const railForm = byId('rail-marker-form');
const railTypes = {
  DOV: 'Dálkově ovládaná výhybka',
  U: 'Ruční uzamykatelná výhybka', Z: 'Zajišťovací výhybka', V: 'Výhybka',
};
const railDirections = {
  sjezdova: {label: 'Sjezdová výhybka', limits: [
    ['Z přímé větve', 30], ['Z odbočné větve', 15],
  ]},
  rozjezdova: {label: 'Rozjezdová výhybka', limits: [
    ['Do přímé i odbočné větve', 15],
  ]},
};

function loadRail() {
  if (!window.L) {
    byId('rail-status').textContent = 'Interaktivní mapu se nepodařilo načíst.';
    return;
  }
  if (!railMap) {
    const bounds = [[49.983645738, 14.2], [50.176160992, 14.65]];
    restoreRailFilters();
    railMap = L.map('rail-map', mapOptions('rail.zoom'));
    addPragueBasemap(railMap, can('rail.zoom'), 'rail-basemap');
    for (const pane of ['rail-switches', 'rail-signals', 'rail-unknown-signals', 'rail-speeds', 'rail-speed-sections']) {
      railMap.createPane(pane);
    }
    railMap.on('zoomend', updateRailZoom);
    railLayer = L.layerGroup().addTo(railMap);
    railMap.fitBounds(bounds, {padding: [20, 20]});
    updateRailZoom();
    railMap.on('click', event => {
      if (!railForm.hidden && !railSaving && byId('rail-map').classList.contains('rail-picking')) {
        if (byId('rail-kind').value === 'signal' && railPoint && railSignalBearing === undefined) {
          selectRailDirection(event.latlng);
        } else {
          setRailPosition(event.latlng);
        }
      }
    });
  }
  railMap.invalidateSize();
  loadRailVector(railMap);
  loadRailMarkers();
}

const railFilterInputs = [...document.querySelectorAll('.rail-filters input')];
const railFilterKey = 'idriver.rail.filters';
function restoreRailFilters() {
  try {
    const saved = JSON.parse(localStorage.getItem(railFilterKey) || '{}');
    for (const input of railFilterInputs) {
      if (typeof saved?.[input.id] === 'boolean') input.checked = saved[input.id];
    }
  } catch {
    // The default filters also work when storage is unavailable.
  }
}
function updateRailZoom() {
  if (!railMap) return;
  const detail = railMap.getZoom() >= 15;
  const switches = (can('rail.switches') && byId('rail-show-switches').checked);
  const signals = (can('rail.signals') && byId('rail-show-signals').checked);
  const speeds = (can('rail.speeds') && byId('rail-show-speeds').checked);
  railMap.getPane('rail-switches').hidden = !detail || !switches;
  railMap.getPane('rail-signals').hidden = !detail || !signals;
  railMap.getPane('rail-unknown-signals').hidden = !detail || !signals || !(can('rail.signals_unknown') && byId('rail-show-unknown').checked);
  railMap.getPane('rail-speeds').hidden = !speeds;
  railMap.getPane('rail-speed-sections').hidden = !speeds;
  byId('rail-zoom-note').hidden = detail || (!switches && !signals);
  if (railTram) {
    if ((can('rail.tram') && byId('rail-show-tram').checked)) railTram.addTo(railMap);
    else railTram.remove();
  }
  if (railMetro) {
    if ((can('rail.metro') && byId('rail-show-metro').checked)) railMetro.addTo(railMap);
    else railMetro.remove();
  }
}
function loadRailVector(map) {
  if (railVectorRequest) return;
  const status = byId('rail-overlay-status');
  status.textContent = 'Načítám vedení kolejí a návěstidla…';
  railVectorRequest = api('rail-vector').then(({tracks, markers}) => {
    if (map !== railMap) return;
    railTracks = tracks.tram;
    railTram = L.layerGroup([
      L.polyline(tracks.tram, {color: '#fff', weight: 5, smoothFactor: .4, interactive: false}),
      L.polyline(tracks.tram, {color: '#065447', weight: 2.5, smoothFactor: .4, interactive: false}),
    ]);
    railMetro = L.layerGroup([
      L.polyline(tracks.subway, {color: '#fff', weight: 5, smoothFactor: .4, interactive: false}),
      L.polyline(tracks.subway, {color: '#344aa1', weight: 2.5, dashArray: '6 5', smoothFactor: .4, interactive: false}),
    ]);
    railPublicLayer = L.layerGroup().addTo(map);
    railImported = markers;
    renderRailMarkers([]);
    updateRailZoom();
    status.textContent = '';
  }).catch(error => {
    if (map !== railMap) return;
    railVectorRequest = undefined;
    status.textContent = 'Vedení kolejí se nepodařilo načíst. ' + error.message;
  });
}

async function loadRailMarkers() {
  const request = ++railRequest;
  const status = byId('rail-status');
  const retry = byId('rail-retry');
  status.textContent = 'Načítám značky…';
  retry.hidden = true;
  try {
    const {markers} = await api('rail-markers');
    await railVectorRequest;
    if (request !== railRequest) return;
    renderRailMarkers(markers);
    status.textContent = markers.length ? '' : 'Na mapě zatím nejsou žádné uživatelské značky.';
    byId('rail-add').disabled = !can('rail.create') || !railWritableKinds().length;
  } catch (error) {
    if (request !== railRequest) return;
    status.textContent = error.message;
    retry.hidden = false;
    byId('rail-add').disabled = true;
  }
}
function renderRailMarkers(markers) {
  railLayer.clearLayers();
  railPublicLayer?.clearLayers();
  const overrides = new Map();
  for (const marker of markers) {
    if (marker.osm_id) overrides.set(marker.osm_id, marker);
    else addRailMarker(marker);
  }
  for (const marker of railImported) {
    const change = overrides.get(marker.id);
    const shown = change ? {...change, reference: marker.reference} : marker;
    addRailMarker(shown, railPublicLayer, true);
  }
}
function nearestRailPosition(marker, tracks, maxDistance = .00027, acceptEdge = () => true, edgePenalty = () => 0) {
  // Approximate local distances in degrees with the longitude axis scaled for Prague.
  const longitudeScale = .643;
  let nearestScore = Infinity;
  let position;
  for (const [index, track] of tracks.entries()) {
    for (let i = 1; i < track.length; i++) {
      const [startLat, startLon] = track[i - 1];
      const [endLat, endLon] = track[i];
      if (marker.latitude < Math.min(startLat, endLat) - maxDistance ||
          marker.latitude > Math.max(startLat, endLat) + maxDistance ||
          marker.longitude < Math.min(startLon, endLon) - maxDistance / longitudeScale ||
          marker.longitude > Math.max(startLon, endLon) + maxDistance / longitudeScale) continue;
      const dx = (endLon - startLon) * longitudeScale;
      const dy = endLat - startLat;
      const lengthSquared = dx * dx + dy * dy;
      if (!lengthSquared) continue;
      const x = (marker.longitude - startLon) * longitudeScale;
      const y = marker.latitude - startLat;
      const t = Math.min(1, Math.max(0, (x * dx + y * dy) / lengthSquared));
      const distance = (x - t * dx) ** 2 + (y - t * dy) ** 2;
      if (distance > maxDistance ** 2 || !acceptEdge(index, dx, dy)) continue;
      const score = Math.sqrt(distance) + edgePenalty(index, t * dx - x, t * dy - y, dx, dy);
      if (score >= nearestScore) continue;
      nearestScore = score;
      position = {
        latitude: startLat + t * (endLat - startLat),
        longitude: startLon + t * (endLon - startLon),
        bearing: (Math.round(Math.atan2(dx, dy) * 180 / Math.PI) + 360) % 360,
        edge: [track[i - 1], track[i]],
      };
    }
  }
  return position;
}
function railDistance(a, b) {
  return Math.hypot(a[0] - b[0], (a[1] - b[1]) * .643);
}
const railNodeKey = point => point.join(',');
function buildRailGraph(tracks, directions = []) {
  const graph = new Map();
  for (const [index, track] of tracks.entries()) {
    for (let i = 1; i < track.length; i++) {
      const a = track[i - 1], b = track[i];
      const aKey = railNodeKey(a), bKey = railNodeKey(b);
      if (aKey === bKey) continue;
      if (!graph.has(aKey)) graph.set(aKey, new Map());
      if (!graph.has(bKey)) graph.set(bKey, new Map());
      if (directions[index] !== -1) graph.get(aKey).set(bKey, b);
      if (directions[index] !== 1) graph.get(bKey).set(aKey, a);
    }
  }
  return graph;
}
function connectedRailPath(graph, start, end) {
  const origin = [start.latitude, start.longitude];
  const destination = [end.latitude, end.longitude];
  if (railDistance(origin, destination) < .000005) return null;
  const traversable = (a, b) => graph.get(railNodeKey(a))?.has(railNodeKey(b));
  const destinationKeys = new Set(end.edge.map(railNodeKey));
  if (start.edge.every(point => destinationKeys.has(railNodeKey(point)))) {
    const [a, b] = start.edge;
    const forwards = railDistance(a, origin) < railDistance(a, destination);
    if (forwards ? traversable(a, b) : traversable(b, a)) return [origin, destination];
  }
  const destinationEdge = new Set(end.edge.filter((point, index) =>
    traversable(point, end.edge[1 - index]) || railDistance(point, destination) === 0).map(railNodeKey));

  const queue = [];
  const candidates = new Map();
  const queuePoint = (point, cost, previous) => {
    const key = railNodeKey(point);
    if (candidates.has(key) && candidates.get(key).cost <= cost) return;
    candidates.set(key, {point, cost, previous});
    const estimate = cost + railDistance(point, destination);
    let low = 0, high = queue.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (queue[middle].estimate > estimate) low = middle + 1;
      else high = middle;
    }
    queue.splice(low, 0, {key, estimate, cost});
  };
  for (const [index, point] of start.edge.entries()) {
    if (traversable(start.edge[1 - index], point) || railDistance(origin, point) === 0) {
      queuePoint(point, railDistance(origin, point), null);
    }
  }
  while (queue.length) {
    const item = queue.pop();
    const current = candidates.get(item.key);
    if (item.cost !== current.cost) continue;
    if (destinationEdge.has(item.key)) {
      const path = [destination];
      let entry = current;
      while (entry) {
        path.push(entry.point);
        entry = candidates.get(entry.previous);
      }
      path.push(origin);
      return path.reverse().filter((point, i, points) => i === 0 || railDistance(point, points[i - 1]) > 0);
    }
    for (const next of graph.get(item.key)?.values() || []) {
      queuePoint(next, current.cost + railDistance(current.point, next), item.key);
    }
  }
  return null;
}
function createLensSymbol(bearing, both = false) {
  const symbol = byId('rail-lens-symbol').cloneNode(true);
  symbol.removeAttribute('id');
  if (Number.isInteger(bearing)) {
    const bearings = both ? [bearing, (bearing + 180) % 360] : [bearing];
    for (const angle of bearings) {
      const arrow = document.createElement('span');
      arrow.className = 'rail-lens-arrow';
      arrow.style.transform = 'translate(-50%, -50%) rotate(' + angle + 'deg) translateY(-18px)';
      symbol.append(arrow);
    }
  }
  return symbol;
}
function addRailMarker(marker, layer = railLayer, imported = false) {
  const switchMarker = marker.kind === 'switch';
  const speedMarker = marker.kind === 'speed';
  const direction = railDirections[marker.switch_direction];
  const switchType = railTypes[marker.switch_code];
  const label = switchMarker ? direction?.label || switchType
    : speedMarker ? marker.speed_kmh + ' km/h' : 'Tramvajové čočky';
  const lens = marker.kind === 'signal';
  const knownBearing = Number.isInteger(marker.signal_bearing);
  const position = lens && !imported && !knownBearing ? nearestRailPosition(marker, railTracks) || marker : marker;
  const symbol = lens ? createLensSymbol(marker.signal_bearing, marker.signal_both) : document.createElement('span');
  if (!lens) symbol.className = 'rail-symbol ' + marker.kind;
  if (switchMarker) {
    if (direction) symbol.classList.add(marker.switch_direction);
    if (marker.switch_code === 'DOV') symbol.classList.add('dov');
  } else if (speedMarker) {
    symbol.textContent = marker.speed_kmh;
  }
  symbol.setAttribute('aria-hidden', 'true');
  const popup = document.createElement('div');
  const title = document.createElement('strong');
  title.textContent = label;
  popup.append(title);
  if (switchMarker && direction) {
    const limits = document.createElement('dl');
    limits.className = 'rail-switch-limits';
    for (const [branch, speed] of direction.limits) {
      const term = document.createElement('dt');
      term.textContent = branch;
      const value = document.createElement('dd');
      value.textContent = speed + ' km/h';
      limits.append(term, value);
    }
    const note = document.createElement('p');
    note.className = 'rail-limit-note';
    note.textContent = 'Obecné limity. Jinou rychlost může stanovit návěst nebo služební příkaz. Ve vozovnách a dílnách platí zvláštní omezení. ';
    const source = document.createElement('a');
    source.href = byId('rail-speed-source').href;
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
    source.textContent = 'DPP D 1/2, § 31';
    note.append(source);
    popup.append(limits, note);
  }
  const details = [marker.note];
  if (lens) {
    details.push(marker.signal_both ? 'Platí pro oba směry jízdy.' : knownBearing
      ? 'Platí pro směr označený šipkou.' : 'Směr platnosti není doložen.');
  }
  if (switchMarker) {
    if (direction && marker.switch_code !== 'V') details.push(marker.switch_code + ' · ' + switchType);
    if (!direction) details.push('Směr neurčen.');
    if (marker.direction_inferred) details.push('Orientačně odvozeno ze směrů přilehlých jednosměrných kolejí v OpenStreetMap.');
  }
  if (speedMarker) details.push(marker.speed_path ? 'Úsek od černého rychlostníku po konec žluté čáry.'
    : 'Starší bodový záznam. Začátek a konec doplníte úpravou značky.');
  if (imported) {
    if (marker.osm_id) details.push('Uživatelská úprava záznamu OpenStreetMap.');
    if (marker.reference) details.push('Evidenční číslo ' + marker.reference);
    if (switchMarker && marker.switch_code !== 'DOV') {
      if (marker.electric === true) details.push('Elektrický pohon. Dálkové ovládání zdroj neuvádí.');
      if (marker.electric === false) details.push('Neelektrické ovládání.');
      if (marker.electric === undefined) details.push('Způsob ovládání neuveden.');
    }
    if (marker.dov_reference_match) details.push('DOV podle evidenčního čísla v seznamu Pražské tramvaje.');
    if (!switchMarker) details.push('Přesný typ návěstidla zdroj neuvádí.');
    details.push('Zdroj OpenStreetMap');
  } else {
    details.push('Uživatelský záznam');
  }
  for (const detail of details.filter(Boolean)) {
    const line = document.createElement('p');
    line.textContent = detail;
    popup.append(line);
  }
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.textContent = 'Upravit';
  edit.addEventListener('click', () => openRailForm(marker, imported));
  if (can('rail.edit') && (switchMarker || can('rail.tram'))) popup.append(edit);
  if (can('rail.delete') && marker.can_delete) {
    const button = document.createElement('button');
    button.textContent = 'Smazat značku';
    button.addEventListener('click', async () => {
      if (!window.confirm('Smazat tento uživatelský záznam?')) return;
      button.disabled = true;
      try {
        await api('rail-markers?id=' + encodeURIComponent(marker.id), {method: 'DELETE'});
        if (railMap) await loadRailMarkers();
      } catch (error) {
        byId('rail-status').textContent = error.message;
        button.disabled = false;
      }
    });
    popup.append(button);
  }
  const pane = speedMarker ? 'rail-speeds' : switchMarker ? 'rail-switches'
    : knownBearing ? 'rail-signals' : 'rail-unknown-signals';
  if (speedMarker && marker.speed_path) {
    drawSpeedPath(marker.speed_path, layer).bindPopup(popup);
  }
  const [width, height] = lens ? [32, 25] : speedMarker ? [28, 24] : [20, 20];
  const icon = L.divIcon({className: 'rail-marker-icon', html: symbol,
    iconSize: [width, height], popupAnchor: [0, -height / 2]});
  L.marker([position.latitude, position.longitude], {pane, icon, title: label, alt: label, bubblingMouseEvents: false})
    .bindPopup(popup).addTo(layer);
}
function drawSpeedPath(path, layer, preview = false) {
  const pane = preview ? 'overlayPane' : 'rail-speed-sections';
  L.polyline(path, {pane, color: '#473400', weight: 9, interactive: false}).addTo(layer);
  const end = path.at(-1);
  L.circleMarker(end, {pane, radius: 5, color: '#473400', fillColor: '#ffdb28', fillOpacity: 1,
    interactive: false}).addTo(layer);
  return L.polyline(path, {pane, color: '#ffdb28', weight: 5, interactive: !preview, bubblingMouseEvents: false}).addTo(layer);
}
function updateRailFields() {
  const kind = byId('rail-kind').value;
  byId('rail-switch-fields').hidden = kind !== 'switch';
  byId('rail-speed-field').hidden = kind !== 'speed';
  byId('rail-speed').required = kind === 'speed';
  byId('rail-direction-actions').hidden = kind !== 'signal' || railPreviewBearing === undefined;
}
function resetRailPlacement() {
  railPreviewBearing = railSignalBearing = railSpeedStart = railSpeedPath = undefined;
  railDraft?.remove();
  railDraft = railPoint = undefined;
  byId('rail-direction-actions').hidden = true;
  const kind = byId('rail-kind').value;
  byId('rail-position').textContent = kind === 'signal' ? 'Klikněte na kolej, pro kterou čočky platí.'
    : kind === 'speed' ? 'Klikněte na začátek rychlostního úseku.' : 'Vyberte místo kliknutím do mapy.';
  byId('rail-form-status').textContent = '';
  byId('rail-save').disabled = true;
}
function resetRailForm() {
  railForm.reset();
  railForm.hidden = true;
  railEditing = undefined;
  byId('rail-kind').disabled = false;
  byId('rail-map').classList.remove('rail-picking');
  resetRailPlacement();
}
function previewRailSignal() {
  railDraft?.remove();
  const icon = L.divIcon({className: 'rail-marker-icon', html: createLensSymbol(railPreviewBearing), iconSize: [32, 25]});
  railDraft = L.marker(railPoint, {icon, interactive: false, keyboard: false}).addTo(railMap);
}
function setRailPosition(latlng) {
  if (railSaving) return;
  if (byId('rail-kind').value === 'speed') {
    setSpeedEndpoint(latlng);
    return;
  }
  resetRailPlacement();
  if (byId('rail-kind').value === 'signal') {
    if (railMap.getZoom() < 17) {
      byId('rail-position').textContent = 'Přibližte mapu tak, abyste mohli vybrat jednotlivou kolej.';
      return;
    }
    const track = nearestRailPosition({latitude: latlng.lat, longitude: latlng.lng}, railTracks, .00011);
    if (!track) {
      byId('rail-position').textContent = 'V okolí není zakreslená tramvajová kolej. Klikněte blíž ke koleji.';
      return;
    }
    railPoint = L.latLng(track.latitude, track.longitude);
    railPreviewBearing = track.bearing;
    previewRailSignal();
    byId('rail-direction-actions').hidden = false;
    byId('rail-position').textContent = 'Klikněte dál po koleji ve směru jízdy nebo potvrďte zobrazenou šipku.';
    return;
  }
  railPoint = latlng;
  railDraft = L.circleMarker(latlng, {radius: 7, color: '#165236', fillColor: '#baf27c',
    fillOpacity: 1, interactive: false}).addTo(railMap);
  byId('rail-position').textContent = 'Vybraná poloha ' + latlng.lat.toFixed(5) + ', ' + latlng.lng.toFixed(5);
  byId('rail-save').disabled = false;
}
function setSpeedEndpoint(latlng) {
  const status = byId('rail-position');
  if (railMap.getZoom() < 17) {
    status.textContent = 'Přibližte mapu tak, abyste mohli vybrat jednotlivou kolej.';
    return;
  }
  const track = nearestRailPosition({latitude: latlng.lat, longitude: latlng.lng}, railTracks, .00011);
  if (!track) {
    status.textContent = 'Klikněte blíž k tramvajové koleji.';
    return;
  }
  if (railSpeedPath) resetRailPlacement();
  if (!railSpeedStart) {
    railSpeedStart = track;
    railPoint = L.latLng(track.latitude, track.longitude);
    railDraft = L.circleMarker(railPoint, {radius: 6, color: '#000', fillColor: '#ffdb28',
      fillOpacity: 1, interactive: false}).addTo(railMap);
    status.textContent = 'Začátek je vybraný. Klikněte na konec úseku.';
    return;
  }
  railGraph ??= buildRailGraph(railTracks);
  const path = connectedRailPath(railGraph, railSpeedStart, track);
  if (!path || path.length < 2 || path.length > 2000) {
    status.textContent = 'Nelze vyznačit úsek po navazujících kolejích. Vyberte jiný konec.';
    return;
  }
  railSpeedPath = path;
  previewSpeedPath();
}
function previewSpeedPath() {
  railDraft?.remove();
  railDraft = L.layerGroup().addTo(railMap);
  drawSpeedPath(railSpeedPath, railDraft, true);
  byId('rail-position').textContent = 'Zkontrolujte žlutě vyznačený úsek od začátku do konce.';
  byId('rail-save').disabled = false;
}
function confirmRailDirection() {
  railSignalBearing = railPreviewBearing;
  byId('rail-position').textContent = 'Směr potvrzen. Šipka ukazuje směr jízdy.';
  byId('rail-save').disabled = false;
}
function selectRailDirection(latlng) {
  const angle = railPreviewBearing * Math.PI / 180;
  const along = (latlng.lat - railPoint.lat) * Math.cos(angle) +
    (latlng.lng - railPoint.lng) * .643 * Math.sin(angle);
  if (Math.abs(along) < .000015) return;
  if (along < 0) {
    railPreviewBearing = (railPreviewBearing + 180) % 360;
    previewRailSignal();
  }
  confirmRailDirection();
}
function railWritableKinds() {
  return ['switch', 'signal', 'speed'].filter(kind => can({
    switch: 'rail.switches', signal: 'rail.signals', speed: 'rail.speeds',
  }[kind]) && (kind === 'switch' || can('rail.tram')));
}
function openRailForm(marker, imported = false) {
  const kinds = railWritableKinds();
  if (railSaving || !can(marker ? 'rail.edit' : 'rail.create')
      || !kinds.length || (marker && !kinds.includes(marker.kind))) return;
  resetRailForm();
  railMap.closePopup();
  railForm.hidden = false;
  const kind = byId('rail-kind');
  for (const option of kind.options) option.disabled = !kinds.includes(option.value);
  kind.value = kinds[0];
  byId('rail-form-title').textContent = marker ? 'Upravit značku' : 'Přidat značku';
  byId('rail-new-placement').hidden = !marker;
  if (!marker) {
    byId('rail-map').classList.add('rail-picking');
    updateRailFields();
    resetRailPlacement();
    kind.focus({preventScroll: true});
    return;
  }
  railEditing = imported ? 'osm:' + (marker.osm_id || marker.id) : marker.id;
  kind.value = marker.kind;
  kind.disabled = true;
  byId('rail-note').value = marker.note || '';
  byId('rail-switch-direction').value = marker.switch_direction || '';
  byId('rail-switch-code').value = marker.switch_code || 'V';
  byId('rail-speed').value = marker.speed_kmh || '';
  resetRailPlacement();
  railPoint = L.latLng(marker.latitude, marker.longitude);
  if (marker.kind === 'speed' && marker.speed_path) {
    railSpeedPath = marker.speed_path;
    previewSpeedPath();
  } else if (marker.kind === 'signal' && Number.isInteger(marker.signal_bearing) && !marker.signal_both) {
    railSignalBearing = railPreviewBearing = marker.signal_bearing;
    previewRailSignal();
    confirmRailDirection();
  } else if (marker.kind === 'switch') {
    byId('rail-position').textContent = 'Uložená poloha je vybraná.';
    byId('rail-save').disabled = false;
  } else {
    railPoint = undefined;
    byId('rail-map').classList.add('rail-picking');
  }
  updateRailFields();
  byId('rail-note').focus({preventScroll: true});
}
byId('rail-add').addEventListener('click', () => openRailForm());
byId('rail-new-placement').addEventListener('click', () => {
  if (railSaving) return;
  resetRailPlacement();
  byId('rail-map').classList.add('rail-picking');
  byId('rail-map').focus({preventScroll: true});
});
byId('rail-kind').addEventListener('change', () => {
  updateRailFields();
  resetRailPlacement();
});
document.querySelector('.rail-filters').addEventListener('change', () => {
  try {
    localStorage.setItem(railFilterKey, JSON.stringify(
      Object.fromEntries(railFilterInputs.map(input => [input.id, input.checked]))));
  } catch {
    // Current selections remain active when storage is unavailable.
  }
  updateRailZoom();
});
byId('rail-flip-direction').addEventListener('click', () => {
  if (railSaving || railPreviewBearing === undefined) return;
  railPreviewBearing = (railPreviewBearing + 180) % 360;
  railSignalBearing = undefined;
  previewRailSignal();
  byId('rail-position').textContent = 'Potvrďte nově zobrazený směr.';
  byId('rail-save').disabled = true;
});
byId('rail-confirm-direction').addEventListener('click', () => {
  if (!railSaving && railPreviewBearing !== undefined) confirmRailDirection();
});
byId('rail-center').addEventListener('click', () => {
  if (!railSaving) setRailPosition(railMap.getCenter());
});
byId('rail-cancel').addEventListener('click', () => {
  if (!railSaving) resetRailForm();
});
byId('rail-retry').addEventListener('click', loadRailMarkers);
railForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (railSaving || !railPoint) return;
  const fields = new FormData(railForm);
  const kind = byId('rail-kind').value;
  const data = {kind, latitude: railPoint.lat, longitude: railPoint.lng, note: fields.get('note')};
  if (kind === 'switch') {
    data.switch_code = fields.get('switch_code');
    data.switch_direction = fields.get('switch_direction') || null;
  }
  if (kind === 'signal') {
    if (railSignalBearing === undefined) return;
    data.signal_bearing = railSignalBearing;
  }
  if (kind === 'speed') {
    if (!railSpeedPath) return;
    data.speed_kmh = Number(fields.get('speed_kmh'));
    data.speed_path = railSpeedPath;
  }
  railSaving = true;
  byId('rail-save').disabled = true;
  byId('rail-form-status').textContent = 'Ukládám značku…';
  try {
    const path = railEditing ? 'rail-markers?id=' + encodeURIComponent(railEditing) : 'rail-markers';
    await api(path, {method: railEditing ? 'PUT' : 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(data)});
    resetRailForm();
    if (railMap) await loadRailMarkers();
  } catch (error) {
    if (!railForm.hidden) byId('rail-form-status').textContent = error.message;
  } finally {
    railSaving = false;
    byId('rail-save').disabled = !railPoint || (kind === 'signal' && railSignalBearing === undefined)
      || (kind === 'speed' && !railSpeedPath);
  }
});
byId('direction').addEventListener('change', renderDirection);
byId('search').addEventListener('input', renderRoutes);
byId('search').addEventListener('keydown', event => {
  if (event.key === 'Enter') byId('routes').querySelector('button')?.click();
});
for (const button of lineModeButtons) {
  button.addEventListener('click', () => {
    selectedMode = button.dataset.lineMode;
    for (const option of lineModeButtons) option.setAttribute('aria-pressed', option === button);
    renderRoutes();
  });
}
byId('line-fit').addEventListener('click', fitLineRoute);
byId('line-today').addEventListener('click', () => {
  dateFollowsToday = true;
  dateInput.value = currentDay = pragueToday();
  loadRoutes();
});
dateInput.addEventListener('change', () => {
  dateFollowsToday = dateInput.value === pragueToday();
  loadRoutes();
});
function syncServiceDay() {
  const today = pragueToday();
  if (activeView !== 'linky' || !dateFollowsToday || today === currentDay) return;
  currentDay = dateInput.value = today;
  loadRoutes();
}
setInterval(syncServiceDay, 30000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) syncServiceDay();
});
async function restoreSession() {
  const status = byId('session-status');
  const spinner = byId('session-spinner');
  const retry = byId('session-retry');
  status.textContent = 'Ověřuji přihlášení…';
  spinner.hidden = false;
  retry.hidden = true;
  try {
    await showDashboard(await api('session'));
  } catch (error) {
    if (error.status === 401) {
      const config = await api('config').catch(() => null);
      showLogin(config?.configured === false ? 'Supabase zatím není nastavená.' : '');
    } else if (error.status === 403) {
      showLogin(error.message);
    } else {
      spinner.hidden = true;
      status.textContent = 'Přihlášení se nepodařilo ověřit. Zkuste to znovu.';
      retry.hidden = false;
    }
  }
}
byId('session-retry').addEventListener('click', restoreSession);
displayView(requestedView());
restoreSession();
