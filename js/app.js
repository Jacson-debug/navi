// Наві — застосунок. Карта на canvas, датчики, GPS, АЗС зі статусами, маршрут, демо.
import { RoadGraph } from './graph.js';
import { NavEngine } from './engine.js';
import { route, routeAsync, instructions, speedByIdFrom, trafficOverrides, prepareRouting } from './astar.js';
import { createWasmRouter, wasmSupported } from './wasm-route.js';
import { dist, angleDiff } from './geo.js';
import { TrafficMemory, trafficColor, VMAX } from './traffic.js';
import { Buildings, normStreet, shortStreet } from './buildings.js';
import { Voice, turnPhrase, audioSessionInfo, VOICE_MODES, distKey, minutesKey, maneuverOf, MANEUVER_TEXT, MANEUVER_ARROW, laneKey, LANE_TEXT } from './voice.js';
import { Lanes, activeLanes, lanesHtml } from './lanes.js';
import { routeTimes, remaining, fmtDur, fmtClock, fmtKm, overlap, labelPoint, ttKey, tomtomRoute, jamColor } from './eta.js';

const $ = (id) => document.getElementById(id);

// ---------- чорна скринька ----------
// На iPhone немає консолі, а після двох падінь поспіль Safari взагалі не відкриває
// сторінку. Тому записуємо етап запуску в localStorage; якщо минулого разу до «ok»
// не дійшли — цього разу стартуємо в безпечному режимі й кажемо, де впали.
const STAGE_KEY = 'navi.stage', TRAIL_KEY = 'navi.trail', ERR_KEY = 'navi.lasterr';
function stage(name) {
  try {
    localStorage.setItem(STAGE_KEY, name + '@' + Date.now());
    const trail = JSON.parse(localStorage.getItem(TRAIL_KEY) || '[]');
    trail.push(new Date().toTimeString().slice(0, 8) + ' ' + name);
    while (trail.length > 25) trail.shift();
    localStorage.setItem(TRAIL_KEY, JSON.stringify(trail));
  } catch (e) {}
}
function logErr(msg) {
  try {
    const prev = JSON.parse(localStorage.getItem(ERR_KEY) || '[]');
    prev.push(new Date().toTimeString().slice(0, 8) + ' ' + String(msg).slice(0, 300));
    while (prev.length > 10) prev.shift();
    localStorage.setItem(ERR_KEY, JSON.stringify(prev));
  } catch (e) {}
}
addEventListener('error', (e) => logErr((e.message || e.type) + (e.filename ? ` @${e.filename.split('/').pop()}:${e.lineno}` : '')));
addEventListener('unhandledrejection', (e) => logErr('promise: ' + (e.reason?.message || e.reason)));
const prevStage = (() => { try { return localStorage.getItem(STAGE_KEY) || ''; } catch (e) { return ''; } })();
// iOS при закритті через перемикач застосунків НЕ надсилає pagehide, тож один
// «недійшов до ok» — це найчастіше просто закриття, а не падіння. Безпечний режим
// лише після ДВОХ таких запусків поспіль (Safari теж блокує сторінку після двох).
const CRASH_KEY = 'navi.crashes';
let crashCount = 0;
try {
  crashCount = +localStorage.getItem(CRASH_KEY) || 0;
  if (prevStage && !prevStage.startsWith('ok@')) crashCount++; else crashCount = 0;
  localStorage.setItem(CRASH_KEY, String(crashCount));
} catch (e) {}
const crashedLastTime = crashCount >= 2;
const SAFE = /[?&]safe=1/.test(location.search) || crashedLastTime;
function leaveSafeMode() { try { localStorage.setItem(CRASH_KEY, '0'); localStorage.setItem(STAGE_KEY, 'ok@' + Date.now()); } catch (e) {} location.replace(location.pathname); }
function markOk() { stage('ok'); try { localStorage.setItem(CRASH_KEY, '0'); } catch (e) {} }
window.NAVI_SAFE = SAFE;
stage('boot');
// Рушій пошуку маршруту. Рівень 0 — WebAssembly (основний); 1 — запасний JavaScript.
// На iPhone JS-версія циклу A* вбивала Safari (збій JIT), тому основний — WebAssembly. Якщо раптом і він
// уб'є сторінку під час запуску чи пошуку, наступний запуск сам перейде на запасний рівень.
try {
  for (const k of ['navi.routing', 'navi.eco']) localStorage.removeItem(k);          // прапорці старих версій
  let lv = +localStorage.getItem('navi.rlvl') || 0;
  if (localStorage.getItem('navi.winit') === '1' || localStorage.getItem('navi.routing2') === '1') {
    lv = 1; localStorage.setItem('navi.rlvl', '1'); window.NAVI_NO_TRAFFIC = true;
    localStorage.removeItem('navi.winit'); localStorage.removeItem('navi.routing2');
  }
  window.NAVI_RLVL = lv;
} catch { window.NAVI_RLVL = 0; }
const ECO = () => { try { return localStorage.getItem('navi.eco2') === '1'; } catch { return false; } };

// ---------- примусове оновлення коду ----------
// Service worker може «залипнути» на старій версії. Тому: (1) ?reset=1 зносить усі
// кеші коду й реєстрацію SW; (2) сторінка сама звіряє свою версію з сервером і
// пропонує оновитися; (3) кнопка в «⋯» робить те саме вручну.
async function hardReset() {
  try {
    const regs = await navigator.serviceWorker?.getRegistrations?.() || [];
    for (const r of regs) await r.unregister();
    const keys = await caches.keys();
    for (const k of keys) if (!k.startsWith('navi-data')) await caches.delete(k);
  } catch (e) {}
  location.replace(location.pathname + '?v=' + Date.now());
}
if (/[?&]reset=1/.test(location.search)) hardReset();

async function checkServerVersion() {
  try {
    const res = await fetch('index.html?nocache=' + Date.now(), { cache: 'no-store' });
    const txt = await res.text();
    const m = txt.match(/id="ver">([^<]+)</);
    const server = m && m[1].trim(), mine = ($('ver')?.textContent || '').trim();
    window.NAVI_SERVER_VER = server;
    if (server && mine && server !== mine) {
      hint(`Є нова версія ${server} (у вас ${mine}). Оновити: «⋯» → «Оновити код».`);
    }
    return server;
  } catch (e) { return null; }
}
// Чисте закриття чи згортання — це не падіння: позначаємо «ok», щоб наступний
// запуск не пішов у безпечний режим даремно. При справжньому падінні ці події не приходять.
addEventListener('pagehide', () => markOk());
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') markOk(); });
const canvas = $('map'), ctx = canvas.getContext('2d');
const DPR = Math.min(2, window.devicePixelRatio || 1);
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
// «Холодний» пошук маршруту (без оптимізації JIT): на iPhone інакше Safari падає. ?cold=1 — примусово.
const COLD = IS_IOS || /[?&]cold=1/.test(location.search);

// ---------- стан ----------
const S = {
  graph: null, fuel: [], engine: null,
  view: { cx: 0, cy: 0, scale: 1.2 /* px per m */, rotate: false },
  follow: true, showParticles: false,
  routeInfo: null, target: null,
  hereMode: false, searchTab: 'all', hintShown: false,
  fuelStatus: JSON.parse(localStorage.getItem('navi.fuelStatus') || '{}'),
  sensorsOn: false, gpsWatch: null, lastDraw: 0, recording: false,
  traffic: null, showTraffic: true, track: null,
  bld: null, bldLoading: false, places: [], voice: null, lastSpoken: null,
  netTimer: null, netPending: false, lastNetAt: 0, lastFixAt: 0, lastGeoErr: '',
};

// ---------- завантаження даних ----------
async function loadData() {
  hint('Завантажую карту…');
  try {
    const [gb, f] = await Promise.all([fetch('data/graph.bin'), fetch('data/fuel.json')]);
    let graph;
    if (gb.ok) graph = RoadGraph.fromBinary(await gb.arrayBuffer());
    else {
      const gj = await fetch('data/graph.json');
      if (!gj.ok) throw new Error('немає data/graph.bin');
      graph = RoadGraph.fromJSON(await gj.json());
    }
    const fuel = f.ok ? await f.json() : [];
    $('dataInfo').textContent = `${graph.meta?.name || 'карта'}: ${graph.nNodes} вузлів, ${graph.n} доріг, ${fuel.length} АЗС`;
    try { stage('route:alloc'); prepareRouting(graph); stage('route:alloc-ok'); } catch (e) { logErr('alloc: ' + e.message); }
    initWasmRouter(graph);
    hint('');
    S.bldLoading = true;
    // Послідовно, а не паралельно: кожен файл на піку розпакування займає вдвічі
    // більше за себе, і два піки разом на iPhone уже били в стелю пам'яті.
    // Помилку більше не ковтаємо: без будинків не працює пошук адрес і «де я».
    (async () => {
      await loadBuildings();
      try { const r = await fetch('data/places.json'); if (r.ok) { S.places = await r.json(); draw(); } } catch (e) { logErr('places: ' + e.message); }
      await loadExtra();
    })();
    return { graph, fuel, real: true };
  } catch (e) {
    // Краще чесно сказати, що карти немає, ніж підсунути вигадане місто
    $('dataInfo').textContent = 'Карта не завантажилась: ' + e.message;
    hint('Карта не завантажилась. Відкрийте застосунок з інтернетом хоча б раз, щоб він її зберіг.');
    toast('Немає даних карти');
    throw e;
  }
}

// Місця для пошуку (метро, кафе, аптеки…) і смуги на перехрестях — збираються на GitHub (tools/extract_extra.py).
// Немає файлів — просто немає цих можливостей, решта працює.
const normQ = (t) => (t || '').toLowerCase().replace(/[’'`ʼ]/g, '').replace(/ґ/g, 'г');
async function loadExtra() {
  try {
    const r = await fetch('data/pois.json');
    if (r.ok) {
      const d = await r.json();
      S.pois = { n: d.n.length, x: Int32Array.from(d.x), y: Int32Array.from(d.y), k: Uint8Array.from(d.k), name: d.n, sub: d.s,
                 kinds: d.kinds, nn: d.n.map(normQ), built: d.built };
      if (S._res && $('sheetSearch').classList.contains('show')) renderSearch();
    }
  } catch (e) { logErr('pois: ' + e.message); }
  try {
    const r = await fetch('data/lanes.json');
    if (r.ok) { S.lanes = new Lanes(await r.json()); S._laneCache = null; }
  } catch (e) { logErr('lanes: ' + e.message); }
  // Світлофори, нерівності, переїзди — «якорі» для ведення без GPS (рушій ставить точку до світлофора після зупинки)
  try {
    const r = await fetch('data/anchors.json');
    if (r.ok) { S.anchors = await r.json(); if (S.engine) S.engine.setAnchors(S.anchors); }
  } catch (e) { logErr('anchors: ' + e.message); }
}

// WebAssembly-рушій: виділяємо пам'ять і копіюємо в неї граф (≈ 46 МБ) один раз, коли карта вже завантажена.
function initWasmRouter(graph) {
  if (window.NAVI_RLVL >= 1 || !wasmSupported()) { S.wasmState = 'вимкнено'; return; }
  S.wasmState = 'готується';
  S.wasmReady = new Promise((resolve) => {
    setTimeout(async () => {
      try {
        localStorage.setItem('navi.winit', '1');
        S.wasm = await createWasmRouter(graph, { stage: (m) => stage(m) });
        localStorage.removeItem('navi.winit');
        S.wasmState = 'готовий'; stage('wasm:ok');
      } catch (e) {
        try { localStorage.removeItem('navi.winit'); } catch { }
        S.wasm = null; S.wasmState = 'помилка: ' + e.message; logErr('wasm: ' + e.message);
      }
      resolve(S.wasm);
    }, 1500);
  });
}

// Єдина точка пошуку шляху: WebAssembly, а якщо він недоступний — запасний JS.
// ahead — ребро, яким зараз їдемо: маршрут не починаємо з розвороту на ньому, якщо є інший шлях.
async function findRoute(from, to, { maxExpand = 300000, timeoutMs = 9000, ahead = -1 } = {}) {
  const g = S.graph, back = ahead >= 0 ? g.rev[ahead] : -1;
  if (window.NAVI_RLVL < 1 && S.wasmReady) {
    const w = S.wasm || await Promise.race([S.wasmReady, new Promise(r => setTimeout(() => r(null), 4000))]);
    if (w) return wasmLock(() => findRouteWasm(w, g, from, to, maxExpand, timeoutMs, back));
  }
  S.engineUsed = 'JS (запасний)';
  return routeAsync(g, from, to, speedByIdFrom(g, S.traffic, TrafficMemory.slot()), VMAX, { maxExpand, timeoutMs, cold: COLD });
}
// WebAssembly-пошук не можна запускати двічі одночасно (спільні масиви) — черга.
function wasmLock(fn) {
  const prev = S._wl || Promise.resolve();
  let rel; S._wl = new Promise(r => { rel = r; });
  return prev.catch(() => { }).then(fn).finally(rel);
}
async function findRouteWasm(w, g, from, to, maxExpand, timeoutMs, back = -1) {
    {
      S.engineUsed = 'WebAssembly';
      let ov = trafficOverrides(g, S.traffic, TrafficMemory.slot());
      if (back >= 0) { ov = new Map(ov || []); ov.set(back, Math.min(2, g.len[back] / 150)); }   // розворот «коштує» ≈2.5 хв
      // WebAssembly швидкий (300 тис. вузлів ≈ 80 мс): даємо йому всю область — інакше далекі
      // міста (Миронівка, ~120 км дорогою) не знаходились, бо пошук упирався в ліміт.
      maxExpand = Math.max(maxExpand, 1200000);
      let r = w.route(from, to, { vmax: VMAX, maxExpand, ov, timeoutMs });
      r = await r;
      if (r) return r;
      // Не знайшов: другий шанс — без пам'яті пробок (раптом вона щось «закрила»)
      if (ov) { r = await w.route(from, to, { vmax: VMAX, maxExpand, ov: null, timeoutMs }); if (r) { stage('route:ok-no-traffic'); return r; } }
      S.lastFail = `wasm: розкрито ${w.lastExpanded}, ${Math.round(w.lastMs)} мс, з ${from} до ${to}`;
      stage('route:wasm-null:' + w.lastExpanded);
      // і третій — перевірений JS-пошук (холодний) як арбітр
      S.engineUsed = 'JS (арбітр)';
      return routeAsync(g, from, to, speedByIdFrom(g, null, 0), VMAX, { maxExpand, timeoutMs, cold: true });
    }
}

async function loadBuildings(attempt = 1) {
  S.bldLoading = true;
  try {
    stage('bld:fetch');
    const r = await fetch('data/buildings.bin');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    let buf = await r.arrayBuffer();
    stage('bld:parse');
    S.bld = Buildings.fromBinary(buf);
    buf = null;
    $('dataInfo').textContent += `, ${S.bld.count} будинків, ${S.bld.entranceCount} під'їздів`;
    S.bldLoading = false;
    stage('bld:ok');
    draw();
  } catch (e) {
    S.bldLoading = false;
    logErr('buildings: ' + e.message);
    if (attempt < 2) { setTimeout(() => loadBuildings(attempt + 1), 4000); return; }
    toast('Будинки не завантажились — пошук адрес не працюватиме. Деталі в «⋯» → «Журнал»');
  }
}

// ---------- карта ----------
function resize() {
  canvas.width = Math.floor(innerWidth * DPR); canvas.height = Math.floor(innerHeight * DPR);
  canvas.style.width = innerWidth + 'px'; canvas.style.height = innerHeight + 'px';
  draw();
}
addEventListener('resize', resize);

// Азимут (за годинниковою стрілкою від півночі), який дивиться вгору екрана:
// курс авто в режимі «за курсом», інакше — те, що задали двома пальцями (0 = північ).
function viewAngle() { const v = S.view; return (v.rotate && S.engine?.state.xy) ? S.engine.state.heading : (v.rot || 0); }
function worldToScreen(x, y) {
  const v = S.view, w = canvas.width, h = canvas.height;
  let dx = (x - v.cx) * v.scale * DPR, dy = -(y - v.cy) * v.scale * DPR;
  const a = viewAngle();
  if (a) {
    const c = Math.cos(a), s = Math.sin(a);   // обертаємо проти годинникової на a: азимут a опиняється вгорі
    const rx = dx * c + dy * s, ry = -dx * s + dy * c;
    dx = rx; dy = ry;
  }
  const A = anchorPx(w, h);
  return [A[0] + dx, A[1] + dy];
}
// Де на екрані «я» (центр огляду): у вільній від плашок частині карти. Курс угору — низько, щоб бачити
// дорогу попереду; північ угору — зсуваємо проти руху, щоб попереду було більше карти.
function anchorPx(w, h) {
  const a = S.anch;
  return a ? [a[0] * DPR, a[1] * DPR] : [w / 2, h * (S.view.rotate ? PUCK_Y : 0.5)];
}
const FREE = { t: 0, top: 0, bot: 0 };
function freeArea() {
  const now = performance.now();
  if (now - FREE.t > 400) {
    FREE.t = now;
    let top = 0;
    for (const el of document.querySelectorAll('.top > *')) { const r = el.getBoundingClientRect(); if (r.height > 0 && r.width > 0 && r.bottom > top) top = r.bottom; }
    let bot = innerHeight;
    for (const el of document.querySelectorAll('.bottom button')) { const r = el.getBoundingClientRect(); if (r.height > 0) bot = Math.min(bot, r.top); }
    FREE.top = Math.min(top, innerHeight * 0.5); FREE.bot = Math.max(FREE.top + 160, bot);
  }
  return FREE;
}
function updateAnchor(st) {
  const W = innerWidth, H = innerHeight;
  if (!S.anch) S.anch = [W / 2, H * (S.view.rotate ? PUCK_Y : 0.5)];
  if (!S.follow) return;                          // тягнемо карту пальцем — центр не рухаємо
  const F = freeArea(), fh = F.bot - F.top;
  let tx = W / 2, ty;
  if (S.view.rotate) ty = F.top + 0.8 * fh;
  else {
    ty = (F.top + F.bot) / 2;
    if (st && st.xy && st.speed > 2 && st.heading != null) {
      const sh = 0.27 * fh, hd = st.heading;
      tx = Math.max(W * 0.28, Math.min(W * 0.72, W / 2 - Math.sin(hd) * sh * 0.8));
      ty += Math.cos(hd) * sh;
    }
  }
  S.anch[0] += (tx - S.anch[0]) * 0.05; S.anch[1] += (ty - S.anch[1]) * 0.05;
}
function screenToWorld(sx, sy) {
  const v = S.view, w = canvas.width, h = canvas.height;
  const A = anchorPx(w, h);
  let dx = sx * DPR - A[0], dy = sy * DPR - A[1];
  const a = viewAngle();
  if (a) {
    const c = Math.cos(a), s = Math.sin(a);
    const rx = dx * c - dy * s, ry = dx * s + dy * c;
    dx = rx; dy = ry;
  }
  return [v.cx + dx / (v.scale * DPR), v.cy - dy / (v.scale * DPR)];
}

function draw() {
  if (!S.graph) return;
  const g = S.graph, w = canvas.width, h = canvas.height, v = S.view;
  ctx.fillStyle = '#0b0f14'; ctx.fillRect(0, 0, w, h);
  // видима область (з запасом на поворот)
  const halfW = (w / 2) / (v.scale * DPR), halfH = (h / 2) / (v.scale * DPR);
  const R = Math.hypot(halfW, halfH) * 1.1;
  // чим дрібніший масштаб, тим важливіші лише дороги малюємо
  const minLevel = v.scale >= 0.9 ? 1 : v.scale >= 0.35 ? 2 : v.scale >= 0.12 ? 3 : v.scale >= 0.05 ? 4 : 5;
  const box = [v.cx - R, v.cy - R, v.cx + R, v.cy + R];
  const ids = g.cellCount(...box) > 80000 ? g.major : g.edgesInBox(...box, minLevel);
  const nX = g.nodeX, nY = g.nodeY, eA = g.a, eB = g.b;
  const drawEdge = (id) => {
    const a = worldToScreen(nX[eA[id]], nY[eA[id]]), b = worldToScreen(nX[eB[id]], nY[eB[id]]);
    ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
  };
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const lw = Math.max(1, Math.min(10, 6 * v.scale)) * DPR;
  // дороги: спершу дрібні тонкі, потім магістралі товщі
  const widthFor = (lvl) => lvl >= 5 ? lw * 1.6 : lvl >= 4 ? lw * 1.3 : lvl >= 3 ? lw * 1.1 : lvl >= 2 ? lw : lw * 0.6;
  if (ids === g.major) {
    ctx.strokeStyle = '#6f8299'; ctx.lineWidth = Math.max(1, lw); ctx.beginPath();
    for (let i = 0; i < ids.length; i++) drawEdge(ids[i]);
    ctx.stroke();
  } else
  for (let lvl = minLevel; lvl <= 5; lvl++) {
    ctx.strokeStyle = '#1b2430'; ctx.lineWidth = widthFor(lvl) + 2 * DPR; ctx.beginPath();
    for (let i = 0; i < ids.length; i++) if (g.level(ids[i]) === lvl) drawEdge(ids[i]);
    ctx.stroke();
    ctx.strokeStyle = lvl >= 4 ? '#9aaec4' : lvl >= 3 ? '#8195ab' : '#6c7f95'; ctx.lineWidth = widthFor(lvl); ctx.beginPath();
    for (let i = 0; i < ids.length; i++) if (g.level(ids[i]) === lvl) drawEdge(ids[i]);
    ctx.stroke();
  }
  // будинки (контури при наближенні, номери — ще ближче), під'їзди
  if (S.bld && v.scale >= 0.5) {
    const bx0 = v.cx - halfW * 1.2, by0 = v.cy - halfH * 1.2, bx1 = v.cx + halfW * 1.2, by1 = v.cy + halfH * 1.2;
    const B = S.bld, bids = B.buildingsInBox(bx0, by0, bx1, by1);
    ctx.fillStyle = 'rgba(120,135,155,.16)'; ctx.strokeStyle = 'rgba(120,135,155,.35)'; ctx.lineWidth = 1 * DPR; ctx.beginPath();
    for (const i of bids) {
      const o = B.outline(i); if (o.length < 6) continue;
      const p0 = worldToScreen(o[0], o[1]); ctx.moveTo(p0[0], p0[1]);
      for (let k = 2; k < o.length; k += 2) { const p = worldToScreen(o[k], o[k + 1]); ctx.lineTo(p[0], p[1]); }
      ctx.closePath();
    }
    ctx.fill(); ctx.stroke();
    if (v.scale >= 1.4) {
      ctx.fillStyle = '#aab6c4'; ctx.font = `${10 * DPR}px -apple-system,system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (const i of bids) { if (!B.num[i]) continue; const p = worldToScreen(B.x[i], B.y[i]); ctx.fillText(B.num[i], p[0], p[1]); }
      ctx.textBaseline = 'alphabetic';
    }
    if (v.scale >= 2.2) {
      const eids = B.entrancesInBox(bx0, by0, bx1, by1);
      for (const i of eids) {
        const p = worldToScreen(B.ex[i], B.ey[i]);
        ctx.fillStyle = '#ffb020'; ctx.beginPath(); ctx.arc(p[0], p[1], 3 * DPR, 0, 7); ctx.fill();
        if (B.eref[i] && v.scale >= 3) { ctx.fillStyle = '#ffd27a'; ctx.font = `${9 * DPR}px sans-serif`; ctx.textAlign = 'left'; ctx.fillText(B.eref[i], p[0] + 5 * DPR, p[1] + 3 * DPR); }
      }
    }
  }
  // Дрібні вулиці ховаються при віддаленні, але дорога під вами має бути видна завжди.
  // Малюємо навколо позиції круглу «лінзу» з усіма дорогами і підсвічуємо поточне ребро.
  const me = S.engine?.state;
  if (me && me.xy && v.scale >= 0.02) {
    const rr = Math.min(1500, Math.max(250, 90 / v.scale));
    const c = worldToScreen(...me.xy);
    const rpx = rr * v.scale * DPR;
    ctx.save();
    ctx.beginPath(); ctx.arc(c[0], c[1], rpx, 0, 7); ctx.clip();
    const local = g.edgesInBox(me.xy[0] - rr, me.xy[1] - rr, me.xy[0] + rr, me.xy[1] + rr, v.scale < 0.12 ? 2 : 1);
    ctx.strokeStyle = '#55657a'; ctx.lineWidth = Math.max(1.5 * DPR, lw * 0.8); ctx.beginPath();
    for (let i = 0; i < local.length; i++) drawEdge(local[i]);
    ctx.stroke();
    ctx.restore();
    if (me.edge) {
      ctx.strokeStyle = '#8fa3ba'; ctx.lineWidth = Math.max(2.5 * DPR, lw * 1.1); ctx.beginPath();
      drawEdge(me.edge.id); ctx.stroke();
    }
  }
  // пробки з пам'яті поїздок: колір за типовою швидкістю в цю годину, зі зсувом у бік руху
  if (S.traffic && S.showTraffic && S.traffic.hasData) {
    const slot = TrafficMemory.slot();
    const off = Math.max(1.5, lw * 0.35);
    for (let i = 0; i < ids.length * 2; i++) {
      const id = i < ids.length ? ids[i] : g.rev[ids[i - ids.length]];
      if (id < 0) continue;
      const e = g.edge(id);
      const col = trafficColor(S.traffic.ratio(e, slot));
      if (!col) continue;
      const a = worldToScreen(nX[e.a], nY[e.a]), b = worldToScreen(nX[e.b], nY[e.b]);
      const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      const nx = (b[1] - a[1]) / L * off, ny = -(b[0] - a[0]) / L * off; // перпендикуляр праворуч від напрямку руху
      ctx.strokeStyle = col; ctx.lineWidth = Math.max(1.5 * DPR, lw * 0.5); ctx.beginPath();
      ctx.moveTo(a[0] + nx, a[1] + ny); ctx.lineTo(b[0] + nx, b[1] + ny); ctx.stroke();
    }
  }
  // одностороння стрілочка (лише при великому масштабі)
  if (v.scale > 0.6) {
    ctx.fillStyle = '#8fa3ba';
    for (const id of ids) {
      if (g.isTwoWay(id)) continue;
      const e = g.edge(id);
      const m = g.pointOnEdge(e, e.len / 2); const p = worldToScreen(...m);
      const p2 = worldToScreen(...g.pointOnEdge(e, Math.min(e.len, e.len / 2 + 5)));
      const ang = Math.atan2(p2[1] - p[1], p2[0] - p[0]);
      ctx.save(); ctx.translate(p[0], p[1]); ctx.rotate(ang); ctx.beginPath(); ctx.moveTo(4 * DPR, 0); ctx.lineTo(-3 * DPR, 3 * DPR); ctx.lineTo(-3 * DPR, -3 * DPR); ctx.closePath(); ctx.fill(); ctx.restore();
    }
  }
  // назви вулиць
  if (v.scale > 1.6) {
    ctx.fillStyle = '#9fb0c3'; ctx.font = `${11 * DPR}px -apple-system,system-ui,sans-serif`; ctx.textAlign = 'center';
    const seen = new Set();
    for (const id of ids) {
      if (g.nameIdx[id] < 0 || g.len[id] < 60) continue;
      const e = g.edge(id); if (seen.has(e.name + '|' + e.a)) continue; seen.add(e.name + '|' + e.a); seen.add(e.name + '|' + e.b);
      const m = worldToScreen(...g.pointOnEdge(e, e.len / 2)); const p2 = worldToScreen(...g.pointOnEdge(e, e.len / 2 + 5));
      let ang = Math.atan2(p2[1] - m[1], p2[0] - m[0]); if (ang > Math.PI / 2 || ang < -Math.PI / 2) ang += Math.PI;
      ctx.save(); ctx.translate(m[0], m[1]); ctx.rotate(ang); ctx.fillText(e.name, 0, -lw / 2 - 3 * DPR); ctx.restore();
    }
  }
  // інші варіанти — тьмяніше під основним
  if (S.alts && S.routeInfo) {
    S.alts.forEach((r, i) => {
      if (r === S.routeInfo) return;
      ctx.strokeStyle = ALT_COL[i] || '#8aa0bb'; ctx.lineWidth = lw; ctx.globalAlpha = .55; ctx.beginPath();
      for (const eid of r.edges) drawEdge(eid);
      ctx.stroke(); ctx.globalAlpha = 1;
    });
  }
  // маршрут
  if (S.routeInfo) {
    const R = S.routeInfo;
    ctx.strokeStyle = S.alts ? (ALT_COL[S.alts.indexOf(R)] || '#4da3ff') : '#4da3ff'; ctx.lineWidth = lw + 1 * DPR; ctx.globalAlpha = .9; ctx.beginPath();
    for (const eid of R.edges) drawEdge(eid);
    ctx.stroke(); ctx.globalAlpha = 1;
    // затори з TomTom поверх маршруту
    if (R.tt?.jams?.length && Date.now() - R.tt.at < 20 * 60000) {
      ctx.lineWidth = lw; ctx.lineCap = 'round';
      for (const j of R.tt.jams) {
        ctx.strokeStyle = jamColor(j); ctx.beginPath();
        for (let i = Math.max(j.i0, S._routeI || 0); i <= j.i1 && i < R.edges.length; i++) drawEdge(R.edges[i]);
        ctx.stroke();
      }
    }
  }
  // підписи часу на варіантах
  if (S.alts && S.routeInfo) {
    const main = S.routeInfo._set || (S.routeInfo._set = new Set(S.routeInfo.edges));
    const best = Math.min(...S.alts.map(routeSec));
    ctx.font = `600 ${12 * DPR}px -apple-system,system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    S.alts.forEach((r, i) => {
      if (r === S.routeInfo) return;
      const lp = r._lp || (r._lp = labelPoint(g, r, main)); if (!lp) return;
      const p = worldToScreen(lp[0], lp[1]);
      const dt = routeSec(r) - best, s = dt < 60 ? fmtDur(routeSec(r)) : '+' + fmtDur(dt);
      const tw = ctx.measureText(s).width + 12 * DPR, th = 20 * DPR;
      ctx.fillStyle = ALT_COL[i] || '#8aa0bb'; ctx.beginPath(); ctx.roundRect?.(p[0] - tw / 2, p[1] - th / 2, tw, th, 8 * DPR); ctx.fill();
      ctx.fillStyle = '#06111f'; ctx.fillText(s, p[0], p[1]);
    });
    ctx.textBaseline = 'alphabetic';
  }
  // АЗС: здалеку вони заливають карту, тому показуємо лише при достатньому наближенні
  // (а також завжди — позначені вами та поточну ціль).
  const fuelZoom = v.scale >= 0.45;
  ctx.textAlign = 'center';
  for (const f of S.fuel) {
    const st = S.fuelStatus[f.id]?.status;
    const isTarget = S.target && S.target.id === f.id;
    if (!fuelZoom && !st && !isTarget) continue;
    const p = worldToScreen(f.x, f.y);
    if (p[0] < -40 || p[1] < -40 || p[0] > w + 40 || p[1] > h + 40) continue;
    const col = st === 'ok' ? '#3ddc84' : st === 'bad' ? '#ff5a5f' : '#c08a3e';
    const r = (st || isTarget ? 5 : 4) * DPR;
    ctx.fillStyle = col; ctx.beginPath(); ctx.arc(p[0], p[1], r, 0, 7); ctx.fill();
    ctx.strokeStyle = '#0b0f14'; ctx.lineWidth = 1.5 * DPR; ctx.stroke();
    if (v.scale > 1.6) { ctx.fillStyle = col; ctx.font = `${10 * DPR}px sans-serif`; ctx.textBaseline = 'alphabetic'; ctx.fillText(f.brand || f.name || '', p[0], p[1] - r - 4 * DPR); }
    if (isTarget) { ctx.strokeStyle = '#4da3ff'; ctx.lineWidth = 2 * DPR; ctx.beginPath(); ctx.arc(p[0], p[1], r + 6 * DPR, 0, 7); ctx.stroke(); }
  }
  // Приблизне коло від системи, коли точної позиції ще немає
  const hint0 = S.engine?.state.hint;
  if (hint0 && !S.engine.state.xy) {
    const p = worldToScreen(...hint0.xy);
    const rpx = hint0.acc * v.scale * DPR;
    ctx.fillStyle = 'rgba(255,176,32,.10)'; ctx.strokeStyle = 'rgba(255,176,32,.55)'; ctx.lineWidth = 2 * DPR;
    ctx.beginPath(); ctx.arc(p[0], p[1], rpx, 0, 7); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#ffb020'; ctx.beginPath(); ctx.arc(p[0], p[1], 5 * DPR, 0, 7); ctx.fill();
  }
  // ціль (адреса)
  if (S.target && S.target.kind === 'addr') {
    const p = worldToScreen(S.target.x, S.target.y);
    ctx.strokeStyle = '#4da3ff'; ctx.fillStyle = 'rgba(77,163,255,.25)'; ctx.lineWidth = 2 * DPR; ctx.beginPath(); ctx.arc(p[0], p[1], 9 * DPR, 0, 7); ctx.fill(); ctx.stroke();
  }
  // шпилька «їхати сюди»
  if (S.pin) {
    const p = worldToScreen(S.pin.x, S.pin.y);
    ctx.save(); ctx.translate(p[0], p[1]);
    ctx.fillStyle = '#ff4d4d'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2 * DPR;
    ctx.beginPath(); ctx.moveTo(0, 0);
    ctx.bezierCurveTo(-15 * DPR, -18 * DPR, -15 * DPR, -42 * DPR, 0, -42 * DPR);
    ctx.bezierCurveTo(15 * DPR, -42 * DPR, 15 * DPR, -18 * DPR, 0, 0); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(0, -28 * DPR, 5.5 * DPR, 0, 7); ctx.fill();
    ctx.restore();
  }
  // частинки
  const eng = S.engine;
  if (eng && S.showParticles) {
    ctx.fillStyle = 'rgba(255,176,32,.55)';
    for (const q of eng.pf.p) { const p = worldToScreen(...g.pointOnEdge(q.e, q.s)); ctx.fillRect(p[0] - DPR, p[1] - DPR, 2 * DPR, 2 * DPR); }
  }
  // «правда» в демо
  // позиція
  if (eng && eng.state.xy) {
    const st = eng.state; const p = worldToScreen(...(S.disp || st.xy));
    const spread = Math.min(300, st.spread) * v.scale * DPR;
    if (spread > 10 * DPR) { ctx.fillStyle = 'rgba(77,163,255,.12)'; ctx.beginPath(); ctx.arc(p[0], p[1], spread, 0, 7); ctx.fill(); }
    const dxy = S.disp || st.xy;
    const a = worldToScreen(dxy[0] + Math.sin(st.heading), dxy[1] + Math.cos(st.heading));
    const ang = Math.atan2(a[1] - p[1], a[0] - p[0]);
    ctx.save(); ctx.translate(p[0], p[1]); ctx.rotate(ang);
    ctx.fillStyle = st.spoof ? '#ffb020' : '#4da3ff'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2 * DPR;
    ctx.beginPath(); ctx.moveTo(16 * DPR, 0); ctx.lineTo(-10 * DPR, 9 * DPR); ctx.lineTo(-6 * DPR, 0); ctx.lineTo(-10 * DPR, -9 * DPR); ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.restore();
  }
  // режим «Я тут»
  if (S.hereMode) {
    ctx.strokeStyle = '#ffb020'; ctx.lineWidth = 2 * DPR; ctx.beginPath(); ctx.moveTo(w / 2 - 14 * DPR, h / 2); ctx.lineTo(w / 2 + 14 * DPR, h / 2); ctx.moveTo(w / 2, h / 2 - 14 * DPR); ctx.lineTo(w / 2, h / 2 + 14 * DPR); ctx.stroke();
  }
  // Назви міст, сіл і районів. Що дрібніший масштаб, то лише найбільші;
  // щоб підписи не злипались, зайняті місця позначаємо в грубій сітці.
  if (S.places.length && v.scale < 0.6) {
    const RANK = { city: 1, borough: 2, town: 2, suburb: 3, village: 4, quarter: 5, neighbourhood: 5, hamlet: 5, isolated_dwelling: 6 };
    const maxRank = v.scale < 0.004 ? 2 : v.scale < 0.012 ? 3 : v.scale < 0.05 ? 4 : 6;
    const taken = new Set();
    const cell = 64 * DPR;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round'; ctx.miterLimit = 2;
    for (const pl of S.places) {
      const rank = RANK[pl.k] || 6;
      if (rank > maxRank) continue;
      const p = worldToScreen(pl.x, pl.y);
      if (p[0] < 0 || p[1] < 60 * DPR || p[0] > w || p[1] > h - 150 * DPR) continue;
      const key = Math.round(p[0] / cell) + ',' + Math.round(p[1] / cell);
      if (taken.has(key)) continue;
      const size = (rank <= 1 ? 16 : rank <= 2 ? 14 : rank <= 3 ? 12.5 : 11) * DPR;
      ctx.font = `${rank <= 2 ? '600 ' : ''}${size}px -apple-system,system-ui,sans-serif`;
      // обрізаний підпис гірший за його відсутність — пропускаємо, якщо не влазить
      const half = ctx.measureText(pl.n).width / 2;
      if (p[0] - half < 6 * DPR || p[0] + half > w - 6 * DPR) continue;
      taken.add(key);
      ctx.strokeStyle = 'rgba(11,15,20,.85)'; ctx.lineWidth = 3 * DPR;
      ctx.strokeText(pl.n, p[0], p[1]);
      ctx.fillStyle = rank <= 2 ? '#e8eef5' : '#b9c6d4';
      ctx.fillText(pl.n, p[0], p[1]);
    }
    ctx.textBaseline = 'alphabetic';
  }
  // масштабна лінійка
  const meters = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000].find(m => m * v.scale * DPR > 60 * DPR) || 5000;
  const px = meters * v.scale * DPR;
  ctx.strokeStyle = '#c8d3df'; ctx.lineWidth = 2 * DPR; ctx.beginPath(); ctx.moveTo(14 * DPR, h - 150 * DPR); ctx.lineTo(14 * DPR + px, h - 150 * DPR); ctx.stroke();
  ctx.fillStyle = '#c8d3df'; ctx.font = `${11 * DPR}px sans-serif`; ctx.textAlign = 'left'; ctx.fillText(meters >= 1000 ? (meters / 1000) + ' км' : meters + ' м', 14 * DPR, h - 156 * DPR);
}

// ---------- жести ----------
// Нижня межа масштабу — щоб уся область влізла в екран (понад 250 км)
const clampScale = (v) => Math.max(0.0012, Math.min(14, v));
// Де на екрані стоїть машинка в режимі «за курсом»: нижче центру, щоб уперед
// було видно більше дороги, ніж позаду.
const PUCK_Y = 0.74;
let gesture = null, lpTimer = 0;
const angDiff = (d) => { while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; };
canvas.addEventListener('pointerdown', (e) => {
  try { canvas.setPointerCapture(e.pointerId); } catch { }
  gesture = gesture || { pts: new Map(), moved: false };
  gesture.pts.set(e.pointerId, [e.clientX, e.clientY]);
  gesture.start = [...gesture.pts.values()]; gesture.startView = { ...S.view };
  gesture.startRot = S.view.rot || 0; gesture.rotOn = false;
  clearTimeout(lpTimer);
  // довге натискання — ставимо шпильку «сюди їхати»
  if (gesture.pts.size === 1) {
    lpTimer = setTimeout(() => {
      if (gesture && !gesture.moved && gesture.pts.size === 1) {
        gesture.consumed = true;
        const [x, y] = [...gesture.pts.values()][0];
        setPin(screenToWorld(x, y));
      }
    }, 480);
  }
});
canvas.addEventListener('pointermove', (e) => {
  if (!gesture || !gesture.pts.has(e.pointerId)) return;
  gesture.pts.set(e.pointerId, [e.clientX, e.clientY]);
  const pts = [...gesture.pts.values()];
  if (pts.length === 1) {
    const dx = pts[0][0] - gesture.start[0][0], dy = pts[0][1] - gesture.start[0][1];
    if (Math.hypot(dx, dy) > 6) { gesture.moved = true; clearTimeout(lpTimer); }
    if (gesture.moved) {
      S.follow = false;
      const a = viewAngle(), c = Math.cos(a), s = Math.sin(a);
      const rx = dx * c - dy * s, ry = dx * s + dy * c;
      S.view.cx = gesture.startView.cx - rx / S.view.scale; S.view.cy = gesture.startView.cy + ry / S.view.scale;
    }
  } else if (pts.length >= 2 && gesture.start.length >= 2) {
    clearTimeout(lpTimer);
    const d0 = Math.hypot(gesture.start[0][0] - gesture.start[1][0], gesture.start[0][1] - gesture.start[1][1]);
    const d1 = Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]);
    S.view.scale = clampScale(gesture.startView.scale * d1 / Math.max(1, d0)); gesture.moved = true; S.lastManualZoom = Date.now();
    // поворот двома пальцями, як у Google Maps: невеликі посмикування ігноруємо (~8°)
    const a0 = Math.atan2(gesture.start[1][1] - gesture.start[0][1], gesture.start[1][0] - gesture.start[0][0]);
    const a1 = Math.atan2(pts[1][1] - pts[0][1], pts[1][0] - pts[0][0]);
    const dphi = angDiff(a1 - a0);
    if (!gesture.rotOn && Math.abs(dphi) > 0.14) {
      gesture.rotOn = true;
      if (S.view.rotate) { gesture.startRot = S.engine?.state.heading || 0; S.view.rot = gesture.startRot; S.view.rotate = false; }
    }
    if (gesture.rotOn) { S.view.rot = gesture.startRot - dphi; refreshOrientBtn(); }
  }
  draw();
});
const endGesture = (e) => {
  clearTimeout(lpTimer);
  if (!gesture) return;
  if (!gesture.moved && !gesture.consumed && gesture.pts.size === 1) onTap(e.clientX, e.clientY);
  gesture.pts.delete(e.pointerId);
  if (!gesture.pts.size) gesture = null;
  else { gesture.start = [...gesture.pts.values()]; gesture.startView = { ...S.view }; gesture.startRot = S.view.rot || 0; gesture.rotOn = false; gesture.moved = true; }
};
canvas.addEventListener('pointerup', endGesture); canvas.addEventListener('pointercancel', endGesture);
canvas.addEventListener('wheel', (e) => { e.preventDefault(); S.view.scale = clampScale(S.view.scale * (e.deltaY < 0 ? 1.15 : 0.87)); S.lastManualZoom = Date.now(); draw(); }, { passive: false });

function setPin(p) {
  const bi = S.bld ? S.bld.nearest(p, 50) : -1;
  const name = bi >= 0 ? S.bld.label(bi) : 'Точка на карті';
  S.pin = { kind: 'pin', name, x: p[0], y: p[1] };
  $('pinName').textContent = '📍 ' + name;
  $('pinCard').classList.add('show'); document.body.classList.add('haspin');
  try { navigator.vibrate?.(20); } catch { }
  draw();
}
function clearPin() { S.pin = null; $('pinCard').classList.remove('show'); document.body.classList.remove('haspin'); draw(); }
$('pinX').addEventListener('click', clearPin);
$('pinGo').addEventListener('click', () => {
  if (!S.pin) return;
  const item = { ...S.pin };
  $('pinCard').classList.remove('show'); document.body.classList.remove('haspin');
  S.target = item; recentAdd(item); routeTo(item);
});

function onTap(sx, sy) {
  const p = screenToWorld(sx, sy);
  if (S.hereMode) {
    S.engine.setPositionXY(p, 80); S.hereMode = false; S.follow = true; $('btnHere').classList.remove('active'); hint('');
    const bi = S.bld ? S.bld.nearest(p, 60) : -1;
    toast(bi >= 0 ? `Позицію встановлено біля ${S.bld.label(bi)}` : 'Позицію встановлено'); draw(); return;
  }
  // тап по АЗС — одразу пропонуємо маршрут
  let best = null, bd = 25 / S.view.scale;
  for (const f of S.fuel) { const d = dist(p, [f.x, f.y]); if (d < bd) { bd = d; best = f; } }
  if (best) {
    const item = { kind: 'fuel', id: best.id, x: best.x, y: best.y, name: best.name || best.brand || 'АЗС' };
    S.target = item; recentAdd(item); routeTo(item); return;
  }
  // тап по будинку — показуємо адресу
  if (S.bld && S.view.scale >= 0.8) {
    const i = S.bld.nearest(p, 40 / S.view.scale);
    if (i >= 0) { toast(S.bld.label(i)); return; }
  }
}

// ---------- АЗС ----------
function setFuelStatus(id, status) {
  if (status) S.fuelStatus[id] = { status, t: Date.now() }; else delete S.fuelStatus[id];
  localStorage.setItem('navi.fuelStatus', JSON.stringify(S.fuelStatus));
  renderSearch(); draw();
}
function ago(t) { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'щойно' : m < 60 ? `${m} хв тому` : m < 1440 ? `${Math.round(m / 60)} год тому` : `${Math.round(m / 1440)} дн тому`; }
// ---------- маршрут ----------
function isIsolated(g, node, limit = 400) {
  const seen = new Set([node]); const stack = [node];
  while (stack.length) {
    const u = stack.pop();
    const outs = g.outEdges(u);
    for (let k = 0; k < outs.length; k++) {
      const nb = g.b[outs[k]];
      if (!seen.has(nb)) { seen.add(nb); if (seen.size >= limit) return false; stack.push(nb); }
    }
  }
  return true;
}

async function routeTo(f) {
  const st = S.engine?.state;
  if (!st?.xy) { toast('Спочатку визначте позицію: «Я тут» або ⋯ → «Визначити по мережі»'); return; }
  if (S.routing) { toast('Уже шукаю маршрут…'); return; }
  const g = S.graph;
  // Один старт, до трьох фінішів, кожен спершу дешево перевіряється, чи не сидить у
  // відрізаному шматку. Сам пошук — шматками по 12 мс: головний потік вільний, і iOS
  // не має за що вбивати сторінку, навіть якщо пошук триватиме кілька секунд.
  S.routing = true;
  if (S.alts) hideAlts();
  stage('route:search');
  if (S.voice?.mode === 'voice') S.voice._loadPart(1);   // «час у дорозі» — щоб фраза встигла до першої підказки
  try { document.activeElement?.blur?.(); } catch { }
  await new Promise(r => requestAnimationFrame(() => setTimeout(r, 80)));   // клавіатура й вікно пошуку встигають закритись
  // Економія пам'яті: на час маршруту вивантажуємо будинки (~50 МБ) — це дає запас пошуку
  if (ECO() && S.bld) { S.bld = null; stage('route:eco-free'); toast('Звільняю пам\'ять…', 4000); await new Promise(r => setTimeout(r, 200)); }
  const froms = [...new Set([st.edge ? st.edge.b : g.nearestNode(st.xy), st.edge ? st.edge.a : -1, g.nearestNode(st.xy)])].filter(v => v >= 0);
  let from = froms[0];
  stage('route:from');
  const tos = [...new Set([...g.nearestNodes([f.x, f.y], 600, 1, 3), g.nearestNode([f.x, f.y])])].slice(0, 3);
  stage('route:to=' + tos.length);
  // Прапорець «іде пошук»: якщо сторінку вб'є, наступний запуск перейде на запасний рушій.
  try { localStorage.setItem('navi.routing2', '1'); } catch { }
  let r = null; const t0 = performance.now(); let tries = 0;
  toast('Шукаю маршрут…', 9000);
  try {
    for (const to of tos) {
      if (isIsolated(g, to)) { stage('route:iso-skip'); continue; }
      stage('route:iso-ok');
      tries++;
      stage('route:engine');
      for (const f0 of froms) { from = f0; r = await findRoute(from, to, { maxExpand: 300000, timeoutMs: 9000, ahead: st.speed > 2 && st.edge && f0 === st.edge.b ? st.edge.id : -1 }); if (r) break; if (performance.now() - t0 > 9000) break; }
      stage('route:async-done');
      if (r) break;
      if (performance.now() - t0 > 9000) break;
    }
  } catch (e) { logErr('route: ' + e.message); }
  S.routing = false;
  try { localStorage.removeItem('navi.routing2'); } catch { }
  console.log(`маршрут: ${tries} спроб, ${Math.round(performance.now() - t0)} мс, розкрито ${route.lastExpanded ?? '?'}`);
  stage('route:found:' + Math.round(performance.now() - t0) + 'ms:' + (S.engineUsed || '?'));
  if (!r) {
    toast(`Не вдалося прокласти шлях до «${f.name || 'цілі'}» — можливо, туди немає проїзду по карті`); try { localStorage.setItem('navi.ast', 'ПОМИЛКА ПОШУКУ: ' + (S.lastFail || 'немає даних') + '; початкових вузлів ' + froms.length + ', цілей ' + tos.length); } catch { }
    S.target = f; S.follow = false; S.view.cx = f.x; S.view.cy = f.y; draw();
    return;
  }
  stage('route:instructions');
  S.target = f; S.alts = null; S.altPicked = false; setActiveRoute(r);
  S.follow = true;
  const km = (r.length / 1000).toFixed(1), min = Math.max(1, Math.round(r.eta / 60));
  toast(`${f.name || 'Маршрут'} · ${km} км · ~${fmtDur(r.eta)}`);
  stage('route:voice');
  if (!SAFE) S.voice?.say(`Маршрут побудовано, ${km.replace('.', ' і ')} кілометра, приблизно ${min} хвилин`, 'route', 0, ['route', minutesKey(min)]);
  stage('route:draw');
  draw(); updateTurn();
  stage('route:done');
  setTimeout(markOk, 3000);
  // Інші варіанти й пробки онлайн — уже після того, як ведення почалося (нічого не чекаємо)
  if (!SAFE) setTimeout(() => afterRoute(from, r.nodes[r.nodes.length - 1], r), 300);
}

// ---------- активний маршрут, час прибуття, варіанти ----------
function etaSpeed() { return speedByIdFrom(S.graph, S.traffic, TrafficMemory.slot()); }
function prepRoute(r, spd = etaSpeed()) {
  if (r.cum) return r;
  r.cum = routeTimes(S.graph, r.edges, spd, spd.ov);
  r.eta = r.cum[r.edges.length];
  return r;
}
function etaK(R) {
  const now = Date.now();
  if (R.tt?.k && now - R.tt.at < 20 * 60000) return Math.max(0.6, Math.min(4, R.tt.k));
  // без мережі: як ми насправді їдемо відносно прогнозу — лише після 5 хв і обережно
  const el = (now - S.routeT0) / 1000, pred = R.cum[S._routeI || 0];
  if (el < 300 || pred < 60) return 1;
  const k = Math.max(0.8, Math.min(2, el / pred)), w = Math.min(0.6, el / 1500);
  return 1 + w * (k - 1);
}
function setActiveRoute(r) {
  const g = S.graph;
  prepRoute(r);
  S.routeInfo = r; S.routeSteps = instructions(g, r); S.lastSpoken = null; S._laneCache = null;
  S._routeI = 0; S._offT = 0; S.routeT0 = Date.now(); S._etaK = 1;
  S.engine?.setRoute(r.edges);
}

async function afterRoute(from, to, best) {
  const gen = S.routeInfo;
  try { await buildAlternatives(from, to, best); } catch (e) { logErr('alts: ' + e.message); }
  if (S.routeInfo !== gen && !S.alts?.includes(S.routeInfo)) return;   // за цей час маршрут змінився
  ttCheck(S.alts || [S.routeInfo], true);
}

// Варіанти: штрафуємо вулиці вже знайдених маршрутів і шукаємо знову; беремо лише справді інші
// (спільного не більше 70%) і не набагато довші (до +50% часу і ще 3 хв).
async function buildAlternatives(from, to, best) {
  const w = S.wasm;
  if (!w || window.NAVI_RLVL >= 1) return;
  const g = S.graph, spd = etaSpeed(), base = spd.ov;
  const out = [best], used = new Set(best.edges);
  for (let k = 0; k < 4 && out.length < 3; k++) {
    const pen = k < 2 ? 0.55 : 0.35;
    const ov = new Map(base || []);
    for (const e of used) { ov.set(e, spd(e) * pen); const rv = g.rev[e]; if (rv >= 0) ov.set(rv, spd(rv) * pen); }
    const r = await wasmLock(() => w.route(from, to, { vmax: VMAX, maxExpand: 1200000, ov, timeoutMs: 3000 }));
    if (!r || !r.edges.length) break;
    prepRoute(r, spd);
    for (const e of r.edges) used.add(e);
    let ovl = 0; for (const o of out) ovl = Math.max(ovl, overlap(g, r, o._set || (o._set = new Set(o.edges))));
    if (ovl > 0.7 || r.eta > best.eta * 1.5 + 180) continue;
    out.push(r);
  }
  if (out.length < 2 || S.routeInfo !== best) return;
  out.sort((a, b) => a.eta - b.eta);
  S.alts = out;
  showAlts();
}

const ALT_COL = ['#4da3ff', '#a78bfa', '#2dd4bf'];
function routeSec(r) { return r.tt?.match ? r.tt.sec + (r.cum[r.tt.from] || 0) : r.eta; }
function showAlts() {
  const box = $('altCard');
  if (!S.alts || S.alts.length < 2) { box.classList.remove('show'); document.body.classList.remove('hasalt'); return; }
  const best = Math.min(...S.alts.map(routeSec));
  $('altList').innerHTML = S.alts.map((r, i) => {
    const sec = routeSec(r), dt = sec - best;
    const tag = dt < 60 ? 'найшвидший' : '+' + fmtDur(dt);
    const jam = r.tt?.match ? (r.tt.delay >= 60 ? ` · 🚦+${fmtDur(r.tt.delay)}` : ' · 🚦вільно') : '';
    return `<button class="alt${r === S.routeInfo ? ' on' : ''}" data-i="${i}" style="--c:${ALT_COL[i]}"><span class="l1"><b>${fmtDur(sec)}</b> ${fmtKm(r.length)}</span><small>${tag}${jam}</small></button>`;
  }).join('');
  box.classList.add('show'); document.body.classList.add('hasalt');
  clearTimeout(S._altT); S._altT = setTimeout(hideAlts, 30000);
  draw();
}
function hideAlts() {
  clearTimeout(S._altT);
  $('altCard').classList.remove('show'); document.body.classList.remove('hasalt');
  S.altsShown = false; S.alts = null; draw();
}
$('altList').addEventListener('click', (ev) => {
  const b = ev.target.closest('button.alt'); if (!b || !S.alts) return;
  const r = S.alts[+b.dataset.i]; if (!r) return;
  S.altPicked = true;
  if (r !== S.routeInfo) { setActiveRoute(r); toast(`Їдемо цим варіантом: ${fmtDur(routeSec(r))}`); updateTurn(); }
  showAlts();
  clearTimeout(S._altT); S._altT = setTimeout(hideAlts, 6000);
});
$('altX').addEventListener('click', hideAlts);

// ---------- пробки онлайн (TomTom) ----------
// Без ключа чи без мережі нічого не робимо — працює пам'ять поїздок. Запити: при побудові (до 3 варіантів)
// і раз на 5 хв під час ведення — для одного маршруту це кілька десятків запитів на день.
// ВИМКНЕНО: TomTom з травня 2022 не віддає живих пробок по Україні (безпекове рішення) — відповідь була б
// «вільно» без жодних даних і вводила б в оману. Увімкнути, якщо TomTom поверне пробки для України.
const TT_ENABLED = false;
async function ttCheck(cands, initial = false) {
  const key = ttKey.get();
  if (!TT_ENABLED || !key || SAFE || !S.engine) return;
  if (navigator.onLine === false) { S.ttState = 'немає мережі — час за пам\'яттю поїздок'; return; }
  const g = S.graph, proj = S.engine.proj;
  S.ttAskT = Date.now(); S.ttState = 'запит…'; updateTtInfo();
  const res = await Promise.allSettled(cands.map(r => tomtomRoute(g, proj, r.edges, { key, from: r === S.routeInfo && !initial ? (S._routeI || 0) : 0 })));
  let ok = 0, err = null;
  res.forEach((x, i) => {
    const r = cands[i];
    if (x.status === 'fulfilled') { r.tt = x.value; ok++; r.tt.k = r.tt.match ? r.tt.sec / Math.max(30, r.eta - (r.cum[r.tt.from] || 0)) : null; }
    else err = x.reason;
  });
  if (!ok) {
    S.ttState = 'не вдалося: ' + (err?.message || 'невідомо');
    if (err?.code !== 'net' && S._ttErr !== err?.code) toast('Пробки онлайн: ' + err?.message, 5000);
    S._ttErr = err?.code; updateTtInfo(); return;
  }
  S._ttErr = null;
  const cur = S.routeInfo;
  // Найшвидший з пробками — інший варіант? Перемикаємо самі лише на самому початку й якщо ви не обирали.
  if (initial && S.alts && cur) {
    const best = S.alts.reduce((a, b) => routeSec(b) < routeSec(a) ? b : a);
    if (best !== cur && routeSec(cur) - routeSec(best) >= 120 && !S.altPicked && Date.now() - S.routeT0 < 90000) {
      setActiveRoute(best);
      toast(`Через пробки обрав інший варіант: швидше на ${fmtDur(routeSec(cur) - routeSec(best))}`, 6000);
      updateTurn();
    }
    S.alts.sort((a, b) => routeSec(a) - routeSec(b));
    showAlts();
  } else if (initial && cur?.tt?.match && cur.tt.delay >= 120) toast(`Пробки на маршруті: +${fmtDur(cur.tt.delay)}`, 5000);
  const tt = S.routeInfo?.tt;
  S.ttState = `${fmtClock(Date.now())}: ` + (!tt ? 'немає відповіді для цього маршруту' : tt.match ? (tt.delay >= 60 ? `затримка ${fmtDur(tt.delay)}` : 'без заторів') : 'TomTom веде інакше, час приблизний');
  updateTtInfo();
  draw();
}
setInterval(() => {
  const R = S.routeInfo;
  if (!R || S.routing || !ttKey.get()) return;
  if (Date.now() - Math.max(S.ttAskT || 0, R.tt?.at || 0) > 5 * 60000) ttCheck([R]);
}, 30000);
addEventListener('online', () => { const R = S.routeInfo; if (R && !R.tt && Date.now() - (S.ttAskT || 0) > 60000) ttCheck([R]); });

function updateTtInfo() {
  const el = $('ttInfo'); if (!el) return;
  el.textContent = ttKey.get() ? 'увімкнено · ' + (S.ttState || 'перевірка при побудові маршруту') : 'вимкнено — без інтернету час рахується за вашими поїздками';
}
$('btnTtKey').addEventListener('click', () => {
  const v = prompt('Ключ TomTom API (developer.tomtom.com → Dashboard → API keys).\nПорожньо — вимкнути пробки онлайн.', ttKey.get());
  if (v === null) return;
  ttKey.set(v.trim()); S.ttState = ''; S._ttErr = null; updateTtInfo();
  if (v.trim() && S.routeInfo) ttCheck([S.routeInfo]);
});
updateTtInfo();

// На вузлі є вибір, куди їхати (не враховуючи розвороту назад)?
function isChoice(g, prev, e) {
  const outs = g.outEdges(e.a); let n = 0;
  const back = prev && prev.id != null ? g.rev[prev.id] : -1;
  for (let k = 0; k < outs.length; k++) if (outs[k] !== back) n++;
  return n >= 2;
}
// Смуги для маневру на початку ребра edges[mi]. Якщо на самому перехресті немає — шукаємо трохи раніше
// по маршруту (широкі вулиці з розділювачем: смуги підписані на першому перетині).
function lanesFor(g, edges, mi, man, stEdge) {
  const look = (k) => {
    const e = g.edge(edges[k]), prev = k === 0 ? stEdge : g.edge(edges[k - 1]);
    if (!prev) return null;
    const [x, y] = g.nodeXY(e.a);
    return S.lanes.at(x, y, prev.hdg);
  };
  let L = look(mi), back = 0;
  for (let k = mi - 1; !L && k >= 1 && back < 120; k--) {
    const e = g.edge(edges[k]), prev = g.edge(edges[k - 1]);
    back += e.len;
    if (Math.abs(angleDiff(e.hdg, prev.hdg)) > 0.5) break;
    L = look(k);
  }
  return L ? activeLanes(L, man) : null;
}

function updateTurn() {
  const el = $('turn');
  const g = S.graph, st = S.engine?.state;
  if (!S.routeInfo || !st?.edge) { el.classList.remove('show'); return; }

  const edges = S.routeInfo.edges;
  const R = S.routeInfo;
  if (!R.idx) { R.idx = new Map(); edges.forEach((e, i) => { if (!R.idx.has(e)) R.idx.set(e, i); }); }
  let idx = R.idx.has(st.edge.id) ? R.idx.get(st.edge.id) : -1;
  let d;           // відстань до наступного маневру
  let from;        // з якого ребра маршруту рахувати повороти
  const now = Date.now();
  // Рушій побачив, що авто їде маршрутом назад: на вулиці маршруту, але не туди — потрібен новий маршрут.
  const wrongWay = st.wrongWayT && now - st.wrongWayT < 15000 && st.wrongWayT > (S.rebuildT || 0);
  if (wrongWay) idx = -1;
  else if (idx < 0 && R.idx.has(g.rev[st.edge.id])) {
    // та сама вулиця, лише прив'язка в зворотний бік (шум Wi-Fi) — це ще маршрут
    idx = R.idx.get(g.rev[st.edge.id]); d = st.s ?? 0;
  }
  // Гіроскоп щойно побачив поворот, якого на маршруті немає, і рушій переніс точку на ту вулицю —
  // це справжній з'їзд: «поруч із маршрутом» тут не рятуємо, одразу перебудовуємо.
  const gyroOff = st.turnSnapT && Date.now() - st.turnSnapT < 15000 && !R.idx.has(st.edge.id) && !st.routeLock;
  if (idx < 0 && st.xy && !gyroOff && !wrongWay) {
    // Позиція без GPS «гуляє» на десятки метрів і на перехрестях чіпляється за сусідні вулиці.
    // Якщо ми поруч із маршрутом — ведемо далі, а не перебудовуємо (раніше саме тут маршрут
    // перебудовувався кожні 4 с, підказка зникала, і повороти пропускались).
    const tol = st.source === 'gps' ? 40 : Math.min(200, st.source === 'wifi' ? Math.max(60, 0.8 * (st.leadAcc || 80)) : Math.max(90, st.spread || 0));
    const i0 = Math.max(0, (S._routeI ?? 0) - 6), i1 = Math.min(edges.length, (S._routeI ?? 0) + 60);
    let bi = -1, bd = tol, bs = 0;
    for (let i = i0; i < i1; i++) {
      const e = edges[i], [ax, ay] = g.nodeXY(g.a[e]), [bx, by] = g.nodeXY(g.b[e]);
      const vx = bx - ax, vy = by - ay, L2 = vx * vx + vy * vy || 1;
      const t = Math.max(0, Math.min(1, ((st.xy[0] - ax) * vx + (st.xy[1] - ay) * vy) / L2));
      const dd = Math.hypot(st.xy[0] - ax - vx * t, st.xy[1] - ay - vy * t);
      if (dd < bd) { bd = dd; bi = i; bs = t * Math.sqrt(L2); }
    }
    if (bi >= 0) { idx = bi; d = g.len[edges[bi]] - bs; }
  }
  let onR = false;
  if (idx >= 0) {
    if (d === undefined) d = st.edge.len - (st.s ?? 0);
    from = idx; S._routeI = idx; S._offT = 0; onR = true;
  } else if (!wrongWay && edges.length && g.a[edges[0]] === st.edge.b) {
    // Ще не на маршруті, але прямуємо в його початок — підказка вже потрібна
    d = st.edge.len - (st.s ?? 0);
    from = -1;
  } else {
    // З'їхали з маршруту. Без GPS — лише коли далеко від нього кілька секунд поспіль або гіроскоп
    // бачив поворот не туди; з GPS — за 3 с. Перебудова не частіше ніж раз на 4 с.
    if (!S._offT) S._offT = now;
    const grace = st.source === 'gps' ? 3000 : 8000;
    const turnedOff = st.turnSnapT && now - st.turnSnapT < 15000 && !R.idx.has(st.edge.id);
    if ((now - S._offT > grace || turnedOff || wrongWay) && S.target && !S.routing && S.rebuildAt !== st.edge.id && now - (S.rebuildT || 0) > 4000) {
      S.rebuildAt = st.edge.id; S.rebuildT = now; logEvent('reroute', wrongWay ? 'back' : turnedOff || gyroOff ? 'gyro' : st.source);
      st.turnSnapT = 0;   // цей з'їзд уже враховано — не перебудовувати через нього знову кожні 4 с
      const to = S.routeInfo ? S.routeInfo.nodes[S.routeInfo.nodes.length - 1] : g.nearestNode([S.target.x, S.target.y]);
      S.routing = true;
      findRoute(st.edge.b, to, { maxExpand: 150000, timeoutMs: 5000, ahead: st.edge.id })
        .then(r => { if (r) { if (S.alts) hideAlts(); setActiveRoute(r); toast('Перебудовую маршрут'); S.voice?.say('Маршрут перебудовано', 'reroute', 20, ['reroute']); if (Date.now() - (S.ttAskT || 0) > 60000) ttCheck([r]); } })
        .catch(e => logErr('rebuild: ' + e.message))
        .finally(() => { S.routing = false; });
    }
    if (now - S._offT > grace) { el.classList.remove('show'); return; }
    // поки вирішуємо — показуємо підказку від останнього відомого місця на маршруті
    from = S._routeI ?? 0; d = 0;
    for (let i = from; i < edges.length && i <= from; i++) d = g.len[edges[i]] * 0.5;
  }

  // час прибуття: залишок за маршрутом × поправка (пробки онлайн або як ми реально їдемо)
  if (R.cum) {
    let rem = null;
    if (onR) rem = remaining(g, R, from, g.len[edges[from]] - d);
    else if (from === -1) rem = { sec: R.eta + d / 8, m: R.length + d };
    if (rem) S._eta = { sec: rem.sec * etaK(R), m: rem.m };
    const ee = $('turnEta');
    if (S._eta) {
      const tt = R.tt?.match && now - R.tt.at < 20 * 60000 ? R.tt : null;
      const s = `🏁 ${fmtClock(now + S._eta.sec * 1000)} · ${fmtDur(S._eta.sec)} · ${fmtKm(S._eta.m)}` + (tt ? (tt.delay >= 120 ? ` · 🚦+${fmtDur(tt.delay)}` : ' · 🚦вільно') : '');
      if (ee._s !== s) { ee.textContent = s; ee._s = s; }
    }
  }

  let text = 'Прибуття', spoken = 'Прибуття', arrow = '🏁', turnKey = 'end', man = 'dest', mi = -1, prevE = st.edge;
  for (let i = from + 1; i < edges.length; i++) {
    const e = g.edge(edges[i]);
    const prev = i === 0 ? st.edge : g.edge(edges[i - 1]);
    const deg = angleDiff(e.hdg, prev.hdg) * 180 / Math.PI;
    // поворот лише там, де є вибір: на вигині дороги без перехрестя мовчимо
    if (Math.abs(deg) > 30 && isChoice(g, prev, e)) {
      man = maneuverOf(deg); mi = i; prevE = prev;
      const mt = MANEUVER_TEXT[man];
      text = mt + (e.name ? ', ' + shortStreet(e.name) : '');
      spoken = mt + (e.name ? ', ' + e.name : '');
      arrow = MANEUVER_ARROW[man]; turnKey = i + '|' + text;
      break;
    }
    d += e.len;
  }
  // наступний маневр одразу за цим (до 150 м) — «…, потім ліворуч»
  let man2 = null;
  if (mi >= 0) {
    let d2 = 0;
    for (let j = mi + 1; j < edges.length && d2 < 150; j++) {
      const e = g.edge(edges[j]), prev = g.edge(edges[j - 1]);
      const deg = angleDiff(e.hdg, prev.hdg) * 180 / Math.PI;
      if (Math.abs(deg) > 30 && isChoice(g, prev, e)) { man2 = maneuverOf(deg); break; }
      d2 += e.len;
    }
  }
  // смуги перед цим маневром
  let lanes = null;
  if (S.lanes && mi >= 0) {
    if (!S._laneCache || S._laneCache.key !== turnKey) S._laneCache = { key: turnKey, info: lanesFor(g, edges, mi, man, st.edge) };
    lanes = S._laneCache.info;
  }

  $('turnDist').textContent = `${arrow} ${d < 1000 ? Math.round(d / 10) * 10 + ' м' : (d / 1000).toFixed(1) + ' км'}`;
  $('turnText').textContent = text + (man2 ? '  ·  далі ' + MANEUVER_ARROW[man2] : '');
  const ln = $('turnLanes');
  if (lanes && d < 1200) { const h = lanesHtml(lanes); if (ln._h !== h) { ln.innerHTML = h; ln._h = h; } ln.classList.add('show'); }
  else ln.classList.remove('show');
  el.classList.add('show');
  hint('');

  // голос: на швидкій дорозі ~за кілометр, далі ~500 м, ~200 м і перед самим поворотом — по разу
  const fast = (prevE?.level ?? 2) >= 4;
  // без GPS позиція відстає й гуляє — кажемо раніше на величину невизначеності
  const unc = st.source === 'gps' ? 0 : Math.min(150, (st.source === 'wifi' ? 0.5 * (st.leadAcc || 60) : 0.5 * Math.min(300, st.spread || 80)) + (st.speed || 0) * 2);
  const stage = d <= 70 + unc ? 3 : d <= 250 + unc ? 2 : d <= 600 + unc ? 1 : (fast && d <= 1600 + unc) ? 0 : -1;
  if (!S.lastSpoken || S.lastSpoken.key !== turnKey) S.lastSpoken = { key: turnKey, stage: -1 };
  if (stage >= 0 && stage > S.lastSpoken.stage) {
    S.lastSpoken.stage = stage;
    const lk = lanes && stage <= 2 ? laneKey(lanes.active, lanes.lanes.length) : null;
    if (stage === 3) {
      if (man !== 'dest') S.voice?.say(turnPhrase(0, spoken) + (man2 ? ', потім ' + MANEUVER_TEXT[man2] : ''), turnKey + stage, 0,
        man2 ? [man, 'then', man2] : [man]);
    } else {
      S.voice?.say(turnPhrase(d, spoken) + (lk ? ', ' + LANE_TEXT[lk] : ''), turnKey + stage, 0,
        [distKey(d), man, lk].filter(Boolean));
    }
  }
  if (d < 30 && turnKey === 'end') {
    toast('Ви на місці'); S.voice?.say('Ви прибули', 'arrive', 0, ['arrived']);
    S.routeInfo = null; S.engine?.setRoute(null); S.target = null; S.pin = null; el.classList.remove('show'); if (S.alts) hideAlts();
    if (ECO() && !S.bld && !S.bldLoading) setTimeout(() => loadBuildings(), 1500);
  }
}

// ---------- датчики та GPS ----------
const motionNeedsPermission = () => typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function';

// Дозвіл на датчики руху iOS дає лише у відповідь на дотик, тому це окремо від решти.
async function enableMotion(opts = {}) {
  if (S.motionOn) return true;
  let motion = true;
  try {
    if (motionNeedsPermission()) {
      const r = await DeviceMotionEvent.requestPermission();
      if (r !== 'granted') { motion = false; if (!opts.quiet) toast('Без дозволу на рух вестиму лише по мережі — точність буде гіршою'); }
    }
  } catch (e) { motion = false; if (!opts.quiet) toast('Датчики руху недоступні: ' + e.message); }
  if (!('DeviceMotionEvent' in window)) { motion = false; if (!opts.quiet) toast('Цей браузер не дає датчиків руху — лише груба позиція по мережі'); }

  if (motion) {
    stage('motion');
    S.t0 = null;
    addEventListener('devicemotion', onMotion);
    try { localStorage.setItem('navi.motionGranted', '1'); } catch (e) {}
    if (!opts.quiet) {
      hint('Закріпіть телефон у тримачі. Перші секунди стійте на місці, потім рушайте — застосунок сам визначить, де «вперед».');
      setTimeout(() => hint(''), 9000);
    }
    if (autoRecOn()) startAutoRec();
  }
  S.motionOn = motion;
  return motion;
}

// Якщо дозвіл просити рано (немає дотику) — вмикаємо датчики на першому ж доторку
// до екрана, щоб не треба було шукати кнопку перед виїздом.
let motionArmed = false;
function armMotionOnFirstTouch() {
  if (motionArmed || S.motionOn) return;
  motionArmed = true;
  // iOS дає вікно дозволу лише з «touchend»/«click» (не з «pointerdown»), тому слухаємо їх і
  // пробуємо знову при кожному дотику, доки дозвіл не отримано.
  const go = async () => {
    if (S.motionOn) { for (const t of ['touchend', 'click']) removeEventListener(t, go, true); return; }
    const ok = await enableMotion({ quiet: true });
    if (ok) { for (const t of ['touchend', 'click']) removeEventListener(t, go, true); updateMotionChip(); }
  };
  for (const t of ['touchend', 'click']) addEventListener(t, go, true);
}
function updateMotionChip() {
  const c = $('motionChip'); if (!c) return;
  c.style.display = (S.sensorsOn && !S.motionOn && motionNeedsPermission()) ? '' : 'none';
}
$('awakeChip')?.addEventListener('click', () => { Awake._ensure(true).then(() => { if (Awake.mode === 'lock') toast('Екран не згасне'); }); });
$('motionChip')?.addEventListener('click', async () => { const ok = await enableMotion({}); if (ok) toast('Датчики руху увімкнено'); updateMotionChip(); });

function markRunning(on) {
  $('btnSensors').textContent = on ? '⏹ Стоп' : '▶ Старт';
  $('btnSensors').classList.toggle('primary', !on);
}

async function startSensors() {
  if (S.sensorsOn) { stopSensors(); return; }
  stage('start');
  // Позицію вмикаємо завжди й першою: навіть якщо датчики руху заборонені або їх немає,
  // мережа зв'язку дасть хоча б грубе місцезнаходження.
  S.sensorsOn = true;
  markRunning(true);
  startGps(); requestWakeLock();
  await enableMotion();
}

// Вмикається саме́ при відкритті: позиція — відразу, датчики руху — якщо дозвіл уже
// давали раніше, інакше на першому доторку до екрана.
async function autoStart() {
  stage('start');
  S.sensorsOn = true;
  markRunning(true);
  startGps(); requestWakeLock();
  const granted = (() => { try { return localStorage.getItem('navi.motionGranted') === '1'; } catch (e) { return false; } })();
  let ok = false;
  if (granted || !motionNeedsPermission()) ok = await enableMotion({ quiet: true });
  if (!ok) armMotionOnFirstTouch();
  updateMotionChip();
}

function stopSensors() { removeEventListener('devicemotion', onMotion); S.motionOn = false; motionArmed = false; Awake.off(); clearInterval(S.netTimer); S.netTimer = null; S.sensorsOn = false; markRunning(false); if (S.gpsWatch != null) navigator.geolocation.clearWatch(S.gpsWatch); S.gpsWatch = null; }
function onMotion(e) {
  const ag = e.accelerationIncludingGravity, rr = e.rotationRate, la = e.acceleration;
  if (!ag || ag.x == null || !rr || rr.alpha == null) return;
  const t = (e.timeStamp || performance.now()) / 1000;
  // W3C: rotationRate.alpha — навколо z, beta — навколо x, gamma — навколо y (град/с)
  const D2R = Math.PI / 180;
  // acceleration — рух без гравітації, вже відділений системою (Core Motion): точніша вертикаль
  const lin = la && la.x != null ? [la.x, la.y, la.z] : null;
  S.engine.pushMotion({ t, acc: [ag.x, ag.y, ag.z], lin, gyro: [rr.beta * D2R, rr.gamma * D2R, rr.alpha * D2R] });
}
// ---------- позиція від системи ----------
// Усі фікси (і до того, як карта завантажилась) ідуть сюди. Кожен пишемо в журнал позицій —
// це сирі дані від iOS: з них видно, що саме телефон дає під час тривоги.
const geoQueue = [];
const FIXLOG_KEY = 'navi.fixlog';
S.fixLog = (() => { try { return JSON.parse(localStorage.getItem(FIXLOG_KEY) || '[]'); } catch { return []; } })();
function feedFix(pos, via) {
  const c = pos.coords;
  S.lastAnyFixAt = Date.now(); S.lastFixAcc = c.accuracy; S.lastGeoErr = '';
  const f = { t: pos.timestamp / 1000, lat: c.latitude, lon: c.longitude, accuracy: c.accuracy, speed: c.speed, heading: c.heading,
    lag: Math.max(0, Math.min(3, Date.now() / 1000 - pos.timestamp / 1000)) };
  if (S.engine) S.engine.pushGps(f); else geoQueue.push(f);
  const st = S.engine?.state;
  S.fixLog.push([Date.now(), +c.latitude.toFixed(6), +c.longitude.toFixed(6), Math.round(c.accuracy),
    c.speed == null || c.speed < 0 ? '' : +c.speed.toFixed(1), c.heading == null || c.heading < 0 ? '' : Math.round(c.heading),
    via, st?.source || '', st?.gps || '',
    // вік позиції: iOS під тривогою віддає давні кешовані координати — так їх видно в журналі
    Math.max(0, Math.round((Date.now() - pos.timestamp) / 100) / 10)]);
  if (S.fixLog.length > 3000) S.fixLog.splice(0, 800);
}
setInterval(() => { try { localStorage.setItem(FIXLOG_KEY, JSON.stringify(S.fixLog)); } catch { S.fixLog.splice(0, 1500); } }, 20000);
// Якщо в журналі за добу вже є поїздка без GPS (наприклад, сьогоднішня тривога) — одразу запропонувати надіслати.
try {
  if (localStorage.getItem('navi.alarmLogSeen') !== '0.8.26' && S.fixLog.some(r => Date.now() - r[0] < 86400000 && (r[7] === 'wifi' || r[7] === 'dr'))) localStorage.setItem('navi.alarmLog', '1');
  localStorage.setItem('navi.alarmLogSeen', '0.8.26');
} catch { }
addEventListener('pagehide', () => { try { localStorage.setItem(FIXLOG_KEY, JSON.stringify(S.fixLog)); } catch { } });
// Події в журналі (без координат): застосунок сховано/показано, екран тримається/відпустили.
// У журналі 02.12 було 2.5 хв зовсім без записів — з цими рядками буде видно, чому.
function logEvent(kind, state) {
  if (!S.fixLog) return;
  S.fixLog.push([Date.now(), '', '', '', '', '', kind, S.engine?.state?.source || '', state]);
}
document.addEventListener('visibilitychange', () => {
  logEvent('vis', document.visibilityState);
  if (document.visibilityState === 'hidden') { try { localStorage.setItem(FIXLOG_KEY, JSON.stringify(S.fixLog)); } catch { } }
});
logEvent('start', document.getElementById('ver')?.textContent || '');
// Що кажуть датчики: d — тремтіння (м/с²), g — обертання (рад/с), n — нахил у руках. З цього видно,
// чому рушій вважає, що авто стоїть чи їде (23.12 позначки «стоп» не було навіть на світлофорах).
function sensorTag() {
  const e = S.engine; if (!e || !e._sensorsLive()) return ' без датчиків';
  return ` d${(e._vibStd || 0).toFixed(2)} g${(e._gyrF || 0).toFixed(2)} n${(e.motion._tiltF || 0).toFixed(2)}${e.state.handled ? ' руки' : ''}`;
}
// Що бачив водій: кожні 5 с — показана точка, швидкість і чи йде вона по маршруту.
// Без цього з журналу видно лише сирі позиції від iOS, а не те, куди «вела» Наві.
setInterval(() => {
  const st = S.engine?.state; if (!S.fixLog || !st?.latlon || !S.sensorsOn) return;
  const tag = (st.routeLock ? 'маршрут' : S.routeInfo ? (S._offT ? 'поза' : 'на') : '') + (st.stopped || S.engine._idle ? ' стоп' : '') + sensorTag();
  S.fixLog.push([Date.now(), +st.latlon[0].toFixed(6), +st.latlon[1].toFixed(6), Math.round(st.spread || 0), +(st.speed || 0).toFixed(1),
    st.heading != null ? Math.round(((st.heading * 180 / Math.PI) % 360 + 360) % 360) : '', 'est', st.source || '', tag, '']);
}, 5000);

function geoErr(err) {
  S.lastGeoErr = geoErrText(err); S.lastGeoErrAt = Date.now();
  S.fixLog.push([Date.now(), '', '', '', '', '', 'err' + err.code, S.engine?.state?.source || '', '']);
  if (err.code === 1) { $('txtGps').textContent = 'Геолокація заборонена'; $('dotGps').className = 'dot bad'; }
}

function startWatch() {
  if (!('geolocation' in navigator)) return;
  if (S.gpsWatch != null) navigator.geolocation.clearWatch(S.gpsWatch);
  S.watchStartedAt = Date.now();
  S.gpsWatch = navigator.geolocation.watchPosition((pos) => { S.lastFixAt = Date.now(); feedFix(pos, 'w'); }, geoErr,
    { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}

// Стартує одразу при відкритті, ще до завантаження карти: позиція приходить паралельно з даними.
function earlyGeo() {
  if (!('geolocation' in navigator) || S.gpsWatch != null) return;
  // Найшвидша відповідь — позиція, яку iOS уже знає (до 5 хв давнини); потім уточнюється.
  navigator.geolocation.getCurrentPosition((p) => feedFix(p, 'f'), () => { }, { enableHighAccuracy: false, maximumAge: 300000, timeout: 5000 });
  startWatch();
}

function startGps() {
  if (!('geolocation' in navigator)) { $('txtGps').textContent = 'Геолокація недоступна'; return; }
  // 1) Позиція, яку система визначає без супутників (Wi-Fi, вежі) — приходить за секунду-дві.
  findMe(true);
  // 2) Стеження з максимальною точністю. Якщо вже запущене при відкритті — не дублюємо.
  if (S.gpsWatch == null) startWatch();
  // 3) Кожні 20 с — окремий запит позиції: незалежна підстраховка, коли стеження «засинає».
  clearInterval(S.netTimer);
  S.netTimer = setInterval(() => locateByNetwork(false), 20000);
}

// Сторож: iOS іноді мовчки перестає слати позицію (особливо після помилки «час вийшов»).
// Якщо 25 с нічого не приходило — перезапускаємо стеження.
setInterval(() => {
  if (!S.sensorsOn || !('geolocation' in navigator)) return;
  const quiet = Date.now() - Math.max(S.lastAnyFixAt || 0, S.watchStartedAt || 0);
  if (quiet > 25000) { stage('geo:restart'); startWatch(); locateByNetwork(false); }
}, 5000);

// Чому не вийшло — зрозумілим текстом, а не кодом помилки
function geoErrText(err) {
  if (err.code === 1) return 'Геолокацію заборонено. Параметри → Приватність і безпека → Служби геолокації → увімкнути, знайти Safari (або «Наві») → «При використанні» і «Точне місце».';
  if (err.code === 2) return 'Система не змогла визначити місце: поруч немає ні супутників, ні знайомих їй мереж. Спробуйте ще раз або вкажіть себе кнопкою «Я тут».';
  return 'Місце не визначилось вчасно. Натисніть «Де я» ще раз.';
}

// Явний пошук себе: питаємо і грубу позицію (вежі, Wi-Fi), і точну (супутники).
// Що прийде першим, те й показуємо; точна потім уточнить тихо.
function findMe(announce = true) {
  if (!('geolocation' in navigator)) { toast('Геолокація недоступна в цьому браузері'); return; }
  if (announce) toast('Шукаю вас…');
  let answered = false;
  const ok = (pos) => {
    const c = pos.coords;
    S.lastNetAt = Date.now();
    feedFix(pos, 'f');
    S.follow = true;
    if (announce && !answered) {
      answered = true;
      const a = c.accuracy;
      const r = a < 1000 ? Math.round(a) + ' м' : (a / 1000).toFixed(1) + ' км';
      if (a <= 15 || (a <= 40 && c.speed != null && c.speed >= 0)) toast(`Знайшов по супутниках, ±${r}`);
      else if (a <= 250) toast(`Знайшов по Wi-Fi, ±${r}`);
      else if (a <= 3000) toast(`Знайшов по мережі зв'язку, ±${r} — уточню під час руху`);
      else toast(`Система дала лише приблизне коло ±${r} — цього замало, щоб визначити вулицю. Увімкніть «Точне місце» в налаштуваннях iOS або вкажіть себе кнопкою «Я тут».`);
    }
    draw();
  };
  const fail = (err) => { geoErr(err); if (announce && !answered) { answered = true; toast(S.lastGeoErr); } };
  navigator.geolocation.getCurrentPosition(ok, fail, { enableHighAccuracy: false, maximumAge: 60000, timeout: 8000 });
  navigator.geolocation.getCurrentPosition(ok, () => { }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}

// Груба позиція «по мережі»: enableHighAccuracy:false просить систему не вмикати
// супутниковий приймач, тож відповідь приходить від веж зв'язку / Wi-Fi.
function locateByNetwork(initial) {
  if (!('geolocation' in navigator) || S.netPending) return;
  S.netPending = true;
  navigator.geolocation.getCurrentPosition((pos) => {
    S.netPending = false;
    const c = pos.coords;
    S.lastNetAt = Date.now();
    feedFix(pos, 'n');
    if (initial) {
      const a = Math.round(c.accuracy);
      toast(a <= 40 ? 'Позицію визначено по супутниках' : `Позицію визначено по мережі зв'язку, ±${a < 1000 ? a + ' м' : (a / 1000).toFixed(1) + ' км'} — уточню під час руху`);
      S.follow = true;
    }
  }, (err) => {
    S.netPending = false; geoErr(err);
    if (initial && err.code !== 1) toast('Позицію по мережі визначити не вдалося — вкажіть її кнопкою «Я тут»');
  }, { enableHighAccuracy: false, maximumAge: initial ? 60000 : 0, timeout: 15000 });   // періодично — лише свіжа позиція, не кешована
}

let wakeLock = null;
// ---------- екран не має гаснути ----------
// Раніше wake lock просився один раз, і якщо не вдалося (а на старті сторінка ще
// може бути не «видимою»), повторних спроб не було — екран гас посеред поїздки.
// Тому: повторні спроби, перезапит після згортання, і резервний шлях для iOS —
// беззвучне відео в циклі, яке Safari вважає приводом не гасити екран.
const KEEP_VIDEO = 'keep.mp4';   // окремий файл: data-URI-медіа на iPhone нестабільне
const Awake = {
  lock: null, video: null, mode: 'off', timer: null,
  // iOS після повернення в застосунок (з іншої програми, з головного екрана) не дає знову взяти
  // утримання без дотику (WebKit: NotAllowedError). Тому: пробуємо часто, а ще — на кожен дотик
  // до екрана, і поки утримання нема, показуємо помітну кнопку «торкніться».
  async on() {
    if (!this.timer) this.timer = setInterval(() => { if (S.sensorsOn && document.visibilityState === 'visible') this._ensure(); }, 5000);
    if (!this._vis) {
      this._vis = true;
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && S.sensorsOn) this._ensure();
      });
      addEventListener('pointerdown', () => { if (S.sensorsOn && !(this.lock && !this.lock.released)) this._ensure(true); }, true);
    }
    await this._ensure();
    return this.mode;
  },
  async _ensure(byTouch = false) {
    if (this.lock && !this.lock.released) { this._chip(); return; }
    if ('wakeLock' in navigator) {
      try {
        this.lock = await navigator.wakeLock.request('screen');
        this.lock.addEventListener('release', () => {
          logEvent('awake', 'lost');
          this.lock = null; this.mode = this.video && !this.video.paused ? 'video' : 'off'; this.lost = (this.lost || 0) + 1;
          if (S.sensorsOn && document.visibilityState === 'visible') this._ensure();
          this._chip();
        });
        if (this.mode !== 'lock') logEvent('awake', 'lock');
        this.mode = 'lock'; this.err = '';
        this._videoOff();
        this._chip();
        return;
      } catch (e) { this.lock = null; if (this.err !== (e.name || 'помилка')) logEvent('awake', 'fail ' + (e.name || '')); this.err = e.name || 'помилка'; }
    }
    this._videoOn();
    this._chip();
    if (byTouch && 'wakeLock' in navigator && !this._warned) {
      this._warned = true;
      toast('iPhone не дає тримати екран увімкненим — можливо, через режим енергозбереження. Вимкніть його або поставте «Автоблокування: ніколи»', 6000);
    }
  },
  _chip() {
    const c = $('awakeChip'); if (!c) return;
    c.style.display = (S.sensorsOn && this.mode !== 'lock' && 'wakeLock' in navigator) ? '' : 'none';
  },
  _videoOn() {
    if (SAFE) return;
    // Тільки після дотику: створення медіа при завантаженні сторінки — підозрюваний
    // у падіннях Safari («Повторення проблеми»).
    if (!this._touched) {
      if (!this._armed) { this._armed = true; const go = () => { this._touched = true; removeEventListener('pointerdown', go, true); this._videoOn(); }; addEventListener('pointerdown', go, true); }
      return;
    }
    if (!this.video) {
      const v = document.createElement('video');
      v.setAttribute('playsinline', ''); v.setAttribute('muted', ''); v.setAttribute('loop', '');
      v.muted = true; v.loop = true; v.playsInline = true; v.preload = 'auto'; v.src = KEEP_VIDEO;
      v.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0.01;pointer-events:none';
      document.body.appendChild(v);
      this.video = v;
    }
    this.video.play().then(() => { this.mode = 'video'; }).catch(() => { this.mode = 'off'; });
  },
  _videoOff() { if (this.video) { this.video.pause(); } },
  off() { try { this.lock?.release(); } catch (e) {} this.lock = null; this._videoOff(); this.mode = 'off'; clearInterval(this.timer); this.timer = null; this._chip(); }
};
async function requestWakeLock() { return Awake.on(); }

// ---------- демо ----------
// ---------- інтерфейс ----------
function toast(msg, ms = 3500) { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), ms); }
function hint(msg) { const h = $('hint'); h.textContent = msg; h.classList.toggle('show', !!msg); }
function closeSheets() { document.querySelectorAll('.sheet').forEach(s => s.classList.remove('show')); }
document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => $(b.dataset.close).classList.remove('show')));

$('btnSensors').addEventListener('click', () => { S.voice?.warmup(); startSensors(); });
$('btnHere').addEventListener('click', () => { S.hereMode = !S.hereMode; $('btnHere').classList.toggle('active', S.hereMode); hint(S.hereMode ? 'Перетягніть карту так, щоб перехрестя, на якому ви стоїте, було під прицілом, і торкніться його.' : ''); draw(); });
// ---------- єдиний пошук: адреси, вулиці, АЗС ----------
const fmtDist = (d) => d < 1000 ? Math.round(d) + ' м' : (d / 1000).toFixed(1) + ' км';
const recentGet = () => { try { return JSON.parse(localStorage.getItem('navi.recent') || '[]'); } catch { return []; } };
function recentAdd(item) {
  const list = recentGet().filter(r => !(r.kind === item.kind && r.name === item.name));
  list.unshift({ kind: item.kind, name: item.name, x: item.x, y: item.y, id: item.id || null });
  try { localStorage.setItem('navi.recent', JSON.stringify(list.slice(0, 8))); } catch { }
}

// Клавіатура iOS закриває нижню частину екрана. Тому пошук стоїть ЗВЕРХУ і підлаштовується
// під видиму область (visualViewport), щоб рядок вводу завжди було видно.
function fitSearch() {
  const sh = $('sheetSearch'); if (!sh.classList.contains('show')) return;
  const vv = window.visualViewport; if (!vv) return;
  sh.style.top = vv.offsetTop + 'px'; sh.style.maxHeight = (vv.height - 4) + 'px';
}
if (window.visualViewport) { visualViewport.addEventListener('resize', fitSearch); visualViewport.addEventListener('scroll', fitSearch); }
function openSearch() {
  if (!S.bld && !S.bldLoading) {
    if (S.routeInfo) toast('Адреси вимкнено на час маршруту (економія пам\'яті). АЗС шукати можна.', 5000);
    else loadBuildings();
  }
  $('sheetSearch').classList.add('show'); fitSearch(); setTimeout(fitSearch, 300); setTimeout(fitSearch, 700);
  $('addrInput').value = '';
  renderSearch();
  setTimeout(() => $('addrInput').focus(), 50);
}

// Збирає результати за запитом. Порожній запит показує нещодавні цілі та АЗС поруч.
function searchItems(q, tab) {
  const here = S.engine?.state.xy || [S.view.cx, S.view.cy];
  const D = (x, y) => Math.hypot(x - here[0], y - here[1]);
  const out = [];
  const norm = (t) => (t || '').toLowerCase().replace(/[’'`ʼ]/g, '').replace(/ґ/g, 'г');
  const qn = norm(q).trim();

  if (!qn) {
    if (tab !== 'fuel') for (const r of recentGet()) out.push({ ...r, sub: 'нещодавнє', d: D(r.x, r.y), group: 'Нещодавні' });
    if (tab !== 'addr') {
      const near = S.fuel.map(f => ({ f, d: D(f.x, f.y) })).sort((a, b) => a.d - b.d).slice(0, 10);
      for (const { f, d } of near) out.push(fuelItem(f, d));
    }
    return out;
  }

  if (tab !== 'addr') {
    for (const f of S.fuel) {
      if (!norm(f.name).includes(qn) && !norm(f.brand).includes(qn)) continue;
      out.push(fuelItem(f, D(f.x, f.y)));
      if (out.length > 40) break;
    }
    out.sort((a, b) => a.d - b.d);
  }
  // Населені пункти й місцевості (Миронівка, Обухів, Видубичі, Троєщина…) — з довідника назв.
  // Місця (метро, кафе, аптеки) і населені пункти: якщо в запиті є вид («метро», «аптека») — місця першими
  if (tab !== 'fuel' && qn.length >= 2) {
    const pl = S.places.length ? searchPlaces(qn, D, norm) : [];
    const po = S.pois ? searchPois(qn, D) : [];
    const hinted = qn.split(/[\s.,№#]+/).some(w => POI_HINT[w]);
    // точна назва місця («Ашан») важить більше, ніж випадковий збіг усередині назви села («Ташань»)
    const exactPo = po.length && normQ(po[0].name) === qn, exactPl = pl.length && normQ(pl[0].name).split(/[\s,]+/).includes(qn);
    if (hinted || (exactPo && !exactPl)) out.push(...po, ...pl); else out.push(...pl, ...po);
  }
  if (tab !== 'fuel' && S.bld && qn.length >= 2) {
    for (const r of S.bld.search(q, here, 20)) {
      out.push({ kind: r.streetOnly ? 'street' : 'addr', name: r.text, x: r.x, y: r.y, d: r.d,
                 sub: r.streetOnly ? 'вулиця' : 'адреса', group: 'Адреси' });
    }
  }
  return out.slice(0, 40);
}

const PLACE_KIND = { city: 'місто', town: 'місто', village: 'село', hamlet: 'селище', suburb: 'район', borough: 'район',
  quarter: 'місцевість', neighbourhood: 'мікрорайон', isolated_dwelling: 'хутір' };
const PLACE_RANK = { city: 0, town: 1, suburb: 2, borough: 2, quarter: 3, neighbourhood: 3, village: 4, hamlet: 5, isolated_dwelling: 6 };
// Службові слова в запиті («станція метро Видубичі», «село Миронівка») не заважають знайти назву.
const PLACE_STOP = new Set(['станція', 'ст', 'метро', 'м', 'місто', 'село', 'с', 'смт', 'селище', 'район', 'мікрорайон', 'масив', 'житловий', 'вокзал']);
function searchPlaces(qn, D, norm) {
  const toks = qn.split(/[\s.,]+/).filter(t => t && !PLACE_STOP.has(t));
  if (!toks.length || toks.join('').length < 3) return [];
  const res = [];
  for (const p of S.places) {
    const n = norm(p.n), words = n.split(/[\s-]+/);
    let ok = true;
    for (const t of toks) { if (!words.some(w => w.startsWith(t)) && !n.includes(t)) { ok = false; break; } }
    if (!ok) continue;
    const d = D(p.x, p.y);
    const exact = n === toks.join(' ') ? 0 : 1;
    if (d > 200000 || (exact && d > 120000)) continue;   // поза картою або далекий неточний збіг («Стара аптека» за 90+ км)
    res.push({ p, d, score: exact * 10 + (PLACE_RANK[p.k] ?? 5) * 2 - Math.log10((p.p || 0) + 1) + d / 50000 });
  }
  res.sort((a, b) => a.score - b.score);
  return res.slice(0, 8).map(({ p, d }) => ({ kind: 'place', name: p.n, x: p.x, y: p.y, d,
    sub: (PLACE_KIND[p.k] || 'місцевість') + (p.p > 1000 ? ` · ${Math.round(p.p / 1000)} тис. мешк.` : ''), group: 'Населені пункти й місцевості' }));
}

// Місця (POI): «Позняки» → станція метро, кафе «Позняки»…; «аптека» → найближчі аптеки.
const POI_ICON = { metro: '🚇', lrt: '🚊', rail: '🚆', bus: '🚌', air: '✈️', bridge: '🌉', mall: '🛍', market: '🧺', super: '🛒',
  shop: '🏪', cafe: '☕', rest: '🍽', fast: '🍔', bar: '🍺', pharm: '💊', hosp: '🏥', clinic: '🩺', dent: '🦷', vet: '🐾', bank: '🏦',
  np: '📦', post: '✉️', school: '🏫', kinder: '🧸', uni: '🎓', college: '🎓', police: '👮', fire: '🚒', gov: '🏛', court: '⚖️',
  worship: '⛪', hotel: '🏨', museum: '🖼', sight: '📸', theatre: '🎭', cinema: '🎬', park: '🌳', stadium: '🏟', sport: '🏅',
  fitness: '💪', carwash: '🧽', service: '🔧', parts: '⚙️', parking: '🅿️', charge: '🔌', water: '💧', library: '📚' };
// Слова-підказки виду: «метро Позняки», «аптека», «кафе на Оболоні»
const POI_HINT = { 'метро': ['metro'], 'м': ['metro'], 'станція': ['metro', 'rail', 'lrt'], 'ст': ['metro', 'rail'], 'вокзал': ['rail', 'bus'],
  'автостанція': ['bus'], 'автовокзал': ['bus'], 'аеропорт': ['air'], 'кафе': ['cafe'], 'кавярня': ['cafe'], 'кава': ['cafe'],
  'ресторан': ['rest'], 'піцерія': ['rest', 'fast'], 'макдональдз': ['fast'], 'бар': ['bar'], 'паб': ['bar'], 'аптека': ['pharm'],
  'лікарня': ['hosp'], 'поліклініка': ['clinic'], 'клініка': ['clinic'], 'стоматологія': ['dent'], 'магазин': ['shop', 'super'],
  'супермаркет': ['super'], 'трц': ['mall'], 'тц': ['mall'], 'трк': ['mall'], 'ринок': ['market'], 'базар': ['market'], 'парк': ['park'],
  'пошта': ['np', 'post'], 'укрпошта': ['post'], 'школа': ['school'], 'садок': ['kinder'], 'дитсадок': ['kinder'],
  'університет': ['uni'], 'коледж': ['college'], 'готель': ['hotel'], 'храм': ['worship'], 'церква': ['worship'], 'собор': ['worship'],
  'музей': ['museum'], 'театр': ['theatre'], 'кінотеатр': ['cinema'], 'кіно': ['cinema'], 'банк': ['bank'], 'сто': ['service'],
  'шиномонтаж': ['service'], 'автомийка': ['carwash'], 'мийка': ['carwash'], 'паркінг': ['parking'], 'парковка': ['parking'],
  'міст': ['bridge'], 'стадіон': ['stadium'], 'бібліотека': ['library'], 'поліція': ['police'], 'зарядка': ['charge'] };
const POI_SKIP = new Set(['на', 'біля', 'в', 'у', 'вул', 'вулиця', 'просп', 'проспект']);
// «нова пошта 5» — саме №5, а не №250: число шукаємо цілим
const isNum = (t) => /^\d+$/.test(t);
function hasNum(n, t) {
  for (let i = n.indexOf(t); i >= 0; i = n.indexOf(t, i + 1)) {
    const a = n.charCodeAt(i - 1), b = n.charCodeAt(i + t.length);
    if (!(a >= 48 && a <= 57) && !(b >= 48 && b <= 57)) return true;
  }
  return false;
}
function searchPois(qn, D) {
  const P = S.pois; if (!P) return [];
  const words = qn.split(/[\s.,№#]+/).filter(Boolean);
  const hint = new Set(); const toks = [];
  for (const w of words) { if (POI_HINT[w]) POI_HINT[w].forEach(k => hint.add(k)); else if (!POI_SKIP.has(w)) toks.push(w); }
  if (!toks.length && !hint.size) return [];
  if (toks.length && toks.join('').length < 2) return [];
  const kc = P.kinds.map(k => k[0]);
  const q = toks.join(' ');
  const res = [];
  for (let i = 0; i < P.n; i++) {
    const kind = kc[P.k[i]];
    if (!toks.length && !hint.has(kind)) continue;
    const n = P.nn[i];
    let ok = true;
    for (const t of toks) { if (!(isNum(t) ? hasNum(n, t) : n.includes(t))) { ok = false; break; } }
    if (!ok) continue;
    const d = D(P.x[i], P.y[i]);
    const exact = !toks.length ? 1 : n === q ? 0 : n.startsWith(q) ? 1 : 2;
    const score = exact * 10 + P.kinds[P.k[i]][2] * 1.5 - (hint.has(kind) ? 8 : 0) + d / 3000;
    res.push({ i, d, score });
  }
  // мало збігів — уточнюємо на ходу, багато — показуємо найкращі
  res.sort((a, b) => a.score - b.score);
  return res.slice(0, 15).map(({ i, d }) => {
    const kind = kc[P.k[i]], label = P.kinds[P.k[i]][1];
    return { kind: 'poi', pk: kind, icon: POI_ICON[kind] || '📍', name: P.name[i], x: P.x[i], y: P.y[i], d,
      sub: label + (P.sub[i] ? ' · ' + P.sub[i] : ''), group: 'Місця' };
  });
}

function fuelItem(f, d) {
  const st = S.fuelStatus[f.id];
  const sub = st ? (st.status === 'ok' ? 'працює · ' : 'не працює · ') + ago(st.t) : 'статус невідомий';
  return { kind: 'fuel', id: f.id, name: f.name || f.brand || 'АЗС', x: f.x, y: f.y, d, sub, group: 'АЗС' };
}

function renderSearch() {
  const q = $('addrInput').value;
  if (!S.bld && !S.fuel.length) { $('addrList').innerHTML = '<div class="row"><div class="name" style="color:var(--muted)">Завантажую дані…</div></div>'; return; }
  const items = searchItems(q, S.searchTab);
  S._res = items;
  if (!items.length) {
    $('addrList').innerHTML = `<div class="row"><div class="name" style="color:var(--muted)">${q.trim() ? 'Нічого не знайдено. Спробуйте «Хрещатик 22», «Миронівка» або «ОККО».' : 'Почніть вводити адресу, місто чи назву АЗС'}</div></div>`;
    return;
  }
  let html = '', group = '';
  items.forEach((r, k) => {
    if (r.group !== group) { group = r.group; html += `<div style="color:var(--muted);font-size:13px;margin:10px 0 2px">${group}</div>`; }
    const icon = r.icon || (r.kind === 'fuel' ? '⛽' : r.kind === 'street' ? '🛣' : r.kind === 'place' ? '📍' : '🏠');
    const status = r.kind === 'fuel' ? `<div class="seg"><button data-st="ok" data-k="${k}" class="${S.fuelStatus[r.id]?.status === 'ok' ? 'on ok' : ''}">є</button><button data-st="bad" data-k="${k}" class="${S.fuelStatus[r.id]?.status === 'bad' ? 'on bad' : ''}">нема</button></div>` : '';
    html += `<div class="row"><div class="name">${icon} ${r.name}<small>${r.sub} · ${fmtDist(r.d)}</small></div>${status}<button data-show="1" data-k="${k}" style="flex:none">👁</button><button data-go="1" data-k="${k}" style="flex:none">Маршрут</button></div>`;
  });
  $('addrList').innerHTML = html;
}

$('btnMore').addEventListener('click', () => $('sheetMore').classList.add('show'));
$('btnFlip').addEventListener('click', () => { S.engine.flipTurns(); toast('Знак поворотів перемкнено'); });
$('btnParticles').addEventListener('click', () => { S.showParticles = !S.showParticles; toast(S.showParticles ? 'Гіпотези показано' : 'Гіпотези сховано'); draw(); });
function refreshOrientBtn() {
  const b = $('btnOrient'), v = S.view; if (!b) return;
  const turned = !v.rotate && Math.abs(v.rot || 0) > 0.02;
  b.textContent = v.rotate ? '⬆︎ Курс' : turned ? '🧭 Північ' : '⬆︎ Пн';
  b.classList.toggle('on', v.rotate || turned);
}
function setOrient(rotate, say = true) {
  S.view.rotate = rotate;
  if (rotate) S.view.rot = 0;
  const b = $('btnOrient');
  refreshOrientBtn();
  const r = $('btnRotate'); if (r) r.textContent = rotate ? 'Карта за курсом' : 'Карта на північ';
  if (say) toast(rotate ? 'Карта крутиться за курсом' : 'Карта зафіксована на північ');
  try { localStorage.setItem('navi.rotate', rotate ? '1' : '0'); } catch (e) {}
  draw();
}
$('btnRotate').addEventListener('click', () => setOrient(!S.view.rotate));
$('btnOrient').addEventListener('click', () => {
  // карту повернули пальцями — перший дотик повертає північ угору, другий вмикає «за курсом»
  if (!S.view.rotate && Math.abs(S.view.rot || 0) > 0.02) { S.view.rot = 0; refreshOrientBtn(); toast('Північ угорі'); draw(); return; }
  setOrient(!S.view.rotate);
});
// Рух із курсом угору — основний режим навігації, тому він типовий.
try {
  if (localStorage.getItem('navi.orientDefault') !== '1') { localStorage.setItem('navi.orientDefault', '1'); localStorage.setItem('navi.rotate', '1'); }
  setOrient(localStorage.getItem('navi.rotate') !== '0', false);
} catch (e) { setOrient(true, false); }
$('btnSearch').addEventListener('click', openSearch);
$('btnCenter').addEventListener('click', () => {
  const st = S.engine?.state;
  if (st?.xy) { S.follow = true; S.view.scale = Math.max(S.view.scale, 1.2); S.view.cx = st.xy[0]; S.view.cy = st.xy[1]; draw(); }
  findMe(true);   // навіть якщо точка вже є — просимо свіжу
});
$('addrInput').addEventListener('input', renderSearch);
document.querySelector('#sheetSearch .tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  S.searchTab = b.dataset.tab;
  document.querySelectorAll('#sheetSearch .tabs button').forEach(x => x.classList.toggle('on', x === b));
  renderSearch();
});
$('addrList').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const r = S._res[+b.dataset.k];
  if (!r) return;
  if (b.dataset.st !== undefined) {  // позначка статусу АЗС
    const cur = S.fuelStatus[r.id]?.status;
    setFuelStatus(r.id, cur === b.dataset.st ? null : b.dataset.st);
    renderSearch();
    return;
  }
  closeSheets();
  S.target = { kind: r.kind, id: r.id, x: r.x, y: r.y, name: r.name, icon: r.icon };
  if (b.dataset.show !== undefined) {
    S.follow = false; S.view.cx = r.x; S.view.cy = r.y; S.view.scale = Math.max(S.view.scale, 1.8);
    draw(); toast(r.name);
    return;
  }
  recentAdd(r);
  routeTo(S.target);
});

$('btnLocateNet').addEventListener('click', () => { closeSheets(); findMe(true); });
// Кнопка звуку на карті: один дотик — наступний режим (голос → сигнали → тиша).
const SOUND_ICON = { voice: '🔊', chime: '🔔', off: '🔇', system: '🗣' };
function refreshSoundBtn() {
  if (!S.voice) return;
  const b = $('btnSound'); if (b) b.textContent = SOUND_ICON[S.voice.mode] || '🔊';
  const vs = $('voiceState'); if (vs) vs.textContent = VOICE_MODES[S.voice.mode];
  const sp = $('speakerState'); if (sp) sp.textContent = S.voice.status();
}
// Пробна фраза в новому режимі — щоб одразу чути, що звук іде і музика не зупиняється
function voiceSample() {
  const v = S.voice;
  if (v.mode === 'voice') {
    v.loadPack().then(() => v._loadPart(0)).then(() => {
      refreshSoundBtn();
      if (!v.playKeys(['voice_on'])) toast(v.pack ? 'Голос ще завантажується — поки що сигнали' : 'Готового голосу ще немає на сайті — поки що сигнали', 4000);
    });
  } else if (v.mode === 'chime') v.chime('right');
  else if (v.mode === 'system') setTimeout(() => v.say('Через двісті метрів праворуч', 'test' + Date.now()), 300);
}
function voiceTip() {
  try { if (localStorage.getItem('navi.voiceTip') === '1') return; localStorage.setItem('navi.voiceTip', '1'); } catch { }
  setTimeout(() => toast('Голос накладається на музику й не зупиняє її. Якщо телефон на беззвучному — iPhone підказки глушить', 6000), 2600);
}
$('btnSound')?.addEventListener('click', () => {
  const m = S.voice.nextQuick(); S.voice.warmup(); refreshSoundBtn();
  toast(m === 'voice' ? '🔊 Голос поверх музики' : m === 'chime' ? '🔔 Сигнали — музика грає, підказки на екрані' : '🔇 Тиша — лише екран', 2500);
  voiceSample(); if (m === 'voice') voiceTip();
});
$('btnVoice').addEventListener('click', () => {
  const m = S.voice.nextMode(); S.voice.warmup(); refreshSoundBtn();
  if (m === 'voice') toast('Голос поверх музики', 2500);
  else if (m === 'chime') toast('Сигнали: праворуч — два тони вгору, ліворуч — вниз. Музика не зупиняється', 5000);
  else if (m === 'system') toast(S.voice.hasUk ? 'Голос iPhone: називає вулиці, але ставить музику на паузу' : 'Голос iPhone (українського в системі немає — буде англійський). Музику ставить на паузу', 5000);
  else toast('Підказки вимкнено');
  voiceSample();
});
$('btnSpeaker')?.addEventListener('click', async () => {
  const v = S.voice; S.voice.warmup();
  await v.loadPack();
  if (!v.pack) { toast('Готового голосу ще немає на сайті', 3000); refreshSoundBtn(); return; }
  const sp = v.nextSpeaker(); refreshSoundBtn();
  if (v.mode !== 'voice') { v.setMode('voice'); refreshSoundBtn(); }
  toast('Диктор: ' + sp.label, 2000);
  await v._loadPart(0); refreshSoundBtn(); v.playKeys(['voice_on']);
});
function updateTrafficInfo() {
  const st = S.traffic.stats();
  $('trafficInfo').textContent = st.edges ? `${st.edges} ділянок, ${st.hours.toFixed(1)} год поїздок` : 'ще нічого не записано';
}
$('btnTraffic').addEventListener('click', () => { S.showTraffic = !S.showTraffic; toast(S.showTraffic ? 'Шар пробок увімкнено' : 'Шар пробок вимкнено'); draw(); });
$('btnTrafficClear').addEventListener('click', () => { S.traffic.clear(); updateTrafficInfo(); draw(); toast('Пам\'ять пробок очищено'); });
setInterval(updateTrafficInfo, 10000);
// --- автозапис поїздок ---
const autoRecOn = () => { try { return localStorage.getItem('navi.autorec') !== '0'; } catch (e) { return true; } };

function startAutoRec() {
  if (S.recording || !S.engine || SAFE) return;
  S.engine.startRecording();
  S.recording = true;
  updateRecInfo();
}

// ---------- масштаб за швидкістю ----------
// На трасі треба бачити далі, у місті — ближче. Міряємо не «кратністю зуму»,
// а скільком секундам дороги попереду має вистачити екрана.
const autoZoomOn = () => { try { return localStorage.getItem('navi.autozoom') !== '0'; } catch (e) { return true; } };
const LOOKAHEAD_S = 25;

function applyAutoZoom(speed) {
  if (!S.follow || !autoZoomOn()) return;
  if (gesture && gesture.pts && gesture.pts.size) return;          // поки палець на екрані — не лізем
  if (Date.now() - (S.lastManualZoom || 0) < 10000) return;        // після ручного зуму даємо 10 с
  const ahead = Math.max(400, Math.min(2500, speed * LOOKAHEAD_S));
  // скільки екрана над «я» видно між плашками
  const F = freeArea(), ay = S.anch ? S.anch[1] : innerHeight / 2;
  const target = clampScale(Math.max(120, ay - F.top) / ahead);
  S.view.scale += (target - S.view.scale) * 0.04;                  // плавно, без ривків
}

function updateZoomInfo() {
  const el = $('zoomInfo'); if (!el) return;
  const b = $('btnAutoZoom');
  if (b) b.classList.toggle('active', autoZoomOn());
  el.textContent = autoZoomOn() ? `екран тримає ~${LOOKAHEAD_S} с дороги попереду` : 'вимкнено, масштаб лише вручну';
}

$('btnAutoZoom').addEventListener('click', () => {
  const on = !autoZoomOn();
  try { localStorage.setItem('navi.autozoom', on ? '1' : '0'); } catch (e) {}
  toast(on ? 'Масштаб підбирається за швидкістю' : 'Масштаб лише вручну');
  updateZoomInfo();
});

function updateTrailInfo() {
  const el = $('trailInfo'); if (!el) return;
  let trail = [], errs = [];
  try { trail = JSON.parse(localStorage.getItem(TRAIL_KEY) || '[]'); errs = JSON.parse(localStorage.getItem(ERR_KEY) || '[]'); } catch (e) {}
  const ua = navigator.userAgent.match(/iPhone OS (\d+_\d+)/)?.[1]?.replace('_', '.') || '';
  const sv = window.NAVI_SERVER_VER ? ` · на сервері ${window.NAVI_SERVER_VER}` : '';
  const env = [
    navigator.standalone ? 'з екрана Домівка' : 'у браузері',
    `${screen.width}×${screen.height}@${window.devicePixelRatio}`,
    'wakeLock: ' + ('wakeLock' in navigator ? 'є' : 'нема') + ' · екран: ' + Awake.mode + (Awake.lost ? ' · втрат ' + Awake.lost : '') + (Awake.err ? ' · ' + Awake.err : '') + (S.engine?.state?.holds ? ' · утримань на зупинці ' + S.engine.state.holds : ''),
    'дані: граф ' + (S.graph ? 'є' : 'нема') + ', будинки ' + (S.bld ? 'є' : (S.bldLoading ? 'вантажаться' : 'НЕМА')) + ', місцевості ' + (S.places ? 'є' : 'нема'),
    'датчики руху: ' + (S.motionOn ? 'є' : 'нема') + ' · джерело: ' + (S.engine?.state?.source || '—'),
    'звук: ' + audioSessionInfo() + ' (ambient — музика грає) · ' + (S.voice ? VOICE_MODES[S.voice.mode] + ' · ' + S.voice.status() : '—'),
    'місця: ' + (S.pois ? S.pois.n + ' (' + S.pois.built + ')' : 'немає') + ', смуги: ' + (S.lanes ? S.lanes.n : 'немає'),
    (() => { const n10 = S.fixLog.filter(r => r[1] !== '' && Date.now() - r[0] < 600000); const acc = n10.map(r => r[3]).sort((a, b) => a - b);
      return `позиція: останній фікс ${S.lastAnyFixAt ? Math.round((Date.now() - S.lastAnyFixAt) / 1000) + ' с тому, ±' + Math.round(S.lastFixAcc) + ' м' : 'ще не було'}; за 10 хв ${n10.length} фіксів` + (acc.length ? `, похибка медіана ${acc[acc.length >> 1]} м` : '') + (S.lastGeoErr ? `; помилка: ${S.lastGeoErr.slice(0, 60)}` : ''); })(),
    'рушій пошуку: ' + (window.NAVI_RLVL >= 1 ? 'JS (запасний)' : 'WebAssembly — ' + (S.wasmState || '—') + (S.wasm ? `, ${S.wasm.memoryMB} МБ` : '')) + (S.engineUsed ? ` · востаннє: ${S.engineUsed}` : ''),
    'економія пам\'яті: ' + (ECO() ? 'так' : 'ні'),
    localStorage.getItem('navi.memtest') ? `тест пам'яті: ${localStorage.getItem('navi.memtest')}` : null,
    performance.memory ? `пам'ять JS: ${Math.round(performance.memory.usedJSHeapSize / 1048576)} МБ` : null,
  ].filter(Boolean).join('\n');
  el.textContent = `${$('ver')?.textContent || ''}${sv}${ua ? ' · iOS ' + ua : ''}${SAFE ? ' · безпечний режим' : ''}\n${env}\n`
    + (errs.length ? 'ПОМИЛКИ:\n' + errs.slice(-5).join('\n') + '\n' : '')
    + (localStorage.getItem('navi.ast') ? 'останній крок пошуку: ' + localStorage.getItem('navi.ast') + '\n' : '')
    + 'етапи: ' + trail.slice(-12).join(' → ');
}
function updateEcoInfo() { const e = $('ecoInfo'); if (e) e.textContent = ECO() ? 'увімкнена: на час маршруту адреси вимкнені, зате пошук не падає' : 'вимкнена'; }
$('btnEco')?.addEventListener('click', () => { try { localStorage.setItem('navi.eco2', ECO() ? '0' : '1'); } catch { } updateEcoInfo(); toast(ECO() ? 'Економію пам\'яті увімкнено' : 'Економію вимкнено'); });
updateEcoInfo();
// Тест пам'яті: виділяє по 8 МБ, доки систему не вичерпано. Перед кожним кроком число пишеться
// в localStorage, тож після перезапуску в журналі видно, скільки телефон дозволив.
$('btnMem')?.addEventListener('click', async () => {
  const keep = []; let mb = 0;
  toast('Тест пам\'яті. Програма може перезапуститись — це нормально, відкрийте журнал', 7000);
  for (;;) {
    try { localStorage.setItem('navi.memtest', 'дозволено щонайменше ' + mb + ' МБ понад звичайне'); } catch { }
    const a = new Uint8Array(8 << 20); a.fill(1); keep.push(a); mb += 8;
    $('memInfo').textContent = `виділено ${mb} МБ…`;
    if (mb >= 800) break;
    await new Promise(r => setTimeout(r, 40));
  }
  keep.length = 0;
  try { localStorage.setItem('navi.memtest', 'витримало 800 МБ без падіння'); } catch { }
  $('memInfo').textContent = 'витримало 800 МБ'; updateTrailInfo();
});
$('btnUpdate')?.addEventListener('click', async () => { toast('Оновлюю код…'); await hardReset(); });
if ($('safeInfo')) {
  $('safeInfo').textContent = SAFE ? 'увімкнений: без голосу й автозапису' : 'вимкнений — усе працює звичайно';
  $('btnSafeExit').textContent = SAFE ? 'Вийти' : 'Увімкнути';
  $('btnSafeExit').addEventListener('click', () => SAFE ? leaveSafeMode() : location.replace(location.pathname + '?safe=1'));
}
$('btnTrailCopy')?.addEventListener('click', async () => {
  const txt = $('trailInfo').textContent;
  try { await navigator.clipboard.writeText(txt); toast('Журнал скопійовано — вставте його мені в чат'); }
  catch (e) { toast('Не вдалося скопіювати — зробіть скриншот'); }
});
$('btnTrailClear')?.addEventListener('click', () => { try { localStorage.removeItem(TRAIL_KEY); localStorage.removeItem(ERR_KEY); localStorage.removeItem('navi.rlvl'); } catch (e) {} updateTrailInfo(); toast('Журнал очищено'); });

function updateScreenInfo() {
  const el = $('screenInfo'); if (!el) return;
  el.textContent = ({ lock: 'екран не гасне (системне утримання)', video: 'екран не гасне (резервний спосіб)', off: Awake._touched ? 'не вдалося втримати — екран може гаснути' : 'торкніться екрана, щоб увімкнути утримання' }[Awake.mode] || '—');
}

function updateRecInfo() {
  const el = $('recInfo'); if (!el) return;
  const b = $('btnAutoRec');
  if (!autoRecOn()) { el.textContent = 'вимкнено'; if (b) b.classList.remove('active'); return; }
  if (b) b.classList.add('active');
  const n = S.engine ? S.engine.recordedSamples : 0;
  el.textContent = n ? `записано ${Math.round(n / 50 / 60)} хв (${n.toLocaleString('uk')} семплів)` : 'увімкнено, чекаю на датчики руху';
}
setInterval(() => { updateRecInfo(); updateScreenInfo(); updateZoomInfo(); updateTrailInfo(); }, 5000);

$('btnAutoRec').addEventListener('click', () => {
  const on = !autoRecOn();
  try { localStorage.setItem('navi.autorec', on ? '1' : '0'); } catch (e) {}
  if (on) { startAutoRec(); toast('Поїздки записуються автоматично'); }
  else { S.engine?.stopRecording(); S.recording = false; toast('Автозапис вимкнено'); }
  updateRecInfo();
});

async function shareFixLog() {
  if (!S.fixLog.length) { toast('Журнал позицій порожній'); return false; }
  const head = 'час,lat,lon,похибка_м,швидкість_мс,курс,звідки,режим,стан,вік_с\n';
  const csv = head + S.fixLog.map(r => [new Date(r[0]).toISOString(), ...r.slice(1)].join(',')).join('\n');
  const name = `navi-pozycii-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.csv`;
  const file = new File([csv], name, { type: 'text/csv' });
  try {
    if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: 'Журнал позицій Наві' }); return true; }
  } catch (e) { if (e.name === 'AbortError') return false; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  return true;
}
$('btnFixLog')?.addEventListener('click', () => shareFixLog());
// Після поїздки без GPS (хвилина й більше) — помітна кнопка надіслати журнал: з нього видно, що iPhone давав.
$('alarmLogChip')?.addEventListener('click', async () => {
  if (await shareFixLog()) { S.alarmShared = true; try { localStorage.removeItem('navi.alarmLog'); } catch { } $('alarmLogChip').style.display = 'none'; }
});
function updateAlarmLogChip(st) {
  const now = Date.now();
  // під час маршруту — коротко голосом, коли супутники зникли (наосліп) і коли повернулись (не частіше раз на 10 хв)
  if (S.routeInfo && S.voice && st.source && st.source !== S._vSrc) {
    if (st.source === 'dr' && S._vSrc && now - (S._vLost || 0) > 600000) { S._vLost = now; S._blindT = now; S.voice.say('Сигнал супутників зник, веду за датчиками', 'gpslost', 0, ['gps_lost']); }
    else if (st.source === 'dr' && !S._blindT) S._blindT = now;
    if (st.source === 'gps') {
      if (S._blindT && now - S._blindT > 60000 && now - (S._vBack || 0) > 600000) { S._vBack = now; S.voice.say('Супутники знову на звʼязку', 'gpsback', 0, ['gps_back']); }
      S._blindT = 0;
    }
    S._vSrc = st.source;
  }
  if (st.source && st.source !== 'gps' && st.source !== 'none') { S.noGpsSince = S.noGpsSince || now; if (now - S.noGpsSince > 60000 && !S.alarmShared) { try { localStorage.setItem('navi.alarmLog', '1'); } catch { } } }
  else if (st.source === 'gps') { S.noGpsSince = 0; S.alarmShared = false; }
  let flag = false; try { flag = localStorage.getItem('navi.alarmLog') === '1'; } catch { }
  const c = $('alarmLogChip'); if (c) c.style.display = flag ? '' : 'none';
}
$('btnFixLogClear')?.addEventListener('click', () => { S.fixLog.length = 0; try { localStorage.removeItem(FIXLOG_KEY); } catch { } toast('Журнал позицій очищено'); });

$('btnRec').addEventListener('click', () => {
  const log = S.engine ? S.engine.exportLog() : [];
  if (!log.length) { toast('Записувати ще нічого — увімкніть датчики руху й проїдьте трохи'); return; }
  const blob = new Blob([JSON.stringify({ origin: S.graph.origin, ver: $('ver')?.textContent || '', log })], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `navi-log-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  toast(`Збережено ${log.length.toLocaleString('uk')} записів`);
});

// Поточне місце словами: вулиця, по якій їдемо, і найближчий будинок з номером.
let whereCache = { t: 0, text: '' };
function updateWhere() {
  const st = S.engine?.state;
  const el = $('where');
  el.classList.toggle('hide', $('turn').classList.contains('show'));
  if (!st || !st.xy) { el.innerHTML = ''; return; }
  const now = Date.now();
  if (now - whereCache.t < 1500) { el.innerHTML = whereCache.text ? `<span>${whereCache.text}</span>` : ''; return; }
  whereCache.t = now;
  let street = st.edge && st.edge.name ? st.edge.name : '';
  let house = '';
  if (S.bld) { const i = S.bld.nearest(st.xy, 80); if (i >= 0) house = S.bld.label(i); }
  // Якщо будинок на тій самій вулиці — не повторюємо її назву двічі
  const sameStreet = street && house && normStreet(house).startsWith(normStreet(street));
  let text;
  if (house && (sameStreet || !street)) text = '📍 ' + house;
  else if (house && street) text = `📍 ${street} · біля ${house}`;
  else if (street) text = '📍 ' + street;
  else text = '📍 поза вулицями';
  whereCache.text = text;
  el.innerHTML = `<span>${text}</span>`;
}

function updateStatus() {
  const eng = S.engine; if (!eng) return;
  const st = eng.tick();
  // Без GPS швидкість — оцінка з датчиків і карти, а не вимір. Показуємо її з «≈»,
  // щоб число не читалося як точне: акселерометр принципово не бачить сталої швидкості.
  const kmh = Math.round(st.speed * 3.6);
  // Точна цифра — лише від супутників. Інакше це оцінка: округлюємо до 5 і чесно ставимо «≈».
  $('speed').textContent = st.source === 'gps' ? String(kmh) : (kmh < 3 ? '0' : '≈' + Math.max(5, Math.round(kmh / 5) * 5));
  if (S.sensorsOn) { eng.updateSource(); eng.coastTick(); updateMotionChip(); updateAlarmLogChip(st); }
  const netAcc = st.net ? (st.net.acc < 1000 ? Math.round(st.net.acc) + ' м' : (st.net.acc / 1000).toFixed(1) + ' км') : '';
  const fixAge = S.lastAnyFixAt ? Math.round((Date.now() - S.lastAnyFixAt) / 1000) : null;
  const ageTxt = fixAge !== null && fixAge >= 8 ? ` · ${fixAge < 120 ? fixAge + ' с' : Math.round(fixAge / 60) + ' хв'} без даних` : '';
  const gpsTxt = {
    none: S.sensorsOn ? 'Шукаю позицію…' : 'Позиції нема', ok: 'Супутники',
    wifi: `Wi-Fi/вежі ±${Math.round(st.leadAcc || S.lastFixAcc || 0)} м`,
    weak: 'Wi-Fi / слабкий сигнал', lost: 'Сигналу позиції нема',
    net: netAcc ? `Мережа зв'язку ±${netAcc}` : "Мережа зв'язку",
    coarse: st.hint ? `Лише приблизно ±${(st.hint.acc / 1000).toFixed(1)} км` : 'Лише приблизно',
    rejected: 'GPS підмінений',
    jammed: netAcc ? `GPS глушиться · мережа ±${netAcc}` : 'GPS глушиться',
  }[st.gps] || '—';
  $('txtGps').textContent = gpsTxt + (st.gps === 'ok' ? '' : ageTxt);
  $('dotGps').className = 'dot ' + (st.gps === 'ok' ? 'ok' : st.gps === 'weak' || st.gps === 'net' || st.gps === 'wifi' ? 'warn' : st.gps === 'rejected' || st.gps === 'jammed' || st.gps === 'lost' ? 'bad' : '');
  let modeTxt = { init: 'немає позиції', hint: 'уточніть «Я тут»', calibrating: 'калібрую осі…', tracking: 'веду' }[st.mode] || st.mode;
  if (st.mode === 'tracking') modeTxt = st.source === 'gps' ? 'веду по GPS' : st.source === 'wifi' ? 'веду по Wi-Fi/мережі'
    : st.routeLock ? 'наосліп · по маршруту'
    : st.coasting ? 'наосліп · за швидкістю'
    : st.handled ? 'наосліп · телефон у руках'
    : st.stopped ? 'наосліп · стоїмо' : 'наосліп · датчики';
  if (!st.xy && st.spoof) modeTxt = 'GPS підмінено — вкажіть себе «Я тут»';
  $('txtMode').textContent = modeTxt;
  $('dotMode').className = 'dot ' + (st.mode === 'tracking' ? (st.source === 'gps' ? 'ok' : 'warn') : st.mode === 'calibrating' ? 'warn' : '');
  // Частка ваги найкращої дороги мало що каже людині — показуємо радіус і стан словами
  if (!st.xy) $('conf').textContent = st.hint ? `ви десь у колі ±${(st.hint.acc / 1000).toFixed(1)} км` : 'позицію не визначено';
  else {
    const r = st.spread < 1000 ? Math.round(st.spread) + ' м' : (st.spread / 1000).toFixed(1) + ' км';
    const word = st.spread < 40 && st.confidence > 0.5 ? 'точно' : st.spread < 150 ? 'приблизно' : 'уточнюю';
    $('conf').textContent = `${word} ±${r}`;
  }
  // Плавний показ: точка не стрибає туди-сюди на кожному фіксі, а «підтягується» за ~0.3 с.
  // Великий стрибок (>120 м — нова позиція, «Я тут») показуємо одразу.
  if (st.xy) {
    const tNow = performance.now() / 1000, dtd = Math.min(0.5, tNow - (S.dispT || tNow)); S.dispT = tNow;
    if (!S.disp || Math.hypot(st.xy[0] - S.disp[0], st.xy[1] - S.disp[1]) > 120) S.disp = st.xy.slice();
    else {
      const dx = st.xy[0] - S.disp[0], dy = st.xy[1] - S.disp[1];
      const a = 1 - Math.exp(-dtd / 0.3); S.disp = [S.disp[0] + dx * a, S.disp[1] + dy * a];
    }
  } else S.disp = null;
  updateAnchor(st);
  if (S.follow && st.xy) { const d = S.disp || st.xy; S.view.cx += (d[0] - S.view.cx) * 0.3; S.view.cy += (d[1] - S.view.cy) * 0.3; applyAutoZoom(st.speed); }
  else if (S.follow && st.hint && !S.hintShown) {
    // показуємо коло цілком, щоб було видно, про яку частину області йдеться
    S.hintShown = true;
    S.view.cx = st.hint.xy[0]; S.view.cy = st.hint.xy[1];
    S.view.scale = clampScale(Math.min(innerWidth, innerHeight) * 0.42 / st.hint.acc);
  }
  $('btnCenter').classList.add('show');
  $('btnCenter').classList.toggle('on', !!S.follow);
  // Діагностика в «⋯»: що саме відповіла система останнього разу
  const gi = $('geoInfo');
  if (gi) {
    if (S.lastGeoErr) gi.textContent = S.lastGeoErr;
    else if (S.lastNetAt) gi.textContent = `останній відгук ${Math.round((Date.now() - S.lastNetAt) / 1000)} с тому` + (st.net ? `, ±${Math.round(st.net.acc)} м` : '');
    else gi.textContent = S.sensorsOn ? 'запит надіслано, відповіді ще немає' : 'натисніть «Старт» або «Де я»';
  }
  updateWhere();
  updateTurn();
}
// Пам'ять пробок: скільки часу й метрів проведено на кожному ребрі (за годинником датчиків)
function trackTraffic() {
  const eng = S.engine; if (!eng || !S.traffic) return;
  const st = eng.state, t = eng.lastStepT;
  if (t == null || !st.edge) { S.track = null; return; }
  const tr = S.track;
  if (!tr || tr.edge !== st.edge.id) {
    if (tr && tr.time >= 1 && tr.good) S.traffic.observe(tr.edge, tr.time, tr.dist);
    S.track = { edge: st.edge.id, t, time: 0, dist: 0, good: true };
    return;
  }
  const dt = t - tr.t; if (dt <= 0 || dt > 5) { tr.t = t; return; }
  tr.t = t; tr.time += dt; tr.dist += st.speed * dt;
  if (st.confidence < 0.6 || st.spread > 60) tr.good = false; // непевна позиція — не вчимось
}
setInterval(() => S.traffic && S.traffic.save(), 30000);
addEventListener('pagehide', () => S.traffic && S.traffic.save());

function loop(now) {
  if (now - S.lastDraw > 66) { updateStatus(); trackTraffic(); draw(); S.lastDraw = now; }
  requestAnimationFrame(loop);
}

// ---------- старт ----------
(async function main() {
  earlyGeo();   // позиція шукається паралельно із завантаженням карти
  const { graph, fuel, real } = await loadData();
  S.graph = graph; S.fuel = fuel;
  S.traffic = new TrafficMemory(`${graph.meta?.name || 'map'}|${graph.nNodes}|${graph.n}`);
  updateTrafficInfo();
  S.engine = new NavEngine(S.graph, { motion: { gravitySign: IS_IOS ? -1 : 1 } });
  S.engine.onEvent = (kind, info) => logEvent(kind, info);   // світлофор/поштовх — у журнал позицій
  if (S.anchors) S.engine.setAnchors(S.anchors);
  if (real) { for (const f of geoQueue.splice(0)) S.engine.pushGps(f); if (S.engine.state.xy) S.follow = true; } else geoQueue.length = 0;
  S.voice = new Voice(); refreshSoundBtn();
  if (S.voice.mode === 'voice') S.voice.loadPack().then(refreshSoundBtn);
  // перший дотик до екрана «розблоковує» звук (iOS): і для голосу, і для сигналів
  addEventListener('touchend', () => S.voice.warmup(), { once: true, capture: true });
  addEventListener('click', () => S.voice.warmup(), { once: true, capture: true });
  // центр карти: остання збережена позиція, інакше опорна точка (центр Києва) або середина тестового міста
  const saved = JSON.parse(localStorage.getItem('navi.view') || 'null');
  if (saved && real) { S.view.cx = saved.cx; S.view.cy = saved.cy; S.view.scale = saved.scale; }
  else if (real) { S.view.cx = 0; S.view.cy = 0; S.view.scale = 0.6; }
  else { S.view.cx = (graph.bounds.minX + graph.bounds.maxX) / 2; S.view.cy = (graph.bounds.minY + graph.bounds.maxY) / 2; }
  setInterval(() => { try { localStorage.setItem('navi.view', JSON.stringify({ cx: S.view.cx, cy: S.view.cy, scale: S.view.scale })); } catch { } }, 5000);
  resize(); requestAnimationFrame(loop);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { });
  updateRecInfo(); updateScreenInfo(); updateZoomInfo(); updateTrailInfo();
  stage('data');
  if (navigator.onLine) setTimeout(checkServerVersion, 4000);
  if (SAFE) {
    hint(crashedLastTime
      ? `Два запуски поспіль не дійшли до кінця (останній — етап «${prevStage.split('@')[0]}»). Зараз безпечний режим: без голосу й автозапису. Вийти — у «⋯» → «Безпечний режим».`
      : 'Безпечний режим: без голосу й автозапису.');
    setTimeout(markOk, 3000);
  } else {
    setTimeout(markOk, 3000);
  }
  // Позиція вмикається сама навіть у безпечному режимі: GPS до падінь стосунку не має.
  if (real) autoStart();
  const seen = localStorage.getItem('navi.seen');
  if (!seen) { hint('Застосунок уже шукає вас. Торкніться екрана — увімкнуться датчики руху, і він вестиме по них і по карті, навіть коли GPS глушать. «Пошук» — адреси та АЗС.'); localStorage.setItem('navi.seen', '1'); setTimeout(() => hint(''), 14000); }
})();
if (/[?&]t=1\b/.test(location.search)) window.__S = S;   // лише для автоматичних перевірок
window.NAVI_BOOTED = 1;   // сторожу в index.html: модулі завантажились і код запустився
