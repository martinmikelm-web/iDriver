"""Build and query a snapshot of the public Mobilní tabla vehicle histories."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from functools import lru_cache
import fcntl
import json
import time
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

from tram_details import TramFacts, dispatch_line_matches, dispatch_order_matches, parse_tram_consists

ARCHIVE = Path(__file__).with_name('tram-archive.json')
BASE = 'https://tram.mobilnitabla.cz'


def public_page(path):
    request = Request(BASE + path, headers={'User-Agent': 'iDriver archive (public vehicle histories)'})
    with urlopen(request, timeout=12) as response:
        return response.read(4_000_000).decode('utf-8')


def write_snapshot(snapshot):
    with NamedTemporaryFile(mode='w', encoding='utf-8', dir=ARCHIVE.parent, delete=False) as output:
        json.dump(snapshot, output, ensure_ascii=False, separators=(',', ':'))
    Path(output.name).replace(ARCHIVE)


def import_archive():
    lock = ARCHIVE.with_suffix('.lock')
    with lock.open('a') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        return _import_archive()


def _import_archive():
    today = datetime.now(ZoneInfo('Europe/Prague')).date()
    index = public_page('/seznam_vozu')
    vehicles = sorted(set(re.findall(r"""href=["']/?vuz/(\d{1,5})["']""", index)))
    if not vehicles:
        raise RuntimeError('Veřejný seznam vozů je prázdný.')

    def history(number):
        for attempt in range(2):
            try:
                source = public_page('/vuz/' + number)
                facts = TramFacts()
                facts.feed(source)
                return number, (parse_tram_consists(source, today), facts.facts)
            except (OSError, UnicodeError):
                if attempt:
                    return number, None

    records = set()
    failed = []
    vehicle_facts = {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        for number, rows in pool.map(history, vehicles):
            if rows is None:
                failed.append(number)
                continue
            rows, facts = rows
            vehicle_facts[number] = facts
            for line, order, start, end, consist in rows:
                records.add((start.isoformat(), end.isoformat(), line, order, consist))
    if not records:
        raise RuntimeError('Mobilní tabla nevrátila žádné záznamy.')
    if failed:
        print(f'Nedostupné karty ({len(failed)} z {len(vehicles)}): {", ".join(failed)}')
    merged = {}
    if ARCHIVE.is_file():
        previous = _load(ARCHIVE.stat().st_mtime_ns)
        vehicle_facts = {**previous.get('vehicle_facts', {}), **vehicle_facts}
        for start, end, line, order, consist in previous['records']:
            merged[start, line, order, tuple(consist)] = end
    for start, end, line, order, consist in records:
        key = (start, line, order, consist)
        merged[key] = max(end, merged.get(key, end))
    records = sorted((start, end, line, order, consist)
                     for (start, line, order, consist), end in merged.items())
    snapshot = {'date': today.isoformat(), 'updated_at': datetime.now(ZoneInfo('Europe/Prague')).isoformat(),
                'vehicles': len(vehicles), 'records': records, 'unavailable_vehicles': failed,
                'vehicle_facts': vehicle_facts}
    write_snapshot(snapshot)
    print(f'{len(vehicles)} karet, {len(records)} jedinečných záznamů')
    return snapshot


@lru_cache(maxsize=1)
def _load(version):
    return json.loads(ARCHIVE.read_text(encoding='utf-8'))


def archive_status():
    snapshot = _load(ARCHIVE.stat().st_mtime_ns)
    return snapshot['date'], len(snapshot.get('unavailable_vehicles', [])), snapshot.get('updated_at')


def archive_search(day, line, order, types, vehicle=""):
    snapshot = _load(ARCHIVE.stat().st_mtime_ns)
    rows = []
    for start, end, source_line, source_order, consist in reversed(snapshot['records']):
        if start[:10] != day or (line and not dispatch_line_matches(source_line, line)):
            continue
        if vehicle and vehicle not in consist:
            continue
        if order and not dispatch_order_matches(source_order, order):
            continue
        rows.append(dict(number=consist[0], type=types.get(consist[0]), history=True,
                         started_at=start, ended_at=end, line=source_line, order=source_order,
                         consist=[dict(number=n, type=types.get(n)) for n in consist]))
    return rows


def archive_vehicle_facts(number):
    if not ARCHIVE.is_file():
        return None
    return _load(ARCHIVE.stat().st_mtime_ns).get('vehicle_facts', {}).get(number)


def refresh_loop(supabase_json, base_url, secret):
    url = base_url + '/rest/v1/idriver_mobilni_snapshot'
    headers = {'apikey': secret, 'Content-Type': 'application/json',
               'Prefer': 'return=minimal'}
    remote_enabled = bool(base_url and secret.startswith('sb_secret_'))
    restore_pending = remote_enabled
    while True:
        if restore_pending:
            try:
                rows = supabase_json(url + '?id=eq.1&select=snapshot', headers)
                if rows:
                    remote = rows[0]['snapshot']
                    with ARCHIVE.with_suffix('.lock').open('a') as handle:
                        fcntl.flock(handle, fcntl.LOCK_EX)
                        local = archive_status()[2] if ARCHIVE.is_file() else None
                        if not local or datetime.fromisoformat(remote['updated_at']) > datetime.fromisoformat(local):
                            write_snapshot(remote)
                restore_pending = False
            except (OSError, ValueError, KeyError) as error:
                print(f'Obnovení archivu Mobilních tabel ze Supabase selhalo: {type(error).__name__}', flush=True)
        try:
            updated = archive_status()[2] if ARCHIVE.is_file() else None
            if (updated and not restore_pending and
                    (datetime.now(ZoneInfo('Europe/Prague')) - datetime.fromisoformat(updated)).total_seconds() < 1800):
                # Publish a recent local copy too, including a manual VS Code import.
                snapshot = _load(ARCHIVE.stat().st_mtime_ns)
            else:
                snapshot = import_archive()
            if remote_enabled and not restore_pending:
                supabase_json(base_url + '/rest/v1/rpc/idriver_save_mobilni_snapshot',
                              headers, {'new_snapshot': snapshot}, 'POST')
            time.sleep(1800)
        except (OSError, ValueError, RuntimeError) as error:
            print(f'Aktualizace Mobilních tabel selhala: {type(error).__name__}', flush=True)
            time.sleep(300)


if __name__ == '__main__':
    import_archive()
