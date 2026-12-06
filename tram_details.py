import re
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
