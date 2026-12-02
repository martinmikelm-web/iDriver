'use strict';

const shiftLabels = {work: 'Služba', off: 'Volno', leave: 'Dovolená', reserve: 'Záloha',
  safety: 'Bezpečnostní přestávka', break: 'Neplacená přestávka'};
const shiftPremiums = ['overtime', 'holiday', 'historic', 'trolley'];
const shiftFields = {line: 'Linka', run: 'Pořadí', board: 'Nástup', alight: 'Odstup', vehicle: 'Vozidlo'};
const shiftPanels = {'nova-smena': 'shift-plan-panel', 'sluzby': 'shift-calendar-panel', 'moje-sluzba': 'shift-today-panel',
  'import-sluzeb': 'shift-import-panel', 'statistiky-ridice': 'shift-stats-panel', 'moje-mzda': 'shift-pay-panel'};
const shiftForm = byId('shift-form');
const shiftEditor = byId('shift-editor');
const shiftMonth = byId('shift-month');
const statsMonth = byId('shift-stats-month');
const payMonth = byId('shift-pay-month');
const payForm = byId('shift-pay-form');
let loadedShiftMonth, todayDataDay;
let shiftRows = [], todayRows = [], shiftDay, shiftEdit, shiftRequest = 0, ocrGeneration = 0;
let notifications = false, shiftSaving = false;
const shiftNotified = new Set();

function shiftElement(tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  return element;
}
const shiftDateLabel = day => new Date(day + 'T12:00Z').toLocaleDateString('cs-CZ',
  {timeZone: 'Europe/Prague', dateStyle: 'long'});
const shiftDuration = minutes => Math.floor(minutes / 60) + ' h ' + minutes % 60 + ' min';
function shiftClock(minute) {
  return [Math.floor(minute / 60) % 24, minute % 60].map(value => String(value).padStart(2, '0')).join(':');
}
const shiftTime = minute => shiftClock(minute) + (minute >= 1440 ? ' (+1 den)' : '');
const shiftMinute = value => {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
};
const shiftDayOffset = (day, offset) => {
  const target = new Date(day + 'T12:00Z');
  target.setUTCDate(target.getUTCDate() + offset);
  return target.toISOString().slice(0, 10);
};

function shiftDescription(segment) {
  const identity = [segment.line, segment.run].filter(Boolean).join('/');
  return [
    segment.kind === 'work' ? identity || 'Výkon' : shiftLabels[segment.kind],
    shiftTime(segment.start) + '–' + shiftTime(segment.end),
    [segment.board, segment.alight].filter(Boolean).join(' → '),
    segment.vehicle && 'Vůz ' + segment.vehicle,
  ].filter(Boolean).join(' · ');
}

const shiftTimetables = new Map();

function publicTripList(trips) {
  const list = document.createElement('ol');
  for (const trip of trips) {
    list.append(shiftElement('li', shiftTime(trip.start) + ' · ' + trip.from_stop + ' → ' + trip.to_stop +
      (trip.end === null ? '' : ' · příjezd ' + shiftTime(trip.end))));
  }
  return list;
}

function appendShiftTimetable(container, row) {
  if (!can('shifts.timetable') ||
      !row.segments.some(segment => segment.kind === 'work' && segment.line && !segment.planned_rides?.length)) return;
  const panel = document.createElement('details');
  panel.className = 'shift-timetable';
  panel.append(shiftElement('summary', 'Průběh směny podle PID'));
  const content = document.createElement('div');
  panel.append(content);
  container.append(panel);
  const key = row.service_date + '/' + row.revision;
  let loaded = false;
  panel.addEventListener('toggle', async () => {
    if (!panel.open || loaded) return;
    loaded = true;
    content.textContent = 'Načítám jízdní řád…';
    if (!shiftTimetables.has(key)) {
      const request = api('shift-transit?' + new URLSearchParams({
        date: row.service_date, revision: row.revision,
      })).catch(error => { shiftTimetables.delete(key); throw error; });
      shiftTimetables.set(key, request);
    }
    try {
      const {performances} = await shiftTimetables.get(key);
      if (!panel.isConnected) return;
      const note = shiftElement('p', 'Pořadí je převzaté z rozpisu. První spoj se hledá podle linky, zastávky a přesného času nástupu. Pokračování se zobrazí jen při doložené návaznosti stejného vozu.');
      note.className = 'muted';
      const source = shiftElement('a', 'Zdroj Otevřená data PID (ROPID a IDSK)');
      source.href = 'https://pid.cz/o-systemu/opendata/';
      content.replaceChildren(note, source);
      let previousPerformance;
      for (const performance of performances) {
        const part = row.segments[performance.index];
        if (previousPerformance && previousPerformance.end < part.start) {
          content.append(shiftElement('p', 'Přerušení mezi výkony · ' +
            shiftTime(previousPerformance.end) + '–' + shiftTime(part.start) + ' · ' +
            shiftDuration(part.start - previousPerformance.end)));
        }
        previousPerformance = part;
        const section = document.createElement('section');
        section.append(shiftElement('h3', 'Linka ' + part.line +
          (part.run ? ' · pořadí ' + part.run : '') + ' · ' + shiftTime(part.start) + '–' + shiftTime(part.end)));
        const directions = {DC: 'DC · do centra směrem k Lazarské', ZC: 'ZC · z centra od Lazarské'};
        if (directions[performance.direction]) {
          section.append(shiftElement('p', directions[performance.direction]));
        }
        if (!performance.count) {
          section.append(shiftElement('p', performance.covered ? 'Ve zvolených časech nejsou dostupné spoje této linky.'
            : 'Datum výkonu je mimo platnost stažených dat PID.'));
        } else {
          if (performance.journey.length) {
            const labels = {start: 'Odjezd v čase nástupu', block: 'Návaznost stejného vozu podle PID'};
            const timeline = document.createElement('ol');
            timeline.className = 'shift-trip-timeline';
            const entries = [];
            for (const ride of performance.journey) {
              const {stops, turnaround} = ride;
              if (turnaround) {
                const turn = shiftElement('span', 'Obrat · ' + turnaround.stop + ' · ' +
                  shiftTime(turnaround.start) + '–' + shiftTime(turnaround.end) + ' · ' + shiftDuration(turnaround.minutes) +
                  (turnaround.pause_minutes ? ' včetně ' + shiftDuration(turnaround.pause_minutes) + ' přestávky' : ''));
                entries.push([turnaround.start, turn]);
              }
              const route = document.createElement('details');
              route.open = true;
              const heading = labels[ride.connection] +
                ' · ' + shiftTime(stops[0].time) + ' · ' + stops[0].name + ' → ' + stops.at(-1).name;
              const list = document.createElement('ol');
              for (const stop of stops) list.append(shiftElement('li', shiftTime(stop.time) + ' · ' + stop.name));
              route.append(shiftElement('summary', heading), list);
              entries.push([stops[0].time, route]);
            }
            for (const pause of performance.pauses) {
              entries.push([pause.start, shiftElement('span', shiftDescription(pause) + ' · ' +
                shiftDuration(pause.end - pause.start))]);
            }
            for (const [, entry] of entries.sort((a, b) => a[0] - b[0])) {
              const item = document.createElement('li');
              item.append(entry);
              timeline.append(item);
            }
            section.append(timeline);
            const lastRide = performance.journey.at(-1).stops;
            const lastTime = lastRide.at(-1).time;
            if (lastTime < part.end) {
              section.append(shiftElement('p', 'Poslední zobrazená zastávka ' + shiftTime(lastTime) +
                ' · konec výkonu podle rozpisu ' + shiftTime(part.end) +
                '. Navazující část tohoto výkonu nelze z veřejných dat doložit.'));
            }
          } else {
            const message = performance.ambiguous_departure
              ? 'Času a místu nástupu odpovídá více spojů. Vůz nelze jednoznačně určit.'
              : 'V datech PID se nepodařilo najít přesný odjezd z místa nástupu.';
            section.append(shiftElement('p', message));
            for (const pause of performance.pauses) {
              section.append(shiftElement('p', shiftDescription(pause) + ' · ' + shiftDuration(pause.end - pause.start)));
            }
            if (performance.boarding.length) {
              section.append(shiftElement('p', 'Jiné veřejné odjezdy ze zastávky mimo průběh výkonu'), publicTripList(performance.boarding));
            }
          }
          const all = document.createElement('details');
          const label = performance.count > performance.trips.length
            ? 'Prvních ' + performance.trips.length + ' z ' + performance.count + ' veřejných spojů linky ' + part.line
            : 'Veřejné spoje linky ' + part.line + ' v čase výkonu (' + performance.count + ')';
          all.append(shiftElement('summary', label), publicTripList(performance.trips));
          section.append(all);
        }
        if (performance.partial_coverage) section.append(shiftElement('p', 'Data PID pro následující den zatím nejsou úplná.'));
        content.append(section);
      }
    } catch (error) {
      loaded = false;
      content.textContent = error.message + ' Zavři a znovu otevři přehled pro další pokus.';
    }
  });
}

let openedShiftMap, shiftLeaflet;

function closeShiftMap() {
  shiftLeaflet?.remove();
  shiftLeaflet = undefined;
  if (openedShiftMap) openedShiftMap.open = false;
  openedShiftMap = undefined;
}

function appendShiftMap(wrapper, row) {
  if (!can('shifts.map') || !row.segments.length) return;
  const panel = document.createElement('details');
  panel.className = 'shift-timetable shift-map-panel';
  panel.append(shiftElement('summary', 'Mapa celé směny'));
  const content = document.createElement('div');
  panel.append(content);
  wrapper.append(panel);
  panel.addEventListener('toggle', async () => {
    if (!panel.open) {
      if (openedShiftMap === panel) closeShiftMap();
      return;
    }
    closeShiftMap();
    openedShiftMap = panel;
    content.textContent = 'Načítám mapu směny…';
    try {
      const data = await api('shift-map?' + new URLSearchParams({date: row.service_date, revision: row.revision}));
      if (openedShiftMap !== panel || !panel.open || !panel.isConnected) return;
      drawShiftMap(content, row, data);
    } catch (error) {
      if (openedShiftMap === panel && panel.isConnected) content.textContent = error.message;
    }
  });
}

function drawShiftMap(content, row, {rides, pauses}) {
  const selectedMinutes = rides.reduce((sum, ride) => sum + (ride.selected ? ride.minutes : 0), 0);
  const publicMinutes = rides.reduce((sum, ride) => sum + (!ride.selected ? ride.minutes : 0), 0);
  const safetyMinutes = pauses.reduce((sum, pause) => sum + (pause.kind === 'safety' ? pause.minutes : 0), 0);
  const otherMinutes = pauses.reduce((sum, pause) => sum + (pause.kind === 'break' ? pause.minutes : 0), 0);
  const totals = document.createElement('ul');
  totals.className = 'shift-map-totals';
  totals.append(
    shiftElement('li', selectedMinutes ? 'Řízení podle vybraných jízd ' + shiftDuration(selectedMinutes) : 'Řízení podle vybraných jízd – bez záznamu'),
    shiftElement('li', 'Pracovní doba podle rozpisu ' + shiftDuration(row.work_minutes)),
    shiftElement('li', 'Bezpečnostní přestávky ' + shiftDuration(safetyMinutes)));
  if (publicMinutes) totals.append(shiftElement('li', 'Doložené jízdy podle PID ' + shiftDuration(publicMinutes)));
  if (otherMinutes) totals.append(shiftElement('li', 'Neplacené přestávky ' + shiftDuration(otherMinutes)));
  content.replaceChildren(totals);

  const mapElement = document.createElement('div');
  mapElement.className = 'shift-day-map';
  mapElement.setAttribute('role', 'region');
  mapElement.setAttribute('aria-label', 'Mapa jízd a přestávek směny');
  if (window.L) {
    content.append(mapElement);
    shiftLeaflet = L.map(mapElement, {zoomControl: false, scrollWheelZoom: false});
    addPragueBasemap(shiftLeaflet, true);
    shiftLeaflet.setView([50.084, 14.43], 12);
  }
  const list = document.createElement('ol');
  const bounds = [];
  let approximate = false, missing = false;
  const entries = [];
  for (const [index, ride] of rides.entries()) {
    const number = index + 1;
    const title = number + '. ' + rideTitle(ride);
    const item = shiftElement('li', title + ' · ' + shiftDuration(ride.minutes) +
      (ride.selected ? '' : ' · Doložený spoj PID'));
    entries.push([rideStart(ride).time, item]);
    if (!shiftLeaflet) continue;
    const color = ride.kind === 'deadhead' ? '#923caa' : ['#1b67bd','#117d62','#b64037','#7043ba'][index % 4];
    const legPaths = [];
    if (ride.path.length) {
      legPaths.push(ride.path);
    } else {
      approximate = true;
      let part = [];
      for (const stop of ride.stops) {
        if (stop.point) part.push(stop.point);
        else {
          if (part.length > 1) legPaths.push(part);
          part = [];
        }
      }
      if (part.length > 1) legPaths.push(part);
    }
    for (const path of legPaths) {
      L.polyline(path, {color: '#fff', weight: 8, opacity: .8, interactive: false}).addTo(shiftLeaflet);
      L.polyline(path, {color, weight: 4, dashArray: ride.path.length ? null : '7 7'})
        .bindPopup(shiftElement('span', title)).addTo(shiftLeaflet);
      bounds.push(...path);
    }
    for (const [stopIndex, stop] of ride.stops.entries()) {
      if (!stop.point) {
        missing = true;
        continue;
      }
      const marker = L.circleMarker(stop.point, {radius: stopIndex === 0 ? 6 : 3, fillOpacity: 1,
        fillColor: color, color: '#fff', weight: 2}).addTo(shiftLeaflet);
      marker.bindPopup(shiftElement('span', title + ' · ' + stop.name +
        (stop.time === null ? '' : ' · ' + shiftTime(stop.time))));
      if (stopIndex === 0) marker.bindTooltip(String(number), {permanent: true, direction: 'top'});
      bounds.push(stop.point);
    }
  }
  for (const pause of pauses) {
    const title = shiftLabels[pause.kind] + ' · ' + shiftTime(pause.start) + '–' + shiftTime(pause.end) +
      ' · ' + shiftDuration(pause.minutes);
    entries.push([pause.start, shiftElement('li', title + (pause.board ? ' · ' + pause.board : '') +
      (pause.alight && pause.alight !== pause.board ? ' → ' + pause.alight : ''))]);
    if (!shiftLeaflet) continue;
    const points = [pause.from_point, pause.to_point];
    if (!points.every(Boolean)) missing = true;
    const distinct = new Set();
    for (const [index, point] of points.entries()) {
      if (!point || distinct.has(point.join(','))) continue;
      distinct.add(point.join(','));
      L.circleMarker(point, {radius: 8, color: '#382a14', weight: 2, fillColor: '#fcca61', fillOpacity: 1})
        .bindPopup(shiftElement('span', title + ' · ' + (index ? pause.alight : pause.board)))
        .addTo(shiftLeaflet);
      bounds.push(point);
    }
  }
  for (const [, item] of entries.sort((a, b) => a[0] - b[0])) list.append(item);
  if (!shiftLeaflet || !bounds.length) {
    content.append(shiftElement('p', shiftLeaflet ? 'Pro tuto směnu nemáme zastávky s mapovou polohou.'
      : 'Mapovou knihovnu se nepodařilo načíst.'));
  } else {
    shiftLeaflet.fitBounds(bounds, {padding: [26, 26], maxZoom: 16, animate: false});
  }
  if (approximate) content.append(shiftElement('p', 'Čárkované úseky jsou orientační spojnice zadaných zastávek.'));
  if (missing) content.append(shiftElement('p', 'Některá místa jsou jen v seznamu, protože se nepodařilo určit jejich polohu.'));
  if (shiftLeaflet && pauses.length) content.append(shiftElement('p', 'Žluté body označují místa přestávek.'));
  const source = shiftElement('a', 'Jízdní řády a zastávky · Otevřená data PID (ROPID a IDSK)');
  source.href = 'https://pid.cz/o-systemu/opendata/';
  content.append(list, source);
}

function describeShift(row, editable = true) {
  const wrapper = document.createElement('div');
  wrapper.append(shiftElement('p', shiftLabels[row.status] + (row.performance_count
    ? ' · Pracovní doba ' + shiftDuration(row.work_minutes) + ' · Přerušení ' + shiftDuration(row.gap_minutes) : '')));
  if (row.split_shift) wrapper.append(shiftElement('p', 'Dělená směna podle rozpisu'));
  if (row.segments.length) {
    const list = document.createElement('ul');
    for (const segment of row.segments) {
      const item = shiftElement('li', shiftDescription(segment));
      if (segment.planned_rides?.length) item.append(plannedRideList(segment.planned_rides, row.segments));
      list.append(item);
    }
    wrapper.append(list);
  }
  if (editable && can('shifts.plan') && can('shifts.edit') && row.segments.some(segment => segment.kind === 'work')) {
    const edit = shiftElement('button', 'Upravit průběh směny');
    edit.type = 'button';
    edit.className = 'secondary';
    edit.addEventListener('click', () => editShiftPlan(row));
    wrapper.append(edit);
  }
  if (editable) appendShiftMap(wrapper, row);
  if (row.note) wrapper.append(shiftElement('p', row.note));
  return wrapper;
}

async function fetchShiftMonth(month) {
  return (await api('shifts?' + new URLSearchParams({month}))).shifts;
}
function monthShifts(rows, month) {
  return rows.filter(row => row.service_date.startsWith(month + '-'));
}

async function renderShiftView(view) {
  const request = ++shiftRequest;
  closeShiftMap();
  for (const [name, id] of Object.entries(shiftPanels)) byId(id).hidden = view !== name;
  for (const tab of document.querySelectorAll('[data-shift-view]')) {
    tab.setAttribute('aria-current', tab.dataset.shiftView === view ? 'page' : 'false');
  }
  const status = byId('shift-status');
  status.textContent = '';
  if (!shiftPanels[view]) return;
  const today = pragueToday();
  shiftMonth.value ||= today.slice(0, 7);
  statsMonth.value ||= shiftMonth.value;
  payMonth.value ||= shiftMonth.value;
  if (view === 'import-sluzeb') return;
  if (view === 'nova-smena') return showShiftPlanner();
  if (view === 'moje-mzda') return renderShiftPay(request);
  if (view === 'sluzby') {
    loadedShiftMonth = undefined;
    byId('shift-calendar').replaceChildren();
    byId('shift-selected').hidden = true;
  }
  const month = view === 'sluzby' ? shiftMonth.value : view === 'statistiky-ridice' ? statsMonth.value : today.slice(0, 7);
  if (!month) return;
  status.textContent = 'Načítám služby…';
  try {
    const rows = await fetchShiftMonth(month);
    if (request !== shiftRequest || !sessionProfile) return;
    if (view === 'sluzby') {
      loadedShiftMonth = month;
      shiftRows = monthShifts(rows, month);
      if (!shiftDay?.startsWith(month + '-')) shiftDay = today.startsWith(month) ? today : month + '-01';
      renderShiftCalendar();
    } else if (view === 'statistiky-ridice') {
      renderShiftStats(monthShifts(rows, month));
      if (can('shifts.pay')) {
        const {estimate, rates_available: available} = await api('driver-pay?' + new URLSearchParams({month}))
          .catch(() => ({}));
        if (request !== shiftRequest) return;
        byId('shift-stats').append(shiftElement('p', estimate && available && !estimate.missing.length
          ? 'Odhad vybraných složek hrubé mzdy ' + czechMoney(estimate.total_cents)
          : 'Odhad výdělku zatím není k dispozici. Podrobnosti jsou v záložce Moje mzda.'));
      }
    } else {
      todayRows = rows;
      todayDataDay = today;
      renderCurrentShift();
    }
    status.textContent = '';
  } catch (error) {
    if (request === shiftRequest && sessionProfile) status.textContent = error.message;
  }
}

function renderShiftCalendar() {
  const grid = byId('shift-calendar');
  const first = new Date(shiftMonth.value + '-01T12:00Z');
  const leading = (first.getUTCDay() + 6) % 7;
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const byDay = new Map(shiftRows.map(row => [row.service_date, row]));
  grid.replaceChildren();
  for (let index = 0; index < leading; index++) grid.append(document.createElement('span'));
  for (let index = 1; index <= last; index++) {
    const day = shiftMonth.value + '-' + String(index).padStart(2, '0');
    const row = byDay.get(day);
    const button = shiftElement('button', index);
    button.type = 'button';
    button.setAttribute('aria-label', [shiftDateLabel(day), row && shiftLabels[row.status]].filter(Boolean).join(' · '));
    button.setAttribute('aria-pressed', String(shiftDay === day));
    if (day === pragueToday()) button.setAttribute('aria-current', 'date');
    if (row) button.append(shiftElement('small', shiftLabels[row.status]));
    button.addEventListener('click', () => { closeShiftMap(); shiftDay = day; renderShiftCalendar(); });
    grid.append(button);
  }
  const selected = byDay.get(shiftDay);
  byId('shift-selected').hidden = false;
  byId('shift-selected-title').textContent = shiftDateLabel(shiftDay);
  const information = byId('shift-selected-info');
  information.replaceChildren(selected ? describeShift(selected) : shiftElement('p', 'Bez záznamu'));
  if (selected) appendShiftTimetable(information, selected);
  byId('shift-edit').textContent = selected ? 'Upravit službu' : 'Přidat službu';
  byId('shift-delete').hidden = !selected;
}

function shiftInput(label, name, value = '', type = 'text') {
  const field = shiftElement('label', label);
  const input = document.createElement('input');
  input.type = type;
  input.name = name;
  if (type === 'text') input.maxLength = 120;
  if (type === 'time') input.required = true;
  if (type === 'checkbox') input.checked = value;
  else input.value = value;
  field.append(input);
  return field;
}

function addShiftSegment(segment = {kind: 'work', start: 360, end: 840}) {
  const container = byId('shift-segments');
  if (container.children.length >= 60) return;
  const fields = document.createElement('fieldset');
  fields.className = 'shift-segment';
  fields.plannedRides = segment.planned_rides;
  fields.append(shiftElement('legend', 'Časový úsek'));
  const kindLabel = shiftElement('label', 'Druh');
  const kind = document.createElement('select');
  kind.name = 'kind';
  for (const [value, label] of [['work', 'Výkon'], ['safety', shiftLabels.safety], ['break', shiftLabels.break]]) {
    kind.add(new Option(label, value, false, segment.kind === value));
  }
  kindLabel.append(kind);
  fields.append(kindLabel);
  for (const [name, label] of [['start', 'Začátek'], ['end', 'Konec']]) {
    const time = shiftInput(label, name, shiftClock(segment[name]), 'time');
    const next = shiftInput(label + ' následující den', name + '_next', segment[name] >= 1440, 'checkbox');
    next.className = 'shift-next-day';
    const group = document.createElement('div');
    group.append(time, next);
    fields.append(group);
  }
  for (const [name, label] of Object.entries(shiftFields)) fields.append(shiftInput(label, name, segment[name]));
  const remove = shiftElement('button', 'Odebrat úsek');
  remove.className = 'secondary';
  remove.type = 'button';
  remove.addEventListener('click', () => fields.remove());
  fields.append(remove);
  container.append(fields);
}

function syncShiftForm() {
  const timed = ['work', 'reserve'].includes(shiftForm.elements.status.value);
  byId('shift-segments-editor').hidden = !timed;
  for (const input of byId('shift-segments-editor').querySelectorAll('input,select')) input.disabled = !timed;
}

function openShiftEditor(day, existing, draft) {
  if (!can('shifts.edit') || shiftSaving) return;
  shiftEdit = {day, existing, draft};
  const source = existing;
  byId('shift-editor-title').textContent = shiftDateLabel(day);
  byId('shift-editor-status').textContent = '';
  shiftForm.elements.status.value = source?.status || 'work';
  shiftForm.elements.note.value = source?.note || '';
  shiftForm.elements.split_shift.checked = Boolean(source?.split_shift);
  byId('shift-segments').replaceChildren();
  byId('shift-premiums').open = false;
  for (const key of shiftPremiums) shiftForm.elements[key].value =
    (existing || source)?.premium_minutes?.[key] ?? '';
  if (source) source.segments.forEach(addShiftSegment);
  else addShiftSegment();
  syncShiftForm();
  if (!shiftEditor.open) shiftEditor.showModal();
}

function readShiftSegments() {
  if (byId('shift-segments-editor').hidden) return [];
  return [...byId('shift-segments').children].map(fields => {
    const values = Object.fromEntries([...fields.querySelectorAll('input,select')].map(input =>
      [input.name, input.type === 'checkbox' ? input.checked : input.value]));
    return {kind: values.kind,
      start: shiftMinute(values.start) + (values.start_next ? 1440 : 0),
      end: shiftMinute(values.end) + (values.end_next ? 1440 : 0),
      ...Object.fromEntries(Object.keys(shiftFields).map(key => [key, values[key]])),
      ...(fields.plannedRides?.length && values.kind === 'work' ? {planned_rides: fields.plannedRides} : {}),
    };
  });
}
byId('shift-edit').addEventListener('click', () => openShiftEditor(shiftDay,
  shiftRows.find(row => row.service_date === shiftDay)));
byId('shift-add-segment').addEventListener('click', () => addShiftSegment());
shiftForm.elements.status.addEventListener('change', syncShiftForm);
byId('shift-cancel').addEventListener('click', () => { if (!shiftSaving) shiftEditor.close(); });
shiftEditor.addEventListener('cancel', event => { if (shiftSaving) event.preventDefault(); });
shiftForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (shiftSaving || !shiftEdit || !can('shifts.edit')) return;
  const edit = shiftEdit;
  const save = shiftForm.querySelector('[type=submit]');
  const owner = sessionProfile?.id;
  shiftSaving = save.disabled = true;
  try {
    await api('shifts', {method: edit.existing ? 'PUT' : 'POST',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify({
        service_date: edit.day, revision: edit.existing?.revision, status: shiftForm.elements.status.value,
        note: shiftForm.elements.note.value, segments: readShiftSegments(),
        split_shift: !shiftForm.elements.split_shift.disabled && shiftForm.elements.split_shift.checked,
        ...(can('shifts.pay') ? {premium_minutes: Object.fromEntries(shiftPremiums.map(key =>
          [key, shiftForm.elements[key].disabled ? 0 : Number(shiftForm.elements[key].value || 0)]))} : {}),

      })});
    if (owner !== sessionProfile?.id) return;
    shiftEditor.close();
    if (edit.draft) {
      edit.draft.saved = true;
      edit.draft.result = 'Upraveno';
      edit.draft.status = shiftForm.elements.status.value;
      edit.draft.segments = readShiftSegments();
      showShiftDrafts();
    } else if (activeView === 'sluzby') {
      await renderShiftView('sluzby');
    }
    todayRows = [];
    todayDataDay = undefined;
  } catch (error) {
    if (owner === sessionProfile?.id) byId('shift-editor-status').textContent = error.message;
  } finally {
    shiftSaving = save.disabled = false;
  }
});
async function deleteShift(row) {
  if (!row || !can('shifts.delete') ||
      !window.confirm('Trvale smazat službu ' + shiftDateLabel(row.service_date) + '?')) return false;
  await api('shifts?' + new URLSearchParams({date: row.service_date, revision: row.revision}), {method: 'DELETE'});
  todayRows = [];
  todayDataDay = undefined;
  return true;
}

byId('shift-delete').addEventListener('click', async () => {
  const button = byId('shift-delete');
  button.disabled = true;
  try {
    const row = shiftRows.find(item => item.service_date === shiftDay);
    if (await deleteShift(row) && activeView === 'sluzby') await renderShiftView('sluzby');
  } catch (error) {
    if (activeView === 'sluzby') byId('shift-status').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
for (const input of [shiftMonth, statsMonth, payMonth]) {
  if (input.type !== 'month') {
    input.placeholder = 'RRRR-MM';
    input.pattern = '[0-9]{4}-[0-9]{2}';
  }
}
shiftMonth.addEventListener('change', () => renderShiftView('sluzby'));
statsMonth.addEventListener('change', () => renderShiftView('statistiky-ridice'));

function renderCurrentShift() {
  const today = pragueToday();
  const previous = shiftDayOffset(today, -1);
  const rows = todayRows.filter(row => row.service_date === today || (
    row.service_date === previous && row.segments.some(segment => segment.end > 1440)));
  const timeline = byId('shift-timeline');
  timeline.replaceChildren();
  if (!rows.length) timeline.append(shiftElement('p', 'Na dnešek není uložená služba.'));
  const current = rows.find(row => row.service_date === today);
  const start = current?.segments.find(segment => segment.kind === 'work')?.starts_at;
  const previousEnd = todayRows.filter(row => row.service_date < today)
    .flatMap(row => row.segments.filter(segment => segment.kind === 'work'))
    .map(segment => Date.parse(segment.ends_at)).sort((a, b) => b - a)[0];
  const rest = Math.floor((Date.parse(start) - previousEnd) / 60000);
  if (rest >= 0) timeline.append(shiftElement('p', 'Od posledního evidovaného výkonu ' + shiftDuration(rest)));
  for (const row of rows) {
    timeline.append(shiftElement('h3', shiftDateLabel(row.service_date)), describeShift(row));
    appendShiftTimetable(timeline, row);
  }
  tickShift();
}

function tickShift() {
  if (!sessionProfile || !can('shifts.today')) return;
  const now = Date.now();
  const events = todayRows.flatMap(row => row.segments.flatMap(segment =>
    segment.kind === 'work' ? [[segment.starts_at, 'Nástup · ' + shiftDescription(segment)]]
      : [[segment.starts_at, 'Začátek · ' + shiftDescription(segment)], [segment.ends_at, 'Konec · ' + shiftDescription(segment)]]))
    .map(([time, title]) => ({time: Date.parse(time), title})).sort((a, b) => a.time - b.time);
  const next = events.find(event => event.time > now);
  byId('shift-countdown').textContent = next
    ? next.title + ' · za ' + shiftDuration(Math.ceil((next.time - now) / 60000)) : '';
  if (!notifications || !can('shifts.notify')) return;
  for (const event of events) {
    const key = event.time + event.title;
    if (event.time > now && event.time - now <= 300000 && !shiftNotified.has(key)) {
      shiftNotified.add(key);
      if (window.Notification?.permission === 'granted') {
        try {
          new Notification('iDriver', {body: event.title});
        } catch {
          byId('shift-status').textContent = event.title;
        }
      }
    }
  }
}

byId('shift-notify').addEventListener('click', async () => {
  if (!can('shifts.notify') || !window.Notification) {
    byId('shift-status').textContent = 'Tento prohlížeč nepodporuje místní oznámení.';
    return;
  }
  const owner = sessionProfile?.id;
  notifications = await Notification.requestPermission() === 'granted' && sessionProfile?.id === owner;
  byId('shift-notify').textContent = notifications ? 'Připomínky zapnuty' : 'Zapnout připomínky';
  if (!notifications && sessionProfile?.id === owner) byId('shift-status').textContent = 'Oznámení nejsou povolena.';
  tickShift();
});
setInterval(() => {
  if (activeView === 'moje-sluzba' && pragueToday() !== todayDataDay) renderShiftView('moje-sluzba');
  else if (activeView === 'moje-sluzba' || notifications) tickShift();
}, 20000);

function renderShiftStats(rows) {
  const stats = byId('shift-stats');
  const minutes = rows.reduce((sum, row) => sum + row.work_minutes, 0);
  const performances = rows.flatMap(row => row.segments.filter(segment => segment.kind === 'work'));
  stats.replaceChildren(shiftElement('p', 'Pracovní doba ' + shiftDuration(minutes)),
    shiftElement('p', 'Počet výkonů ' + performances.length));
  for (const [key, title] of [['line', 'Linky'], ['vehicle', 'Vozy']]) {
    const counts = new Map();
    for (const item of performances) if (item[key]) counts.set(item[key], (counts.get(item[key]) || 0) + 1);
    const list = document.createElement('ul');
    for (const [name, total] of [...counts].sort((a, b) => b[1] - a[1])) {
      list.append(shiftElement('li', name + ' · ' + total));
    }
    stats.append(shiftElement('h3', title), counts.size ? list : shiftElement('p', 'Bez údajů'));
  }
}

const rosterTime = /\b([0-4]?\d)\s*[:.]\s*([0-5]\d)\b/g;
const rosterIdentity = /\b([0-9A-Z]{1,5})\s*\/\s*[\[|(]?(\d{1,4})\b/i;
const rosterDate = /\b(\d{1,2})\s*\.\s*(\d{1,2})\s*\.\s*(20\d\d)\b/;
const rosterSafety = /\bb[\s.]*p\b|bezpecnostn/;
const rosterBreak = /prest[a-z]*vk|prest[a-z]*vka/;

function rosterTextFromTsv(tsv) {
  const words = (tsv || '').split(/\r?\n/).flatMap(line => {
    const row = line.split('\t');
    if (row[0] !== '5' || !row[11]?.trim()) return [];
    const [left, top, width, height] = row.slice(6, 10).map(Number);
    return [{left, top, width, height, center: top + height / 2, text: row[11].trim()}];
  }).sort((a, b) => a.center - b.center);
  const rows = [];
  for (const word of words) {
    const row = rows.at(-1);
    if (row && Math.abs(row.center - word.center) <= Math.max(3, word.height * .45)) row.words.push(word);
    else rows.push({center: word.center, words: [word]});
  }
  let anchors;
  return rows.map(({words: row}) => {
    row.sort((a, b) => a.left - b.left);
    const plain = row.map(word => word.text).join(' ');
    if (rosterDate.test(plain)) { anchors = undefined; return plain; }
    const times = row.filter(word => /^\d{1,2}[:.]\d{2}$/.test(word.text));
    if (times.length === 2) {
      anchors = times.map(word => word.left - word.height * .6);
      return plain;
    }
    if (!anchors) return plain;
    const columns = [[], [], []];
    for (const word of row) columns[word.left >= anchors[1] ? 2 : word.left >= anchors[0] ? 1 : 0].push(word.text);
    return columns.map(column => column.join(' ')).join('\t');
  }).join('\n');
}

function readOcrShifts(text) {
  const drafts = [];
  let day, previousWork, previousPart, pending, durationLabel;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const date = line.match(rosterDate);
    if (date) {
      const serviceDate = date[3] + '-' + date[2].padStart(2, '0') + '-' + date[1].padStart(2, '0');
      if (Number.isNaN(Date.parse(serviceDate)) || shiftDayOffset(serviceDate, 0) !== serviceDate) {
        day = undefined;
        continue;
      }
      day = {service_date: serviceDate, status: 'work', segments: [], note: '', reported: null};
      drafts.push(day);
      if (pending && (rosterSafety.test(normalize(pending)) || rosterBreak.test(normalize(pending)))) {
        drafts.at(-2).incomplete = true;
      }
      previousWork = previousPart = pending = undefined;
      durationLabel = true;
    }
    if (!day || !line) continue;
    const label = normalize(line);
    if (/^zacvicujici\s+ridic\b/.test(label)) continue;
    if (/\bdovolena\b/.test(label)) day.status = 'leave';
    else if (/\bvolno\b/.test(label)) day.status = 'off';
    else if (/\bzaloha\b/.test(label)) day.status = 'reserve';
    const timedText = date ? line.replace(date[0], '') : line;
    const timeMatches = [...timedText.matchAll(rosterTime)].filter(match => Number(match[1]) <= 47);
    const durationHeading = /delka\s+smeny/.test(label);
    if ((durationLabel || durationHeading) && timeMatches.length === 1 && !rosterIdentity.test(line)) {
      day.reported = Number(timeMatches[0][1]) * 60 + Number(timeMatches[0][2]);
      durationLabel = false;
      continue;
    }
    if (date || durationHeading) continue;
    if (timeMatches.length < 2) {
      if (rosterIdentity.test(line) || rosterSafety.test(label) || rosterBreak.test(label) || /\bzaloha\b/.test(label)) {
        pending = line;
      } else if (previousPart && !pending && !timeMatches.length) {
        const columns = rawLine.includes('\t') ? rawLine.split('\t') : line.split(/\s{2,}/);
        const explicit = line.match(/^(.+?)\s+((?:odstup|ukončen[íi]|konec)\b.*)$/i);
        const board = columns.length === 3 ? columns[1].trim() : columns.length === 2
          ? columns[0] : explicit?.[1] || (/^nastup\b/.test(label) ? line : '');
        const alight = columns.length === 3 ? columns[2].trim() : columns.length === 2
          ? columns[1] : explicit?.[2] || (/^(odstup|ukonceni|konec)\b/.test(label) ? line : '');
        for (const [field, value] of [['board', board], ['alight', alight]]) {
          if (value) previousPart[field] = [previousPart[field], value].filter(Boolean).join(' ');
        }
      }
      continue;
    }
    durationLabel = false;
    const header = (pending || '') + ' ' + line;
    const key = normalize(header);
    const identity = header.match(rosterIdentity);
    const kind = rosterSafety.test(key) ? 'safety' : rosterBreak.test(key) ? 'break' : 'work';
    pending = undefined;
    if (kind === 'work' && !identity && day.status !== 'reserve') continue;
    let [start, end] = timeMatches.map(match => Number(match[1]) * 60 + Number(match[2]));
    if (start < 1440 && previousWork && (
      previousWork.start >= 1440 || (start < previousWork.start && (kind === 'work' || previousWork.end >= 1440))
    )) start += 1440;
    if (end < 1440 && start >= 1440) end += 1440;
    if (end < start) end += 1440;
    if (end <= start || end >= 2880) continue;
    const segment = {kind, start, end, line: identity?.[1] || '', run: identity?.[2] || ''};
    const [first, second] = timeMatches;
    const board = line.slice(first.index + first[0].length, second.index).trim();
    const alight = line.slice(second.index + second[0].length).trim();
    if (board) segment.board = board;
    if (alight) segment.alight = alight;
    day.segments.push(segment);
    previousPart = segment;
    if (kind === 'work') previousWork = segment;
  }
  if (day && pending && (rosterSafety.test(normalize(pending)) || rosterBreak.test(normalize(pending)))) {
    day.incomplete = true;
  }
  return drafts;
}

let shiftDrafts = [], tesseractPromise;
function shiftTesseract() {
  if (!tesseractPromise) {
    tesseractPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/tesseract.min.js';
      script.onload = () => resolve(window.Tesseract);
      script.onerror = () => { script.remove(); reject(new Error('Tesseract.js se nepodařilo načíst.')); };
      document.head.append(script);
    }).catch(error => { tesseractPromise = undefined; throw error; });
  }
  return tesseractPromise;
}

function shiftImportIssue(draft) {
  const work = draft.segments.filter(part => part.kind === 'work');
  const minutes = draft.segments.reduce((total, part) => total +
    (part.kind === 'work' ? part.end - part.start : part.kind === 'break' ? part.start - part.end : 0), 0);
  if (draft.duplicate) return 'Rozporné údaje ve snímcích';
  if (['off', 'leave'].includes(draft.status)) return draft.segments.length ? 'Rozporný typ dne' : '';
  if (!work.length) return 'Chybí čitelný čas výkonu';
  if (draft.incomplete) return 'Na snímku chybí čas označené přestávky';
  if (draft.reported !== null && draft.reported !== minutes) return 'Součet časů nesouhlasí s rozpisem';
  return '';
}

async function supplementShiftFromImage(row, draft) {
  const segments = row.segments.map(part => ({...part}));
  const work = segments.filter(part => part.kind === 'work');
  const recognized = draft.segments.filter(part => part.kind === 'work');
  const sameTime = (left, right) => left.start === right.start && left.end === right.end;
  if (row.status !== draft.status || work.length !== recognized.length ||
      work.some(part => !recognized.some(other => sameTime(part, other)))) {
    throw new Error('Časy výkonů se liší od uložené služby. Údaje z obrázku se nedoplnily.');
  }
  for (const part of segments) {
    const source = draft.segments.find(other => part.kind === other.kind && sameTime(part, other));
    if (source) for (const field of ['board', 'alight']) part[field] ||= source[field] || '';
  }
  for (const part of draft.segments.filter(part => part.kind === 'safety')) {
    if (!segments.some(other => other.kind !== 'work' && other.start < part.end && part.start < other.end)) segments.push(part);
  }
  await api('shifts', {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({
    service_date: row.service_date, revision: row.revision, status: row.status,
    split_shift: row.split_shift, note: row.note, segments,
  })});
  todayRows = [];
  todayDataDay = undefined;
}

function showShiftDrafts() {
  const panel = byId('shift-import-drafts');
  panel.replaceChildren(...shiftDrafts.map(draft => {
    const item = document.createElement('div');
    item.className = 'shift-actions';
    item.append(shiftElement('span', [
      shiftDateLabel(draft.service_date), shiftLabels[draft.status],
      draft.segments.map(shiftDescription).join(' / '), draft.result,
    ].filter(Boolean).join(' · ')));
    if (!draft.saved && !draft.exists) return item;
    const actions = [['edit', 'Upravit'], ['delete', 'Smazat']];
    if (draft.exists && !shiftImportIssue(draft)) actions.push(['supplement', 'Doplnit ze snímku']);
    for (const [action, label] of actions) {
      if (!can('shifts.' + (action === 'supplement' ? 'edit' : action))) continue;
      const button = shiftElement('button', label);
      button.type = 'button';
      button.className = 'secondary';
      button.setAttribute('aria-label', label + ' službu ' + shiftDateLabel(draft.service_date));
      button.addEventListener('click', async () => {
        const generation = ocrGeneration;
        const buttons = [...item.querySelectorAll('button')];
        buttons.forEach(control => { control.disabled = true; });
        try {
          const rows = await fetchShiftMonth(draft.service_date.slice(0, 7));
          if (generation !== ocrGeneration || activeView !== 'import-sluzeb') return;
          const row = rows.find(entry => entry.service_date === draft.service_date);
          if (!row) {
            draft.result = 'Den už v přehledu není';
          } else if (action === 'edit') {
            openShiftEditor(draft.service_date, row, draft);
            return;
          } else if (action === 'supplement') {
            await supplementShiftFromImage(row, draft);
            if (generation !== ocrGeneration) return;
            draft.result = 'Chybějící údaje doplněny';
            showShiftDrafts();
            return;
          } else if (await deleteShift(row)) {
            draft.result = 'Smazáno';
          } else {
            return;
          }
          if (generation !== ocrGeneration) return;
          draft.saved = draft.exists = false;
          showShiftDrafts();
        } catch (error) {
          if (generation === ocrGeneration) byId('shift-import-status').textContent = error.message;
        } finally {
          buttons.forEach(control => { control.disabled = false; });
        }
      });
      item.append(button);
    }
    return item;
  }));
}

async function saveRecognizedShifts(generation) {
  for (const draft of shiftDrafts) {
    if (generation !== ocrGeneration || !can('shifts.edit')) break;
    const issue = shiftImportIssue(draft);
    if (issue) {
      draft.result = issue + ' – přeskočeno';
      continue;
    }
    const work = draft.segments.filter(part => part.kind === 'work');
    try {
      await api('shifts', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({
        service_date: draft.service_date, status: draft.status,
        split_shift: work.some((part, index) => index > 0 && work[index - 1].end < part.start),
        segments: draft.segments,
      })});
      draft.saved = true;
      draft.result = 'Uloženo';
    } catch (error) {
      draft.exists = error.status === 409;
      draft.result = draft.exists ? 'Den už je uložený' : error.message;
    }
  }
  if (generation !== ocrGeneration) return;
  todayRows = [];
  todayDataDay = undefined;
  if (activeView === 'sluzby' || activeView === 'moje-sluzba') renderShiftView(activeView);
  showShiftDrafts();
}

async function prepareRosterImage(file) {
  const blobUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = blobUrl;
    await image.decode();
    const scale = Math.min(1.7, 2400 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d', {willReadFrequently: true});
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    const data = pixels.data;
    const stride = canvas.width * 4;
    const isBlueHeading = offset => data[offset + 2] > data[offset] + 24
      && data[offset + 2] > 115 && data[offset + 1] > 80;
    const sample = Math.floor(canvas.height / 2) * stride + Math.floor(canvas.width * .94) * 4;
    const dark = data[sample] + data[sample + 1] + data[sample + 2] < 255;
    if (dark) {
      for (let row = 0; row < data.length; row += stride) {
        let left = row + stride, right = row, blueCount = 0;
        for (let pixel = row; pixel < row + stride; pixel += 4) {
          if (!isBlueHeading(pixel)) continue;
          left = Math.min(left, pixel);
          right = pixel;
          blueCount++;
        }
        const heading = blueCount > canvas.width * .1;
        for (let pixel = row; pixel < row + stride; pixel += 4) {
          const luminance = (data[pixel] * 3 + data[pixel + 1] * 6 + data[pixel + 2]) / 10;
          const level = heading && pixel >= left && pixel <= right
            ? Math.max(0, Math.min(255, (luminance - 40) * 2.8))
            : 255 - Math.max(0, Math.min(255, (luminance - 43) * 8));
          data[pixel] = data[pixel + 1] = data[pixel + 2] = level;
        }
      }
      context.putImageData(pixels, 0, 0);
    }
    return canvas;
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

function recoverRosterIdentities(text, original) {
  function performanceTimes(line) {
    if (rosterDate.test(line)) return '';
    const times = [...line.matchAll(rosterTime)];
    return times.length === 2 ? times.map(match => Number(match[1]) * 60 + Number(match[2])).join('/') : '';
  }
  const identities = new Map();
  for (const line of original.split('\n')) {
    const identity = line.match(rosterIdentity);
    const key = performanceTimes(line);
    if (!identity || !key) continue;
    const value = identity[1] + '/' + identity[2];
    identities.set(key, !identities.has(key) || identities.get(key) === value ? value : null);
  }
  return text.split('\n').map(line => {
    if (rosterIdentity.test(line) || rosterSafety.test(normalize(line)) || rosterBreak.test(normalize(line))) return line;
    const identity = identities.get(performanceTimes(line));
    return identity ? line.replace(/^.*?(?=\b\d{1,2}\s*[:.]\s*[0-5]\d)/, identity + ' ') : line;
  }).join('\n');
}

byId('shift-ocr').addEventListener('click', async () => {
  if (!can('shifts.import') || !can('shifts.edit') || byId('shift-ocr').disabled) return;
  const files = [...byId('shift-images').files];
  const status = byId('shift-import-status');
  if (!files.length || files.length > 30 || files.some(file => file.size > 20000000)) {
    status.textContent = 'Vyber 1 až 30 snímků do 20 MB na soubor.';
    return;
  }
  const button = byId('shift-ocr');
  const generation = ++ocrGeneration;
  button.disabled = true;
  shiftDrafts = [];
  showShiftDrafts();
  byId('shift-ocr-details').hidden = true;
  status.textContent = 'Načítám rozpoznávání češtiny…';
  let worker;
  const texts = [];
  const failures = [];
  try {
    const Tesseract = await shiftTesseract();
    worker = await Tesseract.createWorker('ces', 1, {
      workerPath: 'https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/worker.min.js',
      corePath: 'https://cdn.jsdelivr.net/npm/tesseract.js-core@6.0.0',
      langPath: 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/ces@1.0.0/4.0.0_best_int',
    });
    await worker.setParameters({tessedit_pageseg_mode: '11', preserve_interword_spaces: '1'});
    for (const [index, file] of files.entries()) {
      if (generation !== ocrGeneration) break;
      status.textContent = 'Rozpoznávám snímek ' + (index + 1) + ' / ' + files.length;
      try {
        const prepared = await prepareRosterImage(file);
        const {data} = await worker.recognize(prepared, {}, {text: true, tsv: true});
        let text = rosterTextFromTsv(data.tsv) || data.text;
        const drafts = readOcrShifts(text);
        if (!drafts.length || drafts.some(draft => shiftImportIssue(draft))) {
          const {data: original} = await worker.recognize(file, {}, {text: true, tsv: true});
          const rawText = rosterTextFromTsv(original.tsv) || original.text;
          text = drafts.length ? recoverRosterIdentities(text, rawText) : rawText;
        }
        texts.push(text);
      } catch {
        failures.push(file.name);
      }
    }
    if (generation !== ocrGeneration) return;
    const candidates = texts.flatMap(readOcrShifts);
    const exact = new Set();
    shiftDrafts = candidates.filter(draft => {
      const key = JSON.stringify([draft.service_date, draft.status, draft.segments]);
      if (exact.has(key)) return false;
      exact.add(key);
      draft.duplicate = candidates.some(other => other !== draft && other.service_date === draft.service_date &&
        JSON.stringify([other.status, other.segments]) !== JSON.stringify([draft.status, draft.segments]));
      return true;
    }).sort((a, b) => a.service_date.localeCompare(b.service_date));
    byId('shift-ocr-text').textContent = texts.join('\n\n');
    byId('shift-ocr-details').hidden = !texts.length;
    status.textContent = 'Ukládám rozpoznané služby…';
    await saveRecognizedShifts(generation);
    if (generation !== ocrGeneration) return;
    status.textContent = (shiftDrafts.length ? 'Automaticky uložené dny ' + shiftDrafts.filter(draft => draft.saved).length +
      ' z ' + shiftDrafts.length + '.' : 'Nepodařilo se rozpoznat datum žádné služby.') +
      (failures.length ? ' Chybné snímky ' + failures.join(', ') : '');
  } catch (error) {
    if (generation === ocrGeneration) status.textContent = error.message || 'Rozpoznávání se nepodařilo.';
  } finally {
    try { await worker?.terminate(); } finally { button.disabled = false; }
  }
});

byId('shift-images').addEventListener('change', () => {
  if (byId('shift-images').files.length) byId('shift-ocr').click();
});

const calendarEscape = text => text.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/([,;])/g, '\\$1');
const calendarTime = value => new Date(value).toISOString().replace(/[-:]|\.\d{3}/g, '');
function foldCalendarLine(line) {
  const encode = new TextEncoder();
  let folded = '', width = 0;
  for (const character of line) {
    const size = encode.encode(character).length;
    if (width + size > 75) { folded += '\r\n '; width = 1; }
    folded += character;
    width += size;
  }
  return folded;
}
byId('shift-calendar-export').addEventListener('click', () => {
  if (!can('shifts.export') || loadedShiftMonth !== shiftMonth.value) return;
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//iDriver//Sluzby//CS'];
  const stamp = calendarTime(Date.now());
  for (const row of shiftRows) {
    const owner = sessionProfile.id;
    if (!row.segments.length) {
      lines.push('BEGIN:VEVENT', 'UID:' + owner + '-' + row.service_date + '@idriver.invalid', 'DTSTAMP:' + stamp,
        'DTSTART;VALUE=DATE:' + row.service_date.replace(/-/g, ''), 'SUMMARY:' + shiftLabels[row.status], 'END:VEVENT');
    }
    for (const [index, part] of row.segments.entries()) {
      lines.push('BEGIN:VEVENT', 'UID:' + owner + '-' + row.service_date + '-' + index + '@idriver.invalid', 'DTSTAMP:' + stamp,
        'DTSTART:' + calendarTime(part.starts_at), 'DTEND:' + calendarTime(part.ends_at),
        'SUMMARY:' + calendarEscape(shiftDescription(part)),
        'BEGIN:VALARM', 'TRIGGER:-PT5M', 'ACTION:DISPLAY', 'DESCRIPTION:' + calendarEscape(shiftDescription(part)), 'END:VALARM');
      if (part.kind !== 'work') lines.push('BEGIN:VALARM', 'TRIGGER;RELATED=END:-PT5M', 'ACTION:DISPLAY',
        'DESCRIPTION:Konec přestávky', 'END:VALARM');
      lines.push('END:VEVENT');
    }
  }
  lines.push('END:VCALENDAR', '');
  const url = URL.createObjectURL(new Blob([lines.map(foldCalendarLine).join('\r\n')], {type: 'text/calendar;charset=utf-8'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'idriver-' + shiftMonth.value + '.ics';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
byId('shift-pdf').addEventListener('click', () => {
  if (!can('shifts.export') || loadedShiftMonth !== shiftMonth.value) return;
  const panel = byId('shift-print');
  panel.replaceChildren(shiftElement('h1', 'Výkaz služeb ' + shiftMonth.value),
    shiftElement('p', 'Zdroj Vlastní evidence služeb v iDriveru'));
  for (const row of shiftRows) panel.append(shiftElement('h2', shiftDateLabel(row.service_date)), describeShift(row, false));
  document.body.classList.add('idriver-shift-print');
  window.print();
});
window.addEventListener('afterprint', () => {
  document.body.classList.remove('idriver-shift-print');
  byId('shift-print').replaceChildren();
});

document.addEventListener('idriver:view', event => renderShiftView(event.detail));
document.addEventListener('idriver:logout', () => {
  closeShiftMap();
  shiftRequest++;
  ocrGeneration++;
  shiftDrafts = shiftRows = todayRows = [];
  shiftDay = shiftEdit = undefined;
  notifications = false;
  shiftNotified.clear();
  shiftTimetables.clear();
  resetShiftPlanner();
  shiftMonth.value = statsMonth.value = payMonth.value = '';
  loadedShiftMonth = todayDataDay = undefined;
  byId('shift-pay-result').replaceChildren();
  payForm.reset();
  payForm.hidden = true;
  for (const id of ['shift-calendar', 'shift-selected-info', 'shift-timeline', 'shift-stats',
                    'shift-import-drafts', 'shift-ocr-text', 'shift-print', 'shift-segments']) byId(id).replaceChildren();
  for (const id of ['shift-status', 'shift-import-status', 'shift-countdown',
                    'shift-selected-title', 'shift-editor-title', 'shift-editor-status']) byId(id).textContent = '';
  byId('shift-notify').textContent = 'Zapnout připomínky';
  byId('shift-images').value = '';
  shiftForm.reset();
  if (shiftEditor.open) shiftEditor.close();
});

const czechMoney = cents => (cents / 100).toLocaleString('cs-CZ', {style: 'currency', currency: 'CZK'});
async function renderShiftPay(request) {
  const panel = byId('shift-pay-result');
  panel.replaceChildren();
  payForm.hidden = true;
  if (!payMonth.value) return;
  try {
    const {profile, quarter, estimate, rates_available: available, published_rates: published = []} =
      await api('driver-pay?' + new URLSearchParams({month: payMonth.value}));
    if (request !== shiftRequest) return;
    if (!profile) {
      panel.append(shiftElement('p', 'Pro zvolené čtvrtletí vyplň mzdový profil.'));
    } else if (!available || estimate.missing.length) {
      panel.append(shiftElement('p', 'Pro zvolené období nejsou k dispozici všechny ověřené sazby.'));
    } else {
      panel.append(shiftElement('h3', czechMoney(estimate.total_cents)));
      const list = document.createElement('ul');
      estimate.components.forEach(item => list.append(shiftElement('li', item.label + ' · ' + czechMoney(item.cents))));
      panel.append(list);
    }
    if (published.length) {
      const rateList = document.createElement('ul');
      for (const rate of published) {
        const name = [...payForm.elements.profession.options].find(option => option.value === rate.code)?.textContent;
        const text = rate.code === 'collective_bonus'
          ? 'Sazba měsíční kolektivní výkonnostní odměny pro řidiče ' +
            (Number(rate.amount) * 100).toLocaleString('cs-CZ') + ' % · skutečná odměna se může lišit'
          : name + ' · ' + czechMoney(Number(rate.amount) * 100) + '/h';
        rateList.append(shiftElement('li', text + ' · platnost ' + shiftDateLabel(rate.valid_from) +
          ' – ' + shiftDateLabel(rate.valid_to)));
      }
      panel.append(shiftElement('h3', 'Sazby podle kolektivní smlouvy'), rateList);
    }
    byId('shift-pay-profile-title').textContent = 'Mzdový profil od ' + shiftDateLabel(quarter);
    payForm.reset();
    if (profile) {
      for (const key of ['profession', 'average_hourly', 'individual_tariff']) payForm.elements[key].value = profile[key] ?? '';
      payForm.elements.uneven.checked = profile.uneven;
    }
    payForm.hidden = false;
  } catch (error) {
    if (request === shiftRequest) panel.append(shiftElement('p', error.message));
  }
}
payMonth.addEventListener('change', () => renderShiftView('moje-mzda'));
payForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!can('shifts.pay')) return;
  const month = payMonth.value;
  const owner = sessionProfile?.id;
  const save = payForm.querySelector('button');
  save.disabled = true;
  try {
    await api('driver-pay?' + new URLSearchParams({month}), {
      method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({
        ...Object.fromEntries(new FormData(payForm)), uneven: payForm.elements.uneven.checked,
      }),
    });
    if (owner === sessionProfile?.id && activeView === 'moje-mzda' && month === payMonth.value) renderShiftView('moje-mzda');
  } catch (error) {
    if (owner === sessionProfile?.id && activeView === 'moje-mzda') byId('shift-status').textContent = error.message;
  } finally {
    save.disabled = false;
  }
});



const planDate = byId('plan-date'), planLine = byId('plan-line'), planStop = byId('plan-stop');
const planRun = byId('plan-run'), planSafetyBefore = byId('plan-safety-before');
const planDeparture = byId('plan-departure'), planAlight = byId('plan-alight'), planStatus = byId('plan-status');
const planKind = byId('plan-kind');
let planRides = [], planDepartures = [], planRequest = 0, planSaving = false;
let planEditing, planReplacing;
let deadheadVia = [], tramStopOptions, tramStopRequest;

function rideStart(ride) { return ride.stops[0]; }
function rideEnd(ride) { return ride.stops.at(-1); }
function rideTitle(ride) {
  const title = ride.kind === 'deadhead' ? 'Manipulační jízda' : 'Linka ' + ride.line;
  return title + (ride.run ? ' · pořadí ' + ride.run : '') + ' · ' + shiftTime(rideStart(ride).time) + ' ' + rideStart(ride).name +
    ' → ' + shiftTime(rideEnd(ride).time) + ' ' + rideEnd(ride).name;
}

function plannedRideList(rides, segments) {
  const panel = document.createElement('details');
  panel.className = 'shift-timetable';
  panel.append(shiftElement('summary', 'Průběh z vybraných odjezdů'));
  for (const [index, ride] of rides.entries()) {
    if (index) {
      const last = rideEnd(rides[index - 1]);
      const next = rideStart(ride);
      const pause = segments.find(part => part.kind === 'safety' && part.start === last.time && part.end === next.time);
      if (pause) {
        panel.append(shiftElement('p', plannedPauseTitle(pause)));
      } else {
        panel.append(shiftElement('p', shiftTime(last.time) + '–' + shiftTime(next.time) + ' · ' +
          (last.name === next.name ? 'Obrat' : 'Mezera mezi jízdami') + ' · ' + shiftDuration(next.time - last.time)));
      }
    }
    const route = document.createElement('details');
    const stops = document.createElement('ol');
    for (const stop of ride.stops) stops.append(shiftElement('li', (stop.time === null ? '' :
      shiftTime(stop.time) + ' · ') + stop.name));
    route.append(shiftElement('summary', rideTitle(ride)), stops);
    panel.append(route);
  }
  return panel;
}

function plannedPauseTitle(pause) {
  return 'BP · ' + shiftTime(pause.start) + ' ' + pause.board + ' → ' + shiftTime(pause.end) + ' ' +
    pause.alight + ' · ' + shiftDuration(pause.end - pause.start);
}

function plannedPause(previous, next) {
  const end = rideEnd(previous), start = rideStart(next);
  return {kind: 'safety', start: end.time, end: start.time, board: end.name, alight: start.name};
}

const planOptionSets = new Map();

function planSearchMatches(options, query) {
  return options.filter(option => normalize(option.textContent).includes(query));
}

function planOptions(select, placeholder, options = []) {
  const search = byId(select.id + '-search');
  planOptionSets.set(select, {placeholder, options});
  select.replaceChildren(new Option(placeholder, ''), ...options);
  select.disabled = !options.length;
  search.disabled = select.disabled;
  search.value = '';
}

for (const select of [planLine, planStop, planDeparture, planAlight]) {
  const search = byId(select.id + '-search');
  search.addEventListener('input', () => {
    const {placeholder, options} = planOptionSets.get(select);
    const value = select.value;
    const matches = planSearchMatches(options, normalize(search.value.trim()));
    const selected = options.find(option => option.value === value);
    const visible = selected && !matches.includes(selected) ? [selected, ...matches] : matches;
    select.replaceChildren(new Option(matches.length ? placeholder : 'Žádná shoda', ''), ...visible);
    select.value = value;
  });
  search.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.repeat) return;
    event.preventDefault();
    const query = normalize(search.value.trim());
    if (!query) return;
    const {options} = planOptionSets.get(select);
    const matches = planSearchMatches(options, query);
    const exact = matches.filter(option => normalize(option.textContent) === query);
    const match = exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : null;
    if (match) {
      select.value = match.value;
      select.dispatchEvent(new Event('change'));
    } else if (matches.length > 1) {
      select.focus({preventScroll: true});
    }
  });
}

function editShiftPlan(row) {
  resetShiftPlanner();
  planEditing = {id: row.service_date, revision: row.revision};
  planDate.value = row.service_date;
  planRides = row.segments.flatMap(part => part.planned_rides || []);
  planRides.sort((a, b) => rideStart(a).time - rideStart(b).time);
  renderPlanRides();
  location.hash = 'nova-smena';
  loadPlanOptions('line');
}

function matchingDeadheadStops(filter) {
  const stops = [...new Set([...(tramStopOptions || []), ...deadheadVia])];
  return stops.filter(stop => normalize(stop).includes(filter));
}

function renderDeadheadStops() {
  const filter = normalize(byId('plan-deadhead-search').value.trim());
  const container = byId('plan-deadhead-stops');
  const shown = matchingDeadheadStops(filter);
  container.replaceChildren(...shown.map(stop => {
    const label = shiftElement('label', stop);
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = deadheadVia.includes(stop);
    input.addEventListener('change', () => {
      if (input.checked && deadheadVia.length >= 118) {
        input.checked = false;
        planStatus.textContent = 'Trasa může obsahovat nejvýše 118 průjezdních zastávek.';
        return;
      }
      if (input.checked) deadheadVia.push(stop);
      else deadheadVia = deadheadVia.filter(name => name !== stop);
      renderDeadheadSelection();
    });
    label.prepend(input);
    return label;
  }));
  container.hidden = !shown.length;
  if (tramStopOptions) byId('plan-deadhead-stops-status').textContent =
    shown.length ? '' : 'Žádná zastávka neodpovídá hledání.';
}

function renderDeadheadSelection() {
  const list = byId('plan-deadhead-selected');
  const chips = byId('plan-deadhead-chips');
  chips.replaceChildren(...deadheadVia.map(name => shiftElement('li', name)));
  chips.hidden = !deadheadVia.length;
  list.replaceChildren(...deadheadVia.map((name, index) => {
    const row = shiftElement('li', name);
    for (const [offset, label] of [[-1, 'Nahoru'], [1, 'Dolů']]) {
      const button = shiftElement('button', label);
      button.type = 'button';
      button.className = 'secondary';
      button.setAttribute('aria-label', name + ' · posunout ' + label.toLowerCase());
      button.disabled = index + offset < 0 || index + offset >= deadheadVia.length;
      button.addEventListener('click', () => {
        const target = index + offset;
        [deadheadVia[index], deadheadVia[target]] = [deadheadVia[target], deadheadVia[index]];
        renderDeadheadSelection();
        list.children[target].querySelectorAll('button')[offset < 0 ? 0 : 1].focus({preventScroll: true});
      });
      row.append(button);
    }
    const remove = shiftElement('button', 'Odebrat');
    remove.type = 'button';
    remove.className = 'secondary';
    remove.setAttribute('aria-label', 'Odebrat ' + name);
    remove.addEventListener('click', () => {
      deadheadVia.splice(index, 1);
      renderDeadheadStops();
      renderDeadheadSelection();
    });
    row.append(remove);
    return row;
  }));
  list.hidden = !deadheadVia.length;
}

async function loadDeadheadStops() {
  if (tramStopOptions || tramStopRequest) return;
  const status = byId('plan-deadhead-stops-status');
  const retry = byId('plan-deadhead-retry');
  retry.hidden = true;
  status.textContent = 'Načítám tramvajové zastávky PID…';
  tramStopRequest = api('shift-tram-stops');
  try {
    const data = await tramStopRequest;
    tramStopOptions = data.stops.sort((a, b) => a.localeCompare(b, 'cs'));
    byId('plan-tram-stops').replaceChildren(...tramStopOptions.map(name => new Option(name, name)));
    renderDeadheadStops();
  } catch (error) {
    status.textContent = error.message;
    retry.hidden = false;
  } finally {
    tramStopRequest = undefined;
  }
}
byId('plan-deadhead-search').addEventListener('input', renderDeadheadStops);
byId('plan-deadhead-search').addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing || event.repeat) return;
  event.preventDefault();
  const search = event.currentTarget;
  const filter = normalize(search.value.trim());
  if (!filter) return;
  const matches = matchingDeadheadStops(filter);
  const exact = matches.filter(name => normalize(name) === filter);
  const stop = exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : undefined;
  const status = byId('plan-deadhead-stops-status');
  if (!stop) {
    status.textContent = matches.length ? 'Upřesni název nebo zaškrtni jednu z nabízených zastávek.'
      : 'Žádná zastávka neodpovídá hledání.';
    return;
  }
  if (deadheadVia.includes(stop)) {
    status.textContent = stop + ' už je v trase.';
    return;
  }
  if (deadheadVia.length >= 118) {
    status.textContent = 'Trasa může obsahovat nejvýše 118 průjezdních zastávek.';
    return;
  }
  deadheadVia.push(stop);
  search.value = '';
  renderDeadheadStops();
  renderDeadheadSelection();
  status.textContent = 'Přidáno · ' + stop;
});
byId('plan-deadhead-retry').addEventListener('click', loadDeadheadStops);

function clearDeadheadFields() {
  deadheadVia = [];
  for (const input of byId('plan-deadhead-fields').querySelectorAll('input')) {
    if (input.type === 'checkbox') input.checked = false;
    else input.value = '';
  }
  renderDeadheadStops();
  renderDeadheadSelection();
}

function updatePlanKind() {
  const manual = planKind.value === 'deadhead';
  byId('plan-pid-fields').hidden = manual;
  byId('plan-deadhead-fields').hidden = !manual;
  if (manual) loadDeadheadStops();
  if (manual && !byId('plan-deadhead-from').value && planRides.length) {
    const previous = rideEnd(planRides.at(-1));
    byId('plan-deadhead-from').value = previous.name;
    byId('plan-deadhead-start').value = shiftClock(previous.time);
    byId('plan-deadhead-start-next').checked = previous.time >= 1440;
  }
  byId('plan-add').disabled = planSaving || (!manual && (!planDeparture.value || !planAlight.value));
}

function readDeadheadRide() {
  const from = byId('plan-deadhead-from').value.trim(), to = byId('plan-deadhead-to').value.trim();
  const start = byId('plan-deadhead-start').value, end = byId('plan-deadhead-end').value;
  if (!from || !to || !start || !end) throw new Error('Zadej začátek a cíl manipulační jízdy a oba časy.');
  return {kind: 'deadhead', line: '', run: planRun.value, stops: [
    {name: from, time: shiftMinute(start) + (byId('plan-deadhead-start-next').checked ? 1440 : 0)},
    ...deadheadVia.map(name => ({name, time: null})),
    {name: to, time: shiftMinute(end) + (byId('plan-deadhead-end-next').checked ? 1440 : 0)},
  ]};
}

function editDeadheadRide(ride) {
  planKind.value = 'deadhead';
  planReplacing = ride;
  planRun.value = ride.run || '';
  byId('plan-deadhead-from').value = rideStart(ride).name;
  byId('plan-deadhead-to').value = rideEnd(ride).name;
  byId('plan-deadhead-start').value = shiftClock(rideStart(ride).time);
  byId('plan-deadhead-end').value = shiftClock(rideEnd(ride).time);
  byId('plan-deadhead-start-next').checked = rideStart(ride).time >= 1440;
  byId('plan-deadhead-end-next').checked = rideEnd(ride).time >= 1440;
  byId('plan-deadhead-search').value = '';
  deadheadVia = ride.stops.slice(1, -1).map(stop => stop.name);
  renderDeadheadStops();
  renderDeadheadSelection();
  byId('plan-add').textContent = 'Uložit změnu jízdy';
  updatePlanKind();
}

function resetShiftPlanner() {
  planRequest++;
  planRides = [];
  planDepartures = [];
  planEditing = planReplacing = undefined;
  planKind.value = 'pid';
  clearDeadheadFields();
  byId('plan-heading').textContent = 'Nová směna';
  byId('plan-cancel-edit').hidden = true;
  byId('plan-add').textContent = 'Přidat jízdu';
  updatePlanKind();
  planDate.value = '';
  planDate.disabled = false;
  planRun.value = '';
  planSafetyBefore.checked = false;
  planSafetyBefore.disabled = true;
  for (const select of [planLine, planStop, planDeparture, planAlight]) {
    planOptions(select, select.options[0]?.textContent || 'Vyber');
  }
  planStatus.textContent = '';
  byId('plan-rides').replaceChildren();
  byId('plan-add').disabled = byId('plan-save').disabled = true;
}

function showShiftPlanner() {
  if (!can('shifts.plan') || !can('shifts.edit')) {
    planStatus.textContent = 'Pro plánování směny je potřeba oprávnění k úpravě služeb.';
    return;
  }
  if (!planDate.value) {
    planDate.value = pragueToday();
    loadPlanOptions('line');
  }
}

async function loadPlanOptions(level, preferredStop = '') {
  const request = ++planRequest;
  const day = planDate.value;
  const line = planLine.value;
  const stop = planStop.value;
  const params = new URLSearchParams({date: day});
  if (level !== 'line') params.set('line', line);
  if (level === 'departure') params.set('stop', stop);
  if (level === 'line') planOptions(planLine, 'Vyber linku');
  if (level !== 'departure') planOptions(planStop, 'Vyber zastávku');
  planOptions(planDeparture, 'Vyber odjezd');
  planOptions(planAlight, 'Vyber odjezd');
  updatePlanKind();
  if (!day || (level !== 'line' && !line) || (level === 'departure' && !stop)) return;

  planStatus.textContent = 'Načítám jízdní řád PID…';
  try {
    const data = await api('shift-departures?' + params);
    if (request !== planRequest || !sessionProfile) return;
    if (level === 'line') {
      planOptions(planLine, 'Vyber linku', data.lines.map(value => new Option(value, value)));
      planStatus.textContent = data.lines.length ? '' : 'Pro zvolené datum nejsou dostupné jízdní řády tramvají.';
    } else if (level === 'stop') {
      planOptions(planStop, 'Vyber zastávku', data.stops.sort((a, b) => a.localeCompare(b, 'cs')).map(value => new Option(value, value)));
      planStatus.textContent = data.stops.length ? '' : 'Linka nemá ve zvoleném období dostupné odjezdy.';
      if (preferredStop && data.stops.includes(preferredStop)) {
        planStop.value = preferredStop;
        await loadPlanOptions('departure');
      }
    } else {
      const earliest = !planEditing && planRides.length ? rideEnd(planRides.at(-1)).time : 0;
      planDepartures = data.departures.filter(ride => rideStart(ride).time >= earliest);
      planOptions(planDeparture, 'Vyber odjezd', planDepartures.map((ride, index) =>
        new Option(shiftTime(rideStart(ride).time) + ' → ' + rideEnd(ride).name + ' · příjezd ' + shiftTime(rideEnd(ride).time), index)));
      planStatus.textContent = planDepartures.length ? '' : 'Z této zastávky nejsou další dostupné odjezdy.';
    }
  } catch (error) {
    if (request === planRequest && sessionProfile) planStatus.textContent = error.message;
  }
}

function renderPlanRides() {
  planDate.disabled = planSaving || Boolean(planEditing) || !!planRides.length;
  byId('plan-heading').textContent = planEditing ? 'Upravit průběh směny' : 'Nová směna';
  byId('plan-cancel-edit').hidden = !planEditing;
  planSafetyBefore.disabled = planSaving || !planRides.length;
  if (!planRides.length) planSafetyBefore.checked = false;
  byId('plan-save').disabled = planSaving || (!planEditing && !planRides.length);
  const panel = byId('plan-rides');
  panel.replaceChildren();
  for (const [index, ride] of planRides.entries()) {
    if (ride.safetyBefore) panel.append(shiftElement('p', plannedPauseTitle(ride.safetyBefore)));
    const row = document.createElement('p');
    row.className = 'shift-actions';
    row.append(shiftElement('span', rideTitle(ride)));
    if (ride.kind === 'deadhead') {
      const edit = shiftElement('button', 'Upravit trasu');
      edit.type = 'button';
      edit.className = 'secondary';
      edit.disabled = planSaving;
      edit.addEventListener('click', () => editDeadheadRide(ride));
      row.append(edit);
    }
    if (planEditing || index === planRides.length - 1) {
      const remove = shiftElement('button', 'Odebrat jízdu');
      remove.className = 'secondary';
      remove.disabled = planSaving;
      remove.addEventListener('click', () => {
        planRides.splice(index, 1);
        if (planRides[index]?.safetyBefore) delete planRides[index].safetyBefore;
        if (planReplacing === ride) {
          planReplacing = undefined;
          byId('plan-add').textContent = 'Přidat jízdu';
          clearDeadheadFields();
        }
        renderPlanRides();
        if (planKind.value === 'pid') loadPlanOptions('departure');
        else updatePlanKind();
      });
      row.append(remove);
    }
    panel.append(row);
  }
}
planDate.addEventListener('change', () => loadPlanOptions('line'));
planLine.addEventListener('change', () => loadPlanOptions('stop', planRides.length ? rideEnd(planRides.at(-1)).name : ''));
planStop.addEventListener('change', () => loadPlanOptions('departure'));
planDeparture.addEventListener('change', () => {
  const ride = planDeparture.value ? planDepartures[Number(planDeparture.value)] : null;
  const options = ride ? ride.stops.slice(1).map((stop, index) =>
    new Option(shiftTime(stop.time) + ' · ' + stop.name, index + 1)) : [];
  planOptions(planAlight, 'Vyber výstupní zastávku', options);
  if (ride) planAlight.value = String(ride.stops.length - 1);
  byId('plan-add').disabled = planSaving || !ride;
});
planAlight.addEventListener('change', () => {
  byId('plan-add').disabled = planSaving || !planAlight.value;
});
planKind.addEventListener('change', () => {
  planReplacing = undefined;
  byId('plan-add').textContent = 'Přidat jízdu';
  updatePlanKind();
});
byId('plan-cancel-edit').addEventListener('click', () => {
  if (planSaving) return;
  resetShiftPlanner();
  location.hash = 'sluzby';
});

byId('plan-add').addEventListener('click', () => {
  if (!can('shifts.edit') || !can('shifts.plan') || planSaving || (!planReplacing && planRides.length >= 24)) return;
  if (!planDate.value || !planRun.reportValidity()) return;
  const manual = planKind.value === 'deadhead';
  let ride;
  try {
    if (manual) {
      ride = readDeadheadRide();
    } else {
      const selected = planDeparture.value && planDepartures[Number(planDeparture.value)];
      if (!selected || !planAlight.value) return;
      ride = {kind: 'pid', line: selected.line, run: planRun.value,
        stops: selected.stops.slice(0, Number(planAlight.value) + 1)};
    }
    if (rideEnd(ride).time <= rideStart(ride).time) {
      throw new Error('Příjezd musí být po odjezdu. U jízdy přes půlnoc označ následující den.');
    }
    const others = planRides.filter(item => item !== planReplacing);
    if (others.some(other => rideStart(ride).time < rideEnd(other).time && rideStart(other).time < rideEnd(ride).time)) {
      throw new Error('Čas této jízdy se překrývá s jinou jízdou.');
    }
    const previous = others.findLast(item => rideEnd(item).time <= rideStart(ride).time);
    if (planSafetyBefore.checked) {
      if (!previous) throw new Error('Pro BP vyber předchozí jízdu.');
      const pause = plannedPause(previous, ride);
      if (pause.end <= pause.start) throw new Error('Pro BP vyber odjezd po skončení předchozí jízdy.');
      ride.safetyBefore = pause;
    } else if (planReplacing?.safetyBefore && previous &&
        planReplacing.safetyBefore.end === rideStart(ride).time &&
        planReplacing.safetyBefore.start === rideEnd(previous).time) {
      ride.safetyBefore = plannedPause(previous, ride);
    }
    planRides = [...others, ride].sort((a, b) => rideStart(a).time - rideStart(b).time);
    planReplacing = undefined;
    planRun.value = '';
    planSafetyBefore.checked = false;
    byId('plan-add').textContent = 'Přidat jízdu';
    planStatus.textContent = '';
    renderPlanRides();
    if (manual) {
      clearDeadheadFields();
      updatePlanKind();
    } else {
      loadPlanOptions('stop', rideEnd(ride).name);
    }
  } catch (error) {
    planStatus.textContent = error.message;
  }
});

byId('plan-save').addEventListener('click', async () => {
  if (planSaving || (!planEditing && !planRides.length) || !can('shifts.edit') || !can('shifts.plan')) return;
  const day = planDate.value;
  const owner = sessionProfile?.id;
  planSaving = true;
  byId('plan-add').disabled = true;
  renderPlanRides();
  try {
    const existing = (await fetchShiftMonth(day.slice(0, 7))).find(row => row.service_date === day);
    if (!sessionProfile || owner !== sessionProfile.id) return;
    const pauses = planRides.map(ride => ride.safetyBefore).filter(Boolean);
    if (planEditing && existing?.revision !== planEditing.revision) {
      throw new Error('Služba se mezitím změnila. Otevři ji znovu z přehledu.');
    }
    const rides = planRides.map(({kind, line, run, stops}) => ({kind, line, run, stops}));
    let payload;
    if (existing) {
      const segments = existing.segments.map(part => ({
        ...part, planned_rides: planEditing ? [] : [...(part.planned_rides || [])],
      }));
      for (const ride of rides) {
        const part = segments.find(part => part.kind === 'work' && part.start <= rideStart(ride).time && part.end >= rideEnd(ride).time);
        if (!part) throw new Error('Vybraná jízda je mimo časy uložené služby. Vyber odjezd a příjezd uvnitř jednoho výkonu.');
        if (segments.some(pause => pause.kind !== 'work' &&
            rideStart(ride).time < pause.end && pause.start < rideEnd(ride).time)) {
          throw new Error('Vybraná jízda zasahuje do přestávky v uloženém rozpisu.');
        }
        part.planned_rides.push(ride);
        part.planned_rides.sort((a, b) => rideStart(a).time - rideStart(b).time);
      }
      for (const pause of pauses) {
        if (!segments.some(part => part.kind === 'work' && part.start <= pause.start && pause.end <= part.end)) {
          throw new Error('BP musí být uvnitř jednoho výkonu. Mezera mezi dělenými výkony zůstává přerušením.');
        }
        const same = segments.find(part => part.kind === 'safety' && part.start === pause.start && part.end === pause.end);
        if (!same) segments.push(pause);
        else {
          same.board ||= pause.board;
          same.alight ||= pause.alight;
        }
      }
      payload = {...existing, segments};
      delete payload.premium_minutes;
    } else {
      payload = {service_date: day, status: 'work', segments: [{
        kind: 'work', line: rides[0].line, run: rides[0].run, start: rideStart(rides[0]).time,
        end: rideEnd(rides.at(-1)).time, board: rideStart(rides[0]).name,
        alight: rideEnd(rides.at(-1)).name, planned_rides: rides,
      }, ...pauses]};
    }
    await api('shifts', {method: existing ? 'PUT' : 'POST',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload)});
    if (!sessionProfile || owner !== sessionProfile.id) return;
    resetShiftPlanner();
    todayRows = [];
    todayDataDay = undefined;
    shiftMonth.value = day.slice(0, 7);
    shiftDay = day;
    location.hash = 'sluzby';
  } catch (error) {
    if (owner === sessionProfile?.id) planStatus.textContent = error.message;
  } finally {
    planSaving = false;
    renderPlanRides();
    updatePlanKind();
  }
});

if (sessionProfile && shiftPanels[activeView]) renderShiftView(activeView);
