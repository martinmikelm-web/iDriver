"""Validation and time accounting for a driver's private roster."""
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo
import re

PRAGUE = ZoneInfo('Europe/Prague')
KINDS = ('work', 'safety', 'break')
STATUSES = ('work', 'off', 'leave', 'reserve')
CONFIRMED_PREMIUMS = ('overtime', 'holiday', 'historic', 'trolley')


def month_limits(value):
    first = date.fromisoformat(value + '-01')
    return first, (first.replace(day=28) + timedelta(days=4)).replace(day=1)


def shift_date(value):
    if not isinstance(value, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', value):
        raise ValueError('Použijte datum služby.')
    return date.fromisoformat(value)


def text_field(data, key, limit=120):
    value = data.get(key, '')
    if not isinstance(value, str) or len(value) > limit:
        raise ValueError('Použijte kratší text v údajích o službě.')
    return value.strip()


def instant(day, minute):
    local = datetime.combine(day, datetime.min.time()) + timedelta(minutes=minute)
    zoned = local.replace(tzinfo=PRAGUE)
    utc = zoned.astimezone(timezone.utc)
    if utc.astimezone(PRAGUE).replace(tzinfo=None) != local:
        raise ValueError('Použijte platný čas v Praze. Zadaný čas při změně času neexistuje.')
    return utc


def planned_rides(items, start, end):
    if not isinstance(items, list) or len(items) > 24:
        raise ValueError('Použijte nejvýše 24 jízd v jednom výkonu.')
    result = []
    previous_end = start
    for ride in items:
        if not isinstance(ride, dict):
            raise ValueError('Použijte platnou jízdu.')
        kind = ride.get('kind', 'pid')
        line = text_field(ride, 'line', 3)
        if kind not in ('pid', 'deadhead') or (kind == 'pid' and not line) or (
                line and not re.fullmatch(r'[0-9]{1,3}', line)):
            raise ValueError('Použijte platný typ jízdy a číslo tramvajové linky.')
        stops = ride.get('stops')
        if not isinstance(stops, list) or not 2 <= len(stops) <= 120:
            raise ValueError('Použijte platný seznam zastávek.')
        clean = []
        previous_time = previous_end
        for index, stop in enumerate(stops):
            if not isinstance(stop, dict):
                raise ValueError('Použijte platnou zastávku.')
            name, minute = text_field(stop, 'name'), stop.get('time')
            if name and minute is None and kind == 'deadhead' and 0 < index < len(stops) - 1:
                clean.append({'name': name, 'time': None})
                continue
            if not name or type(minute) is not int or not previous_time <= minute <= end:
                raise ValueError('Použijte navazující časy zastávek v rámci výkonu.')
            clean.append({'name': name, 'time': minute})
            previous_time = minute
        if clean[0]['time'] >= clean[-1]['time']:
            raise ValueError('Použijte jízdu s odjezdem před příjezdem.')
        order = text_field(ride, 'run', 4)
        if order and not re.fullmatch(r'[0-9]{1,4}', order):
            raise ValueError('Použijte pořadí o jedné až čtyřech číslicích.')
        result.append({'kind': kind, 'line': line, 'stops': clean, **({'run': order} if order else {})})
        previous_end = clean[-1]['time']
    return result


def segments_for(day, items):
    if not isinstance(items, list) or len(items) > 60:
        raise ValueError('Použijte nejvýše 60 časových úseků za den.')
    for item in items:
        if not isinstance(item, dict):
            raise ValueError('Použijte platný časový úsek.')
        kind = item.get('kind')
        start, end = item.get('start'), item.get('end')
        if (kind not in KINDS or type(start) is not int or type(end) is not int
                or not 0 <= start < end < 2880):
            raise ValueError('Použijte správný začátek a konec a označte čas po půlnoci.')
        begin, finish = instant(day, start), instant(day, end)
        rides = planned_rides(item.get('planned_rides', []), start, end)
        if rides and kind != 'work':
            raise ValueError('Použijte vybrané jízdy pouze v pracovním výkonu.')
        yield {
            **({'planned_rides': rides} if rides else {}),
            'kind': kind, 'start': start, 'end': end,
            **{key: text_field(item, key) for key in ('line', 'run', 'vehicle', 'board', 'alight')},
            'starts_at': begin.isoformat(), 'ends_at': finish.isoformat(),
            'minutes': int((finish - begin).total_seconds() // 60),
        }


def shift_payload(data):
    day = shift_date(data.get('service_date'))
    status = data.get('status')
    if status not in STATUSES:
        raise ValueError('Použijte platný druh služby.')
    segments = sorted(segments_for(day, data.get('segments')), key=lambda item: item['start'])
    work = [item for item in segments if item['kind'] == 'work']
    pauses = [item for item in segments if item['kind'] != 'work']
    if (status in ('off', 'leave') and segments) or (status == 'work' and not work):
        raise ValueError('Použijte alespoň jeden výkon pro službu a žádné časy pro volno či dovolenou.')
    if work and work[0]['start'] >= 1440:
        raise ValueError('Použijte datum, ve kterém první výkon skutečně začíná.')
    for group in (work, pauses):
        if any(a['end'] > b['start'] for a, b in zip(group, group[1:])):
            raise ValueError('Použijte časové úseky, které se nepřekrývají.')
    if any(not any(w['start'] <= p['start'] and p['end'] <= w['end'] for w in work) for p in pauses):
        raise ValueError('Použijte přestávku uvnitř jednoho výkonu.')
    if any(ride['stops'][0]['time'] < pause['end'] and pause['start'] < ride['stops'][-1]['time']
           for part in work for ride in part.get('planned_rides', []) for pause in pauses):
        raise ValueError('Použijte odjezdy a příjezdy mimo evidované přestávky.')
    split = data.get('split_shift', False)
    if type(split) is not bool or (split and not any(a['end'] < b['start'] for a, b in zip(work, work[1:]))):
        raise ValueError('Použijte označení dělené směny jen při přerušení mezi výkony.')
    premiums = data.get('premium_minutes', {})
    minutes = sum(w['minutes'] for w in work) - sum(p['minutes'] for p in pauses if p['kind'] == 'break')
    if not isinstance(premiums, dict) or any(
        key not in CONFIRMED_PREMIUMS or type(value) is not int or not 0 <= value <= minutes
        for key, value in premiums.items()
    ):
        raise ValueError('Použijte potvrzené minuty příplatku v rozsahu odpracované doby.')
    return {'premium_minutes': premiums, 'split_shift': split, 'service_date': day.isoformat(), 'status': status, 'segments': segments,
            'note': text_field(data, 'note', 600)}


def shift_summary(row):
    # Recalculate from stored inputs instead of trusting derived fields from the Data API.
    row = {**row, **shift_payload(row)}
    segments = row['segments']
    work = [item for item in segments if item['kind'] == 'work']
    span = 0
    if work:
        start = datetime.fromisoformat(work[0]['starts_at'])
        end = datetime.fromisoformat(work[-1]['ends_at'])
        span = int((end - start).total_seconds() // 60)
    scheduled = sum(item['minutes'] for item in work)
    return dict(row, work_minutes=scheduled - sum(i['minutes'] for i in segments if i['kind'] == 'break'),
                gap_minutes=span - scheduled, span_minutes=span, performance_count=len(work))


def quarter_for(day):
    return day.replace(month=((day.month - 1) // 3) * 3 + 1, day=1)


PAY_LABELS = {
    'base': 'Základní tarif', 'night': 'Noční práce', 'weekend': 'Sobota a neděle',
    'afternoon': 'Odpolední práce', 'split': 'Dělená směna', 'uneven': 'Nerovnoměrná pracovní doba',
    'overtime': 'Přesčas s příplatkem', 'holiday': 'Práce ve svátek s příplatkem',
    'historic': 'Řízení historického vozu', 'trolley': 'Řízení trolejbusu',
}
PROFESSIONS = ('tram', 'tram_instructor', 'bus', 'bus_instructor', 'metro', 'metro_instructor')


def pay_profile(data, quarter):
    from decimal import Decimal, InvalidOperation

    def money(value, optional=False):
        if optional and value in ('', None):
            return None
        try:
            amount = Decimal(str(value))
            if not amount.is_finite() or not 0 < amount <= 999999 or amount != amount.quantize(Decimal('.01')):
                raise InvalidOperation
        except InvalidOperation as error:
            raise ValueError('Použijte kladnou hodinovou sazbu v Kč na nejvýše dvě desetinná místa.') from error
        return str(amount)

    if data.get('profession') not in PROFESSIONS or type(data.get('uneven')) is not bool:
        raise ValueError('Použijte platnou profesi a režim pracovní doby.')
    return {'quarter': quarter.isoformat(), 'profession': data['profession'], 'uneven': data['uneven'],
            'average_hourly': money(data.get('average_hourly')),
            'individual_tariff': money(data.get('individual_tariff'), optional=True)}


def estimate_pay(shifts, profile, schedules):
    from decimal import Decimal, ROUND_HALF_UP

    totals = dict.fromkeys(PAY_LABELS, Decimal(0))
    missing = []
    for row in shifts:
        day = shift_date(row['service_date'])
        segments = shift_summary(row)
        if not segments['performance_count']:
            continue
        rates = {rate['code']: Decimal(str(rate['amount'])) for rate in schedules
                 if rate['valid_from'] <= day.isoformat() <= rate['valid_to']}
        if profile['profession'] not in rates or not set(PAY_LABELS).difference({'base'}).issubset(rates):
            missing.append(day.isoformat())
            continue
        base = Decimal(str(profile['individual_tariff'] or rates[profile['profession']]))
        average = Decimal(str(profile['average_hourly']))
        work = segments['work_minutes']
        buckets = dict.fromkeys(('night', 'weekend', 'afternoon'), 0)
        for part in segments['segments']:
            if part['kind'] == 'safety':
                continue
            multiplier = 1 if part['kind'] == 'work' else -1
            cursor = datetime.fromisoformat(part['starts_at'])
            end = datetime.fromisoformat(part['ends_at'])
            while cursor < end:
                local = cursor.astimezone(PRAGUE)
                if local.hour >= 22 or local.hour < 6:
                    buckets['night'] += multiplier
                if profile['uneven'] and 14 <= local.hour < 22:
                    buckets['afternoon'] += multiplier
                if (day if profile['uneven'] else local.date()).weekday() >= 5:
                    buckets['weekend'] += multiplier
                cursor += timedelta(minutes=1)
        totals['base'] += base * work / 60
        for key, minutes in buckets.items():
            totals[key] += average * rates[key] * minutes / 60
        if segments['split_shift']:
            totals['split'] += rates['split'] * segments['span_minutes'] / 60
        if profile['uneven']:
            totals['uneven'] += average * rates['uneven'] * work / 60
        for key, minutes in segments['premium_minutes'].items():
            if key == 'historic' and not profile['profession'].startswith('tram'):
                continue
            if key == 'trolley' and not profile['profession'].startswith('bus'):
                continue
            multiplier = average if key in ('overtime', 'holiday') else 1
            totals[key] += multiplier * rates[key] * minutes / 60

    def cents(value):
        return int((value * 100).quantize(Decimal('1'), rounding=ROUND_HALF_UP))

    components = [{'label': PAY_LABELS[key], 'cents': cents(value)} for key, value in totals.items()]
    return {'components': components, 'total_cents': sum(item['cents'] for item in components), 'missing': missing}
