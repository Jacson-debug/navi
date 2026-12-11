#!/usr/bin/env python3
"""
Додаткові дані «Наві» з OpenStreetMap — збираються на GitHub (див. .github/workflows/build-extra.yml).

  data/pois.json  — місця для пошуку: станції метро й вокзали, кафе, магазини, аптеки, лікарні,
                    відділення пошти, школи, парки, мости… (лише ті, що мають назву)
  data/lanes.json — смуги руху перед перехрестями (OSM turn:lanes): куди веде кожна смуга
  data/anchors.json — «якорі» для ведення без GPS: світлофори, «лежачі поліцейські», переїзди
                    через колії (залізничні й трамвайні) — точки, де телефон «відчуває» місце

Вхід — уже відфільтровані osmium-tool файли (так у сотні разів швидше, ніж читати всю Україну):
  osmium tags-filter region.pbf nwr/amenity nwr/shop ... -o pois.pbf
  osmium tags-filter region.pbf w/turn:lanes w/turn:lanes:forward w/turn:lanes:backward -o lanes.pbf
  osmium tags-filter region.pbf n/highway=traffic_signals n/crossing=traffic_signals n/traffic_calming \
      n/railway=level_crossing,tram_level_crossing -o anchors.pbf
  python tools/extract_extra.py --pois pois.pbf --lanes lanes.pbf --anchors anchors.pbf --out data

Координати — у тій самій площині, що й граф доріг (tools/prepare_osm.py, опора 50.4501, 30.5234),
тож смуги прив'язуються до вузлів графа напряму, без перебудови карти.
"""
import argparse, json, math, os, sys, time

R = 6371008.8
D2R = math.pi / 180
LAT0, LON0 = 50.4501, 30.5234
BBOX = (49.17, 29.25, 51.56, 32.20)   # Київ + область, як у prepare_osm.py


def xy(lat, lon):
    return ((lon - LON0) * D2R * R * math.cos(lat * D2R), (lat - LAT0) * D2R * R)


def inside(lat, lon):
    return BBOX[0] <= lat <= BBOX[2] and BBOX[1] <= lon <= BBOX[3]


# Види місць: код, підпис у пошуку, вага (менше — вище в списку)
KINDS = [
    ('metro', 'станція метро', 0), ('lrt', 'швидкісний трамвай', 1), ('rail', 'залізнична станція', 1),
    ('bus', 'автостанція', 2), ('air', 'аеропорт', 1), ('bridge', 'міст', 2),
    ('mall', 'ТРЦ', 2), ('market', 'ринок', 3), ('super', 'супермаркет', 3), ('shop', 'магазин', 5),
    ('cafe', 'кафе', 4), ('rest', 'ресторан', 4), ('fast', 'фастфуд', 4), ('bar', 'бар', 5),
    ('pharm', 'аптека', 4), ('hosp', 'лікарня', 2), ('clinic', 'клініка', 3), ('dent', 'стоматологія', 5),
    ('vet', 'ветклініка', 5), ('bank', 'банк', 5), ('np', 'Нова пошта', 3), ('post', 'пошта', 4),
    ('school', 'школа', 4), ('kinder', 'дитсадок', 5), ('uni', 'університет', 3), ('college', 'коледж', 4),
    ('police', 'поліція', 3), ('fire', 'пожежна частина', 4), ('gov', 'установа', 4), ('court', 'суд', 4),
    ('worship', 'храм', 4), ('hotel', 'готель', 4), ('museum', 'музей', 3), ('sight', 'пам’ятка', 3),
    ('theatre', 'театр', 3), ('cinema', 'кінотеатр', 3), ('park', 'парк', 3), ('stadium', 'стадіон', 3),
    ('sport', 'спорткомплекс', 4), ('fitness', 'фітнес', 5), ('carwash', 'автомийка', 5),
    ('service', 'СТО', 5), ('parts', 'автозапчастини', 5), ('parking', 'паркінг', 5),
    ('charge', 'зарядна станція', 5), ('water', 'водойма', 5), ('library', 'бібліотека', 5),
]
KIDX = {k[0]: i for i, k in enumerate(KINDS)}

AMENITY = {
    'cafe': 'cafe', 'restaurant': 'rest', 'fast_food': 'fast', 'bar': 'bar', 'pub': 'bar', 'food_court': 'fast',
    'pharmacy': 'pharm', 'hospital': 'hosp', 'clinic': 'clinic', 'doctors': 'clinic', 'dentist': 'dent',
    'veterinary': 'vet', 'bank': 'bank', 'post_office': 'post', 'school': 'school', 'kindergarten': 'kinder',
    'university': 'uni', 'college': 'college', 'police': 'police', 'fire_station': 'fire', 'townhall': 'gov',
    'courthouse': 'court', 'place_of_worship': 'worship', 'theatre': 'theatre', 'cinema': 'cinema',
    'marketplace': 'market', 'car_wash': 'carwash', 'parking': 'parking', 'charging_station': 'charge',
    'bus_station': 'bus', 'library': 'library', 'community_centre': 'gov', 'arts_centre': 'theatre',
}
SHOP = {'mall': 'mall', 'department_store': 'mall', 'supermarket': 'super', 'car_repair': 'service',
        'car_parts': 'parts', 'tyres': 'service'}
# Підпис для поширених магазинів, щоб у списку було зрозуміло, що це
SHOP_LABEL = {
    'convenience': 'продукти', 'hardware': 'будівельний', 'doityourself': 'будівельний', 'electronics': 'електроніка',
    'mobile_phone': 'телефони', 'clothes': 'одяг', 'shoes': 'взуття', 'bakery': 'пекарня', 'butcher': 'м’ясо',
    'florist': 'квіти', 'kiosk': 'кіоск', 'beauty': 'салон краси', 'hairdresser': 'перукарня', 'optician': 'оптика',
    'alcohol': 'алкоголь', 'pet': 'зоотовари', 'books': 'книги', 'furniture': 'меблі', 'cosmetics': 'косметика',
    'chemist': 'побутова хімія', 'toys': 'іграшки', 'sports': 'спорттовари', 'car': 'автосалон',
    'greengrocer': 'овочі', 'confectionery': 'солодощі', 'jewelry': 'ювелірний', 'gift': 'подарунки',
}
TOURISM = {'hotel': 'hotel', 'hostel': 'hotel', 'motel': 'hotel', 'guest_house': 'hotel', 'museum': 'museum',
           'attraction': 'sight', 'zoo': 'sight', 'theme_park': 'sight', 'gallery': 'museum'}
LEISURE = {'park': 'park', 'stadium': 'stadium', 'sports_centre': 'sport', 'fitness_centre': 'fitness',
           'water_park': 'sport', 'ice_rink': 'sport', 'garden': 'park'}


def is_np(t):
    s = ' '.join((t.get('brand') or '', t.get('operator') or '', t.get('name') or '')).lower()
    return 'нова пошта' in s or 'nova poshta' in s or 'novaposhta' in s


def classify(t):
    """Повертає (код виду, підпис-уточнення) або None."""
    g = t.get
    rw, pt, st = g('railway'), g('public_transport'), g('station')
    if (rw == 'station' or pt == 'station') and (st == 'subway' or g('subway') == 'yes'):
        return 'metro', ''
    if (rw == 'station' or pt == 'station') and (st == 'light_rail' or g('light_rail') == 'yes'):
        return 'lrt', ''
    if rw in ('station', 'halt') and st not in ('subway', 'light_rail', 'funicular', 'monorail'):
        return 'rail', ('зупинна платформа' if rw == 'halt' else '')
    if g('aeroway') == 'aerodrome' and (g('iata') or g('aerodrome') == 'international'):
        return 'air', ''
    a = g('amenity')
    if a in ('post_office',) and is_np(t):
        return 'np', ''
    if a == 'parcel_locker' or a == 'vending_machine':
        return None   # поштомати й автомати — тисячі однакових, у пошуку заважають
    if a in AMENITY:
        return AMENITY[a], ''
    s = g('shop')
    if s:
        if is_np(t) and s in ('outpost', 'courier', 'yes'):
            return 'np', ''
        if s in SHOP:
            return SHOP[s], ''
        if s in ('vacant', 'no'):
            return None
        return 'shop', SHOP_LABEL.get(s, '')
    tr = g('tourism')
    if tr in TOURISM:
        return TOURISM[tr], ''
    lv = g('leisure')
    if lv in LEISURE:
        return LEISURE[lv], ''
    h = g('historic')
    if h in ('monument', 'memorial', 'castle', 'church', 'monastery', 'building', 'archaeological_site', 'fort'):
        return 'sight', ''
    hc = g('healthcare')
    if hc in ('hospital',):
        return 'hosp', ''
    if hc in ('clinic', 'doctor', 'centre', 'laboratory'):
        return 'clinic', ''
    if g('office') == 'government':
        return 'gov', ''
    if g('man_made') == 'bridge':
        return 'bridge', ''
    if g('natural') == 'water' and g('water') in ('lake', 'pond', 'reservoir', 'oxbow', 'lagoon'):
        return 'water', ''
    return None


def poi_name(t, kind):
    n = t.get('name:uk') or t.get('name') or ''
    if kind == 'np':
        ref = t.get('ref') or t.get('branch') or ''
        ref = ref.lstrip('№#').strip()
        if ref and ref.isdigit():
            return f'Нова пошта №{ref}'
        if not n:
            return 'Нова пошта'
    if kind == 'bridge':
        n = t.get('bridge:name:uk') or t.get('bridge:name') or n
    return n.strip()


def addr(t):
    st, hn = t.get('addr:street'), t.get('addr:housenumber')
    if st and hn:
        return f'{st}, {hn}'
    return ''


try:
    import osmium
    BaseHandler = osmium.SimpleHandler
except ImportError:          # дозволяє перевіряти логіку без бібліотеки (тести)
    osmium = None
    BaseHandler = object


class PoiHandler(BaseHandler):
    def __init__(self):
        if osmium:
            super().__init__()
        self.out = []          # (x, y, name, kind, sub)
        self.errors = 0

    def _add(self, t, lat, lon):
        if not inside(lat, lon):
            return
        c = classify(t)
        if not c:
            return
        kind, label = c
        name = poi_name(t, kind)
        if not name:
            return
        if kind == 'bridge' and 'міст' not in name.lower() and 'bridge' not in name.lower():
            name = 'міст ' + name
        sub = '; '.join(v for v in (label, addr(t)) if v)
        x, y = xy(lat, lon)
        self.out.append((round(x), round(y), name[:60], kind, sub[:60]))

    def node(self, n):
        try:
            if len(n.tags) == 0 or not n.location.valid():
                return
            self._add(n.tags, n.location.lat, n.location.lon)
        except Exception:
            self.errors += 1

    def way(self, w):
        # замкнені контури приходять ще й як area(), тут лише відкриті лінії (мости-дороги)
        try:
            t = w.tags
            if w.is_closed():
                return
            name = t.get('bridge:name:uk') or t.get('bridge:name') or ''
            if not name and t.get('bridge') and t.get('highway') and 'міст' in (t.get('name') or '').lower():
                name = t.get('name')
            if not name and t.get('man_made') != 'bridge':
                return
            pts = [(nd.location.lat, nd.location.lon) for nd in w.nodes if nd.location.valid()]
            if not pts:
                return
            lat, lon = pts[len(pts) // 2]
            tags = {'man_made': 'bridge', 'name': name or (t.get('name') or '')}
            self._add(tags, lat, lon)
        except Exception:
            self.errors += 1

    def area(self, a):
        try:
            t = a.tags
            if len(t) == 0:
                return
            if classify(t) is None:
                return
            sx = sy = 0.0
            k = 0
            for ring in a.outer_rings():
                for nd in ring:
                    if nd.location.valid():
                        sx += nd.location.lat; sy += nd.location.lon; k += 1
                break   # зовнішнього кільця досить для точки на карті
            if k:
                self._add(t, sx / k, sy / k)
        except Exception:
            self.errors += 1


HIGHWAYS = {
    'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
    'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'unclassified',
    'residential', 'living_street', 'service', 'road',
}


class LaneHandler(BaseHandler):
    """Смуги: turn:lanes діє в кінці лінії (перед перехрестям), :backward — на її початку."""
    def __init__(self):
        if osmium:
            super().__init__()
        self.out = []
        self.errors = 0

    def way(self, w):
        try:
            t = w.tags
            if t.get('highway') not in HIGHWAYS:
                return
            tl, tf, tb = t.get('turn:lanes'), t.get('turn:lanes:forward'), t.get('turn:lanes:backward')
            if not (tl or tf or tb):
                return
            pts = [(nd.location.lat, nd.location.lon) for nd in w.nodes if nd.location.valid()]
            self.add_way(pts, t.get('oneway'), tl, tf, tb)
        except Exception:
            self.errors += 1

    def add_way(self, pts, oneway, tl, tf, tb):
        if len(pts) < 2:
            return
        rev = oneway == '-1'
        fwd = tf or (tl if not rev else None)
        bwd = tb or (tl if rev else None)
        if fwd:
            self._add(pts, fwd)
        if bwd:
            self._add(pts[::-1], bwd)

    def _add(self, pts, val):
        jl = pts[-1]
        if not inside(*jl):
            return
        J = xy(*jl)
        P = None
        for i in range(len(pts) - 2, -1, -1):
            Q = xy(*pts[i])
            if math.hypot(Q[0] - J[0], Q[1] - J[1]) >= 20:
                P = Q
                break
        if P is None:
            P = xy(*pts[0])
        if math.hypot(P[0] - J[0], P[1] - J[1]) < 3:
            return
        val = val.strip()
        if not val or len(val) > 120:
            return
        self.out.append((round(J[0], 1), round(J[1], 1), round(P[0], 1), round(P[1], 1), val))


# Якорі: 1 — світлофор (авто стоїть перед ним), 2 — «лежачий поліцейський» / штучна нерівність,
# 3 — переїзд через колії (залізниця, трамвай)
CALMING = {'bump', 'hump', 'table', 'cushion', 'yes', 'rumble_strip', 'dip', 'double_dip'}


class AnchorHandler(BaseHandler):
    def __init__(self):
        if osmium:
            super().__init__()
        self.out = []
        self.errors = 0
        self.by = {1: 0, 2: 0, 3: 0}

    def node(self, n):
        try:
            if not n.location.valid():
                return
            t = n.tags
            lat, lon = n.location.lat, n.location.lon
            if not inside(lat, lon):
                return
            k = 0
            if t.get('highway') == 'traffic_signals' or t.get('crossing') == 'traffic_signals':
                k = 1
            elif t.get('railway') in ('level_crossing', 'tram_level_crossing'):
                k = 3
            elif t.get('traffic_calming') in CALMING:
                k = 2
            if not k:
                return
            x, y = xy(lat, lon)
            self.out.append((round(x, 1), round(y, 1), k))
            self.by[k] += 1
        except Exception:
            self.errors += 1


def write_anchors(anc, path):
    # дублікати (той самий вид у межах 3 м) — один раз
    seen, out = set(), []
    for a in sorted(anc):
        key = (round(a[0] / 3), round(a[1] / 3), a[2])
        if key in seen:
            continue
        seen.add(key); out.append(a)
    data = {'v': 1, 'built': time.strftime('%Y-%m-%d'), 'origin': [LAT0, LON0],
            'kinds': ['', 'світлофор', 'нерівність', 'переїзд'],
            'x': [a[0] for a in out], 'y': [a[1] for a in out], 'k': [a[2] for a in out]}
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, separators=(',', ':'))
    return len(out)


def dedup(pois):
    """Та сама назва й вид ближче 80 м — це одне місце (точка + контур будівлі)."""
    cell = {}
    out = []
    for p in sorted(pois, key=lambda p: (KIDX[p[3]], -len(p[4]))):
        x, y, name, kind, sub = p
        key = (name.lower(), kind)
        gx, gy = int(x // 200), int(y // 200)
        dup = False
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for q in cell.get((gx + dx, gy + dy, key), ()):
                    if math.hypot(q[0] - x, q[1] - y) < 80:
                        dup = True; break
                if dup: break
            if dup: break
        if dup:
            continue
        cell.setdefault((gx, gy, key), []).append((x, y))
        out.append(p)
    return out


def trim(pois, limit):
    """Якщо місць забагато для телефона — спершу відкидаємо дрібні види далеко від Києва."""
    if len(pois) <= limit:
        return pois
    scored = sorted(pois, key=lambda p: KINDS[KIDX[p[3]]][2] * 20000 + math.hypot(p[0], p[1]))
    return scored[:limit]


def write_pois(pois, path):
    pois = sorted(pois, key=lambda p: (KIDX[p[3]], p[2]))
    data = {
        'v': 1, 'built': time.strftime('%Y-%m-%d'), 'origin': [LAT0, LON0],
        'kinds': [[k, lbl, rank] for k, lbl, rank in KINDS],
        'x': [p[0] for p in pois], 'y': [p[1] for p in pois], 'k': [KIDX[p[3]] for p in pois],
        'n': [p[2] for p in pois], 's': [p[4] for p in pois],
    }
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, separators=(',', ':'))
    return len(pois)


def write_lanes(lanes, path):
    # однакові записи (лінія розбита на шматки з тими самими смугами) — один раз
    seen, out = set(), []
    for l in lanes:
        k = (round(l[0]), round(l[1]), round(l[2] / 5), round(l[3] / 5), l[4])
        if k in seen:
            continue
        seen.add(k); out.append(l)
    data = {'v': 1, 'built': time.strftime('%Y-%m-%d'), 'origin': [LAT0, LON0],
            'jx': [l[0] for l in out], 'jy': [l[1] for l in out], 'px': [l[2] for l in out],
            'py': [l[3] for l in out], 'v_': [l[4] for l in out]}
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, separators=(',', ':'))
    return len(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--pois', help='PBF з місцями (після osmium tags-filter)')
    ap.add_argument('--lanes', help='PBF з turn:lanes (після osmium tags-filter)')
    ap.add_argument('--anchors', help='PBF зі світлофорами, нерівностями й переїздами (після osmium tags-filter)')
    ap.add_argument('--out', default='data')
    ap.add_argument('--limit', type=int, default=90000, help='найбільше місць у файлі')
    ap.add_argument('--report', default=None)
    a = ap.parse_args()
    if osmium is None:
        print('Потрібен пакет osmium:  pip install osmium'); sys.exit(1)
    os.makedirs(a.out, exist_ok=True)
    rep = []
    if a.pois:
        t0 = time.time()
        h = PoiHandler()
        h.apply_file(a.pois, locations=True)
        raw = len(h.out)
        pois = trim(dedup(h.out), a.limit)
        n = write_pois(pois, os.path.join(a.out, 'pois.json'))
        by = {}
        for p in pois:
            by[p[3]] = by.get(p[3], 0) + 1
        top = ', '.join(f'{k} {v}' for k, v in sorted(by.items(), key=lambda kv: -kv[1]))
        size = os.path.getsize(os.path.join(a.out, 'pois.json')) / 1e6
        rep.append(f'місця: {n} (сирих {raw}, помилок {h.errors}), {size:.1f} МБ, {time.time() - t0:.0f} с — {top}')
        metro = [p[2] for p in pois if p[3] == 'metro']
        rep.append(f'станцій метро: {len(metro)}: ' + ', '.join(sorted(set(metro))[:80]))
    if a.lanes:
        t0 = time.time()
        h = LaneHandler()
        h.apply_file(a.lanes, locations=True)
        n = write_lanes(h.out, os.path.join(a.out, 'lanes.json'))
        size = os.path.getsize(os.path.join(a.out, 'lanes.json')) / 1e6
        rep.append(f'смуги: {n} перехресть-підходів (помилок {h.errors}), {size:.2f} МБ, {time.time() - t0:.0f} с')
    if a.anchors:
        t0 = time.time()
        h = AnchorHandler()
        h.apply_file(a.anchors, locations=False)
        n = write_anchors(h.out, os.path.join(a.out, 'anchors.json'))
        size = os.path.getsize(os.path.join(a.out, 'anchors.json')) / 1e6
        rep.append(f'якорі: {n} (світлофорів {h.by[1]}, нерівностей {h.by[2]}, переїздів {h.by[3]}; помилок {h.errors}), '
                   f'{size:.2f} МБ, {time.time() - t0:.0f} с')
    for r in rep:
        print(r)
    if a.report:
        with open(a.report, 'a', encoding='utf-8') as f:
            f.write('\n'.join(rep) + '\n')


if __name__ == '__main__':
    main()
