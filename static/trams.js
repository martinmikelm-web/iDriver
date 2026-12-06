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

function renderTramList() {
  if (!tramCatalog) return;
  const query = tramSearch.value.trim().toLocaleLowerCase('cs');
  const vehicles = tramCatalog.vehicles.filter(vehicle => (!tramType.value || vehicle.type === tramType.value) &&
    [vehicle.number, vehicle.type, vehicle.depot, vehicle.variant].some(value =>
      value?.toLocaleLowerCase('cs').includes(query)));
  const list = document.createDocumentFragment();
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
    for (const vehicle of members) {
      const button = tramButton(vehicle.number);
      button.append(tramElement('small', vehicle.depot));
      button.dataset.number = vehicle.number;
      button.setAttribute('aria-pressed', String(selectedTram?.number === vehicle.number));
      button.addEventListener('click', () => showTram(vehicle));
      cars.append(button);
    }
    group.append(summary, cars);
    list.append(group);
  }
  byId('tram-count').textContent = vehicles.length + ' vozů';
  if (!groups.size) list.append(tramElement('p', 'Zadanému hledání neodpovídá žádný vůz.'));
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
