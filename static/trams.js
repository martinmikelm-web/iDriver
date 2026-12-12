const tramSearch = byId('tram-search');
const tramType = byId('tram-type');
const tramList = byId('tram-list');
const tramDetail = byId('tram-detail');
const defectForm = byId('tram-defect-form');
const tramPhoto = byId('tram-photo');
const tramPhotoSamples = {
  'T3R.P': ['0/05', 'Tatra_T3R.P_on_line_10_at_a_tram_stop.JPG', 960, 'Kevin.B', '3.0'],
  'T3R.PLF': ['7/7a', 'ČKD_Tatra_T3R.PLF_Tram.jpg', 960, 'Samson Ng (D201@EAL)', '4.0', '8261'],
  '14T': ['d/d2', 'Škoda_14T_Tram_in_Prague.jpg', 500, 'Felix Riehle', '4.0'],
  '15T': ['3/34', 'Škoda_15T_9201_on_line_3_-_Prague.JPG', 960, 'Kevin.B', '3.0', '9201'],
  '52T': ['9/9d', '52T_Barrandov.jpg', 960, 'Ventura35', '1.0'],
};
let tramCatalog, tramCatalogRequest, selectedTram, tramTechLoaded, defectRequest = 0, defectOffset = 0, savingDefect = false;

function loadTramCatalog() {
  if (tramCatalog) return Promise.resolve(tramCatalog);
  if (!tramCatalogRequest) {
    tramCatalogRequest = api('trams').then(data => {
      tramCatalog = data;
      return data;
    }).finally(() => { tramCatalogRequest = undefined; });
  }
  return tramCatalogRequest;
}

function tramElement(tag, label) {
  const element = document.createElement(tag);
  element.textContent = label;
  return element;
}

function tramButton(label) {
  const button = tramElement('button', label);
  button.type = 'button';
  return button;
}

function matchesTramQuery(vehicle, query) {
  return [vehicle.number, vehicle.type, vehicle.depot, vehicle.variant].some(value =>
    value?.toLocaleLowerCase('cs').includes(query));
}

function renderTramList() {
  if (!tramCatalog) return;
  const query = tramSearch.value.trim().toLocaleLowerCase('cs');
  const vehicles = tramCatalog.vehicles.filter(vehicle => (!tramType.value || vehicle.type === tramType.value) &&
    matchesTramQuery(vehicle, query));
  const list = document.createDocumentFragment();
  function vehicleButton(vehicle, showType = false) {
    const button = tramButton(vehicle.number);
    button.append(tramElement('small', [showType && vehicle.type, vehicle.depot].filter(Boolean).join(' · ')));
    button.dataset.number = vehicle.number;
    button.setAttribute('aria-pressed', String(selectedTram?.number === vehicle.number));
    button.addEventListener('click', () => showTram(vehicle));
    return button;
  }
  byId('tram-count').textContent = vehicles.length + ' vozů';
  if (!vehicles.length) {
    tramList.replaceChildren(tramElement('p', 'Zadanému hledání neodpovídá žádný vůz.'));
    return;
  }
  if (query || tramType.value) {
    for (const vehicle of vehicles) list.append(vehicleButton(vehicle, true));
    tramList.replaceChildren(list);
    return;
  }
  const expandedTypes = new Set([...tramList.querySelectorAll('details[open]')].map(group => group.dataset.type));
  const groups = new Map();
  for (const vehicle of vehicles) {
    if (!groups.has(vehicle.type)) groups.set(vehicle.type, []);
    groups.get(vehicle.type).push(vehicle);
  }
  for (const [type, members] of groups) {
    const group = document.createElement('details');
    group.className = 'tram-group';
    group.setAttribute('name', 'tram-types');
    group.dataset.type = type;
    group.open = expandedTypes.has(type);
    const summary = tramElement('summary', type);
    summary.append(tramElement('small', String(members.length)));
    const cars = document.createElement('div');
    cars.className = 'tram-group-cars';
    for (const vehicle of members) cars.append(vehicleButton(vehicle));
    group.append(summary, cars);
    list.append(group);
  }
  tramList.replaceChildren(list);
}

async function showTramCatalog() {
  const status = byId('tram-status');
  try {
    status.textContent = 'Načítám katalog…';
    const data = await loadTramCatalog();
    if (activeView !== 'tramvaje') return;
    if (tramType.options.length === 1) {
      for (const type of new Set(data.vehicles.map(vehicle => vehicle.type))) tramType.add(new Option(type, type));
    }
    byId('tram-snapshot').textContent = 'Stav zdroje k ' + new Date(data.date + 'T12:00:00Z').toLocaleDateString('cs-CZ') + '.';
    status.textContent = '';
    renderTramList();
  } catch (error) {
    status.textContent = error.message;
  }
}

function showTramPhoto(vehicle) {
  const credit = byId('tram-photo-credit');
  const sample = tramPhotoSamples[vehicle?.type];
  if (!sample) {
    tramPhoto.src = '/tram-illustration.svg';
    tramPhoto.alt = 'Ilustrace tramvaje';
    credit.textContent = 'Ilustrace iDriveru';
    return;
  }
  const [directory, file, width, author, licenseVersion, number] = sample;
  const name = encodeURIComponent(file);
  const title = number === vehicle.number ? 'Fotografie tohoto vozu' : 'Ilustrační fotografie typu ' + vehicle.type;
  tramPhoto.alt = title;
  tramPhoto.src = 'https://thumb.wikimedia.org/wikipedia/commons/thumb/' + directory + '/' + name + '/' + width + 'px-' + name;
  const source = tramElement('a', author + ' / Wikimedia Commons');
  source.href = 'https://commons.wikimedia.org/wiki/File:' + name;
  const publicDomain = licenseVersion === '1.0';
  const license = tramElement('a', (publicDomain ? 'CC0 ' : 'CC BY-SA ') + licenseVersion);
  license.href = publicDomain ? 'https://creativecommons.org/publicdomain/zero/1.0/' :
    'https://creativecommons.org/licenses/by-sa/' + licenseVersion + '/';
  credit.replaceChildren(title + ' · ', source, ' · ', license);
}
tramPhoto.addEventListener('error', () => {
  if (tramPhoto.getAttribute('src') !== '/tram-illustration.svg') showTramPhoto(null);
});

function showTram(vehicle) {
  selectedTram = vehicle;
  tramTechLoaded = false;
  byId('tram-tech').open = false;
  byId('tram-tech').hidden = !vehicle;
  byId('tram-tech-status').textContent = '';
  byId('tram-tech-facts').replaceChildren();
  for (const button of tramList.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(vehicle?.number === button.dataset.number));
  }
  byId('tram-hero').hidden = byId('tram-credits').hidden = !vehicle;
  byId('tram-defects').hidden = !vehicle || !can('trams.defects');
  byId('tram-facts').replaceChildren();
  byId('tram-defects-list').replaceChildren();
  byId('tram-defects-status').textContent = '';
  byId('tram-defects-more').hidden = true;
  defectForm.reset();
  defectRequest++;
  if (!vehicle) return;
  byId('tram-number').textContent = 'Vůz ' + vehicle.number;
  byId('tram-detail-type').textContent = vehicle.type;
  if (!tramDetail.open) {
    tramDetail.showModal();
    tramDetail.scrollTop = 0;
  }
  showTramPhoto(vehicle);
  byId('tram-source').href = 'https://tram.mobilnitabla.cz/vuz/' + vehicle.number;
  const facts = [['Typ', vehicle.type], ['Domovská vozovna', vehicle.depot || 'Zdroj neuvádí'], ['Aktuální vozovna', 'Načítám…'], ['Varianta', vehicle.variant],
    ['Stav podle zdroje', vehicle.inactive && 'Odstavený vůz']];
  for (const [label, value] of facts) {
    if (!value) continue;
    const field = tramElement('dd', value);
    byId('tram-facts').append(tramElement('dt', label), field);
    if (label === 'Aktuální vozovna') loadDispatchDepot(vehicle.number, field);
  }
  if (can('trams.defects')) loadTramDefects();
}

async function loadDispatchDepot(number, field) {
  try {
    const {depot, date} = await api('tram-depot?' + new URLSearchParams({vehicle: number}));
    const day = new Date(date + 'T12:00:00Z').toLocaleDateString('cs-CZ');
    field.textContent = depot ? depot + ' · podle posledního vypravení k ' + day : 'Zdroj neuvádí';
  } catch (error) {
    field.textContent = error.message;
  }
}

async function loadTramDefects(offset = 0) {
  if (!selectedTram || !can('trams.defects')) return;
  const request = ++defectRequest;
  const status = byId('tram-defects-status');
  const more = byId('tram-defects-more');
  const list = byId('tram-defects-list');
  more.hidden = true;
  status.textContent = 'Načítám hlášení…';
  try {
    const data = await api('tram-defects?' + new URLSearchParams({vehicle: selectedTram.number, offset}));
    if (request !== defectRequest) return;
    if (!offset) list.replaceChildren();
    for (const defect of data.defects) {
      const row = tramElement('li', '');
      const date = new Date(defect.created_at).toLocaleString('cs-CZ', {timeZone: 'Europe/Prague'});
      row.append(tramElement('strong', defect.resolved ? 'Vyřešeno' : 'Otevřeno'),
        tramElement('p', defect.description), tramElement('small', date));
      const actions = document.createElement('div');
      actions.className = 'tram-defect-actions';
      if (can('trams.edit')) {
        const edit = tramButton('Upravit');
        edit.className = 'secondary';
        edit.dataset.permission = 'trams.edit';
        edit.addEventListener('click', () => editTramDefect(row, defect, actions));
        actions.append(edit);
      }
      if (!defect.resolved && can('trams.resolve')) {
        const button = tramButton('Označit za vyřešenou');
        button.className = 'secondary';
        button.dataset.permission = 'trams.resolve';
        button.addEventListener('click', () => saveTramDefect('PATCH', defect.id, button));
        actions.append(button);
      }
      if (can('trams.delete')) {
        const remove = tramButton('Smazat');
        remove.className = 'secondary';
        remove.dataset.permission = 'trams.delete';
        remove.addEventListener('click', () => {
          if (window.confirm('Opravdu smazat toto hlášení závady?')) saveTramDefect('DELETE', defect.id, remove);
        });
        actions.append(remove);
      }
      if (actions.children.length) row.append(actions);
      list.append(row);
    }
    defectOffset = offset + data.defects.length;
    more.hidden = !data.has_more;
    status.textContent = list.children.length ? '' : 'K tomuto vozu nejsou žádná hlášení.';
  } catch (error) {
    if (request === defectRequest) {
      status.textContent = error.message;
      more.hidden = !offset;
    }
  }
}

function editTramDefect(row, defect, actions) {
  const form = document.createElement('form');
  form.className = 'tram-defect-editor';
  const label = tramElement('label', 'Upravit popis závady');
  const input = document.createElement('textarea');
  input.required = true;
  input.maxLength = 600;
  input.rows = 3;
  input.value = defect.description;
  label.append(input);
  const controls = document.createElement('div');
  controls.className = 'tram-defect-actions';
  const save = tramButton('Uložit změnu');
  save.type = 'submit';
  const cancel = tramButton('Zrušit');
  cancel.className = 'secondary';
  cancel.addEventListener('click', () => {
    form.remove();
    actions.hidden = false;
    actions.querySelector('button').focus();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    saveTramDefect('PUT', defect.id, save, input.value);
  });
  controls.append(save, cancel);
  form.append(label, controls);
  actions.hidden = true;
  row.append(form);
  input.focus();
}

async function saveTramDefect(method, id, button, description = defectForm.elements.description.value) {
  if (savingDefect || !selectedTram) return;
  const vehicle = selectedTram;
  const profile = sessionProfile;
  const params = new URLSearchParams({vehicle: vehicle.number});
  if (id) params.set('id', id);
  const options = {method};
  if (method === 'POST' || method === 'PUT') {
    options.headers = {'Content-Type': 'application/json'};
    options.body = JSON.stringify({description});
  }
  savingDefect = button.disabled = true;
  try {
    await api('tram-defects?' + params, options);
    if (selectedTram === vehicle && sessionProfile === profile) {
      if (method === 'POST') defectForm.reset();
      await loadTramDefects();
    }
  } catch (error) {
    if (selectedTram === vehicle && sessionProfile === profile) byId('tram-defects-status').textContent = error.message;
  } finally {
    savingDefect = button.disabled = false;
  }
}

byId('tram-tech').addEventListener('toggle', async event => {
  const vehicle = selectedTram;
  if (!event.currentTarget.open || !vehicle || tramTechLoaded) return;
  tramTechLoaded = true;
  const status = byId('tram-tech-status');
  status.textContent = 'Načítám technické údaje…';
  try {
    const data = await api('tram-details?' + new URLSearchParams({vehicle: vehicle.number}));
    if (selectedTram !== vehicle) return;
    const facts = data.facts.flatMap(([label, value]) => [tramElement('dt', label), tramElement('dd', value)]);
    byId('tram-tech-facts').replaceChildren(...facts);
    status.textContent = facts.length ? '' : 'Zdroj u tohoto vozu technické údaje neuvádí.';
  } catch (error) {
    if (selectedTram !== vehicle) return;
    tramTechLoaded = false;
    status.textContent = error.message;
  }
});
tramSearch.addEventListener('input', renderTramList);
tramType.addEventListener('change', renderTramList);
byId('tram-defects-more').addEventListener('click', () => loadTramDefects(defectOffset));
defectForm.addEventListener('submit', event => {
  event.preventDefault();
  saveTramDefect('POST', '', event.submitter || defectForm.querySelector('button'));
});
byId('tram-close').addEventListener('click', () => tramDetail.close());
tramDetail.addEventListener('close', () => {
  if (!tramDetail.open) showTram(null);
});
document.addEventListener('idriver:view', event => {
  if (event.detail === 'tramvaje') showTramCatalog();
  else if (tramDetail.open) tramDetail.close();
});

function showTramDispatchTab(dispatch) {
  byId('tram-dispatch').hidden = !dispatch;
  byId('tram-catalog').hidden = dispatch;
  byId('tram-catalog-tab').setAttribute('aria-pressed', String(!dispatch));
  byId('tram-dispatch-tab').setAttribute('aria-pressed', String(dispatch));
}
byId('tram-catalog-tab').addEventListener('click', () => showTramDispatchTab(false));
byId('tram-dispatch-tab').addEventListener('click', () => {
  const date = byId('tram-dispatch-form').elements.namedItem('date');
  if (!date.value) date.value = pragueToday();
  showTramDispatchTab(true);
});
for (const tab of [byId('tram-catalog-tab'), byId('tram-dispatch-tab')]) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary';
  button.textContent = tab.textContent;
  button.addEventListener('click', () => {
    if (!can('trams.view')) return;
    tab.click();
    if (activeView === 'tramvaje') tab.focus({preventScroll: true});
    else location.hash = 'tramvaje';
  });
  byId('tram-flyout').append(button);
}
const tramDispatchForm = byId('tram-dispatch-form');
const tramDispatchNotice = byId('tram-dispatch-notice');
function showTramDispatchNotice(message) {
  if (activeView !== 'tramvaje' || byId('tram-dispatch').hidden) return;
  byId('tram-dispatch-notice-text').textContent = message;
  if (!tramDispatchNotice.open) tramDispatchNotice.showModal();
}

const tramLiveClock = new Intl.DateTimeFormat('cs-CZ', {
  timeZone: 'Europe/Prague', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

const homeTramForm = byId('home-tram-search');
const homeTramInput = homeTramForm.elements.namedItem('query');
const homeTramResults = byId('home-tram-results');
const homeTramStatus = byId('home-tram-status');
let homeTramRequest = 0;

async function showHomeTramResults() {
  const request = ++homeTramRequest;
  const owner = sessionProfile;
  const query = homeTramInput.value.trim().toLocaleLowerCase('cs');
  homeTramResults.replaceChildren();
  homeTramStatus.textContent = '';
  if (!query || !can('trams.view')) return;
  if (!tramCatalog) homeTramStatus.textContent = 'Načítám katalog…';
  const isCurrent = () => request === homeTramRequest && owner === sessionProfile && activeView === 'uvod';
  try {
    const catalog = await loadTramCatalog();
    if (!isCurrent()) return;
    const matches = catalog.vehicles.filter(vehicle => matchesTramQuery(vehicle, query));
    const results = document.createDocumentFragment();
    for (const vehicle of matches) {
      const button = tramButton(vehicle.number);
      button.append(tramElement('small', [vehicle.type, vehicle.depot].filter(Boolean).join(' · ')));
      button.addEventListener('click', () => showTram(vehicle));
      results.append(button);
    }
    homeTramResults.replaceChildren(results);
    homeTramStatus.textContent = matches.length ? 'Nalezené vozy: ' + matches.length : 'Žádný odpovídající vůz.';
  } catch (error) {
    if (isCurrent()) homeTramStatus.textContent = error.message;
  }
}
homeTramInput.addEventListener('input', showHomeTramResults);
homeTramForm.addEventListener('submit', event => {
  event.preventDefault();
  showHomeTramResults();
});
document.addEventListener('idriver:view', event => {
  if (event.detail === 'uvod' && homeTramInput.value) showHomeTramResults();
});
document.addEventListener('idriver:logout', () => {
  homeTramRequest++;
  homeTramForm.reset();
  homeTramStatus.textContent = '';
  homeTramResults.replaceChildren();
  if (tramDetail.open) tramDetail.close();
});

function tramDispatchLiveControls(number, links, search) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary';
  button.textContent = 'Aktualizovat polohu';
  button.setAttribute('aria-label', 'Aktualizovat polohu vozu ' + number);

  const readings = document.createElement('div');
  readings.className = 'tram-dispatch-live-status';
  readings.setAttribute('role', 'status');
  button.addEventListener('click', async () => {
    const owner = sessionProfile;
    button.disabled = true;
    readings.textContent = 'Načítám aktuální údaje…';
    try {
      const {configured, position, last_known: lastKnown, live_unavailable: unavailable, current_duty: currentDuty} =
        await api('tram-dispatch-live?' + new URLSearchParams({vehicle: number, origin_line: (search.get('line') || '').trim().toUpperCase(), order: (search.get('order') || '').trim()}));
      if (owner !== sessionProfile || !readings.isConnected) return;
      const message = !configured ? 'Golemio není připojeno.' :
        unavailable ? 'Živá data se nepodařilo načíst.' : 'Pro tento vůz není dostupná čerstvá poloha.';
      const dutyNote = document.createElement('div');
      if (currentDuty) {
        dutyNote.textContent = 'Na hledaném oběhu právě hlásí jiný vůz: ' + currentDuty.number +
          ' · linka ' + currentDuty.line + ' · Golemio ' + tramLiveClock.format(new Date(currentDuty.timestamp));
      }
      if (!position && !lastKnown) {
        readings.textContent = message;
        if (currentDuty) readings.append(dutyNote);
        return;
      }

      const data = position || lastKnown;
      const {lat, lon, timestamp, line, delay, last_stop, next_stop} = data;
      const timing = position ? (delay == null ? 'Zpoždění nedostupné' : delay === 0 ? 'Včas' :
        (delay > 0 ? 'Zpoždění ' : 'Náskok ') + Math.abs(delay) + ' s') : 'Zpoždění při záznamu: ' + (delay || 'nezjištěno');
      const observed = position ? tramLiveClock.format(new Date(timestamp)) :
        data.date.split('-').reverse().join('.') + ' ' + data.time;
      const headsign = position?.headsign ? ' → ' + position.headsign : '';
      const block = position?.origin_line && position.sequence != null
        ? ' · oběh ' + position.origin_line + '/' + String(position.sequence).padStart(2, '0')
        : (lastKnown?.order ? ' · pořadí ' + lastKnown.order : '');
      const title = document.createElement('div');
      title.textContent = (position ? 'Živě · Golemio' : message + ' Poslední záznam · Monitor PID') +
        ' · vůz ' + number + ' · linka ' + line + headsign + block + ' · ' + timing + ' · ' + observed;
      const stops = document.createElement('div');
      stops.textContent = 'Poslední zastávka: ' + (last_stop || 'neznámá') +
        ' · Následující zastávka: ' + (next_stop || 'neznámá');
      readings.replaceChildren(title, stops);
      if (currentDuty) readings.append(dutyNote);
      if (position?.agency) {
        const agency = document.createElement('div');
        agency.textContent = 'Dopravce: ' + position.agency;
        readings.append(agency);
      }
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        const link = document.createElement('a');
        link.href = 'https://www.openstreetmap.org/?mlat=' + lat + '&mlon=' + lon + '#map=17/' + lat + '/' + lon;
        link.textContent = position ? 'Poloha na mapě' : 'Poslední poloha na mapě';
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        readings.append(link);
      }
    } catch (error) {
      if (owner === sessionProfile && readings.isConnected) {
        readings.textContent = error.status === 404
          ? 'Tato verze serveru ještě nepodporuje živou polohu ve vypravení. Na místním serveru restartuj npm run dev.'
          : error.message;
      }
    } finally {
      button.disabled = false;
    }
  });
  links.append(button);
  return readings;
}

let observedSearch = 0;
const observedMaps = new Set();
const observedMapDialog = byId('tram-observed-map-dialog');
const observedMapButton = byId('tram-observed-map-open');
let overviewMap;
let overviewRun = 0;

observedMapDialog.addEventListener('close', () => {
  ++overviewRun;
  overviewMap?.remove();
  overviewMap = undefined;
});

function observedTripParams(date, record) {
  return new URLSearchParams({date, vehicle: record.vehicle, trip: record.trip_id, start: record.trip_started_at});
}

function observedStopTimes(stop, planned) {
  const format = value => value.includes('T') ? tramLiveClock.format(new Date(value)) : value;
  const labels = planned ? {arrival: 'Příj.', departure: 'Odj.'} :
    {arrival: 'Potvrzený příjezd', departure: 'Potvrzený odjezd'};
  return Object.entries(labels).map(([event, label]) => {
    const value = stop[(planned ? 'planned_' : '') + event];
    return value && label + ' ' + format(value);
  }).filter(Boolean).join(' · ');
}

function observedTimetable(stops) {
  const table = tramElement('table', '');
  table.className = 'tram-observed-timetable';
  const header = table.createTHead().insertRow();
  for (const [label, css] of [['Zastávka', ''], ['Plán', 'tram-time-plan'], ['Skutečnost', 'tram-time-actual']]) {
    const cell = tramElement('th', label);
    cell.scope = 'col';
    if (css) cell.className = css;
    header.append(cell);
  }
  const body = table.createTBody();
  for (const stop of stops) {
    const row = body.insertRow();
    row.insertCell().textContent = stop.name;
    for (const [planned, css] of [[true, 'tram-time-plan'], [false, 'tram-time-actual']]) {
      const cell = row.insertCell();
      cell.dataset.timeLabel = planned ? 'Plán' : 'Skutečnost';
      const value = observedStopTimes(stop, planned);
      cell.textContent = value || (planned ? '—' : 'Nepotvrzeno');
      if (value) cell.className = css;
    }
  }
  return table;
}

const observedStopColor = stop => stop.arrival || stop.departure ? '#168344' : '#2765bd';

function observedStopMarker(stop, layer) {
  return L.circleMarker([stop.latitude, stop.longitude], {
    radius: 5, color: observedStopColor(stop), fillOpacity: 0.9, weight: 2,
  }).addTo(layer);
}

async function openObservedMap(date, records) {
  if (observedMapDialog.open) return;
  const run = ++overviewRun;
  const status = byId('tram-observed-map-status');
  observedMapDialog.showModal();
  if (!window.L) {
    status.textContent = 'Mapu se nepodařilo načíst.';
    return;
  }
  overviewMap = L.map(byId('tram-observed-map-canvas'), {zoomControl: false}).setView([50.08, 14.44], 12);
  addPragueBasemap(overviewMap, true);
  const map = overviewMap;
  const bounds = L.latLngBounds([]);
  const drawn = new Set();
  const stopMarkers = new Map();
  const current = () => run === overviewRun && observedMapDialog.open;
  let next = 0;
  let completed = 0;
  let failed = 0;
  let withoutRoute = 0;
  status.textContent = 'Načítám trasy…';

  async function loadTrips() {
    while (current() && next < records.length) {
      const record = records[next++];
      try {
        const {shape = [], track_segments: segments = [], records: points, timetable: stops = []} =
          await api('tram-observed-trip?' + observedTripParams(date, record));
        if (!current()) return;
        const routes = shape.length >= 2 ? [shape] : segments;
        if (!routes.length) withoutRoute++;
        for (const route of routes) {
          const key = JSON.stringify([record.line, route]);
          if (drawn.has(key)) continue;
          drawn.add(key);
          const layer = L.polyline(route, {dashArray: shape.length >= 2 ? undefined : '4 5'}).addTo(map);
          layer.bindTooltip(tramElement('span', 'Linka ' + record.line +
            (shape.length >= 2 ? ' · trasa PID' : ' · odhad po kolejích')));
          bounds.extend(layer.getBounds());
        }
        for (const stop of stops) {
          if (!Number.isFinite(stop.latitude) || !Number.isFinite(stop.longitude)) continue;
          let item = stopMarkers.get(stop.id);
          if (!item) {
            const marker = observedStopMarker(stop, map);
            item = {marker, entries: []};
            stopMarkers.set(stop.id, item);
            bounds.extend(marker.getLatLng());
            marker.bindPopup(() => observedTimetable(item.entries), {maxHeight: 260, maxWidth: 420});
          }
          if (stop.arrival || stop.departure) item.marker.setStyle({color: observedStopColor(stop)});
          item.entries.push({...stop, name: stop.name + ' · linka ' + record.line +
            (record.duty ? '/' + record.duty : '') + ' · vůz ' + record.vehicle});
        }
        if (!routes.length) for (const point of points) {
          const location = [point.latitude, point.longitude];
          L.circleMarker(location, {radius: 3}).addTo(map);
          bounds.extend(location);
        }
      } catch {
        if (!current()) return;
        failed++;
      }
      completed++;
      if (completed % 10 === 0) status.textContent = 'Načteno ' + completed + ' z ' + records.length + ' jízd…';
    }
  }

  await Promise.all(Array.from({length: Math.min(6, records.length)}, loadTrips));
  if (!current()) return;
  if (bounds.isValid()) map.fitBounds(bounds, {padding: [16, 16], maxZoom: 17});
  status.textContent = 'Načtené jízdy: ' + (completed - failed) +
    (withoutRoute ? ' · pouze hlášení: ' + withoutRoute : '') +
    (failed ? ' · nepodařilo se načíst: ' + failed : '');
}


function clearObservedTrams() {
  if (observedMapDialog.open) observedMapDialog.close();
  observedMapButton.disabled = true;
  observedMapButton.onclick = null;
  for (const map of observedMaps) map.remove();
  observedMaps.clear();
  byId('tram-observed-results').replaceChildren();
  byId('tram-observed-more').hidden = true;
}

async function showObservedTrams(query) {
  const request = ++observedSearch;
  clearObservedTrams();
  const status = byId('tram-observed-status');
  const list = byId('tram-observed-results');
  const more = byId('tram-observed-more');
  status.textContent = 'Načítám zaznamenané jízdy…';
  try {
    const {records, collector} = await api('tram-observed-day?' + query);
    if (request !== observedSearch) return;
    status.textContent = records.length ? 'Zaznamenané jízdy: ' + records.length :
      'Pro vybrané datum a filtry nejsou uložená hlášení.';
    const line = (query.get('line') || '').trim().toUpperCase();
    const duty = (query.get('order') || '').trim();
    const vehicle = (query.get('vehicle') || '').trim();
    const mappedTrips = (vehicle || (line && duty)) ? records.filter(record =>
      (!vehicle || record.vehicle === vehicle) &&
      (!line || record.line === line) &&
      (!duty || (record.duty && Number(record.duty) === Number(duty)))) : [];
    observedMapButton.disabled = !mappedTrips.length;
    if (records.length && !mappedTrips.length) {
      status.textContent = vehicle || (line && duty) ? 'Pro mapu nejsou k dispozici jízdy odpovídající filtrům.' :
        'Pro mapu vyhledej linku a pořadí nebo evidenční číslo vozu.';
    }
    if (mappedTrips.length) {
      observedMapButton.onclick = () => openObservedMap(query.get('date'), mappedTrips);
    }
    if (collector) {
      const updated = Date.parse(collector.last_success_at);
      if (!Number.isFinite(updated) || Date.now() - updated > 5 * 60000) {
        status.textContent += ' · Sběr Golemia nemá úspěšnou aktualizaci za posledních 5 minut.';
      }
    }
    const byVehicle = new Map();
    for (const record of records) {
      if (!byVehicle.has(record.vehicle)) byVehicle.set(record.vehicle, []);
      byVehicle.get(record.vehicle).push(record);
    }
    const vehicles = [...byVehicle];
    let offset = 0;
    more.onclick = () => {
      for (const [vehicle, trips] of vehicles.slice(offset, offset + 40)) {
        const row = tramElement('li', '');
        row.className = 'tram-observed-trip';
        const group = document.createElement('details');
        const duties = new Set(trips.map(trip => 'linka ' + trip.line +
          (trip.duty ? ' · oběh ' + (trip.origin_line || trip.line) + '/' + trip.duty : '')));
        group.append(tramElement('summary', 'Vůz ' + vehicle + ' · ' + [...duties].join(' | ') +
          ' · jízdy: ' + trips.length));
        row.append(group);
        list.append(row);
        for (const record of trips) {
          const details = document.createElement('details');
          const summary = tramElement('summary', '');
          const updateSummary = (first, last) => {
            const firstSeen = tramLiveClock.format(new Date(first));
            const lastSeen = tramLiveClock.format(new Date(last));
            const seenLabel = firstSeen === lastSeen ? firstSeen + ' · čas hlášení' : firstSeen + '–' + lastSeen;
            summary.textContent = 'Jízdní řád · linka ' + record.line +
              (record.duty ? ' · oběh ' + (record.origin_line || '—') + '/' + record.duty : '') +
              ' · ' + seenLabel;
          };
          updateSummary(record.first_seen, record.last_seen);
          const depotTimes = tramElement('p', '');
          const updateDepotTimes = (passages = {}) => {
            depotTimes.replaceChildren(...[['Výjezd z vozovny', passages.departure],
              ['Zatažení do vozovny', passages.arrival]].map(([label, event]) => {
              if (!event) return tramElement('span', label + ' · neověřeno');
              const clock = value => tramLiveClock.format(new Date(value));
              const time = event.at ? clock(event.at) + ' · Golemio' :
                clock(event.between[0]) + '–' + clock(event.between[1]) + ' · interval GPS';
              return tramElement('span', label + ' · ' + event.depot + ' · ' + time);
            }).flatMap((element, index) => index ? [document.createElement('br'), element] : [element]));
          };
          updateDepotTimes();
          details.append(summary, depotTimes);
          const body = document.createElement('div');
          const readings = document.createElement('div');
          const schedule = tramElement('div', '');
          schedule.className = 'tram-observed-timetable-wrap';
          body.append(schedule, readings);
          details.append(body);
          const sourceButton = tramElement('button', 'Zobrazit úplná hlášení Golemia');
          sourceButton.type = 'button';
          sourceButton.className = 'secondary';
          const sourceOutput = tramElement('pre', '');
          sourceOutput.hidden = true;
          sourceOutput.style.overflow = 'auto';
          sourceOutput.style.maxHeight = '24rem';
          details.append(sourceButton, sourceOutput);
          sourceButton.addEventListener('click', async () => {
            sourceOutput.hidden = !sourceOutput.hidden;
            if (sourceOutput.hidden) return;
            sourceOutput.textContent = 'Načítám původní hlášení…';
            try {
              const {records: features} = await api('tram-observed-source?' + params);
              sourceOutput.textContent = features.length ? JSON.stringify(features, null, 2) :
                'Pro tuto jízdu nejsou uložená úplná hlášení.';
            } catch (error) {
              sourceOutput.textContent = error.message;
            }
          });

          const params = observedTripParams(query.get('date'), record);
          let previousData;
          let map;
          let track;
          let loading = false;
          let timer;
          const isCurrent = () => request === observedSearch && details.isConnected;
          async function refresh() {
            if (loading || !isCurrent() || !details.open || document.hidden || !details.getClientRects().length) return;
            loading = true;
            if (previousData === undefined) readings.textContent = 'Načítám GPS body…';
            try {
              const {records: points, depot_passages: passages, shape = [],
                track_segments: segments = [], track_gaps: gaps = 0, timetable: stops} = await api('tram-observed-trip?' + params);
              if (!isCurrent() || !details.open) return;
              if (!Array.isArray(stops)) {
                throw new Error('Běžící server ještě neposkytuje jízdní řád. Spusť znovu lokální úlohu iDriver ve VS Code.');
              }
              const data = JSON.stringify([points, passages, shape, segments, gaps, stops]);
              if (data === previousData) return;
              updateDepotTimes(passages);
              readings.replaceChildren();
              if (points.length && window.L) {
                const coordinates = points.map(p => [p.latitude, p.longitude]);
                const firstMap = !map;
                if (firstMap) {
                  const canvas = document.createElement('div');
                  canvas.className = 'tram-observed-map';
                  body.insertBefore(canvas, readings);
                  map = L.map(canvas, {zoomControl: false}).setView(coordinates[0], 15);
                  observedMaps.add(map);
                  addPragueBasemap(map, true);
                  track = L.layerGroup().addTo(map);
                }
                track.clearLayers();
                const hasShape = shape.length >= 2;
                if (hasShape) L.polyline(shape, {dashArray: '4 5'}).addTo(track);
                else if (segments.length) L.polyline(segments, {dashArray: '4 5'}).addTo(track);
                for (const coordinate of coordinates) L.circleMarker(coordinate, {radius: 3}).addTo(track);
                for (const stop of stops) {
                  if (!Number.isFinite(stop.latitude) || !Number.isFinite(stop.longitude)) continue;
                  observedStopMarker(stop, track).bindPopup(() => observedTimetable([stop]), {maxWidth: 380});
                }
                if (firstMap) map.fitBounds(hasShape ? [...shape, ...coordinates] : coordinates,
                  {padding: [12, 12], maxZoom: 17});
                readings.append(tramElement('p', hasShape ?
                  'Čára ukazuje trasu spoje podle PID. Body označují uložená hlášení z Golemia.' :
                  segments.length ? (gaps ? 'Odhad po kolejích. Některé úseky se nepodařilo propojit.' :
                    'Odhad vedení po tramvajových kolejích mezi hlášeními.') :
                    'Z dostupných hlášení se nepodařilo určit průběh jízdy po kolejích.'));
              } else {
                track?.clearLayers();
              }
              if (points.length) updateSummary(points[0].observed_at, points.at(-1).observed_at);
              readings.append(tramElement('p', 'GPS hlášení z Golemia: ' + points.length));
              schedule.replaceChildren(stops.length ? observedTimetable(stops) :
                tramElement('p', 'Pro tuto jízdu nejsou dostupné časy zastávek.'));
              previousData = data;
            } catch (error) {
              if (isCurrent() && details.open && previousData === undefined) readings.textContent = error.message;
            } finally {
              loading = false;
            }
          }
          details.addEventListener('toggle', () => {
            clearInterval(timer);
            if (!details.open || !isCurrent()) return;
            map?.invalidateSize();
            refresh();
            timer = setInterval(() => {
              if (!isCurrent()) clearInterval(timer);
              else refresh();
            }, 10000);
          });
          group.append(details);
        }
      }
      offset += 40;
      more.hidden = offset >= vehicles.length;
    };
    more.onclick();
  } catch (error) {
    if (request === observedSearch) status.textContent = error.message;
  }
}

tramDispatchForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.submitter || tramDispatchForm.querySelector('button');
  if (button.disabled) return;
  const status = byId('tram-dispatch-status');
  const results = byId('tram-dispatch-results');
  const owner = sessionProfile;
  const query = new URLSearchParams(new FormData(tramDispatchForm));
  showObservedTrams(query);
  button.disabled = true;
  results.replaceChildren();
  status.textContent = 'Načítám vypravení…';
  try {
    const {records, unavailable_cards: unavailableCards = 0, updated_at: updatedAt} = await api('tram-dispatch?' + query);
    if (owner !== sessionProfile) return;
    for (const record of records) {
      const row = document.createElement('li');
      const heading = document.createElement('strong');
      heading.textContent = 'Vůz ' + record.number;
      const type = document.createElement('span');
      type.className = 'tram-dispatch-type';
      type.textContent = record.type || 'Typ neuveden';
      const detail = document.createElement('span');
      detail.className = 'tram-dispatch-meta';
      detail.textContent = 'Linka ' + record.line + ' · pořadí ' + record.order + (record.history
        ? ' · Mobilní tabla · ' + record.started_at.replace('T', ' ').slice(0, 16) + ' – ' + record.ended_at.replace('T', ' ').slice(0, 16)
        : ' · Monitor PID · ' + record.time);
      const more = document.createElement('details');
      more.className = 'tram-dispatch-detail';
      const summary = document.createElement('summary');
      summary.textContent = 'Podrobnosti záznamu';
      const fields = document.createElement('dl');
      for (const [label, value] of [
        ['Poslední zastávka', record.last_stop],
        ['Následující zastávka', record.next_stop],
        ['Zpoždění při záznamu', record.delay],
        ['Začátek evidovaného nasazení', record.started_at?.replace('T', ' ').slice(0, 16)],
        ['Konec evidovaného nasazení', record.ended_at?.replace('T', ' ').slice(0, 16)],
        ['Výjezd z vozovny', record.depot_departure],
        ['Zátah do vozovny', record.depot_arrival],
      ]) {
        const field = document.createElement('div');
        const term = document.createElement('dt');
        const description = document.createElement('dd');
        term.textContent = label;
        description.textContent = value || 'Zdroj neuvádí';
        field.append(term, description);
        fields.append(field);
      }
      const links = document.createElement('div');
      links.className = 'tram-dispatch-links';
      for (const [href, label] of [
        ['https://tram.mobilnitabla.cz/vuz/' + encodeURIComponent(record.number) + '#vypraveni', 'Historie vozu'],
        ['https://pid.cz/jizdni-rady-podle-linek/tramvaje/', 'Jízdní řády tramvají PID'],
      ]) {
        const link = document.createElement('a');
        link.href = href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = label;
        links.append(link);
      }
      const note = document.createElement('p');
      note.className = 'muted';
      note.textContent = 'Jízdní řád konkrétního odjetého spoje nelze z tohoto záznamu určit.';
      const liveStatus = tramDispatchLiveControls(record.number, links, query);
      more.append(summary, fields, links, liveStatus, note);
      row.append(heading, type, detail);
      if (record.consist?.length > 1) {
        const consist = document.createElement('ol');
        consist.className = 'tram-dispatch-consist';
        for (const [index, vehicle] of record.consist.entries()) {
          const member = document.createElement('li');
          const label = document.createElement('strong');
          label.textContent = (index === 0 ? 'První vůz' : index === 1 ? 'Druhý vůz' : 'Vůz ' + (index + 1)) + ' · ' + vehicle.number;
          const group = document.createElement('span');
          group.className = 'tram-dispatch-type';
          group.textContent = vehicle.type || 'Typ neuveden';
          member.append(label, group);
          consist.append(member);
        }
        row.append(consist);
      } else if (!record.consist?.length) {
        const unknown = document.createElement('p');
        unknown.className = 'tram-dispatch-consist muted';
        unknown.textContent = 'Složení soupravy se nepodařilo ověřit.';
        row.append(unknown);
      }
      row.append(more);
      results.append(row);
    }
    status.textContent = records.length ? 'Nalezená vypravení: ' + records.length :
      'Neověřené evidenční číslo vozu';
    if (updatedAt && Date.now() - Date.parse(updatedAt) > 60 * 60000) {
      status.textContent += ' · Poslední aktualizace Mobilních tabel: ' +
        new Intl.DateTimeFormat('cs-CZ', {timeZone: 'Europe/Prague', dateStyle: 'short', timeStyle: 'short'}).format(new Date(updatedAt));
    }
    if (unavailableCards) status.textContent += ' · Nedostupné karty ve zdroji: ' + unavailableCards;
    if (!records.length) {
      const unknown = document.createElement('li');
      const group = document.createElement('span');
      group.className = 'tram-dispatch-type';
      group.textContent = 'Skupina vozu neověřena';
      unknown.append(group);
      results.append(unknown);
      showTramDispatchNotice('Neověřené evidenční číslo vozu. Pro zadané datum, linku a pořadí zdroje nepotvrdily ani skupinu vozu.');
    } else {
      const unverified = records.filter(record => !record.consist?.length);
      if (unverified.length) {
        const numbers = unverified.map(record => record.number).join(', ');
        showTramDispatchNotice('Složení soupravy není možné ověřit. Dotčená evidenční čísla: ' + numbers + '.');
      }
    }
  } catch (error) {
    if (owner === sessionProfile) {
      status.textContent = error.message;
      if (!error.status || error.status >= 500) {
        showTramDispatchNotice('Vypravení teď není možné ověřit. Zdroj dat se nepodařilo načíst.');
      }
    }
  } finally {
    button.disabled = false;
  }
});
document.addEventListener('idriver:logout', () => {
  if (tramDispatchNotice.open) tramDispatchNotice.close();
  observedSearch++;
  clearObservedTrams();
  byId('tram-observed-status').textContent = 'Pro mapu vyhledej linku a pořadí nebo evidenční číslo vozu.';
  tramDispatchForm.reset();
  byId('tram-dispatch-results').replaceChildren();
  byId('tram-dispatch-status').textContent = '';
  showTramDispatchTab(false);
});
