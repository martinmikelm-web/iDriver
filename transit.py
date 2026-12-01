"""Read scheduled service from the official PID GTFS feed."""
import csv
import io
import os
import sqlite3
import tempfile
from contextlib import closing
import zipfile
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import urlopen

FEED_URL = 'https://data.pid.cz/PID_GTFS.zip'
DATABASE = Path(os.getenv('GTFS_DB', 'data/pid.sqlite3'))
MODES = {'0': 'tram', '1': 'metro', '3': 'bus', '11': 'bus'}
RAIL_URL = 'https://gs-pub.praha.eu/arcgis/rest/services/dop/mestska_kolejova_doprava/MapServer'
SCHEMA = {
    'agency': 'agency_id agency_name',
    'routes': 'route_id agency_id route_short_name route_long_name route_type',
    'trips': 'trip_id route_id service_id trip_headsign shape_id sub_agency_id',
    'route_sub_agencies': 'route_id sub_agency_id sub_agency_name',
    'feed_info': 'feed_start_date feed_end_date',
    'stops': 'stop_id stop_name stop_lat stop_lon',
    'stop_times': 'trip_id stop_id stop_sequence arrival_time departure_time',
    'calendar': 'service_id monday tuesday wednesday thursday friday saturday sunday start_date end_date',
    'calendar_dates': 'service_id date exception_type',
    'shapes': 'shape_id shape_pt_lat shape_pt_lon shape_pt_sequence',
}


def import_feed(source):
    DATABASE.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(dir=DATABASE.parent)
    os.close(handle)
    try:
        with zipfile.ZipFile(source) as archive, closing(sqlite3.connect(temporary)) as db, db:
            for table, fields in SCHEMA.items():
                columns = fields.split()
                db.execute(f'CREATE TABLE {table} ({", ".join(column + " TEXT" for column in columns)})')
                if f'{table}.txt' not in archive.namelist() and table in ('calendar', 'calendar_dates', 'shapes', 'agency',
                                                              'route_sub_agencies', 'feed_info'):
                    continue
                with archive.open(f'{table}.txt') as raw:
                    rows = csv.DictReader(io.TextIOWrapper(raw, encoding='utf-8-sig', newline=''))
                    placeholders = ','.join('?' for _ in columns)
                    db.executemany(f'INSERT INTO {table} VALUES ({placeholders})',
                                   ([row.get(column, '') for column in columns] for row in rows))
            if not db.execute('SELECT 1 FROM trips LIMIT 1').fetchone():
                raise ValueError('Zdroj neobsahuje žádné spoje.')
            for table, columns in [('trips', 'route_id, service_id'), ('trips', 'service_id'),
                                   ('stop_times', 'trip_id'), ('stops', 'stop_id'), ('shapes', 'shape_id'),
                                   ('calendar_dates', 'date, exception_type'),
                                   ('route_sub_agencies', 'route_id, sub_agency_id')]:
                index = f'idx_{table}_{columns.split(",")[0]}'
                db.execute(f'CREATE INDEX {index} ON {table} ({columns})')
        os.replace(temporary, DATABASE)
    finally:
        Path(temporary).unlink(missing_ok=True)


def refresh():
    with tempfile.TemporaryFile() as file, urlopen(FEED_URL, timeout=45) as response:
        while True:
            chunk = response.read(1024 * 1024)
            if not chunk:
                break
            file.write(chunk)
        import_feed(file)


def active_services(db, day):
    key = day.strftime('%Y%m%d')
    weekday = SCHEMA['calendar'].split()[day.weekday() + 1]
    db.execute(f'''
        CREATE TEMP TABLE active AS
        SELECT service_id FROM calendar WHERE start_date <= ? AND end_date >= ? AND {weekday} = '1'
        UNION SELECT service_id FROM calendar_dates WHERE date = ? AND exception_type = '1'
        EXCEPT SELECT service_id FROM calendar_dates WHERE date = ? AND exception_type = '2'
    ''', (key, key, key, key))
    db.execute('CREATE INDEX active_id ON active(service_id)')


def lookup(day, route_id=None):
    with closing(sqlite3.connect(DATABASE.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        db.row_factory = sqlite3.Row
        limits = db.execute('''
            SELECT min(first_day), max(last_day) FROM (
                SELECT min(start_date) first_day, max(end_date) last_day FROM calendar
                UNION ALL SELECT min(date), max(date) FROM calendar_dates WHERE exception_type = '1'
            )
        ''').fetchone()
        published = db.execute('SELECT feed_start_date, feed_end_date FROM feed_info LIMIT 1').fetchone()
        if published and all(published):
            limits = published
        key = day.strftime('%Y%m%d')
        first, last = limits
        if (first and key < first) or (last and key > last):
            if route_id is None:
                return {'routes': [], 'coverage': list(limits), 'outside_coverage': True}
            return {'patterns': []}
        active_services(db, day)
        if route_id is None:
            rows = db.execute('''
                SELECT DISTINCT r.route_id id, r.route_short_name number, r.route_long_name name,
                    r.route_type type,
                    coalesce(group_concat(DISTINCT sa.sub_agency_name), a.agency_name, '') agency
                FROM active s JOIN trips t USING(service_id) JOIN routes r USING(route_id)
                LEFT JOIN agency a ON a.agency_id = r.agency_id
                LEFT JOIN route_sub_agencies sa ON sa.route_id = t.route_id AND sa.sub_agency_id = t.sub_agency_id
                WHERE r.route_type IN ('0', '1', '3', '11')
                GROUP BY r.route_id
                ORDER BY cast(r.route_short_name AS integer), r.route_short_name, r.route_id
            ''')
            return {'routes': [dict(row, mode=MODES[row['type']]) for row in rows], 'coverage': list(limits)}
        rows = db.execute('''
            SELECT t.trip_id, t.trip_headsign, t.shape_id FROM trips t
            JOIN active USING(service_id) JOIN routes USING(route_id)
            WHERE route_id = ? AND route_type IN ('0', '1', '3', '11')
        ''', (route_id,)).fetchall()
        groups = {}
        for trip in rows:
            stops = db.execute('''
                SELECT stop_id, stop_name, stop_lat, stop_lon, arrival_time, departure_time
                FROM stop_times JOIN stops USING(stop_id)
                WHERE trip_id = ? ORDER BY cast(stop_sequence AS integer)
            ''', (trip['trip_id'],)).fetchall()
            if not stops:
                continue
            key = (trip['trip_headsign'], trip['shape_id'], tuple(stop['stop_id'] for stop in stops))
            if key not in groups:
                shape = db.execute('''
                    SELECT shape_pt_lon, shape_pt_lat FROM shapes WHERE shape_id = ?
                    ORDER BY cast(shape_pt_sequence AS integer)
                ''', (trip['shape_id'],))
                groups[key] = {
                    'headsign': trip['trip_headsign'] or stops[-1]['stop_name'],
                    'stops': [dict(name=s['stop_name'], lat=float(s['stop_lat']), lon=float(s['stop_lon']))
                              for s in stops],
                    'shape': [[float(x), float(y)] for x, y in shape],
                    'departures': [],
                }
            groups[key]['departures'].append(stops[0]['departure_time'] or stops[0]['arrival_time'])
        for group in groups.values():
            group['departures'].sort(key=lambda time: tuple(int(part) for part in time.split(':')) if time else ())
        return {'patterns': sorted(groups.values(), key=lambda g: (g['headsign'], g['departures']))}


def railway():
    params = {
        'bbox': '1580736.769,6443444.052,1630830.540,6476839.900',
        'bboxSR': 3857, 'imageSR': 3857, 'size': '1140,760',
        'format': 'png32', 'transparent': 'true', 'layers': 'show:6,7', 'f': 'image',
    }
    with urlopen(f'{RAIL_URL}/export?{urlencode(params)}', timeout=20) as response:
        image = response.read(2 * 1024 * 1024 + 1)
    if len(image) > 2 * 1024 * 1024 or not image.startswith(b'\x89PNG\r\n\x1a\n'):
        raise RuntimeError('Mapová služba nevrátila platný obrázek.')
    return image
