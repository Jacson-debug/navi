// Час у дорозі й прибуття, варіанти маршруту, пробки онлайн (TomTom).
// Без інтернету все працює з пам'яті поїздок; з інтернетом і ключем TomTom час уточнюється
// за живими пробками (ті самі дані TomTom, що показує Apple Maps в Україні).

import { angleDiff } from './geo.js';

// Затримка на перехресті, де є вибір дороги (світлофори, пропуск зустрічних), секунди.
// Для ребер, де вже є ваші реальні поїздки, затримку не додаємо — вона вже в записаному часі.
function junctionDelay(g, prev, eid) {
  const node = g.a[eid], outs = g.outEdges(node), back = g.rev[prev];
  let n = 0;
  for (let k = 0; k < outs.length; k++) if (outs[k] !== back) n++;
  if (n < 2) return 0;
  const deg = angleDiff(g.hdg[eid], g.hdg[prev]) * 180 / Math.PI;
  const big = g.cls[prev] >= 5 || g.cls[eid] >= 5;          // tertiary і вище: частіше світлофори
  if (Math.abs(deg) < 30) return big ? 5 : 2;
  if (deg > 0) return big ? 8 : 5;                          // праворуч
  return Math.abs(deg) > 150 ? 25 : big ? 15 : 8;           // ліворуч / розворот
}

// Накопичений час уздовж маршруту: cum[i] — секунд від початку до початку ребра edges[i].
export function routeTimes(g, edges, spd, observed) {
  const n = edges.length, cum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const e = edges[i];
    let t = g.len[e] / Math.max(0.5, spd(e));
    if (i > 0 && !(observed && observed.has(e))) t += junctionDelay(g, edges[i - 1], e);
    cum[i + 1] = cum[i] + t;
  }
  return cum;
}

// Скільки лишилося: з ребра idx, на якому вже проїхали s метрів.
export function remaining(g, R, idx, s) {
  const edges = R.edges, cum = R.cum;
  if (!cum || idx < 0 || idx >= edges.length) return null;
  const e = edges[idx], L = g.len[e] || 1;
  const fr = Math.max(0, Math.min(1, (s || 0) / L));
  const tEdge = cum[idx + 1] - cum[idx];
  let m = L * (1 - fr);
  for (let i = idx + 1; i < edges.length; i++) m += g.len[edges[i]];
  return { sec: cum[edges.length] - cum[idx] - tEdge * fr, m };
}

export function fmtDur(sec) {
  const min = Math.max(1, Math.round(sec / 60));
  if (min < 60) return min + ' хв';
  const h = Math.floor(min / 60), mm = min % 60;
  return h + ' год' + (mm ? ' ' + mm + ' хв' : '');
}
export function fmtClock(ms) {
  const d = new Date(ms);
  return d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0');
}
export function fmtKm(m) {
  return m < 1000 ? Math.round(m / 10) * 10 + ' м' : (m < 20000 ? (m / 1000).toFixed(1) : Math.round(m / 1000)) + ' км';
}

// Частка довжини маршруту r, що збігається з ребрами set (обидва напрямки однієї вулиці — теж збіг).
export function overlap(g, r, set) {
  let same = 0;
  for (const e of r.edges) if (set.has(e) || set.has(g.rev[e])) same += g.len[e];
  return r.length > 0 ? same / r.length : 1;
}

// Перше ребро, яким варіант відрізняється від основного, і середина розбіжної ділянки — для підпису на карті.
export function labelPoint(g, r, mainSet) {
  let i0 = -1, i1 = -1;
  for (let i = 0; i < r.edges.length; i++) {
    const own = !mainSet.has(r.edges[i]);
    if (own && i0 < 0) i0 = i;
    if (own) i1 = i;
    else if (i0 >= 0 && i - i1 > 3) break;
  }
  if (i0 < 0) return null;
  const mid = r.edges[(i0 + i1) >> 1];
  const [ax, ay] = g.nodeXY(g.a[mid]), [bx, by] = g.nodeXY(g.b[mid]);
  return [(ax + bx) / 2, (ay + by) / 2];
}

// ---------- TomTom ----------
const TT_KEY = 'navi.ttkey';
export const ttKey = {
  get() { try { return localStorage.getItem(TT_KEY) || ''; } catch { return ''; } },
  set(v) { try { v ? localStorage.setItem(TT_KEY, v) : localStorage.removeItem(TT_KEY); } catch { } },
};

// Опорні точки маршруту для TomTom: кожен поворот і не рідше ніж раз на ~150 м.
function supportPoints(g, proj, edges, from = 0) {
  const pts = [];
  const push = (node) => { const [x, y] = g.nodeXY(node); const [lat, lon] = proj.toLL(x, y); pts.push({ latitude: +lat.toFixed(6), longitude: +lon.toFixed(6), i: pts.length }); };
  if (from >= edges.length) return pts;
  push(g.a[edges[from]]);
  let acc = 0;
  for (let i = from; i < edges.length; i++) {
    const e = edges[i]; acc += g.len[e];
    const nxt = edges[i + 1];
    const turn = nxt !== undefined && Math.abs(angleDiff(g.hdg[nxt], g.hdg[e])) > 0.3;
    if (nxt === undefined || turn || acc >= 150) { push(g.b[e]); acc = 0; }
  }
  return pts;
}

export class TomTomError extends Error { constructor(msg, code) { super(msg); this.code = code; } }

// Час маршруту з пробками саме по НАШОМУ шляху (TomTom реконструює маршрут за опорними точками).
// Повертає { sec, noTraffic, delay, len, jams:[{i0,i1,mag,kmh,delay,cat}] } — i0/i1 — індекси ребер маршруту.
export async function tomtomRoute(g, proj, edges, { key, from = 0, timeoutMs = 8000 } = {}) {
  if (!key) throw new TomTomError('немає ключа', 'nokey');
  const pts = supportPoints(g, proj, edges, from);
  if (pts.length < 2) throw new TomTomError('замалий маршрут', 'short');
  // вузли маршруту (з індексом ребра) — для перенесення ділянок заторів на наші ребра
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), timeoutMs);
  const a = pts[0], b = pts[pts.length - 1];
  const url = `https://api.tomtom.com/routing/1/calculateRoute/${a.latitude},${a.longitude}:${b.latitude},${b.longitude}/json` +
    `?key=${encodeURIComponent(key)}&traffic=true&travelMode=car&routeType=fastest&sectionType=traffic&computeTravelTimeFor=all&routeRepresentation=polyline`;
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctl.signal, cache: 'no-store',
      body: JSON.stringify({ supportingPoints: pts.map(p => ({ latitude: p.latitude, longitude: p.longitude })) }) });
  } catch (e) {
    throw new TomTomError(e.name === 'AbortError' ? 'немає відповіді' : 'немає мережі', 'net');
  } finally { clearTimeout(tm); }
  if (res.status === 403 || res.status === 401) throw new TomTomError('ключ не прийнято', 'key');
  if (res.status === 429) throw new TomTomError('вичерпано ліміт запитів на сьогодні', 'limit');
  if (!res.ok) throw new TomTomError('помилка ' + res.status, 'http');
  const js = await res.json();
  const rt = js?.routes?.[0];
  if (!rt?.summary) throw new TomTomError('порожня відповідь', 'empty');
  const sm = rt.summary;
  let ourLen = 0; for (let i = from; i < edges.length; i++) ourLen += g.len[edges[i]];
  const out = {
    sec: sm.travelTimeInSeconds, noTraffic: sm.noTrafficTravelTimeInSeconds ?? null,
    delay: sm.trafficDelayInSeconds || 0, len: sm.lengthInMeters, ourLen, jams: [], at: Date.now(), from,
  };
  // TomTom міг піти іншим шляхом (наша вулиця в нього закрита/інакше) — тоді час не про наш маршрут
  out.match = Math.abs(out.len - ourLen) <= Math.max(300, 0.15 * ourLen);
  const P = [];
  for (const leg of rt.legs || []) for (const p of leg.points || []) P.push(p);
  if (P.length && rt.sections) {
    // наші вузли в площині → для кожної точки TomTom шукаємо найближче ребро маршруту, рухаючись уперед
    const nodes = [];
    for (let i = from; i < edges.length; i++) { const [x, y] = g.nodeXY(g.b[edges[i]]); nodes.push([x, y, i]); }
    const near = (k, startJ) => {
      const [x, y] = proj.toXY(P[k].latitude, P[k].longitude);
      let bj = startJ, bd = Infinity;
      for (let j = startJ; j < nodes.length; j++) {
        const d = Math.hypot(nodes[j][0] - x, nodes[j][1] - y);
        if (d < bd) { bd = d; bj = j; }
      }
      return bd < 120 ? bj : -1;
    };
    let j0 = 0;
    for (const s of rt.sections) {
      if (s.sectionType !== 'TRAFFIC') continue;
      const ja = near(s.startPointIndex, Math.max(0, j0 - 5)), jb = ja >= 0 ? near(s.endPointIndex, ja) : -1;
      if (ja < 0 || jb < 0) continue;
      j0 = jb;
      out.jams.push({ i0: nodes[ja][2], i1: nodes[jb][2], mag: s.magnitudeOfDelay ?? 0, kmh: s.effectiveSpeedInKmh ?? null,
        delay: s.delayInSeconds || 0, cat: s.simpleCategory || '' });
    }
  }
  return out;
}

export function jamColor(j) {
  if (j.cat === 'ROAD_CLOSURE' || j.mag === 4) return '#9b111e';
  if (j.mag >= 3) return '#e01b24';
  if (j.mag === 2) return '#ff6b35';
  return '#f5c211';
}
