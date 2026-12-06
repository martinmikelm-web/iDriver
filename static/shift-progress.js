const progress = key => byId('progress-' + key);
let progressPlans = [], progressState, progressOwner, progressRequest = 0, progressLivePending = false;
let progressAwaitingResume = false;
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
  progress('resume').hidden = !progressAwaitingResume;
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
  progress('error').textContent = 'Načítám koncepty a katalog…';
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
    for (const {id,details} of plans) progress('plan').add(new Option(
      ['Linka ' + details.line, details.code || details.order, details.depot, builderTime(details.rides[0].stops[0][1])].join(' · '),id));
    for (const vehicle of vehicles) progress('vehicle').add(new Option(vehicle.number + ' · ' + vehicle.type,vehicle.number));
    progress('resume').disabled = false;
    syncPanelVehicles();
    progress('live').textContent = progress('vehicle').value ? 'Načítám polohu vybraného vozu…' : 'Vyber vůz.';
    progress('error').textContent = '';
    renderProgress();
    progressLive();
  } catch (error) {
    if (request === progressRequest) progress('error').textContent = error.message;
  }
}
progress('resume').addEventListener('click', () => {
  if (!progressAwaitingResume || !progressOwner || !can('progress.view')) return;
  progress('date').value = progressState.date || '';
  progress('plan').value = progressState.plan || '';
  progress('vehicle').value = progressState.vehicle || '';
  progressAwaitingResume = false;
  renderProgress();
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
  if (event.detail === 'prubeh-smeny') loadProgress();
  else closeProgressPanel();
});
document.addEventListener('idriver:logout', () => {
  closeProgressPanel();
  progressRequest++;
  progressPlans = [];
  progressState = progressOwner = undefined;
  progress('history').replaceChildren();
  progress('live').textContent = 'Vyber vůz.';
});
setInterval(() => {
  if (activeView === 'prubeh-smeny') {
    progressTick();
    progressLive();
  }
}, 20000);

function syncPanelVehicles() {
  const selector = progress('panel-vehicle');
  selector.replaceChildren(...Array.from(progress('vehicle').options, option => option.cloneNode(true)));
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
