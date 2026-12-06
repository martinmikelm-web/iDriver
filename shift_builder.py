import re

DEPOTS = ('Hloubětín', 'Kobylisy', 'Motol', 'Pankrác', 'Strašnice',
          'Střešovice', 'Vokovice', 'Žižkov', 'Ústřední dílny DP')


def validate_plan(data):
    def field(value, pattern):
        if not isinstance(value, str) or not re.fullmatch(pattern, value):
            raise ValueError('Použijte platné údaje směny.')
        return value

    line = field(data.get('line'), r'[0-9A-Za-z-]{1,10}')
    order = field(data.get('order'), r'[0-9]{2}')
    depot = data.get('depot')
    if depot not in DEPOTS:
        raise ValueError('Použijte vozovnu ze seznamu.')
    rides = data.get('rides')
    if not isinstance(rides, list) or not 1 <= len(rides) <= 40:
        raise ValueError('Použijte 1 až 40 jízd.')
    previous_end = -1
    clean = []
    for ride in rides:
        if not isinstance(ride, dict) or ride.get('kind') not in ('pid', 'out', 'in', 'manual', 'import'):
            raise ValueError('Použijte platný druh jízdy.')
        points = ride.get('stops')
        if not isinstance(points, list) or not 2 <= len(points) <= 100:
            raise ValueError('Použijte 2 až 100 bodů trasy.')
        stops = []
        last_time = previous_end
        for index, stop in enumerate(points):
            if not isinstance(stop, list) or len(stop) != 2:
                raise ValueError('Použijte platný bod trasy.')
            name = field(stop[0], r'[^\r\n]{1,120}').strip()
            minute = stop[1]
            if not name or (minute is None and (index in (0, len(points)-1) or ride['kind'] == 'pid')):
                raise ValueError('Použijte název bodu a čas odjezdu a příjezdu.')
            if minute is not None:
                if type(minute) is not int or not last_time <= minute < 2880:
                    raise ValueError('Použijte časy v pořadí bez překryvu jízd.')
                last_time = minute
            stops.append([name, minute])
        if stops[0][1] >= stops[-1][1]:
            raise ValueError('Použijte odjezd před příjezdem.')
        ride_order = field(ride.get('order'), r'[0-9]{2}')
        bp = ride.get('bp')
        if type(bp) is not bool or (bp and (not clean or stops[0][1] <= previous_end)):
            raise ValueError('Použijte BP mezi dvěma jízdami s kladnou délkou přestávky.')
        notes = ride.get('notes', [])
        if not isinstance(notes, list) or len(notes) > 12:
            raise ValueError('Použijte platné poznámky jízdy.')
        notes = [field(note, r'[^\r\n]{1,250}') for note in notes]
        previous_end = last_time
        clean.append({'kind': ride['kind'], 'line': field(ride.get('line'), r'[0-9A-Za-z-]{0,10}'),
                      'stops': stops, 'order': ride_order, 'bp': bp, **({'notes': notes} if notes else {})})
    code = str(DEPOTS.index(depot) + 1) + order if depot != DEPOTS[-1] else None
    return {'details': {'line': line, 'order': order, 'depot': depot, 'code': code, 'rides': clean}}
