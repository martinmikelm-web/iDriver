const rosterTime = /\b([0-4]?\d)\s*[:.]\s*([0-5]\d)\b/g;
const rosterIdentity = /\b([0-9A-Z]{1,5})\s*\/\s*[\[|(]?(\d{1,4})\b/i;
const rosterDate = /\b(\d{1,2})\s*\.\s*(\d{1,2})\s*\.\s*(20\d\d)\b/;
const rosterSafety = /\bb[\s.]*p\b|bezpecnostn/;
const rosterBreak = /prest[a-z]*vk|prest[a-z]*vka/;

function readOcrShifts(text) {
  const drafts = [];
  let day, previousWork, previousPart, pending, durationLabel;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const date = line.match(rosterDate);
    if (date) {
      const serviceDate = date[3] + '-' + date[2].padStart(2, '0') + '-' + date[1].padStart(2, '0');
      if (Number.isNaN(Date.parse(serviceDate)) || new Date(serviceDate + "T12:00:00Z").toISOString().slice(0, 10) !== serviceDate) {
        day = undefined;
        continue;
      }
      day = {service_date: serviceDate, status: 'work', segments: [], metadata: [], note: '', reported: null};
      drafts.push(day);
      if (pending && (rosterSafety.test(normalize(pending)) || rosterBreak.test(normalize(pending)))) {
        drafts.at(-2).incomplete = true;
      }
      previousWork = previousPart = pending = undefined;
      durationLabel = true;
    }
    if (!day || !line) continue;
    const label = normalize(line);
    for (const {key} of builderDepotEvents(line)) {
      if (!day.metadata.includes(key)) day.metadata.push(key);
    }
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

const importField = id => byId('builder-import-' + id);
let imageDrafts = [], imageGeneration = 0, importOwner;
function readPrintedRoster(text, boxes, date) {
  const searchable = normalize(text);
  const radio = searchable.match(/\bkgx\s*(8)(\d{1,3})\s*\/\s*(\d{1,2})\b/);
  const identity = searchable.match(/\blinka\s*:\s*(\d{1,3})\s+poradi\s*:\s*(\d{1,2})\s+provozovna\s*:\s*/);
  const header = searchable.match(/\bporadi\s*:\s*(\d{1,2})\s+provozovna\s*:\s*/);
  const line = identity?.[1] || radio?.[2];
  const number = identity?.[2] || header?.[1];
  if (!line || !number || (!identity && (!header || Number(radio[3]) !== Number(number)))) return null;
  const run = number.padStart(2, '0');
  const depotHeader = identity || header;
  const depot = builderDepots.find(name => searchable.slice(depotHeader.index + depotHeader[0].length).startsWith(normalize(name)));
  const vehicle = text.match(/Typ vozu\s*:\s*([\w.\-]+)\s*(\/G\/)?/i);
  const validFrom = searchable.match(/plati od\s*:\s*(\d{1,2}\.\s*\d{1,2}\.\s*20\d{2})/)?.[1];
  const stopSpellings = new Map([
    ['spojovaci', 'Spojovací'], ['strazni', 'Strážní'],
    ['arena liben jih', 'Aréna Libeň jih'], ['stary hloubetin', 'Starý Hloubětín'],
  ]);
  const cleanStop = name => {
    const key = normalize(name);
    if (/palmovka.*zenk/.test(key)) return 'Palmovka/Zenklova';
    if (/palmovka.*zertv/.test(key)) return 'Palmovka/Na Žertvách';
    return stopSpellings.get(key) || name.replace(/^\(/, '').trim();
  };
  const cellClock = /([012]?\d)[:.]([0-5]\d)\d*\s*([SBPМM]{1,2})?[.\s]*$/i;
  const observations = boxes || [];
  const relief = observations.find(box => /^stridani\s*:/.test(normalize(box.text)));
  const reliefTime = relief?.text.match(cellClock);
  const reliefPlace = relief && cleanStop(relief.text.replace(/^.*?:\s*/, '').split(/\s+sm[eěë]r\s+/i)[0].replace(cellClock, '').trim());
  const pullIn = observations.find(box => /^zatazeni\s*\(m\)/.test(normalize(box.text)));
  const metadata = [
    ...new Set(builderDepotEvents(text).map(event => event.key)),
    vehicle && 'Typ vozu ' + vehicle[1] + (vehicle[2] ? ' · garantovaný nízkopodlažní spoj (G)' : ''),
    radio && `KGX ${radio[1]}${radio[2]}/${radio[3]} · řidič tramvaje ${radio[1]}, linka ${radio[2]}, pořadí ${radio[3].padStart(2, '0')} · dispečink KGX5`,
    validFrom && 'Platí od ' + validFrom,
    reliefTime && `Střídání · ${reliefPlace} · ${reliefTime[1]}:${reliefTime[2]}`,
  ].filter(Boolean);
  if (!pullIn && !relief) return {service_date: date, hasDate: false, printed: true, depot, metadata, segments: []};
  const notesY = observations.find(box => /^poznamky/.test(normalize(box.text)))?.y ?? 0;
  const table = observations.filter(box => box.y < (pullIn?.y ?? relief.y) - .008 && box.y > notesY);
  // Vision uses an origin at the bottom left. Repeated stop labels start a new table block.
  const labels = table.filter(box => box.x < .27 && !/kod hlasice|\d[:.]\d{2}/.test(normalize(box.text)))
    .sort((a, b) => b.y - a.y);
  const blocks = [];
  for (const label of labels) {
    if (!blocks.length || normalize(label.text) === normalize(blocks.at(-1)[0].text)) blocks.push([]);
    blocks.at(-1).push(label);
  }
  const segments = [];
  let previous = -1;
  for (const [index, rows] of blocks.entries()) {
    if (rows.length < 2) continue;
    const top = index ? (blocks[index - 1].at(-1).y + rows[0].y) / 2 : Infinity;
    const bottom = blocks[index + 1] ? (rows.at(-1).y + blocks[index + 1][0].y) / 2 : notesY;
    const cells = table.filter(box => box.x >= .27 && box.y < top && box.y > bottom && cellClock.test(box.text))
      .sort((a, b) => a.x - b.x);
    const columns = [];
    for (const cell of cells) {
      if (!columns.length || cell.x - columns.at(-1)[0].x > .034) columns.push([]);
      columns.at(-1).push(cell);
    }
    for (const column of columns) {
      // The photo can be tilted, so align each column to its own first row.
      const anchor = column.find(cell => Math.abs(cell.y - rows[0].y) < .014 &&
        cell.y >= rows[0].y);
      const offset = anchor ? anchor.y - rows[0].y : 0;
      const entries = column.map(cell => {
        const match = cell.text.match(cellClock);
        const row = rows.map(label => ({label, distance: Math.abs(label.y + offset - cell.y)}))
          .sort((a, b) => a.distance - b.distance).find(candidate => candidate.distance < .009)?.label;
        const flags = (match[3] || '').toUpperCase().replace('М', 'M');
        return {row, minute: Number(match[1]) * 60 + Number(match[2]), flags,
          reference: !row && /^\d{1,2}[:.]\d{2}$/.test(cell.text)};
      });
      const timed = entries.filter(entry => entry.row || entry.flags === 'M')
        .sort((a, b) => (b.row?.y ?? -1) - (a.row?.y ?? -1));
      if (!timed.length) continue;
      const manipulation = timed.some(entry => entry.flags === 'M');
      if (timed.length >= 2 && timed[0].minute > timed.at(-1).minute &&
          timed[0].minute - timed.at(-1).minute < 720) timed.reverse();
      const last = timed.at(-1);
      const reference = entries.find(entry => entry.reference);
      const rideNotes = reference ? ['Odjezd předchozího spoje ' + imageClock(reference.minute)] : [];
      const stops = timed.map(entry => {
        const point = [entry.row ? cleanStop(entry.row.text) : cleanStop(rows.at(-1).text),
          entry.minute < 720 && previous >= 720 ? entry.minute + 1440 : entry.minute];
        if (entry.flags.includes('S')) rideNotes.push('Střídání · ' + point[0] + ' · ' + imageClock(entry.minute));
        if (entry.flags.includes('P')) rideNotes.push('Přiměřená doba na oddech a jídlo (P) · ' + point[0]);
        return point;
      });
      if (manipulation && pullIn) {
        for (const point of pullIn.text.replace(/^.*?:\s*/, '').split(/\s+-\s+/)) {
          const time = point.match(cellClock);
          if (time) stops.push([cleanStop(point.slice(0, time.index).trim()), Number(time[1]) * 60 + Number(time[2]) + (previous >= 720 ? 1440 : 0)]);
        }
      }
      if (stops.length < 2 || stops[0][1] < previous ||
          stops.some((point, i) => i && point[1] <= stops[i - 1][1])) continue;
      const [board, start] = stops[0], [alight, end] = stops.at(-1);
      const prior = segments.at(-1);
      segments.push({kind:'work', line, run, board, start, alight, end, stops, manipulation, rideNotes,
        bp: Boolean(prior?.breakAfter && start > prior.end), breakAfter: last.flags.includes('B')});
      previous = end;
    }
  }
  return {service_date: date, hasDate: false, printed: true, depot, metadata, segments};
}

function readBuilderImageDrafts(text, boxes) {
  const printed = readPrintedRoster(text, boxes, builder('date').value || pragueToday());
  if (printed) return [printed];
  const cleaned = text.replace(/\b(20\d{2})-(\d{2})-(\d{2})\b/g, '$3. $2. $1');
  const hasDate = cleaned.split(/\r?\n/).some(line => rosterDate.test(line));
  const day = builder('date').value || pragueToday();
  return readOcrShifts(hasDate ? cleaned : day.split('-').reverse().join('.') + '\n' + cleaned)
    .map(draft => ({...draft, hasDate}));
}
const imageClock = minute => builderTime(minute).replace(' (+1 den)', '');
function imageMinute(text, originalMinute) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
  if (!match) throw new Error('Zadej čas od 00:00 do 23:59.');
  const dayOffset = originalMinute >= 1440 ? 1440 : 0;
  return Number(match[1]) * 60 + Number(match[2]) + dayOffset;
}
function showImageDraft() {
  const draft = imageDrafts[Number(importField('day').value)];
  const list = importField('rows');
  list.replaceChildren();
  importField('metadata').replaceChildren(...(draft?.metadata || []).map(note => builderNode('p', builderDutyPlace(note))));
  importField('depot').value = draft?.depot || '';
  importField('apply').disabled = !draft?.segments.some(part => part.kind === 'work');
  if (!draft) return;
  for (const [index, part] of draft.segments.entries()) {
    const row = builderNode('fieldset', '');
    row.className = 'builder-fields builder-image-row';
    row.dataset.kind = part.kind;
    row.append(builderNode('legend', part.kind === 'work' ? (part.manipulation ? 'Manipulační zatažení (M)' : 'Jízda ' + (index + 1)) :
      part.kind === 'safety' ? 'Bezpečnostní přestávka' : 'Přestávka'));
    function field(title, key, value, limit) {
      const label = builderNode('label', title);
      const input = document.createElement('input');
      input.dataset.field = key;
      input.value = value || '';
      input.maxLength = limit;
      label.append(input);
      row.append(label);
    }
    if (part.kind === 'work') {
      field('Linka','line',part.line,10);
      field('Pořadí','order',part.run ? part.run.padStart(2,'0').slice(-2) : '',2);
    }
    field(part.start >= 1440 ? 'Od (+1 den)' : 'Od','start',imageClock(part.start),5);
    field(part.end >= 1440 ? 'Do (+1 den)' : 'Do','end',imageClock(part.end),5);
    field('Nástup','board',part.board,120);
    field('Konec','alight',part.alight,120);
    if (part.stops) {
      const details = builderNode('details', '');
      details.className = 'builder-image-stops';
      if (part.bp) row.append(builderNode('p', 'Bezpečnostní přestávka před jízdou'));
      details.append(builderNode('summary', part.manipulation ? 'Manipulační zatažení (M)' : 'Zastávky a poznámky'));
      for (const [name, time] of part.stops) details.append(builderNode('div', builderTime(time) + ' · ' + name));
      for (const note of part.rideNotes) details.append(builderNode('p', builderDutyPlace(note)));
      row.append(details);
    }
    list.append(row);
  }
  importField('status').textContent = draft.printed ? 'Platnost jízdního řádu je uvedena v náhledu. Použije se datum provozu z formuláře.' : draft.hasDate ? 'Zkontroluj rozpoznané údaje.' :
    'Datum se nepodařilo rozpoznat. Použije se datum z formuláře.';
}
importField('day').addEventListener('change', showImageDraft);
const importActions = [...document.querySelectorAll('[data-import-source]')];
const importMenus = [...document.querySelectorAll('.builder-import-menu')];
function setImageImportBusy(busy) {
  for (const action of importActions) action.disabled = busy;
}

async function importShiftImage(event) {
  const input = event.currentTarget;
  const file = input.files[0];
  input.value = '';
  if (!file || importActions[0].disabled || !can('builder.create')) return;
  showBuilderTab(false);
  importField('panel').hidden = false;
  importField('title').textContent = input.dataset.kind === 'timetable' ? 'Import jízdního řádu' : 'Import směny';
  if ((!['image/png','image/jpeg','image/heic','image/heif'].includes(file.type) && !/\.(?:jpe?g|png|hei[cf])$/i.test(file.name)) || file.size > 15 * 1024 * 1024) {
    importField('status').textContent = 'Vyber PNG, JPEG nebo HEIC do 15 MB.';
    return;
  }
  const sequence = ++imageGeneration;
  importOwner = sessionProfile;
  setImageImportBusy(true);
  importField('review').hidden = true;
  importField('status').textContent = 'Rozpoznávám obrázek… Při prvním importu může příprava rozpoznávání chvíli trvat.';
  try {
    const {text, boxes} = await api('shift-builder-image', {method:'POST',headers:{'Content-Type':file.type || 'application/octet-stream'},body:file});
    if (sequence !== imageGeneration) return;
    imageDrafts = readBuilderImageDrafts(text, boxes);
    const namedDepot = builderDepots.find(name => normalize(text).includes('vozovna ' + normalize(name)));
    imageDrafts.forEach(draft => {
      if (draft.printed) return;
      const printedCodes = new Set(draft.segments.map(part => part.run).filter(run => /^[1-8][0-9]{2}$/.test(run)).map(run => Number(run[0])));
      draft.depot = namedDepot || (printedCodes.size === 1 ? builderDepots[printedCodes.values().next().value - 1] : '');
    });
    importField('text').textContent = text;
    importField('review').hidden = false;
    importField('day').replaceChildren(...imageDrafts.map((draft,index) =>
      new Option(draft.hasDate ? draft.service_date : 'Datum z formuláře',index)));
    showImageDraft();
    if (!imageDrafts.some(draft => draft.segments.length)) importField('status').textContent =
      'Z obrázku se nepodařilo sestavit žádnou jízdu. Rozpoznaný text najdeš níže.';
  } catch (error) {
    if (sequence === imageGeneration) importField('status').textContent = error.message;
  } finally {
    if (sequence === imageGeneration) setImageImportBusy(false);
  }
}
importField('apply').addEventListener('click', () => {
  if (!can('builder.create') || importOwner !== sessionProfile || builderSaving) return;
  const draft = imageDrafts[Number(importField('day').value)];
  if (!draft) return;
  try {
    const parts = [...importField('rows').children].map((row, index) => {
      const fields = Object.fromEntries([...row.querySelectorAll('input')].map(input => [input.dataset.field,input.value.trim()]));
      const part = draft.segments[index];
      return {...part, ...fields, kind: row.dataset.kind,
        start: imageMinute(fields.start, part.start), end: imageMinute(fields.end, part.end)};
    });
    const pauses = parts.filter(p => p.kind !== 'work');
    const rides = parts.filter(p => p.kind === 'work').sort((a, b) => a.start - b.start);
    for (const pause of pauses.filter(p => p.kind === 'safety' && p.board && p.alight)) {
      const index = rides.findIndex(ride => ride.start < pause.start && pause.start < pause.end && pause.end < ride.end);
      if (index >= 0) {
        const ride = rides[index];
        rides.splice(index, 1, {...ride, end: pause.start, alight: pause.board},
          {...ride, start: pause.end, board: pause.alight});
      }
    }
    if (!rides.length || rides.some(p => !/^[0-9A-Za-z-]{1,10}$/.test(p.line) || !/^[0-9]{2}$/.test(p.order) ||
        !p.board || !p.alight || !(p.start < p.end))) {
      throw new Error('Doplň u každé jízdy linku, pořadí, správné časy a obě zastávky.');
    }
    const imported = rides.map((p,index)=> {
      const previous = rides[index-1];
      const bp = pauses.some(pause=>pause.kind==='safety' && previous && pause.start===previous.end && pause.end===p.start && p.start>previous.end);
      const stops = [[p.board,p.start], ...(p.stops?.slice(1,-1) || []), [p.alight,p.end]];
      if (stops.some((stop,i) => i && stop[1] < stops[i-1][1])) {
        throw new Error('Zkontroluj návaznost časů včetně mezilehlých zastávek.');
      }
      const notes = [...(index === 0 ? draft.metadata || [] : []), ...(p.rideNotes || [])];
      return {kind:p.manipulation ? 'in' : 'import',line:p.line,order:p.order,bp: bp || Boolean(p.bp),stops,
        ...(notes.length ? {notes} : {})};
    });
    if (builderRides.length && !window.confirm('Nahradit rozepsané jízdy rozpoznaným konceptem?')) return;
    const previous = builderRides;
    builderRides = [];
    try { appendBuilderRides(imported); } catch (error) {builderRides=previous; throw error;}
    builderLoadDutyPlaces();
    renderBuilderDutyPlaces();
    builderConceptLine = imported[0].line;
    builder('order').value = imported[0].order;
    if (importField('depot').value) builder('depot').value = importField('depot').value;
    if (draft.hasDate) builder('date').value = draft.service_date;
    updateBuilderCode();
    loadBuilderLines();
    const unmatched = (!draft.printed && pauses.length !== imported.filter(ride=>ride.bp).length) || draft.incomplete;
    importField('status').textContent = 'Jízdy přidány do rozepsaného konceptu.' +
      (unmatched ? ' Některé přestávky se nepodařilo přiřadit. Zůstávají v náhledu importu.' : '');
  } catch (error) {
    importField('status').textContent = error.message;
  }
});
for (const name of builderDepots) importField('depot').add(new Option(builderDepotLabel(name),name));
importField('status').textContent = '';
for (const action of importActions) {
  action.addEventListener('click', () => {
    if (!can('builder.create')) return;
    const input = importField(action.dataset.importSource);
    input.dataset.kind = action.dataset.importKind;
    action.closest('details').open = false;
    input.click();
  });
}
for (const source of ['image', 'camera']) importField(source).addEventListener('change', importShiftImage);
for (const menu of importMenus) {
  const summary = menu.querySelector('summary');
  summary.addEventListener('click', () => {
    for (const other of importMenus) if (other !== menu) other.open = false;
  });
  menu.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !menu.open) return;
    menu.open = false;
    summary.focus();
  });
}
document.addEventListener('click', event => {
  for (const menu of importMenus) if (!menu.contains(event.target)) menu.open = false;
});
setImageImportBusy(false);
document.addEventListener('idriver:logout', () => {
  imageGeneration++;
  for (const menu of importMenus) menu.open = false;
  importField('panel').hidden = true;
  setImageImportBusy(false);
  imageDrafts = [];
  importOwner = undefined;
  importField('review').hidden = true;
  importField('text').textContent = '';
  importField('rows').replaceChildren();
  importField('status').textContent = '';
});
