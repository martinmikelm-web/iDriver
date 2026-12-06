import hashlib
import json
import os
import re
import threading
import time
from datetime import date, datetime
from http.cookies import SimpleCookie
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import parse_qs
from urllib.request import Request, urlopen
from uuid import UUID
from zoneinfo import ZoneInfo

import transit
from driver_shifts import (estimate_pay, month_limits, pay_profile, quarter_for, shift_date,
                           shift_payload, shift_summary)

STATIC = Path(__file__).with_name('static')
RAIL_VECTOR = Path(__file__).with_name('rail-data') / 'prague-osm.json'
DOMAIN = 'idriver.invalid'
MIN_PASSWORD_LENGTH = 6
PERMISSIONS = json.loads(Path(__file__).with_name('permissions.json').read_text(encoding='utf-8'))
PERMISSION_KEYS = {entry['key']: entry for entry in PERMISSIONS}
ACCESS_ROLES = ('admin', 'employee', 'user')
RAIL_FEATURES = {'switch': 'rail.switches', 'signal': 'rail.signals', 'speed': 'rail.speeds'}
# Local settings are optional. Deployment environment variables take precedence.
local_config = Path(__file__).with_name('.env')
if local_config.is_file():
    for line in local_config.read_text(encoding='utf-8').splitlines():
        key, _, value = line.partition('=')
        key = key.strip()
        if key in ('SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_SECRET_KEY'):
            os.environ.setdefault(key, value.strip())

SUPABASE_URL = os.getenv('SUPABASE_URL', '').rstrip('/')
AUTH_URL = SUPABASE_URL + '/auth/v1'
AUTH_KEY = os.getenv('SUPABASE_PUBLISHABLE_KEY', '')
AUTH_SECRET = os.getenv('SUPABASE_SECRET_KEY', '')
RAIL_LOCK = threading.Lock()
rail_cache = (0, None)


def account_role(identifier):
    return 'employee' if re.fullmatch(r'[0-9]+', identifier.strip()) else 'public'


def login_email(identifier):
    value = identifier.strip().lower()
    if not re.fullmatch(r'[a-z0-9][a-z0-9._-]{1,63}', value):
        raise ValueError('Použijte uživatelské jméno nebo osobní číslo.')
    digest = hashlib.sha256(value.encode()).hexdigest()
    return f'u-{digest[:48]}@{DOMAIN}'


def account_fields(identifier, password, name):
    if not all(isinstance(value, str) for value in (identifier, password, name)):
        raise ValueError('Zkontrolujte zadané údaje.')
    if len(name.strip()) > 100:
        raise ValueError('Použijte jméno o nejvýše 100 znacích.')
    payload = {'app_metadata': {'idriver_name': name.strip()}}
    if identifier.strip():
        payload['email'] = login_email(identifier)
        payload['app_metadata'].update(idriver_role=account_role(identifier),
                                       idriver_identifier=identifier.strip().lower())
    if password:
        if len(password) < MIN_PASSWORD_LENGTH or len(password.encode()) > 72:
            raise ValueError(f'Použijte heslo o délce alespoň {MIN_PASSWORD_LENGTH} znaků a nejvýše 72 bajtů.')
        payload['password'] = password
    return payload


def account_payload(identifier, password, name='', admin=False):
    payload = account_fields(identifier, password, name)
    if 'email' not in payload or 'password' not in payload:
        raise ValueError('Použijte přihlašovací identifikátor a heslo.')
    payload['email_confirm'] = True
    payload['app_metadata']['idriver_admin'] = admin
    return payload


def account_profile(user):
    metadata = user.get('app_metadata') or {}
    login_role = metadata.get('idriver_role')
    access_role = metadata.get('idriver_access_role')
    if access_role not in ACCESS_ROLES:
        access_role = ('admin' if metadata.get('idriver_admin') is True else
                       'employee' if login_role == 'employee' else 'user')
    return {
        'role': login_role,
        'access_role': access_role,
        'admin': access_role == 'admin',
        'identifier': metadata.get('idriver_identifier'),
        'name': metadata.get('idriver_name'),
        'created_at': user.get('created_at'),
        'last_sign_in_at': user.get('last_sign_in_at'),
        'id': user.get('id'),
    }


def json_body(environ, limit=4096):
    length = int(environ.get('CONTENT_LENGTH') or 0)
    if not 0 < length <= limit:
        raise ValueError('Neplatný požadavek.')
    data = json.loads(environ['wsgi.input'].read(length))
    if not isinstance(data, dict):
        raise ValueError('Neplatný požadavek.')
    return data


def auth(path, token='', body=None, *, admin=False, method=None):
    headers = {'apikey': AUTH_SECRET if admin else AUTH_KEY, 'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    return supabase_json(AUTH_URL + path, headers, body, method)


def supabase_json(url, headers, body=None, method=None):
    request = Request(url, data=json.dumps(body).encode() if body is not None else None,
                      headers=headers, method=method)
    with urlopen(request, timeout=12) as response:
        content = response.read()
        return json.loads(content) if content else {}


def in_prague(lat, lon):
    return type(lat) in (int, float) and type(lon) in (int, float) and 49.9 <= lat <= 50.25 and 14.1 <= lon <= 14.8


def rail_marker_data(data):
    kind = data.get('kind')
    lat, lon = data.get('latitude'), data.get('longitude')
    note = data.get('note', '')
    if (kind not in ('switch', 'signal', 'speed') or not in_prague(lat, lon)
            or not isinstance(note, str) or len(note.strip()) > 300):
        raise ValueError('Použijte platnou polohu v Praze a poznámku do 300 znaků.')
    marker = {'kind': kind, 'latitude': lat, 'longitude': lon, 'note': note.strip()}
    if kind == 'switch':
        direction = data.get('switch_direction')
        code = data.get('switch_code')
        if direction not in (None, 'sjezdova', 'rozjezdova') or code not in ('DOV', 'U', 'Z', 'V'):
            raise ValueError('Použijte platný typ a směr výhybky.')
        marker.update(switch_direction=direction, switch_code=code)
    if kind == 'signal':
        bearing = data.get('signal_bearing')
        if type(bearing) is not int or not 0 <= bearing < 360:
            raise ValueError('Použijte směr jízdy v rozsahu 0–359 stupňů.')
        marker['signal_bearing'] = bearing
    if kind == 'speed':
        speed = data.get('speed_kmh')
        if type(speed) is not int or not 1 <= speed <= 100:
            raise ValueError('Použijte celou rychlost v rozsahu 1–100 km/h.')
        path = data.get('speed_path')
        if (not isinstance(path, list) or not 2 <= len(path) <= 2000 or path[0] == path[-1]
                or any(not isinstance(point, list) or len(point) != 2 or not in_prague(*point) for point in path)):
            raise ValueError('Použijte platný začátek, konec a vedení rychlostního úseku.')
        marker.update(speed_kmh=speed, speed_path=path, latitude=path[0][0], longitude=path[0][1])
    return marker


def rail_markers(token, query='', body=None, method='GET'):
    headers = {'apikey': AUTH_KEY, 'Authorization': 'Bearer ' + token,
               'Content-Type': 'application/json', 'Prefer': 'return=representation'}
    url = SUPABASE_URL + '/rest/v1/idriver_rail_markers' + query
    return supabase_json(url, headers, body, method)


def update_rail_marker(token, marker, key):
    if key.startswith('osm:'):
        osm_id = int(key.removeprefix('osm:'))
        source = next((entry for entry in json.loads(RAIL_VECTOR.read_bytes())['markers']
                       if entry['id'] == osm_id), None)
        if not source or source['kind'] != marker['kind']:
            return False
        query = f'?osm_id=eq.{osm_id}'
        fields = {name: value for name, value in marker.items() if name != 'kind'}
        if rail_markers(token, query, fields, 'PATCH'):
            return True
        try:
            rail_markers(token, body=dict(marker, osm_id=osm_id), method='POST')
            return True
        except HTTPError as error:
            if error.code != 409:
                raise
            return bool(rail_markers(token, query, fields, 'PATCH'))
    marker_id = str(UUID(key))
    query = f'?id=eq.{marker_id}&kind=eq.{marker["kind"]}&osm_id=is.null'
    fields = {name: value for name, value in marker.items() if name != 'kind'}
    return bool(rail_markers(token, query, fields, 'PATCH'))


def presence_rpc(token, function, args):
    headers = {'apikey': AUTH_KEY, 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'}
    return supabase_json(SUPABASE_URL + '/rest/v1/rpc/' + function, headers, args)


def allowed_permissions(role, overrides):
    return [entry['key'] for entry in PERMISSIONS if role == 'admin' or entry.get('access') == 'all' or (
        not entry.get('access') and overrides.get(entry['key'], role in entry.get('defaults', []))
    )]


def session_permissions(profile, token):
    if profile['admin']:
        return allowed_permissions('admin', {})
    try:
        overrides = presence_rpc(token, 'idriver_permission_overrides', {})
    except HTTPError as error:
        if error.code != 404:
            raise
        overrides = {}
    return allowed_permissions(profile['access_role'], overrides)


def validate_permission_changes(data):
    changes = data.get('changes')
    if not isinstance(changes, list) or not 1 <= len(changes) <= 400:
        raise ValueError('Použijte platná oprávnění.')
    checked = set()
    for change in changes:
        if not isinstance(change, dict):
            raise ValueError('Použijte platná oprávnění.')
        role, key, allowed = change.get('access_role'), change.get('permission_key'), change.get('allowed')
        if role not in ('employee', 'user') or not isinstance(key, str) or type(allowed) is not bool:
            raise ValueError('Použijte platná oprávnění.')
        entry = PERMISSION_KEYS.get(key)
        if not entry or entry.get('access') or (role, key) in checked:
            raise ValueError('Použijte pouze upravitelná oprávnění.')
        checked.add((role, key))
    return changes


def restricted_patterns(result, grants):
    patterns = result['patterns']
    if 'lines.direction' not in grants and patterns:
        counts = {}
        for pattern in patterns:
            endpoints = (pattern['stops'][0]['name'], pattern['stops'][-1]['name'])
            counts[endpoints] = counts.get(endpoints, 0) + len(pattern['departures'])
        primary = max(counts, key=counts.get)
        patterns = [p for p in patterns if (p['stops'][0]['name'], p['stops'][-1]['name']) == primary]
    stop_keys = {}
    for pattern in patterns:
        if 'lines.stops' not in grants and 'lines.map' not in grants:
            names = tuple(stop['name'] for stop in pattern['stops'])
            pattern['stop_count'] = len(names)
            pattern['stop_key'] = stop_keys.setdefault(names, len(stop_keys))
            pattern['stops'] = [pattern['stops'][0], pattern['stops'][-1]]
        if 'lines.departures' not in grants:
            pattern['trip_count'] = len(pattern['departures'])
            pattern['departures'] = []
        if 'lines.map' not in grants:
            pattern['shape'] = []
            pattern['stops'] = [{'name': stop['name']} for stop in pattern['stops']]
    return {'patterns': patterns}


def reply(start, status, body, content_type='application/json; charset=utf-8', headers=()):
    if content_type.startswith('application/json') and not isinstance(body, bytes):
        body = json.dumps(body, ensure_ascii=False).encode()
    start(status, [
        ('Content-Type', content_type), ('Content-Length', str(len(body))),
        ('Cache-Control', 'no-store'), ('X-Content-Type-Options', 'nosniff'),
        ('Content-Security-Policy', "default-src 'self'; "
         "script-src 'self' https://unpkg.com 'wasm-unsafe-eval' https://cdn.jsdelivr.net; style-src 'self' https://unpkg.com; "
         "img-src 'self' blob: https://tile.openstreetmap.org; worker-src 'self' blob:; connect-src 'self' https://cdn.jsdelivr.net; "
         "frame-src https://mapa.pid.cz; frame-ancestors 'none'; base-uri 'none'"),
        ('Referrer-Policy', 'no-referrer'), *headers,
    ])
    return [body]


def session_cookie(token, age, environ):
    secure = '; Secure' if os.getenv('RENDER') == 'true' or environ['wsgi.url_scheme'] == 'https' else ''
    lifetime = f'; Max-Age={age}' if age is not None else ''
    return f'idriver={token}; HttpOnly; SameSite=Strict; Path=/{lifetime}{secure}'


def application(environ, start):
    global rail_cache
    path = environ['PATH_INFO']
    method = environ['REQUEST_METHOD']
    def send(status, body, headers=()):
        return reply(start, status, body, headers=headers)

    if method == 'GET' and path == '/health':
        return send('200 OK', {'status': 'ok'})
    if os.getenv('IDRIVER_MAINTENANCE') == '1':
        if method == 'GET' and path in ('/style.css', '/logo.svg'):
            mime = 'text/css' if path == '/style.css' else 'image/svg+xml'
            return reply(start, '200 OK', (STATIC / path[1:]).read_bytes(), mime)
        if path.startswith('/api/'):
            return send('503 Service Unavailable', {'error': 'Aplikace je ve vývoji.'})
        page = (STATIC / 'maintenance.html').read_bytes() if method == 'GET' else b''
        return reply(start, '503 Service Unavailable', page, 'text/html; charset=utf-8')

    assets = {'/': ('index.html', 'text/html'), '/style.css': ('style.css', 'text/css'),
              '/app.js': ('app.js', 'text/javascript'), '/shifts.js': ('shifts.js', 'text/javascript'), '/logo.svg': ('logo.svg', 'image/svg+xml')}
    if method == 'GET' and path in assets:
        filename, mime = assets[path]
        return reply(start, '200 OK', (STATIC / filename).read_bytes(), mime + '; charset=utf-8')
    if method == 'GET' and path == '/api/config':
        return send('200 OK', {'configured': bool(AUTH_KEY and AUTH_URL.startswith('https://'))})
    if method == 'POST' and path == '/api/logout':
        return send('200 OK', {}, [('Set-Cookie', session_cookie('', 0, environ))])
    try:
        if method == 'POST' and path == '/api/login':
            if not environ.get('CONTENT_TYPE', '').startswith('application/json'):
                return send('415 Unsupported Media Type', {'error': 'Použijte JSON.'})
            data = json_body(environ)
            identifier, password = data.get('identifier', ''), data.get('password', '')
            if not isinstance(identifier, str) or not isinstance(password, str):
                raise ValueError('Neplatné přihlašovací údaje.')
            if not AUTH_KEY or not AUTH_URL.startswith('https://'):
                return send('503 Service Unavailable', {'error': 'Supabase zatím není nastavená.'})
            try:
                session = auth('/token?grant_type=password', body={'email': login_email(identifier), 'password': password})
            except HTTPError as error:
                if error.code == 429:
                    return send('429 Too Many Requests', {'error': 'Příliš mnoho pokusů. Zkuste to později.'})
                if error.code in (400, 401, 422):
                    return send('401 Unauthorized', {'error': 'Jméno, osobní číslo nebo heslo nesouhlasí.'})
                raise
            profile = account_profile(session.get('user') or {})
            if profile['role'] != account_role(identifier):
                return send('403 Forbidden', {'error': 'Účet nemá přiřazenou platnou roli iDriver.'})
            token = session['access_token']
            age = int(session['expires_in']) if data.get('remember') is True else None
            profile['permissions'] = session_permissions(profile, token)
            return send('200 OK', profile, [('Set-Cookie', session_cookie(token, age, environ))])
        cookie = SimpleCookie(environ.get('HTTP_COOKIE', '')).get('idriver')
        token = cookie.value if cookie else ''
        if not token:
            return send('401 Unauthorized', {'error': 'Přihlaste se.'})
        if not AUTH_KEY or not AUTH_URL.startswith('https://'):
            return send('503 Service Unavailable', {'error': 'Supabase zatím není nastavená.'})
        try:
            profile = account_profile(auth('/user', token=token))
        except HTTPError as error:
            if error.code in (401, 403):
                return send('401 Unauthorized', {'error': 'Platnost přihlášení vypršela.'})
            raise
        if profile['role'] not in ('public', 'employee'):
            return send('403 Forbidden', {'error': 'Účet nemá přiřazenou platnou roli iDriver.'})
        grants = frozenset(session_permissions(profile, token))

        def require(*keys):
            if not all(key in grants for key in keys):
                raise PermissionError

        if method == 'GET' and path == '/api/session':
            return send('200 OK', dict(profile, permissions=sorted(grants)))
        if path == '/api/shift-tram-stops' and method == 'GET':
            require('shifts.view', 'shifts.plan', 'shifts.edit')
            if not transit.DATABASE.is_file():
                return send('503 Service Unavailable', {'error': 'Jízdní řády PID se zatím připravují.'})
            return send('200 OK', {'stops': transit.roster_tram_stops()})
        if path == '/api/shift-departures' and method == 'GET':
            require('shifts.view', 'shifts.plan', 'shifts.edit')
            if not transit.DATABASE.is_file():
                return send('503 Service Unavailable', {'error': 'Jízdní řády PID se zatím připravují.'})
            params = parse_qs(environ.get('QUERY_STRING', ''))
            day = shift_date(params.get('date', [''])[0])
            line = params.get('line', [''])[0]
            if not line:
                lines = {route['number'] for offset in (0, 1)
                         for route in transit.lookup(day.fromordinal(day.toordinal() + offset))['routes']
                         if route['mode'] == 'tram' and re.fullmatch(r'[0-9]{1,3}', route['number'])}
                return send('200 OK', {'lines': sorted(lines, key=int)})
            if not re.fullmatch(r'[0-9]{1,3}', line):
                raise ValueError('Použijte číslo tramvajové linky.')
            stop = params.get('stop', [''])[0] or None
            return send('200 OK', {'departures' if stop else 'stops': transit.roster_departures(day, line, stop)})
        if path in ('/api/shift-transit', '/api/shift-map') and method == 'GET':
            require('shifts.view', 'shifts.map' if path == '/api/shift-map' else 'shifts.timetable')
            if not transit.DATABASE.is_file():
                return send('503 Service Unavailable', {'error': 'Jízdní řády PID se zatím připravují.'})
            params = parse_qs(environ.get('QUERY_STRING', ''))
            day = shift_date(params.get('date', [''])[0])
            headers = {'apikey': AUTH_KEY, 'Authorization': 'Bearer ' + token}
            try:
                rows = supabase_json(SUPABASE_URL + '/rest/v1/idriver_shifts' +
                                     f'?service_date=eq.{day}', headers)
            except HTTPError as error:
                if error.code == 404:
                    return send('503 Service Unavailable', {'error': 'Spusťte v Supabase migraci driver-shifts.sql.'})
                raise
            if not rows:
                return send('404 Not Found', {'error': 'Služba v rozpisu nebyla nalezena.'})
            shift = shift_summary(rows[0])
            revision = params.get('revision', [''])[0]
            if revision != shift['revision']:
                return send('409 Conflict', {'error': 'Služba se změnila. Obnovte přehled.'})
            if path == '/api/shift-map':
                return send('200 OK', transit.shift_map(day, shift['segments'], 'shifts.timetable' in grants))
            return send('200 OK', {'performances': transit.shift_transit(day, shift['segments'])})
        if path == '/api/driver-pay' and method in ('GET', 'PUT'):
            require('shifts.view', 'shifts.pay')
            params = parse_qs(environ.get('QUERY_STRING', ''))
            first, last = month_limits(params.get('month', [''])[0])
            quarter = quarter_for(first)
            base = SUPABASE_URL + '/rest/v1/'
            headers = {'apikey': AUTH_KEY, 'Authorization': 'Bearer ' + token,
                       'Content-Type': 'application/json'}
            try:
                profile_url = base + 'idriver_pay_profiles'
                if method == 'PUT':
                    if environ.get('CONTENT_TYPE', '').split(';', 1)[0].strip() != 'application/json':
                        return send('415 Unsupported Media Type', {'error': 'Použijte JSON.'})
                    fields = pay_profile(json_body(environ), quarter)
                    supabase_json(profile_url, dict(headers, Prefer='resolution=merge-duplicates'), fields, 'POST')
                    return send('200 OK', {})
                rates = supabase_json(base + f'idriver_pay_rates?valid_from=lt.{last}&valid_to=gte.{first}', headers)
                published = [rate for rate in rates if rate['clause'] in ('2.1', '5.1')]
                profiles = supabase_json(profile_url + f'?quarter=eq.{quarter}', headers)
                if not profiles:
                    return send('200 OK', {'profile': None, 'quarter': quarter.isoformat(), 'published_rates': published})
                pay = {key: value for key, value in profiles[0].items() if key != 'user_id'}
                shifts = supabase_json(base + f'idriver_shifts?service_date=gte.{first}&service_date=lt.{last}', headers)
                return send('200 OK', {'profile': pay, 'quarter': quarter.isoformat(),
                                       'rates_available': bool(rates), 'published_rates': published,
                                       'estimate': estimate_pay(shifts, pay, rates)})
            except HTTPError as error:
                if error.code == 404:
                    return send('503 Service Unavailable', {'error': 'Spusťte v Supabase migraci driver-pay.sql.'})
                if error.code == 403:
                    raise PermissionError from error
                raise
        if path == '/api/shifts' and method in ('GET', 'POST', 'PUT', 'DELETE'):
            require('shifts.view')
            params = parse_qs(environ.get('QUERY_STRING', ''))
            headers = {'apikey': AUTH_KEY, 'Authorization': 'Bearer ' + token,
                       'Content-Type': 'application/json', 'Prefer': 'return=representation'}
            url = SUPABASE_URL + '/rest/v1/idriver_shifts'
            try:
                if method == 'GET':
                    first, last = month_limits(params.get('month', [''])[0])
                    # The prior day can contain a performance that continues into this month.
                    first = first.fromordinal(first.toordinal() - 1)
                    rows = supabase_json(url + f'?service_date=gte.{first}&service_date=lt.{last}'
                                         '&order=service_date', headers)
                    return send('200 OK', {'shifts': [
                        shift_summary({key: value for key, value in row.items() if key != 'user_id'})
                        for row in rows]})
                require('shifts.delete' if method == 'DELETE' else 'shifts.edit')
                if method == 'DELETE':
                    day = shift_date(params.get('date', [''])[0])
                    revision = UUID(params.get('revision', [''])[0])
                    body = None
                else:
                    if environ.get('CONTENT_TYPE', '').split(';', 1)[0].strip() != 'application/json':
                        return send('415 Unsupported Media Type', {'error': 'Použijte JSON.'})
                    data = json_body(environ, limit=80000)
                    if 'premium_minutes' in data:
                        require('shifts.pay')
                    body = shift_payload(data)
                    if any(part.get('planned_rides') for part in body['segments']):
                        require('shifts.plan')
                    day = body['service_date']
                    if method == 'PUT':
                        revision = UUID(data.get('revision') or '')
                        del body['service_date']
                        if 'premium_minutes' not in data:
                            del body['premium_minutes']
                if method == 'POST':
                    supabase_json(url, headers, body, 'POST')
                    return send('201 Created', {})
                rows = supabase_json(url + f'?service_date=eq.{day}&revision=eq.{revision}', headers, body,
                                     'PATCH' if method == 'PUT' else 'DELETE')
                if not rows:
                    return send('409 Conflict', {'error': 'Služba se mezitím změnila. Obnovte přehled.'})
                return send('200 OK', {})
            except HTTPError as error:
                if error.code == 409:
                    return send('409 Conflict', {'error': 'Tento den už v přehledu existuje. Otevřete jej k úpravě.'})
                if error.code == 404:
                    return send('503 Service Unavailable', {'error': 'Spusťte v Supabase migraci driver-shifts.sql.'})
                if error.code == 403:
                    raise PermissionError from error
                raise
        if ((path == '/api/permissions' and method in ('GET', 'PUT')) or
                (path == '/api/permissions/role' and method == 'PUT')):
            require('permissions.view')
            if method == 'PUT' and environ.get('CONTENT_TYPE', '').split(';')[0].strip() != 'application/json':
                return send('415 Unsupported Media Type', {'error': 'Použijte JSON.'})
            try:
                if method == 'GET':
                    settings = {role: allowed_permissions(role, presence_rpc(
                        token, 'idriver_permission_overrides', {'target_role': role}))
                        for role in ('employee', 'user')}
                    return send('200 OK', {'catalog': PERMISSIONS, 'roles': settings})
                if path == '/api/permissions/role':
                    require('permissions.assign')
                    data = json_body(environ)
                    target = str(UUID(data.get('id') or ''))
                    role = data.get('access_role')
                    if role not in ACCESS_ROLES:
                        raise ValueError('Použijte platnou roli.')
                    if target == profile['id'] and role != 'admin':
                        return send('409 Conflict', {'error': 'Vlastní roli správce nelze odebrat.'})
                    if not presence_rpc(token, 'idriver_assign_access_role',
                                        {'target_id': target, 'new_role': role}):
                        return send('404 Not Found', {'error': 'Účet iDriver nebyl nalezen.'})
                else:
                    require('permissions.save')
                    changes = validate_permission_changes(json_body(environ, limit=50000))
                    presence_rpc(token, 'idriver_save_permission_rules', {'changes': changes})
                return send('200 OK', {})
            except HTTPError as error:
                if error.code == 404:
                    return send('503 Service Unavailable', {'error': 'Oprávnění vyžadují SQL migraci permissions.sql.'})
                if error.code == 403:
                    raise PermissionError from error
                raise
        if ((path == '/api/presence' and method in ('POST', 'DELETE')) or
                (path == '/api/accounts/presence' and method == 'GET')):
            params = parse_qs(environ.get('QUERY_STRING', ''))
            try:
                if path == '/api/presence':
                    if method == 'POST':
                        require('presence.self')
                    tab_id = str(UUID(params.get('tab', [''])[0]))
                    presence_rpc(token, 'idriver_set_presence', {'tab_id': tab_id, 'is_online': method == 'POST'})
                    return send('200 OK', {})
                require('accounts.presence')
                ids = params.get('ids', [''])[0].split(',')
                if not 1 <= len(ids) <= 25:
                    raise ValueError('Neplatný seznam účtů.')
                rows = presence_rpc(token, 'idriver_online_users', {'account_ids': [str(UUID(id)) for id in ids]})
                return send('200 OK', {'online': [row['user_id'] for row in rows]})
            except HTTPError as error:
                if error.code == 404:
                    return send('503 Service Unavailable', {'error': 'Stav účtů vyžaduje SQL migraci account-presence.sql.'})
                raise
        collection = path == '/api/accounts' and method in ('GET', 'POST')
        single = path.startswith('/api/accounts/') and method in ('PUT', 'DELETE')
        if collection or single:
            require('accounts.view', {'GET': 'accounts.view', 'POST': 'accounts.create',
                                      'PUT': 'accounts.edit', 'DELETE': 'accounts.delete'}[method])
            if not AUTH_SECRET.startswith('sb_secret_'):
                return send('503 Service Unavailable', {'error': 'Správa účtů vyžaduje serverový klíč Supabase.'})
            if method == 'GET':
                page = int(parse_qs(environ.get('QUERY_STRING', '')).get('page', ['1'])[0])
                if not 1 <= page <= 10000:
                    raise ValueError('Neplatná stránka.')
                users = auth(f'/admin/users?page={page}&per_page=25', admin=True)['users']
                accounts = [account_profile(user) for user in users]
                return send('200 OK', {'accounts': [a for a in accounts if a['role'] in ('public', 'employee')],
                                       'has_more': len(users) == 25})
            if method != 'DELETE' and environ.get('CONTENT_TYPE', '').split(';')[0].strip() != 'application/json':
                return send('415 Unsupported Media Type', {'error': 'Použijte JSON.'})
            try:
                endpoint = '/admin/users'
                if method == 'POST':
                    data = json_body(environ)
                    payload = account_payload(data.get('identifier'), data.get('password'), data.get('name', ''))
                    role = data.get('access_role', 'auto')
                    if role not in (*ACCESS_ROLES, 'auto'):
                        raise ValueError('Použijte platnou roli.')
                    if role != 'auto':
                        payload['app_metadata'].update(idriver_access_role=role, idriver_admin=role == 'admin')
                    auth(endpoint, body=payload, admin=True)
                    return send('201 Created', {})
                account_id = str(UUID(path.removeprefix('/api/accounts/')))
                if method == 'DELETE' and account_id == profile['id']:
                    return send('403 Forbidden', {'error': 'Přihlášený účet nemůžete smazat.'})
                endpoint += '/' + account_id
                target = auth(endpoint, admin=True)
                if account_profile(target)['role'] not in ('public', 'employee'):
                    return send('404 Not Found', {'error': 'Účet iDriver nebyl nalezen.'})
                if method == 'DELETE':
                    if account_profile(target)['admin']:
                        return send('409 Conflict', {'error': 'Před smazáním jiného správce změňte jeho roli.'})
                    auth(endpoint, admin=True, method='DELETE')
                    return send('200 OK', {})
                data = json_body(environ)
                payload = account_fields(data.get('identifier', ''), data.get('password', ''), data.get('name', ''))
                if 'email' in payload and payload['email'] == target.get('email'):
                    del payload['email']
                updated = auth(endpoint, body=payload, admin=True, method='PUT')
                return send('200 OK', account_profile(updated))
            except HTTPError as error:
                if error.code == 404:
                    return send('404 Not Found', {'error': 'Účet iDriver nebyl nalezen.'})
                if error.code in (400, 409, 422):
                    message = ('Účet se nepodařilo smazat.' if method == 'DELETE' else
                               'Účet se nepodařilo uložit. Zkontrolujte identifikátor, jeho dostupnost a heslo.')
                    return send('400 Bad Request', {'error': message})
                raise
        if method == 'GET' and path in ('/api/routes', '/api/patterns'):
            require('lines.view')
            if path == '/api/patterns':
                require('lines.detail')
            params = parse_qs(environ.get('QUERY_STRING', ''))
            today = datetime.now(ZoneInfo('Europe/Prague')).date()
            day = date.fromisoformat(params.get('date', [today.isoformat()])[0])
            if 'lines.date' not in grants and day != today:
                raise PermissionError
            route_id = params.get('route', [''])[0] if path == '/api/patterns' else None
            if route_id == '':
                raise ValueError('Vyberte linku.')
            if not transit.DATABASE.is_file():
                return send('503 Service Unavailable', {
                    'code': 'feed_loading',
                    'error': 'Jízdní řády PID se připravují. Seznam se automaticky zkusí načíst znovu.',
                })
            data = transit.lookup(day, route_id)
            return send('200 OK', restricted_patterns(data, grants) if route_id else data)
        if method == 'GET' and path == '/api/rail-vector':
            require('rail.view')
            if profile['admin']:
                return reply(start, '200 OK', RAIL_VECTOR.read_bytes())
            data = json.loads(RAIL_VECTOR.read_bytes())
            # Markers still need tram geometry for snapping; only deliver it with the tram layer permission.
            for track, permission in (('tram', 'rail.tram'), ('subway', 'rail.metro')):
                if permission not in grants:
                    data['tracks'][track] = []
            data['markers'] = [marker for marker in data['markers']
                               if RAIL_FEATURES[marker['kind']] in grants and
                               (marker['kind'] != 'signal' or marker.get('signal_bearing') is not None
                                or 'rail.signals_unknown' in grants)]
            return send('200 OK', data)
        if path == '/api/rail-markers' and method in ('GET', 'POST', 'PUT', 'DELETE'):
            require('rail.view')
            if method != 'GET':
                require({'POST': 'rail.create', 'PUT': 'rail.edit', 'DELETE': 'rail.delete'}[method])
            try:
                if method == 'GET':
                    rows = []
                    while True:
                        page = rail_markers(token, f'?order=id.asc&limit=500&offset={len(rows)}')
                        rows.extend(page)
                        if len(page) < 500:
                            break
                    rows = [row for row in rows if RAIL_FEATURES.get(row['kind']) in grants and
                            (row['kind'] != 'signal' or row.get('signal_bearing') is not None
                             or 'rail.signals_unknown' in grants)]
                    for row in rows:
                        row['can_delete'] = (row.pop('created_by') == profile['id'] or profile['admin']) and row.get('osm_id') is None and 'rail.delete' in grants
                        if row['switch_code'] in ('ROV', 'EOV'):
                            row['switch_code'] = 'DOV'
                    return send('200 OK', {'markers': rows})
                params = parse_qs(environ.get('QUERY_STRING', ''))
                key = params.get('id', [''])[0]
                if method in ('POST', 'PUT'):
                    if environ.get('CONTENT_TYPE', '').split(';')[0].strip() != 'application/json':
                        return send('415 Unsupported Media Type', {'error': 'Použijte JSON.'})
                    marker = rail_marker_data(json_body(environ, limit=120000))
                    require(RAIL_FEATURES[marker['kind']])
                    if marker['kind'] in ('signal', 'speed'):
                        require('rail.tram')
                    try:
                        if method == 'POST' and marker.get('osm_id') is not None:
                            raise PermissionError
                        if method == 'PUT':
                            if not update_rail_marker(token, marker, key):
                                return send('404 Not Found', {'error': 'Záznam nebyl nalezen.'})
                            return send('200 OK', {})
                        rail_markers(token, body=marker, method='POST')
                    except HTTPError as error:
                        if error.code in (400, 403):
                            failure = json.load(error)
                            if failure.get('code') in ('PGRST204', '42703', '42501'):
                                return send('409 Conflict', {'error': 'Úpravy a rychlostní úseky vyžadují migraci rail-editing.sql v Supabase.'})
                            if marker.get('switch_code') == 'DOV' and failure.get('code') == '23514':
                                return send('409 Conflict', {'error': 'Ukládání DOV vyžaduje migraci rail-dov.sql v Supabase.'})
                        raise
                    return send('201 Created', {})
                marker_id = str(UUID(key))
                writable_kinds = [kind for kind, permission in RAIL_FEATURES.items() if permission in grants]
                if not writable_kinds:
                    raise PermissionError
                query = '?id=eq.' + marker_id + '&kind=in.(' + ','.join(writable_kinds) + ')'
                deleted = rail_markers(token, query, method='DELETE')
                if not deleted:
                    return send('404 Not Found', {'error': 'Záznam nebyl nalezen nebo není váš.'})
                return send('200 OK', {})
            except HTTPError as error:
                if error.code == 404:
                    return send('503 Service Unavailable', {'error': 'Ukládání značek vyžaduje SQL nastavení v Supabase.'})
                raise
        if method == 'GET' and path == '/api/rail':
            require('rail.view', 'rail.tram', 'rail.metro')
            with RAIL_LOCK:
                timestamp, image = rail_cache
                if time.monotonic() - timestamp > 86400 or image is None:
                    image = transit.railway()
                    rail_cache = (time.monotonic(), image)
            return reply(start, '200 OK', image, 'image/png')
        return send('404 Not Found', {'error': 'Stránka nebyla nalezena.'})
    except PermissionError:
        return send('403 Forbidden', {'error': 'K této funkci nemáte oprávnění.'})
    except ValueError as error:
        return send('400 Bad Request', {'error': str(error) if 'Použijte' in str(error) else 'Zkontrolujte zadané údaje.'})
    except Exception as error:
        print(f'{path}: {type(error).__name__}', flush=True)
        return send('503 Service Unavailable', {'error': 'Služba je dočasně nedostupná.'})


if __name__ == '__main__':
    from socketserver import ThreadingMixIn
    from wsgiref.simple_server import WSGIServer, make_server

    class LocalServer(ThreadingMixIn, WSGIServer):
        daemon_threads = True

    with make_server('127.0.0.1', int(os.getenv('PORT', '8000')), application, server_class=LocalServer) as httpd:
        print(f'iDriver běží na http://127.0.0.1:{httpd.server_port}', flush=True)
        httpd.serve_forever()
