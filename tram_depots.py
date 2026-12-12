"""Determine tram depot passages from verified gate data."""
from datetime import datetime, timedelta
from math import cos, hypot, isfinite, radians

# Use verified directional stop IDs or mapped GPS zones on the depot access track.
# Each gate has a depot name, optional departure_stop_id / arrival_stop_id,
# and optional inside / outside GPS centers (latitude, longitude).
DEPOT_GATES = (
    {
        'depot': 'Pankrác',
        # Approximate sensor at 50.0564656, 14.4373011 from the supplied map.
        # Centers follow the access tracks on opposite sides of the indicated point.
        'inside': (50.05645, 14.43793),
        'outside': (50.05658, 14.43694),
    },
)


def _distance(point, center):
    latitude, longitude = center
    return 111_200 * hypot(point['latitude'] - latitude,
                           (point['longitude'] - longitude) * cos(radians(latitude)))


def observed_stop_time(stop, direction, observed):
    delay = stop.get(direction + '_delay_seconds')
    scheduled = stop.get(direction + '_time')
    if type(delay) not in (int, float) or not isfinite(delay) or abs(delay) > 86400 or not scheduled:
        return None
    try:
        actual = datetime.fromisoformat(scheduled) + timedelta(seconds=delay)
        return actual if actual.tzinfo and actual <= observed else None
    except (ValueError, OverflowError, TypeError):
        return None


def depot_passages(points, gates=DEPOT_GATES):
    result = {}
    exact = {'departure': set(), 'arrival': set()}
    intervals = {'departure': set(), 'arrival': set()}
    for gate in gates:
        depot = gate['depot']
        inside, outside = gate.get('inside'), gate.get('outside')
        previous_time = previous_side = None
        for point in points:
            observed = datetime.fromisoformat(point['observed_at'])
            stop = point.get('last_stop') or {}
            for direction in exact:
                stop_id = gate.get(direction + '_stop_id')
                if not stop_id or stop.get('id') != stop_id:
                    continue
                actual = observed_stop_time(stop, direction, observed)
                if actual is not None:
                    exact[direction].add((depot, actual))

            if not inside or not outside:
                continue
            inside_dist, outside_dist = _distance(point, inside), _distance(point, outside)
            side = None
            if inside_dist <= 15 and outside_dist >= 30:
                side = 'inside'
            elif outside_dist <= 15 and inside_dist >= 30:
                side = 'outside'
            if side is None:
                continue
            if previous_side and previous_side != side and 0 < (observed - previous_time).total_seconds() <= 90:
                direction = 'departure' if side == 'outside' else 'arrival'
                intervals[direction].add((depot, previous_time, observed))
            previous_side, previous_time = side, observed

    for direction, events in exact.items():
        if len(events) == 1:
            depot, at = next(iter(events))
            result[direction] = {'depot': depot, 'at': at.isoformat()}
        elif not events and len(intervals[direction]) == 1:
            depot, start, end = next(iter(intervals[direction]))
            result[direction] = {'depot': depot, 'between': [start.isoformat(), end.isoformat()]}
    return result
