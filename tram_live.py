from datetime import datetime, timezone
from functools import lru_cache
import json
import os
import time
from urllib.request import Request, urlopen

import transit


@lru_cache(maxsize=2)
def _vehicles(bucket):
    request = Request('https://api.golemio.cz/v2/vehiclepositions?limit=10000',
                      headers={'X-Access-Token': os.environ['GOLEMIO_API_KEY']})
    with urlopen(request, timeout=8) as response:
        return json.load(response)['features']


def live_vehicle(number=None, *, origin_line=None, order=None):
    if not os.getenv('GOLEMIO_API_KEY'):
        return {'configured': False, 'position': None}
    matches = []
    for feature in _vehicles(int(time.time()) // 20):
        properties = feature.get('properties') or {}
        trip = properties.get('trip') or {}
        gtfs = trip.get('gtfs') or {}
        registration = str(trip.get('vehicle_registration_number') or '')
        if not registration.isascii() or not registration.isdecimal() or str(gtfs.get('route_type')) != '0':
            continue
        if number is not None and registration != number:
            continue
        if origin_line is not None:
            sequence = str(trip.get('sequence_id'))
            if str(trip.get('origin_route_name')) != origin_line or not sequence.isdecimal() or int(sequence) != int(order):
                continue
        position = properties.get('last_position') or {}
        geometry = feature.get('geometry') or {}
        coordinates = geometry.get('coordinates') or []
        if geometry.get('type') != 'Point' or len(coordinates) < 2:
            continue
        lon, lat = coordinates[:2]
        if not (type(lat) in (float, int) and type(lon) in (float, int) and -90 <= lat <= 90 and -180 <= lon <= 180):
            continue
        try:
            stamp = datetime.fromisoformat(position.get('origin_timestamp', '').replace('Z', '+00:00'))
            age = (datetime.now(timezone.utc) - stamp).total_seconds()
        except (ValueError, AttributeError, TypeError):
            continue
        if not -30 <= age <= 180 or position.get('is_canceled'):
            continue
        delay = (position.get('delay') or {}).get('actual')
        matches.append((age, {'lat': lat, 'lon': lon, 'timestamp': stamp.isoformat(),
                              'line': gtfs.get('route_short_name') or '—',
                              'number': registration,
                              'headsign': gtfs.get('trip_headsign'),
                              'origin_line': trip.get('origin_route_name'),
                              'sequence': trip.get('sequence_id'),
                              'agency': (trip.get('agency_name') or {}).get('real'),
                              'delay': delay if type(delay) in (int, float) else None,
                              'last_stop_id': (position.get('last_stop') or {}).get('id'),
                              'next_stop_id': (position.get('next_stop') or {}).get('id')}))
    if origin_line is not None and len({item['number'] for _, item in matches}) > 1:
        return {'configured': True, 'position': None}
    result = min(matches, key=lambda match: match[0])[1] if matches else None
    if result:
        result['last_stop'] = transit.stop_name_by_id(result.pop('last_stop_id'))
        result['next_stop'] = transit.stop_name_by_id(result.pop('next_stop_id'))
    return {'configured': True, 'position': result}
