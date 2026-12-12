"""Read scheduled service from the official PID GTFS feed."""
import csv
from collections import defaultdict
from heapq import heappop, heappush
from math import ceil, hypot
import json
from functools import lru_cache
import io
import os
import sqlite3
import tempfile
from contextlib import closing
import zipfile
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import urlopen

LOOP_SUFFIX = '/smyč.'
RAIL_EXTRACT = Path(__file__).with_name('rail-data') / 'prague-osm.json'


@lru_cache(maxsize=1)
def _loop_edges():
    data = json.loads(RAIL_EXTRACT.read_text(encoding='utf-8'))
    marked = set(data.get('tram_loops', []))
    all_edges = [(a, b, index in marked) for index, track in enumerate(data['tracks']['tram'])
                 for a, b in zip(track, track[1:]) if a != b]
    loops = [edge for edge in all_edges if edge[2]]
    return loops, all_edges


@lru_cache(maxsize=2048)
def is_loop_platform(lat, lon):
    if not lat or not lon:
        return False
    latitude, longitude = float(lat), float(lon)
    loops, all_edges = _loop_edges()

    def distance_squared(edge):
        a, b, _ = edge
        dy, dx = b[0] - a[0], (b[1] - a[1]) * .643
        y, x = latitude - a[0], (longitude - a[1]) * .643
        ratio = max(0, min(1, (x * dx + y * dy) / (dx * dx + dy * dy)))
        return (y - ratio * dy) ** 2 + (x - ratio * dx) ** 2

    limit = min((distance_squared(edge) for edge in loops), default=1)
    if limit > .00018 ** 2:
        return False
    # Leave ambiguous platforms unmarked rather than guessing from the stop name.
    return not any(not edge[2] and distance_squared(edge) <= limit + .000018 ** 2 for edge in all_edges)


# Labels are based on the PID stop register (tram platforms at shared stop names).
PLATFORM_LABELS = json.loads(RAIL_EXTRACT.with_name('pid-tram-platforms.json').read_text(encoding='utf-8'))


def platform_name(stop_id, name, lat, lon):
    suffix = PLATFORM_LABELS.get(stop_id.removesuffix('P'))
    if stop_id.removesuffix('P') in {f'U144Z{i}' for i in range(1, 7)} and suffix:
        return name + '/' + suffix
    if is_loop_platform(lat, lon):
        return name + LOOP_SUFFIX
    return name + '/' + suffix if suffix else name


FEED_URL = 'https://data.pid.cz/PID_GTFS.zip'
DATABASE = Path(os.getenv('GTFS_DB', 'data/pid.sqlite3'))
MODES = {'0': 'tram', '1': 'metro', '3': 'bus', '11': 'bus'}
RAIL_URL = 'https://gs-pub.praha.eu/arcgis/rest/services/dop/mestska_kolejova_doprava/MapServer'
SCHEMA = {
    'agency': 'agency_id agency_name',
    'routes': 'route_id agency_id route_short_name route_long_name route_type',
    'trips': 'trip_id route_id service_id trip_headsign shape_id sub_agency_id block_id',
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


def feed_limits(db):
    limits = db.execute('''
        SELECT min(first_day), max(last_day) FROM (
            SELECT min(start_date) first_day, max(end_date) last_day FROM calendar
            UNION ALL SELECT min(date), max(date) FROM calendar_dates WHERE exception_type = '1'
        )
    ''').fetchone()
    published = db.execute('SELECT feed_start_date, feed_end_date FROM feed_info LIMIT 1').fetchone()
    if published and all(published):
        limits = published
    return limits


def lookup(day, route_id=None, *, tram_endpoints=False):
    with closing(sqlite3.connect(DATABASE.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        db.row_factory = sqlite3.Row
        limits = feed_limits(db)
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
            routes = [dict(row, mode=MODES[row['type']]) for row in rows]
            if tram_endpoints:
                variants = {}
                for row in db.execute("""
                    WITH edges AS (
                        SELECT t.route_id, t.trip_id, s.stop_name,
                               row_number() OVER (PARTITION BY t.trip_id ORDER BY cast(st.stop_sequence AS integer)) first_stop,
                               row_number() OVER (PARTITION BY t.trip_id ORDER BY cast(st.stop_sequence AS integer) DESC) last_stop
                        FROM routes r JOIN trips t USING(route_id) JOIN active USING(service_id)
                        JOIN stop_times st USING(trip_id) JOIN stops s USING(stop_id)
                        WHERE r.route_type = '0'
                    ), endpoints AS (
                        SELECT route_id, trip_id,
                               max(CASE WHEN first_stop = 1 THEN stop_name END) origin,
                               max(CASE WHEN last_stop = 1 THEN stop_name END) destination
                        FROM edges WHERE first_stop = 1 OR last_stop = 1
                        GROUP BY route_id, trip_id
                    )
                    SELECT route_id, origin, destination, count(*) trips FROM endpoints
                    GROUP BY route_id, origin, destination ORDER BY route_id, trips DESC, origin, destination
                """):
                    variants.setdefault(row['route_id'], []).append([row['origin'], row['destination']])
                for route in routes:
                    route['variants'] = variants.get(route['id'], [])
            return {'routes': routes, 'coverage': list(limits)}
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


def _track_distance(a, b):
    return hypot((a[0] - b[0]) * 111200, (a[1] - b[1]) * 71500)


def _track_cell(point):
    return int(point[0] * 2000), int(point[1] * 2000)


@lru_cache(maxsize=1)
def _tram_track_graph():
    graph = defaultdict(dict)
    for start, end, _ in _loop_edges()[1]:
        count = ceil(_track_distance(start, end) / 12)
        previous = tuple(start)
        for step in range(1, count + 1):
            node = tuple(end) if step == count else tuple(
                a + (b - a) * step / count for a, b in zip(start, end))
            graph[previous][node] = graph[node][previous] = _track_distance(previous, node)
            previous = node
    cells = defaultdict(list)
    for node in graph:
        cells[_track_cell(node)].append(node)
    return graph, cells


@lru_cache(maxsize=8192)
def _closest_tram_node(point):
    _, cells = _tram_track_graph()
    y, x = _track_cell(point)
    nearby = (node for dy in range(-2, 3) for dx in range(-2, 3)
              for node in cells.get((y + dy, x + dx), ()))
    node = min(nearby, key=lambda n: _track_distance(n, point), default=None)
    return node if node and _track_distance(node, point) <= 35 else None


@lru_cache(maxsize=8192)
def _tram_track_path(start, end):
    graph, _ = _tram_track_graph()
    limit = min(6500, max(180, 2.8 * _track_distance(start, end)))
    queue = [(_track_distance(start, end), 0, start)]
    distance = {start: 0}
    previous = {}
    while queue:
        _, length, node = heappop(queue)
        if node == end:
            path = [end]
            while path[-1] != start:
                path.append(previous[path[-1]])
            return path[::-1]
        if length != distance[node]:
            continue
        for neighbor, weight in graph[node].items():
            candidate = length + weight
            priority = candidate + _track_distance(neighbor, end)
            if priority <= limit and candidate < distance.get(neighbor, float('inf')):
                distance[neighbor] = candidate
                previous[neighbor] = node
                heappush(queue, (priority, candidate, neighbor))
    return []


def tram_observed_track(points):
    segments = []
    missing = 0
    if len(points) < 2:
        return segments, missing
    try:
        nodes = [_closest_tram_node((p['latitude'], p['longitude'])) for p in points]
    except (OSError, ValueError, KeyError):
        return segments, len(points) - 1
    for start, end in zip(nodes, nodes[1:]):
        if start is None or end is None:
            missing += 1
        elif start != end:
            path = _tram_track_path(start, end)
            if path:
                segments.append(path)
            else:
                missing += 1
    return segments, missing


def tram_trip_stops(trip_id):
    if not DATABASE.is_file():
        return []
    with closing(sqlite3.connect(DATABASE.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        return [
            dict(id=stop_id, sequence=sequence, name=name, latitude=float(lat),
                 longitude=float(lon), planned_arrival=arrival, planned_departure=departure)
            for stop_id, sequence, name, lat, lon, arrival, departure in db.execute("""
                SELECT stop_id, CAST(stop_sequence AS INTEGER), stop_name,
                       stop_lat, stop_lon, arrival_time, departure_time
                FROM stop_times JOIN stops USING(stop_id)
                WHERE trip_id = ? ORDER BY CAST(stop_sequence AS INTEGER)
            """, (trip_id,))
        ]


def stop_location_by_id(stop_id):
    if not DATABASE.is_file():
        return {}
    with closing(sqlite3.connect(DATABASE.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        row = db.execute('SELECT stop_lat, stop_lon FROM stops WHERE stop_id = ? LIMIT 1', (stop_id,)).fetchone()
        return dict(latitude=float(row[0]), longitude=float(row[1])) if row else {}


def tram_trip_shape(trip_id):
    if not DATABASE.is_file():
        return []
    with closing(sqlite3.connect(DATABASE.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        return [[float(lat), float(lon)] for lat, lon in db.execute("""
            SELECT shape_pt_lat, shape_pt_lon
            FROM trips JOIN routes USING(route_id) JOIN shapes USING(shape_id)
            WHERE trip_id = ? AND route_type = '0'
            ORDER BY CAST(shape_pt_sequence AS INTEGER)
        """, (trip_id,))]


def stop_name_by_id(stop_id):
    if not isinstance(stop_id, str) or not stop_id or not DATABASE.is_file():
        return None
    with closing(sqlite3.connect(DATABASE.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        row = db.execute(
            'SELECT stop_name, stop_lat, stop_lon FROM stops WHERE stop_id = ? LIMIT 1', (stop_id,)
        ).fetchone()
    return platform_name(stop_id, *row) if row else None
