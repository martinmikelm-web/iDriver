const progress = key => byId('progress-' + key);
let progressPlans = [], progressState, progressOwner, progressRequest = 0, progressLivePending = false;
let progressAwaitingResume = false;
let rosterVehicles = [];
let rosterEntry;
const rosterKey = owner => 'idriver-roster:' + owner;
const progressClock = new Intl.DateTimeFormat('cs-CZ', {timeZone: 'Europe/Prague', hour:'2-digit', minute:'2-digit', hourCycle:'h23'});
const panelClock = new Intl.DateTimeFormat('cs-CZ', {
  timeZone: 'Europe/Prague', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'
});
const progressEvents = {start:'Nástup na výkon', finish:'Ukončení výkonu', break_start:'Začátek BP', break_end:'Konec BP'};
const progressKey = owner => 'idriver-progress:' + owner;

function progressWrite(state) {
  try {
    localStorage.setItem(progressKey(progressOwner), JSON.stringify(state));
    progressState = state;
    progress('error').textContent = '';
    return true;
  } catch {
    progress('error').textContent = 'Záznam nelze uložit do tohoto prohlížeče.';
    return false;
  }
}
function progressTick() {
  const plan = progressPlans.find(item => item.id === progress('plan').value)?.details;
  const now = new Date();
  const day = progress('date').value;
  const today = pragueToday();
  const delta = (Date.parse(today) - Date.parse(day)) / 86400000;
  const [hours, minutes] = progressClock.format(now).split(':').map(Number);
  const at = delta * 1440 + hours * 60 + minutes;
  const ride = plan?.rides.findLast(item => at >= item.stops[0][1] && at <= item.stops.at(-1)[1]);
  const next = plan?.rides.find(item => item.stops[0][1] > at);
  let label = !day ? 'Vyber datum provozu.' : !plan ? 'Vyber koncept směny.' : 'Podle plánu už další jízda nenásleduje.';
  if (ride) {
    const timed = ride.stops.filter(([, time]) => time !== null);
    const previous = timed.filter(([, time]) => time <= at).at(-1);
    const upcoming = timed.find(([, time]) => time > at);
    label = [ride.line && 'Linka ' + ride.line, 'pořadí ' + ride.order,
      upcoming ? 'mezi ' + previous[0] + ' → ' + upcoming[0] : previous[0]].filter(Boolean).join(' · ');
  } else if (next) {
    const previous = plan.rides[plan.rides.indexOf(next) - 1];
    const bp = next.bp && previous && at >= previous.stops.at(-1)[1];
    label = (bp ? 'Plánovaná BP · ' : 'Další nástup · ') + builderTime(next.stops[0][1]) + ' · ' + next.stops[0][0];
  }
  progress('planned').textContent = label;
  renderProgressPanel(plan, now, at, ride, next);
}
function renderProgress() {
  const state = progressState?.state || 'idle';
  progress('state').textContent = {idle:'Mimo výkon', working:'Na výkonu', resting:'Bezpečnostní přestávka'}[state];
  progress('state').dataset.state = state;
  progress('plan').disabled = progress('date').disabled = state !== 'idle';
  progress('vehicle').disabled = progressAwaitingResume;
  progress('resume').hidden = state === 'idle';
  progress('start').disabled = state !== 'idle' || !progress('vehicle').value || !progress('plan').value || !progress('date').value;
  progress('finish').disabled = progressAwaitingResume || state === 'idle';
  progress('break_start').disabled = progressAwaitingResume || state !== 'working';
  progress('break_end').disabled = progressAwaitingResume || state !== 'resting';
  progress('history').replaceChildren(...(progressState?.events || []).slice().reverse().map(event =>
    builderNode('li', progressClock.format(new Date(event.time)) + ' · ' + progressEvents[event.kind] +
      (event.vehicle ? ' · vůz ' + event.vehicle : ''))));
  progressTick();
}
function markProgress(kind) {
  if (!can('progress.record') || !progressOwner || progress(kind).disabled) return;
  const current = progressState || {};
  const next = {start:'working', finish:'idle', break_start:'resting', break_end:'working'}[kind];
  const event = {kind, time:new Date().toISOString(), vehicle:progress('vehicle').value};
  if (progressWrite({...current,state:next,plan:progress('plan').value,date:progress('date').value,
    vehicle:progress('vehicle').value,events:[...(current.events || []),event].slice(-150)})) {
    renderProgress();
    if (kind === 'start') openProgressPanel();
  } else {
    progress('panel-error').textContent = progress('error').textContent;
  }
}
for (const kind of Object.keys(progressEvents)) progress(kind).addEventListener('click', () => markProgress(kind));

async function progressLive() {
  if (!can('progress.view') || progressLivePending || activeView !== 'prubeh-smeny') return;
  const vehicle = progress('vehicle').value;
  if (!vehicle) return;
  const owner = progressOwner;
  progressLivePending = true;
  try {
    const data = await api('shift-progress-live?' + new URLSearchParams({vehicle}));
    if (owner !== progressOwner || progress('vehicle').value !== vehicle) return;
    if (!data.configured) {
      progress('live').textContent = 'Živá poloha a zpoždění vyžadují připojení ke Golemio.';
    } else if (!data.position) {
      progress('live').textContent = 'PID teď pro vybraný vůz nemá čerstvou polohu.';
    } else {
      const {lat, lon, line, delay, timestamp, last_stop} = data.position;
      const link = builderNode('a', 'Zobrazit polohu vozu');
      link.href = 'https://www.openstreetmap.org/?mlat=' + lat + '&mlon=' + lon + '#map=17/' + lat + '/' + lon;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const timing = delay === null ? 'zpoždění nedostupné' : delay === 0 ? 'včas' :
        (delay > 0 ? 'zpoždění ' : 'náskok ') + Math.abs(delay) + ' s';
      progress('live').replaceChildren('Linka ' + line + ' · ' + timing + ' · ' +
        progressClock.format(new Date(timestamp)) + ' · ', link,
        builderNode('span', 'Poslední zastávka · ' + (last_stop || 'údaj není dostupný')));
      progress('live').lastElementChild.className = 'progress-last-stop';
    }
  } catch (error) {
    if (owner === progressOwner && progress('vehicle').value === vehicle) progress('live').textContent = error.message;
  } finally {
    syncPanelLive();
    progressLivePending = false;
    if (progressOwner && progress('vehicle').value !== vehicle) progressLive();
  }
}
async function loadProgress() {
  const request = ++progressRequest;
  progressOwner = sessionProfile?.id;
  progressState = undefined;
  try {
    progressState = JSON.parse(localStorage.getItem(progressKey(progressOwner))) || {};
  } catch {
    progressState = {};
  }
  progressAwaitingResume = ['working', 'resting'].includes(progressState.state);
  progressPlans = [];
  progress('resume').disabled = true;
  progress('date').value = '';
  progress('live').textContent = 'Vyber vůz.';
  progress('plan').replaceChildren(new Option('Vyber koncept', ''));
  progress('vehicle').replaceChildren(new Option('Vyber vůz', ''));
  renderProgress();
  syncPanelVehicles();
  rosterVehicles = [];
  rosterEntry = undefined;
  progress('register-plan').replaceChildren(new Option('Vyber koncept', ''));
  progress('register-add').disabled = true;
  rosterStatus().textContent = 'Načítám koncepty a katalog…';
  progress('error').textContent = '';
  try {
    const [{vehicles}, data] = await Promise.all([loadTramCatalog(),api('shift-builder?offset=0')]);
    if (request !== progressRequest || !progressOwner) return;
    const plans = [...data.plans];
    let page = data;
    while (page.more && plans.length) {
      page = await api('shift-builder?offset=' + plans.length);
      if (request !== progressRequest || !progressOwner) return;
      if (!page.plans.length) break;
      plans.push(...page.plans);
    }
    progressPlans = plans;
    rosterVehicles = vehicles;
    progress('register-plan').replaceChildren(new Option('Vyber koncept', ''), ...plans.map(({id,details}) =>
      new Option(builderShiftName(details) + ' · ' + builderDepotLabel(details.depot), id)));
    progress('register-add').disabled = !plans.length;
    rosterStatus().textContent = '';
    renderRoster(true);
    for (const {id,details} of plans) progress('plan').add(new Option(
      [builderShiftName(details), builderDepotLabel(details.depot), builderTime(details.rides[0].stops[0][1])].join(' · '),id));
    for (const vehicle of vehicles) progress('vehicle').add(new Option(vehicle.number + ' · ' + vehicle.type,vehicle.number));
    progress('resume').disabled = false;
    syncPanelVehicles();
    progress('live').textContent = progress('vehicle').value ? 'Načítám polohu vybraného vozu…' : 'Vyber vůz.';
    progress('error').textContent = '';
    renderProgress();
    progressLive();
  } catch (error) {
    if (request === progressRequest) rosterStatus().textContent = error.message;
  }
}
progress('resume').addEventListener('click', () => {
  if (!progressState?.state || progressState.state === 'idle' || !progressOwner || !can('progress.view')) return;
  rosterEntry = readRoster().find(entry => entry.planId === progressState.plan && entry.date === progressState.date);
  progress('date').value = progressState.date || '';
  progress('plan').value = progressState.plan || '';
  progress('vehicle').value = progressState.vehicle || '';
  progressAwaitingResume = false;
  renderProgress();
  if (progress('panel-open').disabled) {
    rosterStatus().textContent = 'K rozpracovanému výkonu chybí koncept nebo vůz.';
    return;
  }
  openProgressPanel();
  progressLive();
});
for (const key of ['date','plan','vehicle']) progress(key).addEventListener('change', () => {
  if (!progressOwner || progressAwaitingResume) return;
  progressWrite({...progressState,date:progress('date').value,plan:progress('plan').value,vehicle:progress('vehicle').value});
  renderProgress();
  if (key === 'vehicle') {
    progress('live').textContent = progress('vehicle').value ? 'Načítám polohu vybraného vozu…' : 'Vyber vůz.';
    syncPanelLive();
    progressLive();
  }
});
document.addEventListener('idriver:view', event => {
  if (event.detail === 'prubeh-smeny' || event.detail === 'rozpis-smen') loadProgress();
  else closeProgressPanel();
});
document.addEventListener('idriver:logout', () => {
  closeProgressPanel();
  progressRequest++;
  progressPlans = [];
  rosterVehicles = [];
  rosterEntry = undefined;
  for (const id of ['upcoming-list','register-list','register-plan']) progress(id).replaceChildren();
  progress('register-date').value = '';
  progress('register-status').textContent = progress('roster-status').textContent = '';
  progressState = progressOwner = undefined;
  progress('history').replaceChildren();
  progress('live').textContent = 'Vyber vůz.';
});
setInterval(() => {
  if (activeView === 'prubeh-smeny') {
    progressTick();
    progressLive();
    renderRoster();
  }
}, 20000);

function syncPanelVehicles() {
  const selector = progress('panel-vehicle');
  const assigned = rosterEntry?.vehicles || [];
  selector.replaceChildren(...Array.from(progress('vehicle').options)
    .filter(option => rosterEntry ? assigned.includes(option.value) : true).map(option => option.cloneNode(true)));
  selector.value = progress('vehicle').value;
}

function syncPanelLive() {
  if (!progress('panel').open) return;
  progress('panel-live').replaceChildren(...Array.from(progress('live').childNodes, node => node.cloneNode(true)));
}

function closeProgressPanel() {
  if (progress('panel').open) progress('panel').close();
}

function openProgressPanel() {
  if (!can('progress.view') || progress('panel-open').disabled || progress('panel').open) return;
  syncPanelVehicles();
  progress('panel').showModal();
  syncPanelLive();
  progressTick();
}
progress('panel-open').addEventListener('click', openProgressPanel);
progress('panel-close').addEventListener('click', closeProgressPanel);
progress('panel-vehicle').addEventListener('change', () => {
  if (!can('progress.view') || !progressOwner) return;
  const vehicle = progress('panel-vehicle').value;
  if (!vehicle) {
    progress('panel-vehicle').value = progress('vehicle').value;
    return;
  }
  progress('vehicle').value = vehicle;
  progress('vehicle').dispatchEvent(new Event('change'));
});
for (const kind of Object.keys(progressEvents)) {
  progress('panel-' + kind).addEventListener('click', () => markProgress(kind));
}

function nextPanelEvent(ride, next, at, resting) {
  const upcoming = next?.stops[0];
  if (resting) {
    return ['Další nástup', upcoming && builderTime(upcoming[1]) + ' · ' + upcoming[0]];
  }
  for (const note of ride?.notes || []) {
    const relief = /^Střídání · (.+) · (\d{1,2}:\d{2})$/.exec(note);
    if (!relief) continue;
    const stop = ride.stops.find(([name, time]) => name === relief[1] && time !== null &&
      time >= at && time % 1440 === builderMinutes(relief[2]));
    if (stop) return ['Střídání řidičů', builderTime(stop[1]) + ' · ' + stop[0]];
  }
  if (!upcoming) return ['Konec plánovaných jízd', ''];
  if (next.bp && ride) {
    const last = ride.stops.at(-1);
    return ['Bezpečnostní přestávka', builderTime(last[1]) + ' · ' + last[0]];
  }
  const title = next.kind === 'in' ? 'Zatažení do vozovny' : next.kind === 'manual' ? 'Manipulační jízda' : 'Další odjezd';
  return [title, builderTime(upcoming[1]) + ' · ' + upcoming[0]];
}

function renderProgressPanel(plan, now, at, ride, next) {
  progress('panel-open').disabled = !plan || !progress('vehicle').value || !progress('date').value;
  if (!progress('panel').open) return;
  if (!can('progress.view') || !plan) {
    closeProgressPanel();
    return;
  }
  const previous = next && plan.rides[plan.rides.indexOf(next) - 1];
  const plannedBreak = !ride && next?.bp && previous && at >= previous.stops.at(-1)[1];
  const resting = progressState?.state === 'resting' || plannedBreak;
  const selected = resting ? next : ride || next;
  const stop = selected?.stops.find(([, time]) => time !== null && time >= at);
  const order = selected?.order;
  const code = order && builderCode(plan.depot, order);
  const [event, eventTime] = nextPanelEvent(ride, next, at, resting);
  const content = {
    'panel-clock': panelClock.format(now),
    'panel-state': plannedBreak && progressState?.state !== 'resting' ? 'Plánovaná BP' : progress('state').textContent,
    'panel-ride-label': ride && !resting ? 'Aktuální jízda' : 'Následující jízda',
    'panel-line': selected ? (selected.line ? 'Linka ' + selected.line : builderKinds[selected.kind]) : 'Konec směny',
    'panel-order': order ? 'Pořadí ' + order + (code ? ' · Palubní kód ' + code : '') : '',
    'panel-destination': selected ? 'Cíl · ' + selected.stops.at(-1)[0] : '',
    'panel-stop': stop?.[0] || '—',
    'panel-stop-time': stop ? builderTime(stop[1]) : '',
    'panel-next': event,
    'panel-next-time': (eventTime || '') + (resting && next ? ' · za ' + (next.stops[0][1] - at) + ' min' : ''),
    'panel-error': progress('error').textContent,
  };
  if (selected?.kind === 'in') content['panel-destination'] = 'Zatažení · ' + selected.stops.at(-1)[0];
  for (const [key, value] of Object.entries(content)) {
    if (progress(key).textContent !== value) progress(key).textContent = value;
  }
  if (progress('panel-vehicle').value !== progress('vehicle').value) progress('panel-vehicle').value = progress('vehicle').value;
  for (const kind of Object.keys(progressEvents)) progress('panel-' + kind).disabled = progress(kind).disabled;
}
setInterval(() => {
  if (progress('panel').open) progressTick();
}, 1000);

function readRoster() {
  try {
    const entries = JSON.parse(localStorage.getItem(rosterKey(progressOwner)));
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

function updateRoster(change) {
  try {
    localStorage.setItem(rosterKey(progressOwner), JSON.stringify(change(readRoster())));
    rosterStatus().textContent = '';
    renderRoster(true);
  } catch (error) {
    rosterStatus().textContent = error.message;
  }
}

function rosterStatus() {
  return progress(activeView === 'rozpis-smen' ? 'register-status' : 'roster-status');
}

progress('register-add').addEventListener('click', () => {
  if (!progressOwner || !can('progress.view') || !can('builder.saved')) return;
  const date = progress('register-date').value;
  const planId = progress('register-plan').value;
  if (!date || !progressPlans.some(plan => plan.id === planId)) {
    rosterStatus().textContent = 'Vyber datum a koncept směny.';
    return;
  }
  updateRoster(entries => {
    if (entries.some(entry => entry.date === date && entry.planId === planId)) {
      throw new Error('Tahle směna už je na tento den v rozpisu.');
    }
    return [...entries, {id:crypto.randomUUID(),date,planId,vehicles:[]}];
  });
});

const rosterDateLabel = new Intl.DateTimeFormat('cs-CZ',{weekday:'long',day:'numeric',month:'long',year:'numeric',timeZone:'UTC'});
function renderRoster(force = false) {
  if (!progressOwner || !can('progress.view')) return;
  const today = pragueToday();
  const [hours,minutes] = progressClock.format(new Date()).split(':').map(Number);
  const items = readRoster().map(entry => {
    const plan = progressPlans.find(item => item.id === entry.planId)?.details;
    const start = plan?.rides[0]?.stops[0][1] ?? 0;
    const end = plan?.rides.at(-1)?.stops.at(-1)[1] ?? 0;
    const offset = (Date.parse(entry.date) - Date.parse(today)) / 60000;
    return {entry,plan,start,end,offset};
  }).sort((a,b) => a.offset + a.start - (b.offset + b.start));
  const upcoming = items.filter(item => item.plan && item.offset + item.end >= hours * 60 + minutes);
  const lists = [['upcoming-list',upcoming,false],['register-list',items,true]];
  for (const [id, rows, register] of lists) {
    const list = progress(id);
    const signature = JSON.stringify(rows.map(({entry,plan,start,end}) => [entry,plan?.line,plan?.order,start,end]));
    if (!force && list.dataset.signature === signature) continue;
    list.dataset.signature = signature;
    list.replaceChildren(...rows.map(item => renderRosterCard(item, register)));
    if (!rows.length) list.append(builderNode('p', register ? 'V rozpisu zatím nejsou žádné směny.' :
      'Žádné nadcházející směny. Naplánuj směnu v Rozpisu směn.'));
  }
}

function rosterButton(label, action) {
  const button = builderNode('button', label);
  button.type = 'button';
  button.className = 'secondary';
  button.addEventListener('click', action);
  return button;
}

function renderRosterCard({entry,plan,start,end}, register) {
  const card = builderNode('article', '');
  card.className = 'roster-card';
  card.append(builderNode('strong', plan ? builderShiftName(plan) : 'Koncept nedostupný'),
    builderNode('p', rosterDateLabel.format(new Date(entry.date)) + (plan ? ' · ' + builderTime(start) + ' – ' + builderTime(end) : '')));
  if (plan) {
    for (const place of builderShiftDutyPlaces(plan.rides)) card.append(builderNode('p', place));
  }
  if (plan && can('builder.view') && can('builder.map') && can('builder.saved')) {
    card.append(rosterButton('Mapa směny', () => openBuilderMap(plan.rides, plan.depot)));
  }
  if (register) {
    card.append(rosterButton('Odebrat z rozpisu', () => {
      if (!confirm('Odebrat tuto směnu z rozpisu?')) return;
      updateRoster(entries => entries.filter(item => item.id !== entry.id));
    }));
    return card;
  }
  const fleet = builderNode('div', '');
  fleet.className = 'roster-controls';
  for (const number of entry.vehicles) fleet.append(rosterButton('Odebrat vůz ' + number, () =>
    changeRosterVehicle(entry.id, number, false)));
  if (!entry.vehicles.length) card.append(builderNode('p','Bez přiřazeného vozu'));
  const selector = builderNode('select', '');
  selector.setAttribute('aria-label', 'Vyber vůz ke směně');
  selector.add(new Option('Vyber vůz', ''));
  for (const vehicle of rosterVehicles) {
    if (!entry.vehicles.includes(vehicle.number)) selector.add(new Option(vehicle.number + ' · ' + vehicle.type, vehicle.number));
  }
  const add = rosterButton('Přiřadit vůz', () => changeRosterVehicle(entry.id, selector.value, true));
  add.disabled = true;
  selector.addEventListener('change', () => { add.disabled = !selector.value; });
  fleet.append(selector, add);
  if (entry.vehicles.length) fleet.append(rosterButton('Otevřít palubní panel', () => {
    if (progressState?.state && progressState.state !== 'idle' &&
        (progressState.plan !== entry.planId || progressState.date !== entry.date)) {
      rosterStatus().textContent = 'Nejdřív ukonči rozpracovaný výkon v jeho palubním panelu.';
      return;
    }
    rosterEntry = entry;
    progressAwaitingResume = false;
    progress('date').value = entry.date;
    progress('plan').value = entry.planId;
    progress('vehicle').value = entry.vehicles.includes(progressState?.vehicle) ? progressState.vehicle : entry.vehicles[0];
    progress('live').textContent = 'Načítám polohu vybraného vozu…';
    renderProgress();
    openProgressPanel();
    progressLive();
  }));
  card.append(fleet);
  return card;
}

function changeRosterVehicle(id, vehicle, assign) {
  if (!progressOwner || !can('progress.view') || (assign && !rosterVehicles.some(item => item.number === vehicle))) return;
  updateRoster(entries => entries.map(entry => entry.id === id ? {...entry,vehicles:assign ?
    [...new Set([...entry.vehicles,vehicle])] : entry.vehicles.filter(number => number !== vehicle)} : entry));
}

window.addEventListener('storage', event => {
  if (progressOwner && event.key === rosterKey(progressOwner) && ['prubeh-smeny','rozpis-smen'].includes(activeView)) renderRoster(true);
});
