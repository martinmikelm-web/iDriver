# iDriver · Praha

Samostatná česká webová aplikace pro vyhledávání pražských linek. Rozhraní používá vlastní logo a vizuální styl. Projekt je nezávislý na DPP.

## Spuštění ve VS Code

Otevřete složku `iDriver` ve VS Code. Projekt vyžaduje Python 3.9 nebo novější. V nabídce **Terminal → Run Task** spusťte **iDriver: spustit lokálně** a v prohlížeči otevřete [127.0.0.1:8000](http://127.0.0.1:8000).

Máte-li Node.js a npm, stačí z kořenové složky spustit `npm run dev`. Instalace přes `npm install` není potřeba.

Spuštění bez npm:

```sh
python3 manage.py import-feed
python3 server.py
```

Pokud už máte stažený [oficiální archiv PID](https://data.pid.cz/PID_GTFS.zip), použijte `python3 manage.py import-feed /cesta/PID_GTFS.zip`. Při lokálním vývoji import opakujte pro novější jízdní řády.

## Supabase a uživatelské účty

1. V projektu Supabase zapněte přihlašování přes e-mail a vypněte veřejné zakládání účtů. Aplikace používá Supabase Auth přes HTTPS.
2. Nastavte `SUPABASE_URL` a `SUPABASE_PUBLISHABLE_KEY` v prostředí nebo v lokálním souboru `.env` vedle `server.py`. Používejte zápis `NÁZEV=hodnota` bez uvozovek. Proměnné prostředí mají přednost.
3. V soukromém lokálním prostředí správce nastavte navíc nový serverový klíč `SUPABASE_SECRET_KEY` a spusťte `python3 manage.py create-user`. Skript si vyžádá identifikátor a heslo.
4. Každému účtu při založení přiřaďte jeden identifikátor. Uživatelské jméno musí obsahovat alespoň jeden nečíselný znak. Čistě číselný identifikátor je vyhrazen zaměstnaneckému účtu. Zachovejte případné úvodní nuly. Správcovský skript uloží typ účtu do chráněných metadat Supabase. Rozhraní zobrazuje štítek „Zaměstnanec DPP“ po dobu přihlášení zaměstnance. Supabase dostane odvozenou technickou e-mailovou adresu. Osobní číslo je přihlašovací identifikátor spravovaný správcem aplikace. Aplikace ho neověřuje v personálním systému DPP. Případný reset hesla řeší správce přes Supabase Auth.

Pro spuštění aplikace stačí publishable klíč. Správcovský klíč používejte pouze pro správu účtů. Hesla a klíče neukládejte do repozitáře. Relace používá HttpOnly cookie s životností přístupového tokenu. Po vypršení se uživatel přihlásí znovu.

## Render

1. Uložte projekt do vlastního repozitáře a v Renderu vytvořte Blueprint z `render.yaml`.
2. Při nastavení vyplňte `SUPABASE_URL` a `SUPABASE_PUBLISHABLE_KEY`.
3. Při sestavení se stáhnou jízdní řády PID a připraví se SQLite databáze. Pro ručně vytvořenou službu nastavte Build Command na `pip install -r requirements.txt && python manage.py import-feed` a Start Command na `python run_render.py`. Běžící služba aktualizuje data každých šest hodin, při chybě každých pět minut. Stav samotného serveru je dostupný na `/health`.

Pro živou polohu vozů nastavte v prostředí Renderu `GOLEMIO_API_KEY`. Správa účtů vyžaduje `SUPABASE_SECRET_KEY`.

## Co pokrývají data

- Jízdní řády tvoří celý dostupný výběr tramvají, autobusů, trolejbusů a metra ve zdroji PID, včetně regionálních spojů a jiných dopravců, které lze vyhledat názvem dopravce. Výběr data respektuje provozní kalendář, přidané a zrušené spoje. Časy označené např. `25:10` patří k následujícímu kalendářnímu dni v rámci zvoleného provozního dne.
- Detail vybere hlavní trasu podle četnosti spojů v daný den. Pokud jezdí mezi stejnými konečnými i opačným směrem, lze směr přepnout. Rozsah dat určuje stažený archiv a výběr data je omezený jeho platností. Po otevření se používá aktuální kalendářní den v časovém pásmu Europe/Prague. Zdroj jízdních řádů je [PID (ROPID a IDSK), CC BY](https://pid.cz/o-systemu/opendata/). iDriver z dat vybírá hlavní trasu podle četnosti spojů. Změny aplikace zachytí po publikaci do jízdních řádů PID. Rozhraní zobrazuje plánovaný provoz. Interaktivní mapa trasy používá podklad [OpenStreetMap](https://www.openstreetmap.org/copyright) a vyžaduje připojení k internetu.
- Kolejové tratě vycházejí z [OpenStreetMap](https://www.openstreetmap.org/copyright), licence ODbL. Úpravy výřezu a doplňující zdroje jsou popsané v `rail-data/README.md`. Pro ověření a doplnění úplné služební sítě včetně neveřejných kolejí, výhybek a vozoven je potřeba autorizovaný podklad DPP.

Jízdní řády © PID / ROPID a IDSK. [Otevřená data PID](https://pid.cz/o-systemu/opendata/)

Datový podklad © IPR Praha. [Mapová služba kolejové dopravy](https://gs-pub.praha.eu/arcgis/rest/services/dop/mestska_kolejova_doprava/MapServer)

## Správa účtů

V záložce **Můj účet** jsou údaje přihlášeného uživatele. Záložka **Uživatelské účty** je dostupná správcům. Účty vytvořené starší verzí mohou mít prázdné jméno a přihlašovací identifikátor, protože tyto údaje původní verze do chráněných metadat neukládala.

Pro správu skutečných účtů založte prvního správce pomocí `python3 manage.py create-user --admin`. Na backendu nastavte `SUPABASE_SECRET_KEY` jako neveřejnou proměnnou prostředí. Na Renderu ji přidejte v nastavení služby. Běžným uživatelům pro přihlášení dál stačí běžná konfigurace Auth. V záložce **Uživatelské účty** může správce zobrazit účty, založit běžný nebo zaměstnanecký účet, změnit jeho údaje či heslo a po potvrzení účet trvale smazat. Smazání právě přihlášeného účtu je blokováno. Správcovské oprávnění se přiděluje výhradně správcovským skriptem.


## Značky kolejových tratí

V projektu Supabase otevřete **SQL Editor** a spusťte celý soubor `supabase/rail-markers.sql`. Vytvoří tabulku pro společné ruční značky a nastaví pravidla přístupu. Přihlášené účty iDriver mohou značky zobrazovat, přidávat a upravovat. Ruční značku může smazat její autor. Správcovský klíč se k práci se značkami nepoužívá.

V záložce **Kolejové tratě** zvolte **Přidat značku**, vyberte druh a klikněte na místo na mapě. Podklad tvoří OpenStreetMap s vektorovým vedením tramvajových kolejí a metra z výřezu ve složce `rail-data/`. Značky výhybek a návěstidel z tohoto výřezu se zobrazují po přiblížení. Ruční značky jsou viditelně označené jako uživatelské záznamy.

U existující tabulky použijte migraci `supabase/rail-dov.sql`. Sjednotí starší značky do kategorie DOV a povolí ukládání nových DOV. Na mapě ji označuje modrý okraj barevné značky výhybky.

U existující tabulky použijte `supabase/rail-signal-direction.sql`. Nová čočka se při zakreslení přichytí na kolej a vyžaduje potvrzení směru šipkou. Záznamy bez doloženého směru lze zobrazit volitelně.


U existující tabulky spusťte `supabase/rail-editing.sql`. Migrace obsahuje také starší rozšíření pro kód DOV a směr čoček. Uživatel zapíná vrstvy samostatně; volba se pamatuje v daném prohlížeči. Úprava stažené značky vytvoří v Supabase společný přepis pro stejné evidenční ID OpenStreetMap a zachová původní výřez. Rychlostní úsek se po výběru začátku a konce vyznačí po navazujících tramvajových kolejích. Starší bodovou rychlost lze doplnit výběrem obou konců přes **Upravit**.

Pro stav **Online / Offline** spusťte `supabase/account-presence.sql`. Otevřené záložky iDriver hlásí aktivitu přibližně každých 30 sekund. Účet je offline, pokud se žádná jeho záložka neozvala 90 sekund. Přehled ostatních účtů je dostupný pouze správcům.

## Role a oprávnění

V Supabase SQL Editoru spusťte `supabase/permissions.sql` po nastavení kolejových značek a stavu Online / Offline. Pokud později doinstalujete některou z těchto migrací, spusťte `permissions.sql` znovu.

- V **Uživatelské účty → Přehled účtů → Upravit** vyberte roli a stiskněte **Uložit roli**. Při založení účtu se zvolená role uloží společně s účtem. Vlastní roli správce nelze odebrat.
- V **Uživatelské účty → Oprávnění** nastavte funkce pro role **Zaměstnanec** a **Uživatel** a uložte výběr. Nastavení platí pro všechny účty dané role. Už otevřené záložky převezmou nové rozložení po obnovení stránky. Serverová oprávnění se kontrolují při každém požadavku.
- Správce má přístup ke všem funkcím. Správa účtů a oprávnění je vyhrazena správci. Přihlášení a odhlášení zůstává dostupné všem. Starší účty převezmou roli podle stávající správy a způsobu přihlášení, dokud správce roli nezmění.

Novou funkci přidejte do `permissions.json` s unikátním klíčem, českým názvem, skupinou a výchozími rolemi. Stejný klíč použijte na ovládacím prvku a ve všech serverových operacích, které jej obsluhují. Záložka Oprávnění funkci načte z registru automaticky. Pokud funkce poskytuje přímý přístup přes Supabase, doplňte také kontrolu v příslušném SQL.

## Archiv vypravení tramvají

Mobilní tabla dodávají karty vozů a archiv vypravení. Běžící lokální server i Render načítají celý veřejný seznam karet přibližně každých 30 minut. Neúspěšný import se zkouší znovu po pěti minutách. Ruční import ve VS Code zůstává dostupný pro diagnostiku.

V Supabase SQL Editoru spusť `supabase/mobilni-tabla.sql`. Server používá `SUPABASE_URL` a `SUPABASE_SECRET_KEY` k uložení a obnovení kopie archivu po restartu. Render Free během uspání obnovu Mobilních tabel neprovádí. Pro sběr z Mobilních tabel i při vypnutém webu musí běžet stejný importér v trvale dostupném prostředí.

### Průběžný archiv Golemia

1. V Supabase Vault vytvoř tajemství `idriver_golemio_key` s hodnotou stávajícího API klíče.
2. V SQL Editoru spusť `supabase/tram-observations.sql`. Úloha běží každou minutu. Výsledek prvního požadavku se zpracuje při druhém průchodu.
3. Pro kontrolu spusť v SQL Editoru:

   ```sql
   select requested_at, finished_at, outcome, observations
   from idriver_collector.requests order by requested_at desc limit 10;
   ```

4. Server iDriveru potřebuje stávající `SUPABASE_URL` a serverový `SUPABASE_SECRET_KEY`. V archivu vypravení vyhledej vybraný den. Zaznamenané jízdy jsou pod samostatným nadpisem Golemio.

Hlášení se ukládají do Supabase i při vypnutém webu. Záznam GPS bodů závisí na pokrytí Golemia a intervalu snímání. Den se odvozuje z pražského data zahájení spoje v Golemiu a záznamy po půlnoci zůstávají u stejného spoje. Úplná hlášení jsou v detailu jízdy dostupná od aktualizace sběru. Skutečné časy zastávek využívají zaznamenanou odchylku příjezdu nebo odjezdu. Sběr nedoplňuje historické mezery ani neověřené výjezdy a zátahy. Při dlouhodobém provozu sleduj velikost tabulky `idriver_collector.tram_positions`.
