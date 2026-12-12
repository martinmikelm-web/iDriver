import re
from datetime import date, datetime, timedelta
from urllib.parse import urlencode
from functools import lru_cache
from html.parser import HTMLParser
from urllib.request import Request, urlopen

FIELDS = ('Výrobce', 'Rok výroby', 'Výrobní číslo', 'Původní evidenční číslo',
          'Nízkopodlažní', 'Dodání', 'V provozu od', 'Vyřazení', 'Profil kol',
          'Dveře', 'Sedadla', 'Centrální počítač OIS', 'Klimatizace kabiny',
          'Klimatizace salonu', 'Sběrač proudu')


class TramFacts(HTMLParser):
    def __init__(self):
        super().__init__()
        self.in_section = False
        self.field = None
        self.label = ''
        self.chunks = []
        self.facts = {}

    def handle_starttag(self, tag, attrs):
        if tag == 'section' and dict(attrs).get('id') == 'zakladni-informace':
            self.in_section = True
        if self.in_section and tag in ('dt', 'dd'):
            self.field = tag
            self.chunks.clear()

    def handle_data(self, text):
        if self.field:
            self.chunks.append(text)

    def handle_endtag(self, tag):
        if tag == 'section':
            self.in_section = False
            self.field = None
        if tag != self.field:
            return
        text = ' '.join(''.join(self.chunks).split())
        if tag == 'dt':
            self.label = text
        elif self.label in FIELDS and text:
            self.facts[self.label] = text[:280]
        self.field = None


@lru_cache(maxsize=256)
def tram_details(number, cache_day):
    request = Request(f'https://tram.mobilnitabla.cz/vuz/{number}',
                      headers={'User-Agent': 'iDriver/1.0 (vehicle information)'})
    with urlopen(request, timeout=5) as response:
        source = response.read(1_000_000).decode('utf-8', errors='replace')
    parser = TramFacts()
    parser.feed(source)
    return [[label, parser.facts[label]] for label in FIELDS if label in parser.facts]


class TramDepots(HTMLParser):
    def __init__(self):
        super().__init__()
        self.heading = None
        self.depot = None
        self.vehicles = {}

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'h2' and attrs.get('class') == 'nadpis_voz':
            self.heading = []
        if tag == 'a' and self.depot:
            match = re.fullmatch(r'vuz/(\d{1,5})', attrs.get('href', ''))
            if match:
                self.vehicles[match[1]] = self.depot

    def handle_data(self, text):
        if self.heading is not None:
            self.heading.append(text)

    def handle_endtag(self, tag):
        if tag == 'h2' and self.heading is not None:
            text = ''.join(self.heading).strip()
            self.depot = text.removeprefix('Vozovna ') if text.startswith('Vozovna ') else None
            self.heading = None


@lru_cache(maxsize=2)
def dispatch_depots(day):
    request = Request('https://tram.mobilnitabla.cz/seznam_vozu',
                      data=urlencode({'date': day.strftime('%Y%m%d')}).encode(),
                      headers={'User-Agent': 'iDriver/1.0 (vehicle information)'})
    with urlopen(request, timeout=5) as response:
        source = response.read(2_000_000).decode('utf-8', errors='replace')
    if 'Seřazeno podle rozmístění k datu' not in source:
        raise OSError('Dispatch depot data unavailable')
    parser = TramDepots()
    parser.feed(source)
    if not parser.vehicles:
        raise OSError('Dispatch depot data unavailable')
    return parser.vehicles


class DispatchTable(HTMLParser):
    def __init__(self, table_class):
        super().__init__()
        self.table_class = table_class
        self.in_note = False
        self.in_table = False
        self.found = False
        self.row = None
        self.cell = None
        self.rows = []

    def handle_starttag(self, tag, attrs):
        if tag == 'table' and self.table_class in dict(attrs).get('class', '').split():
            self.in_table = self.found = True
        if not self.in_table:
            return
        if tag == 'tr':
            self.row = []
        if tag == 'sup':
            self.in_note = True
        if tag in ('td', 'th') and self.row is not None:
            self.cell = []

    def handle_data(self, text):
        if self.cell is not None and not self.in_note:
            self.cell.append(text)

    def handle_endtag(self, tag):
        if tag == 'sup':
            self.in_note = False
        if tag in ('td', 'th') and self.cell is not None:
            self.row.append(' '.join(''.join(self.cell).split()))
            self.cell = None
        if tag == 'tr' and self.row is not None:
            self.rows.append(self.row)
            self.row = None
        if tag == 'table':
            self.in_table = False


DISPATCH_LINE = r'[0-9A-Z-]{1,10}(?:\+[0-9A-Z-]{1,10})*'


def dispatch_line_matches(line, query):
    return line == query or query in line.split('+')


def dispatch_order_matches(order, query):
    return int(order) == int(query) or (len(query) < 3 and int(order) % 100 == int(query))


def parse_tram_dispatch_monitor(source):
    parser = DispatchTable('top-table')
    parser.feed(source)
    if not parser.found or not any(row[:3] == ['Ev. č.', 'Naposledy zaznamenán', 'Pořadí'] for row in parser.rows):
        raise OSError('Dispatch table unavailable')
    records = []
    for row in parser.rows:
        if len(row) < 6 or not re.fullmatch(r'[1-9][0-9]{0,4}', row[0]):
            continue
        identity = re.fullmatch(rf'({DISPATCH_LINE})\s*/\s*([0-9]{{1,3}})', row[2].upper().replace(' + ', '+'))
        if not identity:
            continue
        try:
            seen = datetime.strptime(row[1], '%d.%m.%Y %H:%M:%S')
        except ValueError:
            continue
        record = {'date': seen.date().isoformat(), 'time': seen.strftime('%H:%M:%S'),
                  'number': row[0], 'line': identity[1].upper(), 'order': identity[2],
                  'delay': row[3], 'last_stop': row[4], 'next_stop': row[5]}
        if len(row) > 6 and (coords := re.fullmatch(r'(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)', row[6])):
            lat, lon = map(float, coords.groups())
            if -90 <= lat <= 90 and -180 <= lon <= 180:
                record.update(lat=lat, lon=lon)
        records.append(record)
    return records


@lru_cache(maxsize=2)
def tram_dispatch_monitor(cache_minute):
    url = 'https://pid.8b.cz/mvc.php?type=trams&limit=10000'
    request = Request(url, headers={'User-Agent': 'iDriver/1.0 (vehicle dispatch lookup)'})
    with urlopen(request, timeout=8) as response:
        source = response.read(2_000_000).decode('utf-8', errors='replace')
    return parse_tram_dispatch_monitor(source)


def parse_tram_consists(source, today):
    table = DispatchTable('dispatch-table')
    table.feed(source)
    cutoff = today
    explicit_year = False
    records = []
    for row in table.rows:
        if len(row) == 1 and (year := re.fullmatch(r'Rok (20\d{2})', row[0])):
            cutoff = date(int(year[1]), 12, 31)
            explicit_year = True
        if len(row) != 5:
            continue
        line, order, start, end, consist = row
        if not re.fullmatch(r'[0-9]{1,3}', order):
            continue
        start_clock = re.search(r'(\d{1,2}:\d{2})$', start)
        end_clock = re.search(r'(\d{1,2}:\d{2})$', end)
        if not start_clock or not end_clock:
            continue
        try:
            if start.startswith('dnes '):
                day = today
            elif start.startswith('včera '):
                day = today - timedelta(days=1)
            elif match := re.search(r'\b(\d{1,2})\.(\d{1,2})\.', start):
                day_number, month = map(int, match.groups())
                year = cutoff.year - int(not explicit_year and (month, day_number) > (cutoff.month, cutoff.day))
                day = date(year, month, day_number)
            else:
                continue
            cutoff = day
            first = datetime.strptime(day.isoformat() + ' ' + start_clock[1], '%Y-%m-%d %H:%M')
            last = datetime.strptime(day.isoformat() + ' ' + end_clock[1], '%Y-%m-%d %H:%M')
            if match := re.search(r'\b(\d{1,2})\.(\d{1,2})\.', end):
                if (int(match[2]), int(match[1])) == ((day + timedelta(days=1)).month, (day + timedelta(days=1)).day):
                    last += timedelta(days=1)
                elif (int(match[2]), int(match[1])) != (day.month, day.day):
                    continue
            elif last < first:
                last += timedelta(days=1)
        except ValueError:
            continue
        if last < first or not re.fullmatch(r'[1-9]\d{0,4}(?:\s*\+\s*[1-9]\d{0,4})*', consist):
            continue
        numbers = tuple(number.strip() for number in consist.split('+'))
        records.append((line.upper().replace(' + ', '+'), order, first, last + timedelta(seconds=59), numbers))
    return records


@lru_cache(maxsize=256)
def tram_consists(number, today, cache_hour):
    request = Request(f'https://tram.mobilnitabla.cz/vuz/{number}',
                      headers={'User-Agent': 'iDriver/1.0 (vehicle dispatch lookup)'})
    with urlopen(request, timeout=4) as response:
        source = response.read(2_000_000).decode('utf-8', errors='replace')
    return parse_tram_consists(source, today)


def matching_tram_dispatches(row, records):
    seen = datetime.fromisoformat(row['date'] + 'T' + row['time'])
    return [(line, order, numbers, first, last) for line, order, first, last, numbers in records
            if (dispatch_line_matches(line, row['line']) or dispatch_line_matches(row['line'], line))
            and dispatch_order_matches(order, row['order']) and first <= seen <= last
            and row['number'] in numbers]


def matched_tram_consist(row, records):
    matches = {numbers for _, _, numbers, _, _ in matching_tram_dispatches(row, records)}
    return next(iter(matches)) if len(matches) == 1 else ()
