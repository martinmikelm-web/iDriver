import argparse
import getpass
import os
from urllib.error import HTTPError

import transit
from server import AUTH_SECRET, AUTH_URL, MIN_PASSWORD_LENGTH, account_payload, account_role, auth, login_email

parser = argparse.ArgumentParser()
commands = parser.add_subparsers(dest='command', required=True)
feed = commands.add_parser('import-feed')
feed.add_argument('zip', nargs='?')
user = commands.add_parser('create-user')
user.add_argument('identifier', nargs='?')
user.add_argument('--admin', action='store_true')
user.add_argument('--name', default='')
args = parser.parse_args()

if args.command == 'import-feed':
    if os.getenv('RENDER') == 'true':
        from roster_ocr_linux import prepare_models
        prepare_models()
    if args.zip:
        transit.import_feed(args.zip)
    else:
        transit.refresh()
    print(f'Jízdní řády načteny do {transit.DATABASE}.')
else:
    if not AUTH_URL.startswith('https://') or not AUTH_SECRET.startswith('sb_secret_'):
        parser.error('Nastavte HTTPS SUPABASE_URL a SUPABASE_SECRET_KEY.')
    identifier = args.identifier or getpass.getpass('Uživatelské jméno nebo osobní číslo: ')
    try:
        login_email(identifier)
    except ValueError as error:
        parser.error(str(error))
    role = account_role(identifier)
    print('Typ účtu: ' + ('Zaměstnanec DPP' if role == 'employee' else 'Běžný uživatel'))
    password = getpass.getpass(f'Heslo (alespoň {MIN_PASSWORD_LENGTH} znaků): ')
    if len(password) < MIN_PASSWORD_LENGTH or password != getpass.getpass('Heslo znovu: '):
        parser.error(f'Hesla se musí shodovat a mít alespoň {MIN_PASSWORD_LENGTH} znaků.')
    try:
        payload = account_payload(identifier, password, args.name, admin=args.admin)
        auth('/admin/users', body=payload, admin=True)
        print('Účet byl vytvořen.')
    except ValueError as error:
        parser.error(str(error))
    except HTTPError as error:
        parser.exit(1, f'Vytvoření účtu selhalo (HTTP {error.code}). Zkontrolujte klíč a duplicitu účtu.\n')
