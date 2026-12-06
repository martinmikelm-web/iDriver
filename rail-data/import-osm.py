"""Convert the Overpass response documented in README.md into the iDriver extract."""
import argparse
from collections import Counter, defaultdict
import json
import math
import re
from pathlib import Path


def switch_directions(ways, switch_ids):
    branches = defaultdict(lambda: defaultdict(set))
    for way in ways:
        tags = way['tags']
        direction = {'yes': 1, '-1': -1}.get(tags.get('oneway:tram', tags.get('oneway')))
        if 'oneway:conditional' in tags or 'oneway:tram:conditional' in tags:
            direction = None
        for left, right in zip(way['nodes'], way['nodes'][1:]):
            if left == right:
                continue
            if left in switch_ids:
                branches[left][right].add(direction)
            if right in switch_ids:
                branches[right][left].add(-direction if direction else None)

    result = {}
    for switch_id, neighbors in branches.items():
        if len(neighbors) != 3 or any(values not in ({1}, {-1}) for values in neighbors.values()):
            continue
        outgoing = sum(values == {1} for values in neighbors.values())
        if outgoing == 1:
            result[switch_id] = 'sjezdova'
        elif outgoing == 2:
            result[switch_id] = 'rozjezdova'
    return result


def signal_bearings(ways, signal_ids):
    vectors = defaultdict(list)
    for way in ways:
        for index, node in enumerate(way['nodes']):
            if node not in signal_ids:
                continue
            geometry = way['geometry']
            start = geometry[max(0, index - 1)]
            end = geometry[min(len(geometry) - 1, index + 1)]
            x = (end['lon'] - start['lon']) * math.cos(math.radians(geometry[index]['lat']))
            y = end['lat'] - start['lat']
            length = math.hypot(x, y)
            if length:
                vectors[node].append((x / length, y / length))

    bearings = {}
    for node, tangents in vectors.items():
        x, y = map(sum, zip(*tangents))
        length = math.hypot(x, y)
        if length and all((x * dx + y * dy) / length >= math.cos(math.pi / 6)
                          for dx, dy in tangents):
            bearings[node] = round(math.degrees(math.atan2(x, y))) % 360
    return bearings


def listed_dov_references(paths):
    references = set()
    for path in paths:
        html = path.read_text(encoding='utf-8', errors='replace')
        rows = re.findall(r'<tr\b[^>]*>((?:(?!<tr\b).)*?)</tr>', html, flags=re.I | re.S)
        for row in rows:
            cell = re.match(r'\s*<td\b[^>]*>(.*?)</td>', row, flags=re.I | re.S)
            if not cell or re.search(r'bgcolor\s*=\s*["\']?#ff0000', row, flags=re.I):
                continue
            reference = re.sub(r'<[^>]+>', '', cell[1]).strip().upper()
            if re.fullmatch(r'(?:R\d{2}|\d{3}[LP]?\d?)', reference):
                references.add(reference)
    return references


def convert(source, listed_references=()):
    tracks = {'tram': [], 'subway': []}
    markers = []
    tram_directions = []
    tram_loops = []
    ways = [item for item in source['elements'] if item['type'] == 'way']
    nodes = [item for item in source['elements'] if item['type'] == 'node']
    reference_counts = Counter(item['tags'].get('ref', '').strip().upper() for item in nodes
                               if item['tags']['railway'] == 'switch')
    tram_ways = [way for way in ways if way['tags']['railway'] == 'tram']
    bearings = signal_bearings(tram_ways, {item['id'] for item in nodes if item['tags']['railway'] == 'signal'})
    directions = switch_directions(
        tram_ways,
        {item['id'] for item in nodes if item['tags']['railway'] == 'switch'},
    )
    for way in ways:
        kind = way['tags']['railway']
        if kind in tracks and len(way['geometry']) >= 2:
            tracks[kind].append([[round(p['lat'], 6), round(p['lon'], 6)] for p in way['geometry']])
            if kind == 'tram':
                tags = way['tags']
                direction = {'yes': 1, '-1': -1}.get(tags.get('oneway:tram', tags.get('oneway')), 0)
                if 'oneway:conditional' in tags or 'oneway:tram:conditional' in tags:
                    direction = 0
                tram_directions.append(direction)
                if any('smyčka' in tags.get(key, '').casefold() for key in ('name', 'note', 'wikipedia')):
                    tram_loops.append(len(tram_directions) - 1)

    for item in nodes:
        tags = item['tags']
        kind = tags['railway']
        if kind not in ('switch', 'signal') or (
            kind == 'signal' and (tags.get('railway:signal') == 'speed_limit'
                                  or tags.get('railway:signal:speed_limit:speed'))
        ):
            continue
        marker = {'id': item['id'], 'kind': kind, 'latitude': item['lat'], 'longitude': item['lon']}
        if kind == 'switch':
            marker['switch_code'] = 'V'
            if tags.get('ref'):
                marker['reference'] = tags['ref']
            electric = tags.get('railway:switch:electric')
            if electric in ('yes', 'no'):
                marker['electric'] = electric == 'yes'
            reference = tags.get('ref', '').strip().upper()
            local = tags.get('railway:local_operated', tags.get('railway:switch:local_operated'))
            if local == 'no':
                marker['switch_code'] = 'DOV'
            elif (local != 'yes' and electric != 'no' and reference_counts[reference] == 1
                  and reference in listed_references):
                marker['switch_code'] = 'DOV'
                marker['dov_reference_match'] = True
            note = tags.get('note', '').casefold()
            if note.startswith('sjezdová výhybka'):
                marker['switch_direction'] = 'sjezdova'
            elif note.startswith('rozjezdová výhybka'):
                marker['switch_direction'] = 'rozjezdova'
            elif item['id'] in directions:
                marker['switch_direction'] = directions[item['id']]
                marker['direction_inferred'] = True
        if kind == 'signal' and item['id'] in bearings:
            direction = tags.get('railway:signal:direction')
            if direction in ('forward', 'backward', 'both'):
                marker['signal_bearing'] = (bearings[item['id']] + (180 if direction == 'backward' else 0)) % 360
                if direction == 'both':
                    marker['signal_both'] = True
        markers.append(marker)
    return {'date': source['osm3s']['timestamp_osm_base'][:10], 'tracks': tracks, 'markers': markers, 'tram_directions': tram_directions, 'tram_loops': tram_loops}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('overpass_json', type=Path)
    parser.add_argument('--dov-register', type=Path, action='append', default=[])
    args = parser.parse_args()
    data = convert(json.loads(args.overpass_json.read_text(encoding='utf-8')),
                   listed_dov_references(args.dov_register))
    if not all(data['tracks'].values()) or not data['markers']:
        parser.error('Odpověď Overpass neobsahuje očekávané koleje a značky.')
    output = Path(__file__).with_name('prague-osm.json')
    output.write_text(json.dumps(data, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf-8')
