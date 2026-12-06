from datetime import datetime, time, timedelta
from functools import lru_cache
from html.parser import HTMLParser
from urllib.parse import urlparse
from urllib.request import urlopen
from xml.etree import ElementTree
from zoneinfo import ZoneInfo
import time as clock

RSS = 'https://pid.cz/feed/rss-vyluky/'


class NoticeText(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag in ('p', 'br', 'li', 'h2', 'h3', 'h4'):
            self.parts.append('\n')

    def handle_data(self, data):
        self.parts.append(data)


@lru_cache(maxsize=2)
def _feed(_bucket):
    with urlopen(RSS, timeout=6) as response:
        root = ElementTree.fromstring(response.read(4_000_000))
    if root.tag != 'rss':
        raise ValueError('Neplatný RSS zdroj')
    return root.findall('./channel/item')


def tram_alerts(day, numbers):
    zone = ZoneInfo('Europe/Prague')
    start = datetime.combine(day, time.min, zone).timestamp()
    end = datetime.combine(day + timedelta(days=1), time.min, zone).timestamp()
    alerts = []
    for item in _feed(int(clock.time()) // 180):
        try:
            from_date = int(item.findtext('dateFrom') or '')
            to_date = int(item.findtext('dateTo') or '0')
        except ValueError:
            continue
        if from_date >= end or (to_date and to_date < start):
            continue
        title = item.findtext('title') or 'Provozní změna'
        affected = {line.text.strip() for line in item.findall('./lines/line') if line.text}
        if not affected.intersection(numbers) and 'tramvaj' not in title.lower():
            continue
        parser = NoticeText()
        parser.feed(item.findtext('{http://purl.org/rss/1.0/modules/content/}encoded') or '')
        text = '\n'.join(' '.join(line.split()) for line in ''.join(parser.parts).splitlines() if line.strip())
        link = item.findtext('link') or RSS
        parsed = urlparse(link)
        if parsed.scheme != 'https' or parsed.netloc != 'pid.cz':
            link = RSS
        alerts.append(dict(title=title, period=item.findtext('date') or '', lines=sorted(affected), text=text[:12000], url=link))
    return alerts
