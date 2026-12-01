# Pražské koleje a návěstidla

Datový podklad © [přispěvatelé OpenStreetMap](https://www.openstreetmap.org/copyright), dostupný pod [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/).

Soubor `prague-osm.json` je výřez OpenStreetMap z 30. 11. 2026. Geometrii tvoří tramvajové a metropolitní koleje v okolí Prahy. Body výhybek a návěstidel jsou omezené na uzly ležící na tramvajových kolejích. Body výslovně označené jako značky rychlostních omezení jsou z výřezu návěstidel vynechané. Souřadnice linií jsou zaokrouhlené na šest desetinných míst.

Dotaz pro Overpass API:

```text
[out:json][timeout:40][bbox:49.94,14.15,50.21,14.74];
way["railway"~"^(tram|subway)$"]->.tracks;
way.tracks["railway"="tram"]->.tram;
node(w.tram)["railway"~"^(switch|signal)$"]->.equipment;
.tracks out geom;
.equipment out body;
```

Pro aktualizaci výřezu uložte výsledek dotazu do souboru a spusťte `python3 rail-data/import-osm.py cesta-k-overpass.json`. Směr se orientačně odvozuje tam, kde tři sousední větve mají jednoznačně zadaný směr `oneway` a tvoří sjezd nebo rozjezd. Směr výslovně uvedený v poznámce OSM má přednost.

Kategorie DOV se přiřadí při výslovném údaji o dálkovém ovládání v OpenStreetMap nebo na základě jednoznačné shody evidenčního čísla s aktivní položkou zveřejněného seznamu Pražské tramvaje. Samotný údaj o elektrickém pohonu nestačí. Záznamy označené v seznamu červeně jako zrušené se vynechávají.

Při obnově stáhněte oba seznamy a předejte je volbou `--dov-register` pro každý stažený soubor.

- [Seznam rádiově ovládaných výhybek](https://www.prazsketramvaje.cz/view.php?cisloclanku=2006041262)
- [Seznam elektricky ovládaných výhybek](https://www.prazsketramvaje.cz/view.php?cisloclanku=2006041261)

U tramvajových návěstidel se šipka odvozuje ze směrového tagu `railway:signal:direction` a orientace přilehlé koleje. Pokud se směry souběžných záznamů rozcházejí nebo tag chybí, šipka se nepřidá.
