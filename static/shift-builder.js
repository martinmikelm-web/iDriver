const builderDepots = ['Hloubětín', 'Kobylisy', 'Motol', 'Pankrác', 'Strašnice', 'Střešovice',
  'Vokovice', 'Žižkov', 'Ústřední dílny DP'];
const builderDepotCodes = ['HL', 'KO', 'MO', 'PA', 'SA', 'SE', 'VO', 'ŽI', 'ÚDDP'];
const builderDepotAddresses = [
  'Kbelská 102/21, 198 00 Praha 9 – Hloubětín, Česko',
  'Horňátecká 701/23, 182 00 Praha 8 – Kobylisy, Česko',
  'Plzeňská 102/217, 150 00 Praha 5 – Motol, Česko',
  'náměstí Hrdinů 725/13, 140 00 Praha 4 – Nusle, Česko',
  '50.0759864 N, 14.4892878 E',
  'Patočkova 460/4, 162 00 Praha 6 – Střešovice, Česko',
  'José Martího 258/41, 162 00 Praha 6 – Veleslavín, Česko',
  'Biskupcova 2905/54, 130 00 Praha 3 – Žižkov, Česko',
  'U vozovny 658/8, 108 00 Praha 10 – Malešice, Česko',
];
function builderShiftName({line, order}) {
  return line + '/' + String(order).replace(/^0+(?=\d)/, '');
}
function builderDepotLabel(name) {
  const code = builderDepotCodes[builderDepots.indexOf(name)];
  return code ? name + ' (' + code + ')' : name;
}
function builderDepotEvents(text) {
  const matches = normalize(text).matchAll(/\b(nastup|odstup)\s*[:/·-]?\s*(uddp|hl|ko|mo|pa|sa|se|vo|zi)\b/g);
  return [...matches].map(([, action, code]) => {
    const index = builderDepotCodes.findIndex(value => normalize(value) === code);
    const label = action === 'nastup' ? 'Nástup' : 'Odstup';
    const depot = builderDepots[index];
    return {key: label + ' ' + builderDepotCodes[index],
      description: label + ' · ' + builderDepotLabel(depot) + ' · ' + builderDepotAddresses[index]};
  });
}
const builderDutyNotePrefix = 'Místo výkonu: ';
function builderShiftDutyPlaces(rides) {
  const sources = rides.flatMap(ride => [...ride.stops.map(([name]) => name), ...(ride.notes || [])]);
  const chosen = sources.filter(text => text.startsWith(builderDutyNotePrefix)).flatMap(builderDepotEvents);
  const overridden = new Set(chosen.map(event => event.key.split(' ')[0]));
  const detected = sources.filter(text => !text.startsWith(builderDutyNotePrefix)).flatMap(builderDepotEvents)
    .filter(event => !overridden.has(event.key.split(' ')[0]));
  return [...new Set([...chosen, ...detected].map(event => event.description))];
}
function builderRidesWithDutyPlaces(rides) {
  const updated = rides.map(ride => ({...ride, notes: (ride.notes || []).filter(note => !note.startsWith(builderDutyNotePrefix))}));
  for (const [field, label] of [['duty-start','Nástup'], ['duty-end','Odstup']]) {
    const code = builder(field).value;
    if (!code) continue;
    const target = updated.find(ride => ride.notes.length < 12);
    if (!target) throw new Error('V konceptu už není místo pro další poznámky k nástupu nebo odstupu.');
    target.notes.push(builderDutyNotePrefix + label + ' ' + code);
  }
  return updated;
}
function builderLoadDutyPlaces(rides = []) {
  const notes = rides.flatMap(ride => ride.notes || []).filter(note => note.startsWith(builderDutyNotePrefix));
  for (const [field, label] of [['duty-start','Nástup'], ['duty-end','Odstup']]) {
    const key = notes.flatMap(builderDepotEvents).find(event => event.key.startsWith(label + ' '))?.key;
    builder(field).value = key ? key.split(' ')[1] : '';
  }
}
function renderBuilderDutyPlaces() {
  const list = builder('duty-places');
  const selected = [['duty-start','Nástup'], ['duty-end','Odstup']].flatMap(([field,label]) =>
    builder(field).value ? [builderDutyNotePrefix + label + ' ' + builder(field).value] : []);
  const rides = builderRides.map(ride => ({...ride,notes:(ride.notes || []).filter(note => !note.startsWith(builderDutyNotePrefix))}));
  const places = builderShiftDutyPlaces([...rides,{stops:[],notes:selected}]);
  list.replaceChildren(...places.map(place => builderNode('li', place)));
  list.hidden = !places.length;
}
function builderDutyPlace(text) {
  text = text.startsWith(builderDutyNotePrefix) ? text.slice(builderDutyNotePrefix.length) : text;
  const event = builderDepotEvents(text)[0];
  return event && normalize(text.trim()).replace(/[:/·-]/g, ' ').replace(/\s+/g,' ') === normalize(event.key)
    ? event.description : text;
}
const builderKinds = {pid: 'Spoj PID', out: 'Výjezd z vozovny', in: 'Zátah do vozovny', manual: 'Manipulační jízda', import: 'Import z obrázku'};
const builder = key => byId('builder-' + key);
let builderRides = [], builderTrips = [], builderRequest = 0, builderTripRequest = 0, builderSavedRequest = 0;
let builderLoadedDate = '', builderOffset = 0;
const builderStatus = builder('status');
let builderConnectionRequest = 0;
let builderNextDay;
const builderRideSources = new WeakMap();

function builderNode(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
function builderOptions(key, placeholder, options = [], chosen = '') {
  const field = builder(key);
  if (key === 'start') {
    builderPlatformRequest++;
    builder('platform-guide').hidden = true;
  }
  if (key === 'end') {
    builder('block-next').hidden = true;
    builderConnectionRequest++;
    builder('connections').hidden = true;
  }
  field.replaceChildren(new Option(placeholder, ''), ...options);
  field.disabled = !options.length;
  field.value = options.some(option => option.value === chosen) ? chosen : '';
}
function builderMinutes(time) {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}
function builderTime(minute) {
  return String(Math.floor(minute / 60) % 24).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0') +
    (minute >= 1440 ? ' (+1 den)' : '');
}
function builderCode(depot, order) {
  const index = builderDepots.indexOf(depot);
  return index >= 0 && index < 8 && /^[0-9]{2}$/.test(order) ? String(index + 1) + order : '';
}
function updateBuilderCode() {
  const depot = builder('depot').value;
  builder('code').textContent = builderCode(depot, builder('order').value) ||
    (depot === builderDepots[8] ? 'Kód vozovny nezadán' : '—');
}
builderOptions('depot', 'Vyber vozovnu', builderDepots.map((name, index) =>
  new Option(index < 8 ? (index + 1) + ' · ' + builderDepotLabel(name) : builderDepotLabel(name), name)));
for (const field of ['duty-start','duty-end']) {
  builderOptions(field, 'Podle údajů směny', builderDepots.map((name,index) =>
    new Option(builderDepotLabel(name), builderDepotCodes[index])));
  builder(field).addEventListener('change', renderBuilderDutyPlaces);
}
builder('depot').addEventListener('change', updateBuilderCode);
builder('order').addEventListener('input', updateBuilderCode);

let builderRouteVariants = new Map();

function showBuilderRouteVariants() {
  const panel = builder('line-variants');
  const variants = builderRouteVariants.get(builder('main-line').value) || [];
  panel.replaceChildren(...variants.map(([origin, destination]) => builderNode('li', origin + ' → ' + destination)));
  panel.hidden = !variants.length;
}

async function loadBuilderLines() {
  const day = builder('date').value;
  const request = ++builderRequest;
  builderTripRequest++;
  builderLoadedDate = '';
  builder('alerts-list').replaceChildren();
  builder('alerts-status').textContent = '';
  builder('alerts-title').textContent = 'Výluky a změny provozu';
  for (const key of ['main-line', 'line', 'manual-line', 'start', 'trip', 'end']) builderOptions(key, 'Vyber');
  builderRouteVariants.clear();
  showBuilderRouteVariants();
  if (!day) return;
  builderStatus.textContent = 'Načítám linky…';
  try {
    const {routes, outside_coverage, coverage} = await api('shift-builder-timetable?' + new URLSearchParams({date: day}));
    if (request !== builderRequest || !sessionProfile) return;
    builderRouteVariants = new Map(routes.map(route => [route.id, route.variants || []]));
    const options = routes.map(route => {
      const variants = builderRouteVariants.get(route.id);
      const primary = variants[0];
      const label = primary ? primary.join(variants.some(([a, b]) => a === primary[1] && b === primary[0]) ? ' ↔ ' : ' → ') : route.name;
      return new Option([route.number, label].filter(Boolean).join(' · '), route.id);
    });
    for (const key of ['main-line', 'line', 'manual-line']) {
      builderOptions(key, key === 'manual-line' ? 'Bez linky' : 'Vyber linku', options.map(option => option.cloneNode(true)));
    }
    const matchingLine = routes.find(route => route.number === builderConceptLine);
    if (matchingLine) builder('main-line').value = matchingLine.id;
    showBuilderRouteVariants();
    builderLoadedDate = day;
    const feedDate = value => value ? value.slice(6) + '. ' + value.slice(4, 6) + '. ' + value.slice(0, 4) : '—';
    loadBuilderAlerts(day, routes, request);
    builderStatus.textContent = outside_coverage ? 'Datum je mimo platnost jízdních řádů PID (' + coverage.map(feedDate).join(' – ') + ').' :
      !routes.length ? 'Pro toto datum nejsou v datech PID tramvajové spoje.' :
      builderConceptLine ? 'Časy v převzatých jízdách zůstávají z konceptu. Ověř je pro zvolený den.' : '';
  } catch (error) {
    if (request === builderRequest) builderStatus.textContent = error.message;
  }
}
async function loadBuilderAlerts(day, routes, request) {
  const status = builder('alerts-status');
  status.textContent = 'Načítám oznámení PID…';
  const params = new URLSearchParams({date: day});
  for (const number of new Set(routes.map(route => route.number))) params.append('line', number);
  try {
    const {alerts} = await api('shift-builder-alerts?' + params);
    if (request !== builderRequest || !sessionProfile) return;
    builder('alerts-title').textContent = 'Výluky a změny provozu · ' + alerts.length;
    builder('alerts-list').replaceChildren(...alerts.map(alert => {
      const row = builderNode('details', '');
      const link = builderNode('a', 'Podrobnosti na PID');
      link.href = alert.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      row.append(builderNode('summary', alert.title), builderNode('p', alert.period),
        builderNode('p', alert.text), link);
      return row;
    }));
    status.textContent = alerts.length ? '' : 'V dostupných oznámeních PID nebyla nalezena změna pro tento den.';
  } catch (error) {
    if (request === builderRequest) status.textContent = error.message;
  }
}

function builderLine(key) {
  const option = builder(key).selectedOptions[0];
  return option?.value ? option.textContent.split(' · ', 1)[0] : '';
}
async function loadBuilderTrips() {
  const request = ++builderTripRequest;
  builderTrips = [];
  builderOptions('start', 'Vyber zastávku');
  builderOptions('trip', 'Vyber odjezd');
  builderOptions('end', 'Vyber konec jízdy');
  const route = builder('line').value;
  if (!route) return;
  builderStatus.textContent = 'Načítám spoje…';
  try {
    const {trips} = await api('shift-builder-timetable?' + new URLSearchParams({date: builder('date').value, route}));
    if (request !== builderTripRequest || !sessionProfile) return;
    builderTrips = trips;
    const stops = [...new Set(trips.flatMap(trip => trip.stops.slice(0, -1).map(stop => stop[0])))]
      .sort((a, b) => a.localeCompare(b, 'cs'));
    builderOptions('start', 'Vyber zastávku', stops.map(stop => new Option(stop, stop)));
    builderStatus.textContent = stops.length ? '' : 'Pro tuto linku nejsou dostupné spoje.';
  } catch (error) {
    if (request === builderTripRequest) builderStatus.textContent = error.message;
  }
}
let builderDepartures = [];
function builderDepartureOptions() {
  const stop = builder('start').value;
  const earliest = builderRides.at(-1)?.stops.at(-1)[1] ?? 0;
  builderDepartures = builderTrips.flatMap(trip => trip.stops.slice(0, -1).flatMap(([name, arrival, departure], index) => {
    const minute = builderMinutes(departure || arrival);
    return name === stop && minute >= earliest ? [{trip, index, minute}] : [];
  })).sort((a, b) => a.minute - b.minute);
  builderOptions('trip', 'Vyber odjezd', builderDepartures.map(({trip, minute}, index) =>
    new Option(builderTime(minute) + ' → ' + (trip.direction || trip.stops.at(-1)[0]), index)));
  builderOptions('end', 'Vyber konec jízdy');
}
builder('date').addEventListener('change', loadBuilderLines);
builder('main-line').addEventListener('change', () => {
  showBuilderRouteVariants();
  if (builder('line').value) return;
  builder('line').value = builder('main-line').value;
  builder('manual-line').value = builder('main-line').value;
  loadBuilderTrips();
});
builder('line').addEventListener('change', loadBuilderTrips);
let builderPlatformRequest = 0;
async function showBuilderPlatforms() {
  const request = ++builderPlatformRequest;
  const panel = builder('platform-guide'), list = builder('platform-list');
  const stop = builder('start').value.split('/', 1)[0];
  panel.hidden = !stop;
  panel.open = false;
  list.replaceChildren();
  if (!stop) return;
  const status = builder('platform-status');
  builder('platform-title').textContent = 'Stanoviště · ' + stop;
  status.textContent = 'Načítám přehled stanovišť…';
  try {
    const {platforms} = await api('shift-builder-platforms?' + new URLSearchParams({stop}));
    if (request !== builderPlatformRequest || !sessionProfile) return;
    list.replaceChildren(...platforms.map(platform => {
      const row = builderNode('li', '');
      const link = builderNode('a', 'Stanoviště ' + platform.code + ' · ' + platform.label);
      link.href = 'https://www.openstreetmap.org/?mlat=' + platform.lat + '&mlon=' + platform.lon +
        '#map=19/' + platform.lat + '/' + platform.lon;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      row.append(link);
      if (platform.directions.length) row.append(builderNode('div', platform.directions.join(' · ')));
      return row;
    }));
    status.textContent = platforms.length ? '' : 'Registr PID pro tuto zastávku neuvádí označená tramvajová stanoviště.';
  } catch (error) {
    if (request === builderPlatformRequest) status.textContent = error.message;
  }
}
builder('start').addEventListener('change', () => {
  builderDepartureOptions();
  showBuilderPlatforms();
});
function nextBuilderDayTrips(date, route) {
  const key = date + '/' + route;
  if (builderNextDay?.key !== key) {
    const promise = api('shift-builder-timetable?' + new URLSearchParams({date, route})).then(data => data.trips);
    builderNextDay = {key, promise};
    promise.catch(() => {
      if (builderNextDay?.promise === promise) builderNextDay = undefined;
    });
  }
  return builderNextDay.promise;
}

async function renderBuilderConnections() {
  const request = ++builderConnectionRequest;
  const panel = builder('connections'), status = builder('connections-status'), list = builder('connections-list');
  const choice = builder('trip').value && builderDepartures[Number(builder('trip').value)];
  const end = builder('end').value && choice?.trip.stops[Number(builder('end').value)];
  const last = builderRides.at(-1);
  const source = end ? {trip: choice.trip, route: builder('line').value, trips: builderTrips} : builderRideSources.get(last);
  list.replaceChildren();
  panel.hidden = !source || builder('kind').value !== 'pid';
  const block = builder('block-next');
  const continuation = end && choice.trip.continuation;
  block.hidden = panel.hidden || !continuation;
  if (!block.hidden) {
    block.textContent = 'Návaznost vozu podle PID: ' + choice.trip.stops.at(-1)[0] +
      ' → linka ' + continuation.line + ', ' + continuation.stop + ' ' +
      builderTime(builderMinutes(continuation.departure)) +
      (continuation.direction ? ' směr ' + continuation.direction : '');
  }
  if (panel.hidden) return;
  const [stop, from] = end ? [end[0], builderMinutes(end[1] || end[2])] : last.stops.at(-1);
  const until = from + 120;
  const line = end ? builderLine('line') : last.line;
  const stopGroup = name => name.split('/', 1)[0].trim();
  const group = stopGroup(stop);
  builder('connections-title').textContent = 'Další odjezdy · ' + group;
  const departures = new Map();
  function collect(trips, offset) {
    for (const trip of trips) {
      if (trip === source.trip) continue;
      for (const [index, [name, stopArrival, stopDeparture]] of trip.stops.slice(0, -1).entries()) {
        const minute = builderMinutes(stopDeparture || stopArrival) + offset;
        if (stopGroup(name) !== group || !(minute >= from && minute <= until)) continue;
        const direction = trip.direction || trip.stops.at(-1)[0];
        departures.set(JSON.stringify([minute, name, direction]), {minute, name, direction, trip, index, offset});
      }
    }
  }
  collect(source.trips, 0);
  let partial = false;
  status.textContent = '';
  if (until >= 1440) {
    status.textContent = 'Načítám odjezdy dalšího dne…';
    const day = new Date(builder('date').value + 'T12:00:00Z');
    day.setUTCDate(day.getUTCDate() + 1);
    try {
      const trips = await nextBuilderDayTrips(day.toISOString().slice(0, 10), source.route);
      if (request !== builderConnectionRequest) return;
      collect(trips, 1440);
    } catch {
      if (request !== builderConnectionRequest) return;
      partial = true;
    }
  }
  const matches = [...departures.values()].sort((a, b) => a.minute - b.minute);
  list.replaceChildren(...matches.map(({minute, name, direction, trip, index, offset}) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.append(builderNode('strong', builderTime(minute)), builderNode('span', name + ' → ' + direction));
    button.addEventListener('click', () => {
      if (builderSaving || request !== builderConnectionRequest) return;
      try {
        const current = end ? readBuilderRide() : null;
        const order = current?.order || builder('ride-order').value.trim() || last.order;
        if (!/^[0-9]{2}$/.test(order)) throw new Error('Zadej pořadí jako dvě číslice, například 07.');
        const stops = builderTripStops(trip, index, trip.stops.length - 1, minute, offset);
        const next = {kind: 'pid', line, stops, order, bp: !current && builder('bp').checked};
        builderRideSources.set(next, {...source, trip});
        appendBuilderRides(current ? [current, next] : [next]);
      } catch (error) {
        builderStatus.textContent = error.message;
      }
    });
    item.append(button);
    return item;
  }));
  const window = 'Linka ' + line + ' · ' + builderTime(from) + '–' + builderTime(until);
  status.textContent = [window, !matches.length && 'Žádný další odjezd v dostupných datech.',
    partial && 'Jízdní řád dalšího dne se nepodařilo načíst.'].filter(Boolean).join(' · ');
}

builder('trip').addEventListener('change', () => {
  const choice = builder('trip').value && builderDepartures[Number(builder('trip').value)];
  const options = choice ? choice.trip.stops.slice(choice.index + 1).map(([name, arrival, departure], index) =>
    new Option(builderTime(builderMinutes(arrival || departure)) + ' · ' + name, choice.index + index + 1)) : [];
  builderOptions('end', 'Vyber konec jízdy', options, options.at(-1)?.value);
  renderBuilderConnections();
});
builder('end').addEventListener('change', renderBuilderConnections);
builder('kind').addEventListener('change', () => {
  const kind = builder('kind').value;
  builder('pid').hidden = kind !== 'pid';
  builder('manual').hidden = kind === 'pid';
  renderBuilderConnections();
  const route = builder('waypoints');
  if (!route.value && kind === 'out') route.value = builder('depot').value + '\n';
  if (!route.value && kind === 'in') route.value = '\n' + builder('depot').value;
});

function builderTripStops(trip, start, end, departure, offset = 0) {
  return trip.stops.slice(start, end + 1).map(([name, arrival, stopDeparture], index) =>
    [name, index === 0 ? departure : builderMinutes(arrival || stopDeparture) + offset]);
}

function readBuilderRide() {
  const kind = builder('kind').value;
  const order = builder('ride-order').value.trim() || builder('order').value.trim();
  if (!/^[0-9]{2}$/.test(order)) throw new Error('Zadej pořadí jako dvě číslice, například 07.');
  const bp = builder('bp').checked;
  if (kind === 'pid') {
    const choice = builder('trip').value && builderDepartures[Number(builder('trip').value)];
    if (!choice || !builder('end').value) throw new Error('Vyber nástupní zastávku, odjezd a konec jízdy.');
    const end = Number(builder('end').value);
    const stops = builderTripStops(choice.trip, choice.index, end, choice.minute);
    const ride = {kind, line: builderLine('line'), stops, order, bp};
    builderRideSources.set(ride, {trip: choice.trip, route: builder('line').value, trips: builderTrips});
    return ride;
  }
  const names = builder('waypoints').value.split(/\r?\n/).map(name => name.trim()).filter(Boolean);
  const from = builder('time-start').value, to = builder('time-end').value;
  if (names.length < 2 || !from || !to) throw new Error('Zadej odjezd, příjezd a alespoň dva body trasy.');
  const offset = builder('next-day').checked ? 1440 : 0;
  const start = builderMinutes(from) + offset;
  const end = builderMinutes(to) + offset + (to < from ? 1440 : 0);
  return {kind, line: builderLine('manual-line'), stops: names.map((name, index) =>
    [name, index === 0 ? start : index === names.length - 1 ? end : null]), order, bp};
}

function builderJourney(ride, previous) {
  const block = document.createDocumentFragment();
  const first = ride.stops[0], last = ride.stops.at(-1);
  function appendArrow() {
    const arrow = builderNode('div', '↓');
    arrow.className = 'builder-timeline-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    block.append(arrow);
  }
  if (previous) appendArrow();
  if (ride.bp && previous) {
    const finish = previous.stops.at(-1);
    block.append(builderNode('p', `BP · ${builderTime(finish[1])} ${finish[0]} → ${builderTime(first[1])} ${first[0]} · ${first[1] - finish[1]} min`));
    appendArrow();
  }
  const details = document.createElement('details');
  details.className = 'builder-timeline-ride';
  const summary = document.createElement('summary');
  const route = builderNode('span', `${builderTime(first[1])} ${first[0]} → ${builderTime(last[1])} ${last[0]}`);
  route.className = 'builder-timeline-route';
  const meta = builderNode('span', [builderKinds[ride.kind], ride.line && 'Linka ' + ride.line,
    'Pořadí ' + ride.order].filter(Boolean).join(' · '));
  meta.className = 'builder-timeline-meta';
  summary.append(route, meta);
  details.append(summary);
  const stops = document.createElement('ol');
  for (const [name, time] of ride.stops) stops.append(builderNode('li', time === null ? builderDutyPlace(name) : builderTime(time) + ' · ' + builderDutyPlace(name)));
  details.append(stops);
  for (const note of ride.notes || []) details.append(builderNode('p', builderDutyPlace(note)));
  block.append(details);
  return block;
}
function renderBuilderRides() {
  renderBuilderDutyPlaces();
  const list = builder('rides');
  list.replaceChildren(...builderRides.map((ride, index) => {
    const row = builderNode('li', '');
    row.append(builderJourney(ride, builderRides[index - 1]));
    if (index === builderRides.length - 1) {
      const remove = builderNode('button', 'Odebrat poslední jízdu');
      remove.type = 'button';
      remove.className = 'secondary';
      remove.addEventListener('click', () => {
        if (builderSaving) return;
        builderRides.pop();
        renderBuilderRides();
        builderDepartureOptions();
        renderBuilderConnections();
      });
      row.append(remove);
    }
    return row;
  }));
  builder('save').disabled = !builderRides.length;
  builder('map-open').hidden = !builderRides.length;
  builder('date').disabled = builderSaving;
  builder('bp').disabled = !builderRides.length;
  if (!builderRides.length) builder('bp').checked = false;
}
function appendBuilderRides(rides) {
  let previous = builderRides.at(-1)?.stops.at(-1)[1] ?? -1;
  if (builderRides.length + rides.length > 40 || rides.some(ride => ride.stops.length > 100)) {
    throw new Error('Maximum je 40 jízd a 100 bodů na jízdu.');
  }
  for (const ride of rides) {
    const start = ride.stops[0][1], end = ride.stops.at(-1)[1];
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || end >= 2880 ||
        start < previous || (ride.bp && start <= previous)) {
      throw new Error('Zkontroluj časy. Jízdy se nesmí překrývat a BP musí mít kladnou délku.');
    }
    previous = end;
  }
  builderRides.push(...rides);
  const order = rides.at(-1).order;
  builderStatus.textContent = '';
  builder('bp').checked = false;
  builder('ride-order').value = order === builder('order').value ? '' : order;
  renderBuilderRides();
  builderDepartureOptions();
  renderBuilderConnections();
}

builder('add').addEventListener('click', () => {
  if (builderSaving) return;
  try {
    appendBuilderRides([readBuilderRide()]);
  } catch (error) {
    builderStatus.textContent = error.message;
  }
});
let builderSaving = false;
let builderEditing, builderConceptLine = '';
function builderConceptMode(id) {
  builderEditing = id;
  builder('save').textContent = id ? 'Uložit změny konceptu' : 'Uložit koncept';
  builder('new-tab').textContent = id ? 'Upravit koncept' : 'Nová směna';
}
builder('save').addEventListener('click', async () => {
  if (builderSaving || !builderRides.length) return;
  if (!(builderLine('main-line') || builderConceptLine) || !builder('depot').value || !/^[0-9]{2}$/.test(builder('order').value.trim())) {
    builderStatus.textContent = 'Vyber výchozí linku, vozovnu a zadej pořadí jako dvě číslice.';
    return;
  }
  const owner = sessionProfile;
  builderSaving = builder('save').disabled = true;
  try {
    await api('shift-builder' + (builderEditing ? '?' + new URLSearchParams({id: builderEditing}) : ''), {method: builderEditing ? 'PUT' : 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({
      line: builderLine('main-line') || builderConceptLine, order: builder('order').value.trim(),
      depot: builder('depot').value, rides: builderRidesWithDutyPlaces(builderRides),
    })});
    if (sessionProfile !== owner) return;
    builderRides = [];
    builderLoadDutyPlaces();
    renderBuilderRides();
    builderDepartureOptions();
    builderConceptMode(undefined);
    builderConceptLine = '';
    builderStatus.textContent = 'Koncept byl uložen.';
    if (activeView === 'tvorba-smeny' && can('builder.saved')) showBuilderTab(true);
  } catch (error) {
    builderStatus.textContent = error.message;
  } finally {
    builderSaving = false;
    renderBuilderRides();
  }
});

async function loadBuilderSaved(offset = 0) {
  const request = ++builderSavedRequest;
  const status = builder('saved-status'), list = builder('saved-list');
  status.textContent = 'Načítám směny…';
  builder('more').hidden = true;
  try {
    const {plans, more} = await api('shift-builder?' + new URLSearchParams({offset}));
    if (request !== builderSavedRequest || !sessionProfile) return;
    if (!offset) list.replaceChildren();
    for (const {id, details: plan} of plans) {
      const card = document.createElement('details');
      card.className = 'builder-saved-card';
      const summary = builderNode('summary', '');
      const first = plan.rides[0].stops[0], last = plan.rides.at(-1).stops.at(-1);
      summary.append(builderNode('strong', builderShiftName(plan)),
        builderNode('span', builderDepotLabel(plan.depot)),
        builderNode('span', builderTime(first[1]) + ' – ' + builderTime(last[1]) + ' · Počet jízd: ' + plan.rides.length));
      for (const place of builderShiftDutyPlaces(plan.rides)) summary.append(builderNode('span', place));
      card.append(summary);
      for (const [index, ride] of plan.rides.entries()) card.append(builderJourney(ride, plan.rides[index - 1]));
      if (can('builder.map')) {
        const mapButton = builderNode('button', 'Zobrazit mapu');
        mapButton.type = 'button';
        mapButton.className = 'secondary';
        mapButton.addEventListener('click', () => openBuilderMap(plan.rides, plan.depot));
        card.append(mapButton);
      }
      const actions = builderNode('div', '');
      actions.className = 'shift-actions builder-concept-actions';
      function action(label, handle) {
        const button = builderNode('button', label);
        button.type = 'button';
        button.className = 'secondary';
        button.addEventListener('click', handle);
        actions.append(button);
      }
      if (can('builder.create')) action('Použít na další den', () => openBuilderConcept(plan));
      if (can('builder.create') && can('builder.edit')) action('Upravit', () => openBuilderConcept(plan, id));
      if (can('builder.delete')) action('Smazat', async () => {
        if (!window.confirm('Opravdu smazat tento koncept směny?')) return;
        try {
          await api('shift-builder?' + new URLSearchParams({id}), {method: 'DELETE'});
          await loadBuilderSaved();
        } catch (error) {
          status.textContent = error.message;
        }
      });
      card.append(actions);
      list.append(card);
    }
    builderOffset = offset + plans.length;
    builder('more').hidden = !more;
    status.textContent = list.children.length ? '' : 'Zatím nemáš žádné uložené směny.';
  } catch (error) {
    if (request === builderSavedRequest) {
      status.textContent = error.message;
      builder('more').hidden = !offset;
    }
  }
}

function openBuilderConcept(plan, id) {
  if (builderSaving || (builderRides.length && !window.confirm('Nahradit aktuálně rozepsanou směnu?'))) return;
  builderConceptMode(id);
  builderConceptLine = plan.line;
  const day = new Date(pragueToday() + 'T12:00:00Z');
  if (!id) day.setUTCDate(day.getUTCDate() + 1);
  builder('date').value = day.toISOString().slice(0, 10);
  builder('depot').value = plan.depot;
  builder('order').value = plan.order;
  builder('ride-order').value = '';
  builder('bp').checked = false;
  builderRides = structuredClone(plan.rides);
  builderLoadDutyPlaces(builderRides);
  builder('kind').value = 'pid';
  builder('kind').dispatchEvent(new Event('change'));
  updateBuilderCode();
  renderBuilderRides();
  showBuilderTab(false);
}

function showBuilderTab(saved) {
  builder('new').hidden = saved;
  builder('saved').hidden = !saved;
  builder('new-tab').setAttribute('aria-pressed', String(!saved));
  builder('saved-tab').setAttribute('aria-pressed', String(saved));
  if (saved && can('builder.saved')) loadBuilderSaved();
  if (!saved && can('builder.create') && (!builder('main-line').options.length ||
      builderLoadedDate !== builder('date').value)) loadBuilderLines();
}
builder('new-tab').addEventListener('click', () => showBuilderTab(false));
builder('saved-tab').addEventListener('click', () => showBuilderTab(true));
builder('more').addEventListener('click', () => loadBuilderSaved(builderOffset));
document.addEventListener('idriver:view', event => {
  if (event.detail === 'tvorba-smeny') showBuilderTab(!can('builder.create') && can('builder.saved'));
});
document.addEventListener('idriver:logout', () => {
  builderRequest++;
  builderTripRequest++;
  builderSavedRequest++;
  builderNextDay = undefined;
  builderDepartures = [];
  builderOptions('end', 'Vyber konec jízdy');
  builderLoadedDate = '';
  builderConceptMode(undefined);
  builderConceptLine = '';
  builderRides = [];
  builderLoadDutyPlaces();
  builderTrips = [];
  builder('saved-list').replaceChildren();
  for (const key of ['date', 'order', 'ride-order', 'depot', 'waypoints', 'time-start', 'time-end']) builder(key).value = '';
  builder('next-day').checked = false;
  builder('kind').value = 'pid';
  builder('kind').dispatchEvent(new Event('change'));
  updateBuilderCode();
  renderBuilderRides();
  loadBuilderLines();
});


const builderMapDialog = builder('map-dialog');
let builderMap, builderMapRequest = 0;
const builderPalette = ['#1667ad', '#ae2868', '#167452', '#833ea7', '#a04717'];
// Tram entrance at the southwest side of the depot (OpenStreetMap node 282802901).
const builderDepotRailAccess = {HL: [50.1073857, 14.5291415]};

function builderMapDutyStops(rides) {
  const events = rides.flatMap(ride => [...ride.stops.map(([name]) => name), ...(ride.notes || [])]);
  const chosen = events.filter(text => text.startsWith(builderDutyNotePrefix)).flatMap(builderDepotEvents);
  const detected = events.flatMap(builderDepotEvents);
  const start = chosen.find(event => event.key.startsWith('Nástup ')) || detected.find(event => event.key.startsWith('Nástup '));
  const end = chosen.find(event => event.key.startsWith('Odstup ')) || detected.findLast(event => event.key.startsWith('Odstup '));
  return rides.map((ride, index) => {
    const stops = ride.stops.slice();
    if (index === 0 && start) {
      if (builderDepotEvents(stops[0][0]).some(event => event.key.startsWith('Nástup '))) {
        stops[0] = [start.key, stops[0][1]];
      } else {
        stops.unshift([start.key, null]);
      }
    }
    if (index === rides.length - 1 && end) {
      if (builderDepotEvents(stops.at(-1)[0]).some(event => event.key.startsWith('Odstup '))) {
        stops[stops.length - 1] = [end.key, stops.at(-1)[1]];
      } else {
        stops.push([end.key, null]);
      }
    }
    return stops;
  });
}

function builderMapStopName(name) {
  if (builderDutyPlace(name) !== name || /^vrata\b/.test(normalize(name))) return '';
  const stop = name.trim().replace(/\s+(?:DC|ZC)\s*$/i, '').replace(/\s*\/\s*/g, '/');
  const key = normalize(stop);
  if (/^palmovka(?:\/|\s*\()(?:(?:ul\.\s*)?(?:na\s+)?zertv(?:y|ach))\)?$/.test(key)) return 'Palmovka/Na Žertvách';
  if (/^palmovka(?:\/|\s*\()(?:ul\.\s*)?zenklov[ay]\)?$/.test(key)) return 'Palmovka/Zenklova';
  return stop;
}

async function openBuilderMap(rides, depot) {
  if (!rides.length || !can('builder.map')) return;
  const status = builder('map-status');
  const request = ++builderMapRequest;
  const places = builderShiftDutyPlaces(rides);
  const depotIndex = builderDepots.indexOf(depot);
  if (!places.length && depotIndex >= 0) {
    places.push('Vozovna směny · ' + builderDepotLabel(depot) + ' · ' + builderDepotAddresses[depotIndex]);
  }
  builder('map-duty-list').replaceChildren(...places.map(place => builderNode('li', place)));
  builder('map-duty').hidden = !places.length;
  builderMapDialog.showModal();
  status.textContent = 'Načítám mapu…';
  const rideLayers = [];
  const cards = rides.map((ride, index) => {
    const row = builderNode('li', '');
    row.style.setProperty('--ride-color', builderPalette[index % builderPalette.length]);
    row.append(builderJourney(ride, rides[index - 1]));
    const focus = builderNode('button', 'Zvýraznit jízdu ' + (index + 1));
    focus.type = 'button';
    focus.className = 'secondary';
    focus.disabled = true;
    focus.addEventListener('click', () => {
      for (const [otherIndex, layer] of rideLayers.entries()) {
        for (const line of layer.lines) {
          line.setStyle({opacity: index === otherIndex ? 1 : .25});
          if (index === otherIndex) line.bringToFront();
        }
      }
      builderMap.fitBounds(L.latLngBounds(rideLayers[index].points), {padding: [24, 24], maxZoom: 16});
    });
    row.append(focus);
    return row;
  });
  builder('map-rides').replaceChildren(...cards);
  try {
    if (!window.L) throw new Error('Mapovou knihovnu se nepodařilo načíst.');
    builderMap = L.map('builder-map', {zoomControl: false}).setView([50.08, 14.43], 12);
    addPragueBasemap(builderMap, true);
    const routeStops = builderMapDutyStops(rides);
    const names = [...new Set(routeStops.flatMap(stops => stops.map(([name]) => builderMapStopName(name))).filter(Boolean))];
    const [{positions}, {tracks, directions}] = await Promise.all([
      api('shift-builder-map', {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({stops: names})}),
      api('shift-builder-tracks'),
    ]);
    if (request !== builderMapRequest || !builderMapDialog.open) return;
    const points = [];
    const graph = buildRailGraph(tracks, directions);
    function directionalPath(from, to) {
      if (!from || !to) return null;
      const east = (to[1] - from[1]) * .643, north = to[0] - from[0];
      const match = (index, dx, dy) => !directions[index] || directions[index] * (east * dx + north * dy) >= 0;
      // Explicit track direction wins. Where it is absent, prefer the nearby
      // parallel candidate on the right, but do not snap to a distant track.
      const penalty = (index, x, y, dx, dy) => {
        if (directions[index]) return 0;
        const alignment = Math.abs(east * dx + north * dy) / (Math.hypot(east, north) * Math.hypot(dx, dy));
        return alignment > .7 && east * y - north * x > 0 ? .00007 : 0;
      };
      const snap = ([latitude, longitude]) => nearestRailPosition({latitude, longitude}, tracks, .0007, match, penalty);
      const start = snap(from), end = snap(to);
      return start && end ? connectedRailPath(graph, start, end) : null;
    }
    const formatDistance = meters => (meters / 1000).toLocaleString('cs-CZ', {maximumFractionDigits: 2}) + ' km';
    let totalMeters = 0, missingSegments = 0, drawableSegments = 0, depotSegments = 0;
    function mark(point, text, color, radius) {
      L.circleMarker(point, {radius, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1})
        .addTo(builderMap).bindPopup(builderNode('span', text));
    }
    for (const [index, ride] of rides.entries()) {
      const color = builderPalette[index % builderPalette.length];
      const layer = {lines: [], points: []};
      rideLayers.push(layer);
      const identity = [index + 1 + '. jízda', builderKinds[ride.kind], ride.line && 'Linka ' + ride.line,
        'Pořadí ' + ride.order].filter(Boolean).join(' · ');
      let previous, rideMeters = 0, unmapped = 0;
      for (const [name, time] of routeStops[index]) {
        const duty = builderDepotEvents(name)[0];
        const stopName = duty ? duty.key : builderMapStopName(name);
        if (!stopName) {
          previous = undefined;
          continue;
        }
        const point = duty ? builderDepotRailAccess[duty.key.split(' ')[1]] :
          Object.hasOwn(positions, stopName) ? positions[stopName] : null;
        if (point) {
          points.push(point);
          layer.points.push(point);
          if (!duty) mark(point, [identity, stopName, time !== null && builderTime(time)].filter(Boolean).join(' · '), color, 5);
        }
        if (previous) {
          const samePoint = previous.name === stopName;
          const path = samePoint ? null : directionalPath(previous.point, point);
          if (path) {
            for (let i = 1; i < path.length; i++) rideMeters += builderMap.distance(path[i - 1], path[i]);
            layer.points.push(...path);
            const depotSegment = duty || previous.duty;
            if (depotSegment) depotSegments++;
            layer.lines.push(L.polyline(path, {color, weight: 5, dashArray: depotSegment ? '8 6' : null}).addTo(builderMap)
              .bindTooltip(builderNode('span', depotSegment ? 'Odhad spojení po kolejích · ' + stopName : identity)));
          } else if (!samePoint) {
            unmapped++;
          }
        }
        previous = {name: stopName, point, duty};
      }
      totalMeters += rideMeters;
      missingSegments += unmapped;
      drawableSegments += layer.lines.length;
      const distance = builderNode('p', !layer.lines.length ? 'Délku trasy nelze určit.' : unmapped ?
        formatDistance(rideMeters) + ' doložených · ' + unmapped + ' úseků bez spojení po kolejích' : formatDistance(rideMeters));
      cards[index].append(distance);
      cards[index].querySelector('button').disabled = !layer.points.length;
      if (!layer.points.length) cards[index].append(builderNode('p', 'Bez souřadnic v datech PID.'));
      if (ride.bp && index) {
        const [end, from] = rides[index - 1].stops.at(-1), [start, to] = ride.stops[0];
        const description = 'BP · ' + builderTime(from) + '–' + builderTime(to);
        for (const name of new Set([end, start])) {
          const stopName = builderMapStopName(name);
          if (Object.hasOwn(positions, stopName)) mark(positions[stopName], description + ' · ' + stopName, '#edbb31', 9);
        }
      }
    }
    if (points.length) builderMap.fitBounds(L.latLngBounds(points), {padding: [24, 24], maxZoom: 16});
    status.textContent = drawableSegments ? 'Celkem po kolejích · ' + formatDistance(totalMeters) +
      (missingSegments ? ' · neúplné, chybí ' + missingSegments + ' úseků' : '') +
      (depotSegments ? ' · Čárkovaně je odhad napojení vozovny.' : '') :
      points.length ? 'Zobrazené jsou dostupné zastávky. Pro vykreslení trasy chybí jízdní úseky s navazujícími zastávkami.' :
      'Pro tuto směnu nejsou k dispozici zastávky se souřadnicemi pro vykreslení trasy.';
  } catch (error) {
    if (request === builderMapRequest) status.textContent = error.message;
  }
}
builder('map-open').addEventListener('click', () => {
  try {
    openBuilderMap(builderRidesWithDutyPlaces(builderRides), builder('depot').value);
  } catch (error) {
    builderStatus.textContent = error.message;
  }
});
builder('map-close').addEventListener('click', () => builderMapDialog.close());
builderMapDialog.addEventListener('close', () => {
  ++builderMapRequest;
  builderMap?.remove();
  builderMap = undefined;
});
document.addEventListener('idriver:logout', () => {
  if (builderMapDialog.open) builderMapDialog.close();
});
