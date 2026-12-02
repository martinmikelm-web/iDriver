"""Read scheduled service from the official PID GTFS feed."""
import csv
import io
import os
import sqlite3
import tempfile
import re
import unicodedata
from datetime import timedelta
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


def lookup(day, route_id=None):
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


def gtfs_minute(time):
    if not time:
        return None
    hours, minutes, _ = map(int, time.split(':'))
    return hours * 60 + minutes


def stop_words(label):
    label = ''.join(char for char in unicodedata.normalize('NFD', label.lower())
                    if unicodedata.category(char) != 'Mn')
    return ' '.join({'tr': 'trida', 'nam': 'namesti', 'voz': 'vozovna', 'nabr': 'nabrezi'}.get(word, word)
                    for word in re.findall(r'[a-z0-9]+', label))


def boarding_matches(label, name):
    stop = stop_words(name)
    return bool(stop and re.search(r'(?<!\w)' + re.escape(stop) + r'(?!\w)', stop_words(label)))


def roster_direction(label):
    match = re.search(r'\b(DC|ZC)\b', label, re.IGNORECASE)
    return match[1].upper() if match else ''


def lazarska_direction(center_positions, position, direction):
    if direction == 'DC':
        return any(center > position for center in center_positions)
    if direction == 'ZC':
        return any(center <= position for center in center_positions)
    return True


def shift_line_trips(db, day, line, has_blocks, tram_only=False):
    db.execute('DROP TABLE IF EXISTS temp.active')
    active_services(db, day)
    block = 't.block_id' if has_blocks else "''"
    return db.execute(f'''
        SELECT t.trip_id, {block}, s.stop_name, st.arrival_time, st.departure_time
        FROM routes r JOIN trips t USING(route_id) JOIN active a USING(service_id)
        JOIN stop_times st USING(trip_id) JOIN stops s USING(stop_id)
        WHERE r.route_short_name = ? COLLATE NOCASE AND r.route_type IN ('0','1','3','11') AND (? = 0 OR r.route_type = '0')
        ORDER BY t.trip_id, cast(st.stop_sequence AS integer)
    ''', (line, tram_only))


def roster_trip_stops(stops, offset, end):
    return [{'name': name, 'time': at + offset * 1440}
            for position, (name, arrival, departure) in enumerate(stops)
            if (at := (departure if position == 0 or arrival is None else arrival)) is not None
            and at + offset * 1440 <= end]


def terminal_arrival(stops, offset):
    _, arrival, departure = stops[-1]
    arrival = arrival if arrival is not None else departure
    return arrival + offset * 1440 if arrival is not None else None


def roster_journey_continuations(candidates, current, end, pauses):
    """Continue only when PID links the following trip to the same vehicle."""
    block, stops, offset = current
    if not block:
        return
    arrival = terminal_arrival(stops, offset)
    if arrival is None:
        return
    candidates = [(trip[0][2] + offset * 1440, trip)
                  for other_block, trip, other_offset in candidates
                  if other_block == block and other_offset == offset and trip is not stops
                  and trip[0][2] is not None and arrival <= trip[0][2] + offset * 1440 < end]
    for departure, next_stops in sorted(candidates, key=lambda item: item[0]):
        next_arrival = terminal_arrival(next_stops, offset)
        if (departure < arrival or next_arrival is None or next_arrival <= departure
                or stop_words(next_stops[0][0]) != stop_words(stops[-1][0])):
            break
        if any(departure < pause['end'] and pause['start'] < min(next_arrival, end) for pause in pauses):
            break
        pause_minutes = sum(max(0, min(departure, pause['end']) - max(arrival, pause['start']))
                            for pause in pauses)
        yield {
            'stops': roster_trip_stops(next_stops, offset, end),
            'connection': 'block',
            'turnaround': {'start': arrival, 'end': departure, 'minutes': departure - arrival,
                           'stop': stops[-1][0], 'pause_minutes': pause_minutes},
        }
        stops, arrival = next_stops, next_arrival


def shift_transit(day, segments):
    """Public trips overlapping a performance, all times relative to the roster date."""
    with closing(sqlite3.connect(DATABASE.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        first, last = feed_limits(db)
        cache = {}
        has_blocks = any(column[1] == 'block_id' for column in db.execute('PRAGMA table_info(trips)'))

        def covers(feed_day):
            key = feed_day.strftime('%Y%m%d')
            return (not first or key >= first) and (not last or key <= last)

        def trips(feed_day, line):
            key = feed_day, line
            if key not in cache:
                grouped = {}
                for trip_id, block, name, arrival, departure in shift_line_trips(db, feed_day, line, has_blocks):
                    grouped.setdefault(trip_id, (block, []))[1].append((name, gtfs_minute(arrival), gtfs_minute(departure)))
                cache[key] = grouped.values()
            return cache[key]

        result = []
        for index, segment in enumerate(segments):
            if segment['kind'] != 'work':
                continue
            line = segment['line'].strip()
            if not line:
                continue
            if segment.get('planned_rides'):
                continue
            start, end = segment['start'], segment['end']
            direction = roster_direction(segment['board'])
            available = {}
            exact = {}
            candidates = []
            covered = covers(day)
            for offset in range(-1, (end - 1) // 1440 + 1):
                feed_day = day + timedelta(days=offset)
                if not covers(feed_day):
                    continue
                for block, stops in trips(feed_day, line):
                    candidates.append((block, stops, offset))
                    matching = []
                    for pos, (name, arrival, departure) in enumerate(stops):
                        at = departure if departure is not None else arrival
                        if at is not None:
                            minute = at + offset * 1440
                            if start <= minute < end:
                                matching.append((pos, minute, name))
                    if not matching or matching[0][0] == len(stops) - 1:
                        continue
                    terminal, arrival, departure = stops[-1]
                    matches = [item for item in matching if item[0] < len(stops) - 1 and
                               boarding_matches(segment['board'], item[2])]
                    center_positions = [pos for pos, (name, _, _) in enumerate(stops)
                                        if stop_words(name) == 'lazarska'] if direction and matches else []
                    directional = [entry for entry in matches
                                   if lazarska_direction(center_positions, entry[0], direction)]
                    for position, minute, name in matches:
                        departure = stops[position][2]
                        if departure is None or departure + offset * 1440 != start:
                            continue
                        # Some lines never pass Lazarská. An exact place and departure can
                        # still identify the trip if its direction cannot be checked this way.
                        if direction and center_positions and not lazarska_direction(center_positions, position, direction):
                            continue
                        schedule = roster_trip_stops(stops[position:], offset, end)
                        key = tuple((item['name'], item['time']) for item in schedule)
                        prior = exact.get(key)
                        if prior is None:
                            exact[key] = (block, stops, offset, schedule)
                        elif prior[0:3:2] != (block, offset):
                            exact[key] = ('', stops, offset, schedule)
                    pos, minute, name = (directional or matches or matching)[0]
                    target_time = arrival if arrival is not None else departure
                    item = {
                        'start': minute, 'from_stop': name, 'to_stop': terminal,
                        'end': target_time + offset * 1440 if target_time is not None else None,
                        'boarding_match': bool(matches),
                        'direction_match': bool(directional),
                    }
                    available[(minute, name, terminal, item['end'])] = item
            chronological = sorted(available.values(), key=lambda item: (item['start'], item['from_stop']))
            boarding = [item for item in chronological if item['boarding_match'] and item['direction_match']]
            journey = []
            pauses = [pause for pause in segments if pause['kind'] != 'work'
                      and start <= pause['start'] < pause['end'] <= end]
            if len(exact) == 1:
                block, stops, offset, schedule = next(iter(exact.values()))
                journey.append({'stops': schedule, 'connection': 'start'})
                journey.extend(roster_journey_continuations(candidates, (block, stops, offset), end, pauses))
            result.append({
                'index': index, 'line': line, 'direction': direction,
                'journey': journey, 'pauses': pauses, 'ambiguous_departure': len(exact) > 1,
                'covered': covered, 'count': len(chronological),
                'trips': chronological[:40], 'boarding': boarding[:3],
                'partial_coverage': end > 1440 and not covers(day + timedelta(days=1)),
            })
        return result


def roster_departures(day, line, stop=None):
    """Tram departures at every boarding stop, with the remaining trip for selection."""
    with closing(sqlite3.connect(DATABASE.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        first, last = feed_limits(db)
        grouped = {}
        for offset in (-1, 0, 1):
            feed_day = day + timedelta(days=offset)
            key = feed_day.strftime('%Y%m%d')
            if (first and key < first) or (last and key > last):
                continue
            for trip_id, _, name, arrival, departure in shift_line_trips(db, feed_day, line, False, tram_only=True):
                grouped.setdefault((offset, trip_id), []).append((name, gtfs_minute(arrival), gtfs_minute(departure)))
        if stop is None:
            return sorted({name for (offset, _), stops in grouped.items()
                           for name, _, departure in stops[:-1]
                           if departure is not None and 0 <= departure + offset * 1440 < 2880})
        departures = {}
        for (offset, _), stops in grouped.items():
            for position, (name, _, departure) in enumerate(stops[:-1]):
                if name != stop or departure is None or not 0 <= departure + offset * 1440 < 2880:
                    continue
                arrival = terminal_arrival(stops, offset)
                if arrival is None or arrival >= 2880:
                    continue
                schedule = roster_trip_stops(stops[position:], offset, 2879)
                if len(schedule) < 2 or schedule[-1]['time'] <= schedule[0]['time']:
                    continue
                key = tuple((stop['name'], stop['time']) for stop in schedule)
                departures[key] = {'line': line, 'stops': schedule}
        return sorted(departures.values(), key=lambda item: (item['stops'][0]['time'], item['stops'][0]['name']))


def roster_tram_stops():
    with closing(sqlite3.connect(DATABASE.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        return [row[0] for row in db.execute("""
            SELECT DISTINCT s.stop_name
            FROM (
                SELECT DISTINCT st.stop_id
                FROM routes r JOIN trips t USING(route_id) JOIN stop_times st USING(trip_id)
                WHERE r.route_type = '0'
            ) AS tram_stops JOIN stops s USING(stop_id)
            WHERE trim(s.stop_name) <> ''
        """)]


def map_geo_trip_rows(db, feed_day, line):
    db.execute('DROP TABLE IF EXISTS temp.active')
    active_services(db, feed_day)
    return db.execute("""
        SELECT t.trip_id, t.shape_id, s.stop_name, s.stop_lat, s.stop_lon, st.arrival_time, st.departure_time
        FROM routes r JOIN trips t USING(route_id) JOIN active a USING(service_id)
        JOIN stop_times st USING(trip_id) JOIN stops s USING(stop_id)
        WHERE r.route_short_name = ? COLLATE NOCASE AND r.route_type IN ('0','1','3','11')
        ORDER BY t.trip_id, cast(st.stop_sequence AS integer)
    """, (line,))


def stop_coordinate(lat, lon):
    try:
        lat, lon = float(lat), float(lon)
    except (ValueError, TypeError):
        return None
    return [lat, lon] if -90 <= lat <= 90 and -180 <= lon <= 180 else None


def shape_between_stops(shape, anchors):
    """Align the stops to the ordered shape, including trips cropped mid-route."""
    start = previous = 0
    for index, (lat, lon) in enumerate(anchors):
        nearest = min(range(previous, len(shape)),
                      key=lambda point: (shape[point][0] - lat) ** 2 + ((shape[point][1] - lon) * .64) ** 2)
        distance = (shape[nearest][0] - lat) ** 2 + ((shape[nearest][1] - lon) * .64) ** 2
        if distance > .000002:
            return []
        if index == 0:
            start = nearest
        previous = nearest
    return shape[start:previous + 1] if previous > start else []


def shift_map(day, segments, include_public):
    performances = shift_transit(day, segments) if include_public else []
    public = {item['index']: item['journey'] for item in performances}
    with closing(sqlite3.connect(DATABASE.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        names = {}
        for name, lat, lon in db.execute("""
            SELECT stop_name, avg(cast(stop_lat as real)), avg(cast(stop_lon as real)) FROM stops
            WHERE stop_lat <> '' AND stop_lon <> '' GROUP BY stop_name
        """):
            point = stop_coordinate(lat, lon)
            if point:
                names.setdefault(stop_words(name), point)
        first, last = feed_limits(db)
        trips_by_day = {}
        shapes = {}

        def coordinate(label):
            key = stop_words(re.sub(r'\b(?:dc|zc|nastup|odstup)\b', '', stop_words(label), flags=re.IGNORECASE))
            return names.get(key)

        def scheduled_geometry(ride):
            line = ride['line']
            requested = ride['stops']
            # The selected time is relative to the shift date. PID also publishes times over 24:00.
            first_time = requested[0]['time']
            matched = {}
            for offset in range(-1, first_time // 1440 + 1):
                feed_day = day + timedelta(days=offset)
                key = feed_day.strftime('%Y%m%d')
                if (first and key < first) or (last and key > last):
                    continue
                cache_key = feed_day, line
                if cache_key not in trips_by_day:
                    trips = {}
                    for trip, shape, name, lat, lon, arrival, departure in map_geo_trip_rows(db, feed_day, line):
                        trips.setdefault(trip, (shape, []))[1].append(
                            (name, stop_coordinate(lat, lon), gtfs_minute(arrival), gtfs_minute(departure)))
                    trips_by_day[cache_key] = trips.values()
                for shape, stops in trips_by_day[cache_key]:
                    if not shape:
                        continue
                    size = len(requested)
                    for index, (name, _, _, departure) in enumerate(stops):
                        if (name != requested[0]['name'] or departure is None
                                or departure + offset * 1440 != first_time or index + size > len(stops)):
                            continue
                        chunk = stops[index:index + size]
                        if any(name != saved['name'] or point is None or
                               (position > 0 and ((arrival if arrival is not None else leave) is None or
                                (arrival if arrival is not None else leave) + offset * 1440 != saved['time']))
                               for position, ((name, point, arrival, leave), saved) in enumerate(zip(chunk, requested))):
                            continue
                        coords = [item[1] for item in chunk]
                        matched[(shape, tuple(map(tuple, coords)))] = coords
            if len(matched) != 1:
                return None, []
            (shape, _), anchors = next(iter(matched.items()))
            if shape not in shapes:
                shapes[shape] = [point for lat, lon in db.execute("""
                    SELECT shape_pt_lat, shape_pt_lon FROM shapes WHERE shape_id = ?
                    ORDER BY cast(shape_pt_sequence AS integer)
                """, (shape,)) if (point := stop_coordinate(lat, lon))]
            path = shape_between_stops(shapes[shape], anchors) if shapes[shape] else []
            return anchors, path

        rides, pauses = [], []
        for index, part in enumerate(segments):
            if part['kind'] != 'work':
                pauses.append({**part, 'from_point': coordinate(part['board']), 'to_point': coordinate(part['alight'])})
                continue
            planned = part.get('planned_rides')
            entries = planned or [dict(line=part['line'], run=part['run'], stops=ride['stops'],
                                       connection=ride['connection'])
                                  for ride in public.get(index, []) if len(ride['stops']) > 1]
            for ride in entries:
                manual = ride.get('kind') == 'deadhead'
                anchors, path = scheduled_geometry(ride) if not manual else (None, [])
                stops = [{**stop, 'point': point} for stop, point in zip(
                    ride['stops'], anchors or [coordinate(stop['name']) for stop in ride['stops']])]
                rides.append({**ride, 'stops': stops, 'path': path, 'minutes':
                              stops[-1]['time'] - stops[0]['time'], 'selected': bool(planned)})
        return {'rides': rides, 'pauses': pauses}
