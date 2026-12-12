from html import escape
import hashlib
import hmac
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
from tram_depots import depot_passages, observed_stop_time
from tram_live import live_vehicle
from tram_archive import archive_search, archive_status, archive_vehicle_facts, refresh_loop as refresh_mobilni_archive
from tram_details import DISPATCH_LINE, dispatch_depots, tram_details, tram_dispatch_monitor
STATIC = Path(__file__).with_name('static')
TRAM_FLEET = json.loads((STATIC.parent / 'tram-fleet.json').read_text(encoding='utf-8'))
TRAM_NUMBERS = frozenset(vehicle['number'] for vehicle in TRAM_FLEET['vehicles'])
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
        if key in ('SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_SECRET_KEY', 'GOLEMIO_API_KEY', 'IDRIVER_MAINTENANCE',
                   'IDRIVER_MAINTENANCE_EMAIL'):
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


REGISTRATION_LOCK = threading.Lock()
registration_attempts = []


def registration_payload(data):
    def field(key, label, maximum):
        value = data.get(key)
        if not isinstance(value, str) or not 1 <= len(value.strip()) <= maximum:
            raise ValueError(f'Použijte platnou hodnotu pro pole {label}.')
        return value.strip()

    employee = data.get('employment')
    if employee not in ('employee', 'public'):
        raise ValueError('Použijte platný typ registrace.')
    first = field('first_name', 'Jméno', 48)
    last = field('last_name', 'Příjmení', 48)
    nickname = field('nickname', 'Přezdívka', 64) if employee == 'public' else ''
    address = field('address', 'Adresa', 250)
    number = field('employee_number', 'Osobní číslo', 64) if employee == 'employee' else ''
    position = field('position', 'Pozice', 100) if employee == 'employee' else ''
    if employee == 'employee' and not re.fullmatch(r'[0-9]{2,64}', number):
        raise ValueError('Použijte osobní číslo složené z číslic.')
    if employee == 'public' and account_role(nickname) != 'public':
        raise ValueError('Použijte přezdívku, která se neskládá jen z číslic.')
    identifier = (number or nickname).lower()
    payload = account_payload(identifier, data.get('password'), f'{first} {last}')
    payload['email_confirm'] = False
    payload['ban_duration'] = '87600h'
    payload['app_metadata'] = {'idriver_registration': {
        'status': 'pending', 'first_name': first, 'last_name': last, 'employment': employee,
        'employee_number': number, 'position': position, 'address': address,
        'nickname': nickname, 'identifier': identifier,
    }}
    return payload


def registration_summary(user):
    data = (user.get('app_metadata') or {}).get('idriver_registration')
    if not isinstance(data, dict):
        return None
    keys = ('status', 'first_name', 'last_name', 'employment', 'employee_number', 'position',
            'address', 'nickname', 'identifier')
    return {**{key: data.get(key) for key in keys}, 'id': user.get('id'), 'created_at': user.get('created_at')}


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
         "script-src 'self' https://unpkg.com; style-src 'self' https://unpkg.com; "
         "img-src 'self' blob: https://tile.openstreetmap.org https://thumb.wikimedia.org; "
         "frame-src https://mapa.pid.cz; frame-ancestors 'none'; base-uri 'none'"),
        ('Referrer-Policy', 'no-referrer'), *headers,
    ])
    return [body]


def session_cookie(name, token, age, environ):
    secure = '; Secure' if os.getenv('RENDER') == 'true' or environ['wsgi.url_scheme'] == 'https' else ''
    lifetime = f'; Max-Age={age}' if age is not None else ''
    return f'{name}={token}; HttpOnly; SameSite=Strict; Path=/{lifetime}{secure}'


SESSION_COOKIES = ('idriver', 'idriver_refresh', 'idriver_tab')


def clear_session(environ):
    return [('Set-Cookie', session_cookie(name, '', 0, environ)) for name in SESSION_COOKIES]


def store_session(session, tab, environ):
    values = (
        ('idriver', session['access_token'], int(session['expires_in'])),
        ('idriver_refresh', session['refresh_token'], None if tab else 365 * 86400),
        ('idriver_tab', tab, None if tab else 0),
    )
    return [('Set-Cookie', session_cookie(name, value, age, environ)) for name, value, age in values]


def application(environ, start):
    global rail_cache
    path = environ['PATH_INFO']
    method = environ['REQUEST_METHOD']
    def send(status, body, headers=()):
        return reply(start, status, body, headers=headers)

    if method == 'GET' and path == '/health':
        return send('200 OK', {'status': 'ok'}, [('Access-Control-Allow-Origin', '*')])
    if os.getenv('IDRIVER_MAINTENANCE') == '1':
        if method == 'GET' and path in ('/style.css', '/logo.svg'):
            mime = 'text/css' if path == '/style.css' else 'image/svg+xml'
            return reply(start, '200 OK', (STATIC / path[1:]).read_bytes(), mime)
        if path.startswith('/api/'):
            return send('503 Service Unavailable', {'error': 'Aplikace je ve vývoji.'})
        page = ''
        if method == 'GET':
            page = (STATIC / 'maintenance.html').read_text(encoding='utf-8')
            email = os.getenv('IDRIVER_MAINTENANCE_EMAIL', '').strip()
            if not re.fullmatch(r'[A-Za-z0-9._+%-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+', email):
                email = 'mikel.martin@outlook.cz'
            contact = f'<a class="maintenance-contact" href="mailto:{escape(email)}">{escape(email)}</a>'
            page = page.replace('<!-- maintenance-contact -->', contact)
        return reply(start, '503 Service Unavailable', page.encode('utf-8'), 'text/html; charset=utf-8')

    assets = {'/': ('index.html', 'text/html'), '/style.css': ('style.css', 'text/css'),
              '/app.js': ('app.js', 'text/javascript'), '/logo.svg': ('logo.svg', 'image/svg+xml')}
    assets['/trams.js'] = ('trams.js', 'text/javascript')
    assets['/tram-illustration.svg'] = ('tram-illustration.svg', 'image/svg+xml')
    assets['/driver-log-art.jpg'] = ('driver-log-art.jpg', 'image/jpeg')
    if method == 'GET' and path in assets:
        filename, mime = assets[path]
        return reply(start, '200 OK', (STATIC / filename).read_bytes(), mime + '; charset=utf-8')
    if method == 'GET' and path == '/api/config':
        return send('200 OK', {'configured': bool(AUTH_KEY and AUTH_URL.startswith('https://'))})
    if method == 'POST' and path == '/api/logout':
        return send('200 OK', {}, clear_session(environ))
    if not path.startswith('/api/'):
        return send('404 Not Found', {'error': 'Stránka nebyla nalezena.'})
    cookies = SimpleCookie(environ.get('HTTP_COOKIE', ''))

    def cookie_value(name):
        return cookies[name].value if name in cookies else ''

    tab = environ.get('HTTP_X_IDRIVER_TAB', '')
    if not re.fullmatch(r'[a-f0-9-]{36}', tab):
        tab = ''
    try:
        if method == 'POST' and path == '/api/registrations':
            if environ.get('CONTENT_TYPE', '').split(';', 1)[0].strip() != 'application/json':
                return send('415 Unsupported Media Type', {'error': 'Použijte JSON.'})
            if not AUTH_SECRET.startswith('sb_secret_') or not AUTH_URL.startswith('https://'):
                return send('503 Service Unavailable', {'error': 'Registrace zatím není nastavena.'})
            payload = registration_payload(json_body(environ, limit=8192))
            with REGISTRATION_LOCK:
                now = time.monotonic()
                registration_attempts[:] = [stamp for stamp in registration_attempts if now - stamp < 60]
                if len(registration_attempts) >= 20:
                    return send('429 Too Many Requests', {'error': 'Příliš mnoho žádostí. Zkus to za chvíli.'})
                registration_attempts.append(now)
            try:
                auth('/admin/users', body=payload, admin=True)
            except HTTPError as error:
                if error.code in (400, 409, 422):
                    return send('400 Bad Request', {'error': 'Žádost se nepodařilo uložit. Zkontroluj údaje a zda už účet nebo žádost neexistuje.'})
                raise
            return send('201 Created', {})
        if method == 'POST' and path == '/api/login':
            if not environ.get('CONTENT_TYPE', '').startswith('application/json'):
                return send('415 Unsupported Media Type', {'error': 'Použijte JSON.'})
            data = json_body(environ)
            identifier, password = data.get('identifier', ''), data.get('password', '')
            remember = data.get('remember') is True
            if not remember and not tab:
                raise ValueError('Použijte prohlížeč s povoleným úložištěm relace nebo zapněte zapamatování přihlášení.')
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
            profile['permissions'] = session_permissions(profile, session['access_token'])
            return send('200 OK', profile, store_session(session, '' if remember else tab, environ))

        bound_tab = cookie_value('idriver_tab')
        if bound_tab and not hmac.compare_digest(bound_tab, tab):
            return send('401 Unauthorized', {'error': 'Přihlaste se v této kartě.'})
        token = cookie_value('idriver')
        refresh = cookie_value('idriver_refresh')
        if not token and not refresh:
            return send('401 Unauthorized', {'error': 'Přihlaste se.'})
        if not AUTH_KEY or not AUTH_URL.startswith('https://'):
            return send('503 Service Unavailable', {'error': 'Supabase zatím není nastavená.'})
        profile = None
        if token:
            try:
                profile = account_profile(auth('/user', token=token))
            except HTTPError as error:
                if error.code not in (401, 403):
                    raise
        if method == 'POST' and path == '/api/session-refresh':
            if profile:
                return send('200 OK', {})
            if refresh:
                try:
                    renewed = auth('/token?grant_type=refresh_token', body={'refresh_token': refresh})
                except HTTPError as error:
                    if error.code not in (400, 401, 403, 422):
                        raise
                else:
                    if account_profile(renewed.get('user') or {})['role'] in ('public', 'employee'):
                        return send('200 OK', {}, store_session(renewed, bound_tab, environ))
            return send('401 Unauthorized', {'error': 'Platnost přihlášení vypršela.'}, clear_session(environ))
        if not profile:
            return send('401 Unauthorized', {'error': 'Platnost přihlášení vypršela.'})
        if profile['role'] not in ('public', 'employee'):
            return send('403 Forbidden', {'error': 'Účet nemá přiřazenou platnou roli iDriver.'})
        grants = frozenset(session_permissions(profile, token))

        def require(*keys):
            if not all(key in grants for key in keys):
                raise PermissionError

        if path == '/api/driver-log' and method in ('GET', 'POST', 'PATCH', 'DELETE'):
            require('drivers.log')
            headers = {'apikey': AUTH_KEY, 'Authorization': 'Bearer ' + token,
                       'Content-Type': 'application/json', 'Prefer': 'return=representation'}
            url = SUPABASE_URL + '/rest/v1/idriver_driver_log'
            try:
                if method == 'GET':
                    offset = int(parse_qs(environ.get('QUERY_STRING', '')).get('offset', ['0'])[0])
                    if not 0 <= offset <= 100000:
                        raise ValueError('Použijte platnou stránku.')
                    rows = supabase_json(url + f'?select=id,event_date,event_time,kind,description'
                                         f'&order=event_date.desc,event_time.desc,id.desc&limit=51&offset={offset}', headers)
                    return send('200 OK', {'entries': rows[:50], 'has_more': len(rows) > 50})
                if method in ('PATCH', 'DELETE'):
                    entry_id = parse_qs(environ.get('QUERY_STRING', '')).get('id', [''])[0]
                    url += f'?id=eq.{UUID(entry_id)}'
                if method == 'DELETE':
                    rows = supabase_json(url, headers, method='DELETE')
                    if not rows:
                        return send('404 Not Found', {'error': 'Záznam nebyl nalezen.'})
                    return send('200 OK', {})
                payload = json_body(environ, limit=16000)
                if not isinstance(payload, dict):
                    raise ValueError('Použijte platný záznam.')
                event_date, event_time = payload.get('date'), payload.get('time')
                kind, description = payload.get('kind'), payload.get('description')
                if (not isinstance(event_date, str) or not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', event_date)
                        or not isinstance(event_time, str) or not re.fullmatch(r'(?:[01][0-9]|2[0-3]):[0-5][0-9]', event_time)
                        or kind not in ('emergency', 'information', 'incident', 'success')
                        or not isinstance(description, str) or not 1 <= len(description.strip()) <= 2000):
                    raise ValueError('Použijte platné datum, čas, typ a popis záznamu.')
                rows = supabase_json(url, headers, dict(event_date=date.fromisoformat(event_date).isoformat(),
                                     event_time=event_time, kind=kind, description=description.strip()), method)
                if not rows:
                    return send('404 Not Found', {'error': 'Záznam nebyl nalezen.'})
                return send('201 Created' if method == 'POST' else '200 OK', {'entry': rows[0]})
            except OSError:
                return send('503 Service Unavailable', {'error': 'Práskač není dostupný. Zkontroluj nastavení Supabase.'})

        if path == '/api/registrations' and method in ('GET', 'PUT'):
            require('accounts.view', 'accounts.create')
            if not profile['admin']:
                raise PermissionError
            if not AUTH_SECRET.startswith('sb_secret_'):
                return send('503 Service Unavailable', {'error': 'Správa žádostí vyžaduje serverový klíč Supabase.'})
            if method == 'GET':
                page = int(parse_qs(environ.get('QUERY_STRING', '')).get('page', ['1'])[0])
                if not 1 <= page <= 10000:
                    raise ValueError('Použijte platnou stránku.')
                users = auth(f'/admin/users?page={page}&per_page=50', admin=True)['users']
                return send('200 OK', {'requests': [entry for user in users if (entry := registration_summary(user))],
                                       'has_more': len(users) == 50})
            if environ.get('CONTENT_TYPE', '').split(';', 1)[0].strip() != 'application/json':
                return send('415 Unsupported Media Type', {'error': 'Použijte JSON.'})
            data = json_body(environ, limit=8192)
            if not isinstance(data.get('id'), str):
                raise ValueError('Použijte platnou žádost.')
            endpoint = '/admin/users/' + str(UUID(data['id']))
            decision = data.get('decision')
            if decision not in ('approved', 'rejected'):
                raise ValueError('Použijte platné rozhodnutí.')
            with REGISTRATION_LOCK:
                user = auth(endpoint, admin=True)
                entry = registration_summary(user)
                if not entry or entry['status'] != 'pending':
                    return send('409 Conflict', {'error': 'Tato žádost už nečeká na rozhodnutí.'})
                registration = user['app_metadata']['idriver_registration']
                metadata = {'idriver_registration': {**registration, 'status': decision}}
                payload = {'app_metadata': metadata}
                if decision == 'approved':
                    role = registration['employment']
                    metadata.update(idriver_name=f"{entry['first_name']} {entry['last_name']}",
                                    idriver_identifier=entry['identifier'], idriver_role=role,
                                    idriver_access_role='employee' if role == 'employee' else 'user')
                    payload.update(email_confirm=True, ban_duration='none')
                auth(endpoint, body=payload, admin=True, method='PUT')
            return send('200 OK', {})
        if method == 'GET' and path == '/api/session':
            return send('200 OK', dict(profile, permissions=sorted(grants)))
        if path == '/api/tram-dispatch-live' and method == 'GET':
            require('trams.view')
            params = parse_qs(environ.get('QUERY_STRING', ''))
            number = params.get('vehicle', [''])[0]
            line = params.get('origin_line', [''])[0]
            order = params.get('order', [''])[0]
            if number not in TRAM_NUMBERS:
                raise ValueError('Použijte vůz z katalogu tramvají.')
            try:
                live = live_vehicle(number)
                if (live['configured']
                        and re.fullmatch(r'[0-9A-Z-]{1,10}', line) and re.fullmatch(r'[0-9]{1,3}', order)):
                    duty = live_vehicle(origin_line=line, order=order)['position']
                    if duty and duty['number'] != number:
                        live['current_duty'] = duty
            except (OSError, ValueError, KeyError):
                live = {'configured': True, 'position': None, 'live_unavailable': True}
            if not live['position']:
                try:
                    records = tram_dispatch_monitor(int(time.time()) // 60)
                except OSError:
                    records = ()
                live['last_known'] = max((row for row in records if row['number'] == number),
                                         key=lambda row: (row['date'], row['time']), default=None)
            return send('200 OK', live)
        if path == '/api/trams' and method == 'GET':
            require('trams.view')
            return send('200 OK', TRAM_FLEET)
        if path == '/api/tram-depot' and method == 'GET':
            require('trams.view')
            number = parse_qs(environ.get('QUERY_STRING', '')).get('vehicle', [''])[0]
            if number not in TRAM_NUMBERS:
                raise ValueError('Použijte vůz z katalogu tramvají.')
            today = datetime.now(ZoneInfo('Europe/Prague')).date()
            try:
                depot = dispatch_depots(today).get(number)
            except OSError:
                return send('503 Service Unavailable', {'error': 'Aktuální vozovnu se nepodařilo načíst ze zdroje.'})
            return send('200 OK', {'depot': depot, 'date': today.isoformat()})
        if path in ('/api/tram-observed-day', '/api/tram-observed-trip', '/api/tram-observed-source') and method == 'GET':
            require('trams.view')
            if not AUTH_SECRET.startswith('sb_secret_'):
                return send('503 Service Unavailable', {'error': 'Archiv Golemia vyžaduje serverový klíč Supabase.'})
            params = parse_qs(environ.get('QUERY_STRING', ''), keep_blank_values=True)
            day = date.fromisoformat(params.get('date', [''])[0]).isoformat()
            vehicle = params.get('vehicle', [''])[0].strip()
            if vehicle and not re.fullmatch(r'[0-9]{1,10}', vehicle):
                raise ValueError('Použijte platné evidenční číslo vozu.')
            if path.endswith('-day'):
                line = params.get('line', [''])[0].strip().upper()
                order = params.get('order', [''])[0].strip()
                if len(line) > 40 or (line and not re.fullmatch(DISPATCH_LINE, line)) or (order and not re.fullmatch(r'[0-9]{1,3}', order)):
                    raise ValueError('Použijte platnou linku a pořadí.')
                function = 'idriver_tram_observed_day'
                query = dict(wanted_day=day, wanted_line=line, wanted_order=order, wanted_vehicle=vehicle)
            else:
                trip = params.get('trip', [''])[0]
                started = datetime.fromisoformat(params.get('start', [''])[0])
                if not 0 < len(trip) <= 150 or not re.fullmatch(r'[0-9]{1,10}', vehicle) or started.tzinfo is None:
                    raise ValueError('Použijte platnou jízdu.')
                function = 'idriver_tram_observed_source' if path.endswith('-source') else 'idriver_tram_observed_trip'
                query = dict(wanted_day=day, wanted_trip=trip, wanted_vehicle=vehicle, wanted_start=started.isoformat())
            try:
                rows = supabase_json(SUPABASE_URL + '/rest/v1/rpc/' + function,
                                     {'apikey': AUTH_SECRET, 'Content-Type': 'application/json'}, query, 'POST')
            except HTTPError as error:
                details = json.loads(error.read() or '{}') if error.headers.get_content_type() == 'application/json' else {}
                if details.get('code') == '57014':
                    return send('503 Service Unavailable', {'error': 'Vyhledávání v archivu Golemia překročilo časový limit databáze.'})
                return send('503 Service Unavailable', {'error': 'Archiv Golemia není přístupný. Ověř migraci a nastavení Supabase.'})
            except OSError:
                return send('503 Service Unavailable', {'error': 'Archiv Golemia je dočasně nedostupný.'})
            if path.endswith('-trip'):
                passages = depot_passages(rows)
                timetable = {(stop['id'], stop['sequence']): stop for stop in transit.tram_trip_stops(trip)}
                for row in rows:
                    observed = datetime.fromisoformat(row['observed_at'])
                    last_stop = row.pop('last_stop', None) or {}
                    next_stop = row.pop('next_stop', None) or {}
                    for stop in (last_stop, next_stop):
                        stop_id = stop.get('id')
                        if not stop_id:
                            continue
                        key = (stop_id, stop.get('sequence'))
                        if key not in timetable:
                            timetable[key] = dict(id=stop_id, sequence=key[1],
                                                  name=transit.stop_name_by_id(stop_id) or stop_id,
                                                  **transit.stop_location_by_id(stop_id))
                        entry = timetable[key]
                        for event in ('arrival', 'departure'):
                            if stop.get(event + '_time'):
                                entry.setdefault('planned_' + event, stop[event + '_time'])
                            if stop is last_stop:
                                actual = observed_stop_time(stop, event, observed)
                                if actual is not None:
                                    entry[event] = actual.isoformat()
                stops = sorted(timetable.values(), key=lambda stop: stop['sequence'] or 0)
                shape = transit.tram_trip_shape(trip)
                segments, gaps = transit.tram_observed_track(rows) if len(shape) < 2 else ([], 0)
                return send('200 OK', {'records': rows, 'depot_passages': passages,
                                       'shape': shape, 'track_segments': segments, 'track_gaps': gaps,
                                       'timetable': stops})
            collector = None
            if path.endswith('-day'):
                try:
                    collector = supabase_json(SUPABASE_URL + '/rest/v1/rpc/idriver_tram_collection_status',
                                              {'apikey': AUTH_SECRET, 'Content-Type': 'application/json'}, {}, 'POST')
                except OSError:
                    pass
            return send('200 OK', {'records': rows, 'collector': collector})
        if path == '/api/tram-dispatch' and method == 'GET':
            require('trams.view')
            params = parse_qs(environ.get('QUERY_STRING', ''))
            line = re.sub(r'\s*\+\s*', '+', params.get('line', [''])[0].strip().upper())
            order = params.get('order', [''])[0].strip()
            day = date.fromisoformat(params.get('date', [''])[0]).isoformat()
            vehicle = params.get('vehicle', [''])[0].strip()
            if vehicle and not re.fullmatch(r'[0-9]{1,10}', vehicle):
                raise ValueError('Použijte platné evidenční číslo vozu.')
            if len(line) > 40 or (line and not re.fullmatch(DISPATCH_LINE, line)) or (order and not re.fullmatch(r'[0-9]{1,3}', order)):
                raise ValueError('Použijte platnou linku a pořadí.')
            types = {vehicle['number']: vehicle['type'] for vehicle in TRAM_FLEET['vehicles']}
            try:
                records = archive_search(day, line, order, types, vehicle)
                snapshot_date, unavailable_cards, updated_at = archive_status()
                if day > snapshot_date:
                    return send('503 Service Unavailable', {'error': 'Místní archiv Mobilních tabel ještě nebyl aktualizován pro vybrané datum.'})
            except OSError:
                return send('503 Service Unavailable', {'error': 'Archiv Mobilních tabel zatím není k dispozici.'})
            return send('200 OK', {'records': records, 'unavailable_cards': unavailable_cards, 'updated_at': updated_at})
        if path == '/api/tram-details' and method == 'GET':
            require('trams.view')
            number = parse_qs(environ.get('QUERY_STRING', '')).get('vehicle', [''])[0]
            if number not in TRAM_NUMBERS:
                raise ValueError('Použijte vůz z katalogu tramvají.')
            try:
                facts = archive_vehicle_facts(number)
                return send('200 OK', {'facts': list(facts.items()) if facts else tram_details(number, date.today())})
            except OSError:
                return send('503 Service Unavailable', {'error': 'Technické údaje se nepodařilo načíst ze zdroje.'})
        if path == '/api/tram-defects' and method in ('GET', 'POST', 'PUT', 'PATCH', 'DELETE'):
            require('trams.view', 'trams.defects')
            params = parse_qs(environ.get('QUERY_STRING', ''))
            number = params.get('vehicle', [''])[0]
            if number not in TRAM_NUMBERS:
                raise ValueError('Použijte vůz z katalogu tramvají.')
            headers = {'apikey': AUTH_KEY, 'Authorization': 'Bearer ' + token,
                       'Content-Type': 'application/json', 'Prefer': 'return=representation'}
            url = SUPABASE_URL + '/rest/v1/idriver_tram_defects'
            try:
                if method == 'GET':
                    offset = int(params.get('offset', ['0'])[0])
                    if not 0 <= offset <= 100000:
                        raise ValueError('Použijte platnou stránku.')
                    rows = supabase_json(url + f'?vehicle_number=eq.{number}&order=created_at.desc,id.desc&limit=51&offset={offset}', headers)
                    return send('200 OK', {'defects': rows[:50], 'has_more': len(rows) > 50})
                if method in ('POST', 'PUT'):
                    require('trams.report' if method == 'POST' else 'trams.edit')
                    description = json_body(environ).get('description')
                    if not isinstance(description, str) or not 1 <= len(description.strip()) <= 600:
                        raise ValueError('Použijte popis závady o délce 1 až 600 znaků.')
                    fields = {'description': description.strip()}
                    if method == 'POST':
                        supabase_json(url, headers, dict(fields, vehicle_number=number), 'POST')
                        return send('201 Created', {})
                else:
                    require('trams.delete' if method == 'DELETE' else 'trams.resolve')
                    fields = {'resolved': True} if method == 'PATCH' else None
                defect_id = UUID(params.get('id', [''])[0])
                target = url + f'?vehicle_number=eq.{number}&id=eq.{defect_id}'
                if method == 'PATCH':
                    target += '&resolved=eq.false'
                rows = supabase_json(target, headers, fields, 'DELETE' if method == 'DELETE' else 'PATCH')
                if not rows:
                    return send('409 Conflict', {'error': 'Hlášení se mezitím změnilo nebo není dostupné.'})
                return send('200 OK', {})
            except HTTPError as error:
                if error.code == 404:
                    return send('503 Service Unavailable', {'error': 'Evidence závad vyžaduje migraci tram-fleet.sql v Supabase.'})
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

    def refresh_local_feed():
        interval = 6 * 3600
        while True:
            try:
                age = time.time() - transit.DATABASE.stat().st_mtime if transit.DATABASE.exists() else interval
                if age < interval:
                    time.sleep(interval - max(0, age))
                transit.refresh()
            except Exception as error:
                print(f'Aktualizace PID GTFS selhala: {type(error).__name__}', flush=True)
                time.sleep(300)

    threading.Thread(target=refresh_local_feed, daemon=True).start()
    threading.Thread(target=refresh_mobilni_archive,
                     args=(supabase_json, SUPABASE_URL, AUTH_SECRET), daemon=True).start()
    with make_server('127.0.0.1', int(os.getenv('PORT', '8000')), application, server_class=LocalServer) as httpd:
        print(f'iDriver běží na http://127.0.0.1:{httpd.server_port}', flush=True)
        httpd.serve_forever()
