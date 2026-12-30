// Траса без GPS на справжньому графі Києва: правда — симуляція авто з датчиками телефону,
// позиції — лише вежі (±0.7 км, раз на 30 с) і зрідка Wi-Fi (±70 м, раз на ~2.5 хв), як у журналі 06.12.
// node tools/hwsim.mjs [кількість поїздок] [route|noroute]
import fs from 'fs';
import { RoadGraph } from '../js/graph.js';
import { NavEngine } from '../js/engine.js';
import { simulateDrive, rotationMatrix } from '../js/simulator.js';
import { mulberry32, dist, randn } from '../js/geo.js';
// SIG=1 — світлофори на перехрестях великих вулиць (якорі рушія + червоне в симуляції); CITY=1 — поїздки містом;
// JAM=0.03 — ще й зупинки в заторах будь-де (4–30 с); OSF=1 — гравітацію відділяє «iOS» (як у справжньому
// CRAWL=1 — затор 7 хв з кожних 12 (2 — рідший), RVIB=1 — тремтіння як у журналі 26.12, NOWIFI=1 — лише вежі.
// GAP=90 — застосунок у фоні GAP с раз на 5 хв; GAPSLOW=60 — у фоні, коли стоїмо чи плентаємось. SHAKE=0.4 — телефон трясеться в кріпленні (бруківка). FLICK=1 — GPS уривками; WOB=0.06 — водій «гуляє» в смузі (рад). SPD=0.7 / 1.35 — авто їде повільніше / швидше, ніж рушій вважає типовим; OSF — див. вище (як у справжньому
// iPhone; без цього зупинки детектор майже не бачить), QUIET=1 — ще й тихий акселерометр.
// LOG=1 — вежі такі, як у справжніх журналах 01–11.12 (заявлено ±0.4–2.6 км, насправді вбік від дороги
// 35–150 м, а вздовж — запізнення на 5–40 с), раз на 5–40 с; Wi-Fi ±60–130 м (σ ~40 м) раз на 30–170 с.
// Без LOG вежі гірші за справжні: ±700 м по кожній осі.
const LOG = !!process.env.LOG;
const N = +(process.argv[2] || 3), withRoute = (process.argv[3] || 'route') === 'route';
const g = RoadGraph.fromBinary(fs.readFileSync(new URL('../data/graph.bin', import.meta.url)).buffer.slice(0));
const tmp = new NavEngine(g); const P = tmp.proj;
function nearNode(lat, lon) { const [x, y] = P.toXY(lat, lon); let b = -1, bd = 1e18; for (let n = 0; n < g.nNodes; n++) { const [nx, ny] = g.nodeXY(n); const d = (nx - x) ** 2 + (ny - y) ** 2; if (d < bd) { bd = d; b = n; } } return b; }
const TRIPS = [
  [[50.2582, 30.5487], [50.4710, 30.5210]],   // Обухівська траса → Поділ (06.12)
  [[50.3412, 30.5473], [50.4583, 30.5275]],   // Конча-Заспа → Поштова
  [[50.4400, 30.6300], [50.5100, 30.8000]],   // лівий берег → Бровари
  [[50.4560, 30.3650], [50.5200, 30.2500]],   // Святошин → Ірпінь
];
const TRIPS_CITY = [
  [[50.4530, 30.4570], [50.4270, 30.5390]],   // Лук'янівка → Печерськ
  [[50.5050, 30.4980], [50.4420, 30.4890]],   // Оболонь → Вокзал
  [[50.4280, 30.6230], [50.4470, 30.5220]],   // Дарниця → Хрещатик
  [[50.3800, 30.4600], [50.4650, 30.5150]],   // Теремки → Поділ
];
if (process.env.CITY) TRIPS.splice(0, TRIPS.length, ...TRIPS_CITY);
let SIGNALS = null, ANCH = null;
if (process.env.SIG) {
  const r0 = mulberry32(4242); SIGNALS = new Set(); const ax = [], ay = [];
  for (let nd = 0; nd < g.nNodes; nd++) {
    const out = g.outEdges(nd); if (out.length < 3) continue;
    let lv = 0; for (const e of out) lv = Math.max(lv, g.level(e));
    if (lv < 4 || r0() > 0.4) continue;
    SIGNALS.add(nd); const [x, y] = g.nodeXY(nd); ax.push(x); ay.push(y);
  }
  ANCH = { x: ax, y: ay, k: ax.map(() => 1) };
  console.log('світлофорів (синтетичних):', ax.length);
}
const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.floor(q * (s.length - 1))]) : null; };
const all = { raw: [], err: [], sp: [], off: 0, n: 0 };
for (let k = +(process.env.K0 || 0); k < N; k++) {
  const [A, B] = TRIPS[k % TRIPS.length], rng = mulberry32(77 + k);
  const sim = simulateDrive(g, nearNode(...A), nearNode(...B), { seed: 500 + k, speedK: +(process.env.SPD || 1), wander: +(process.env.WOB || 0), shaky: +(process.env.SHAKE || 0), crawl: +(process.env.CRAWL || 0), realVib: !!process.env.RVIB, cruise: process.env.CRUISE ? +process.env.CRUISE + rng() * 4 : 22 + rng() * 8, stopProb: +(process.env.JAM || 0.004), stopLong: !!process.env.JAM, signals: SIGNALS, accNoise: process.env.QUIET ? 0.03 : undefined, osFusion: !!(process.env.OSF || process.env.QUIET), initialStop: +(process.env.STOP0 || 2), R: rotationMatrix(rng() * 6.28, 0.6 + rng() * 0.9, (rng() - 0.5) * 0.6), harsh: !!process.env.HARSH });
  let simT = 0, rawXY = null; const rawErr = [];   // rawErr — похибка «сирої» позиції від iOS (так показує карта без нашого рушія)
  const eng = new NavEngine(g, { motion: { gravitySign: -1 }, filter: { rng: mulberry32(9 + k) }, now: () => simT });
  { const pg = eng.pushGps.bind(eng); eng.pushGps = (f) => { rawXY = P.toXY(f.lat, f.lon); pg(f); }; }
  if (ANCH) eng.setAnchors(ANCH);
  let curTr = null;
  if (process.env.EVT) eng.onEvent = (k, i) => console.log('   ', Math.round(simT), k, i, eng.rl && curTr ? `| rl.s ${Math.round(eng.rl.s)} правда ${Math.round(eng._routeProject([curTr.x, curTr.y]).s)} v ${curTr.v.toFixed(1)}` : '');
  if (withRoute) eng.setRoute(sim.route.edges);
  let lastNet = -100, lastWifi = 0, lastGps = -10;
  const lr = mulberry32(3100 + k), L = { lag: 15, nx: 0, ny: 0, sd: 50 + lr() * 100, nextNet: 20, nextWifi: 30 + lr() * 140 };
  const err = [], sp = []; let off = 0, n = 0, rlN = 0; const srcN = {}; let gapEnd = -1e9;
  for (let i = 0; i < sim.samples.length; i++) {
    const smp = sim.samples[i], tr = sim.truth[i]; simT = smp.t; curTr = tr;
    // GAP=90 — застосунок у фоні: раз на 5 хв на GAP с ні датчиків, ні фіксів, ні кроків рушія
    if (process.env.GAP && smp.t > 60 && (smp.t - 60) % 300 < +process.env.GAP) continue;
    // GAPSLOW=60 — так, як у журналах 26.12 і 30.12: водій іде з застосунку, коли стоїть чи плентається
    // (швидкість < 4 м/с), не частіше ніж раз на 4 хв, на GAPSLOW с
    if (process.env.GAPSLOW) {
      if (gapEnd > smp.t) continue;
      if (smp.t > 60 && tr.v < 4 && smp.t - gapEnd > 240) { gapEnd = smp.t + +process.env.GAPSLOW; continue; }
    }
    eng.pushMotion(smp);
    // FLICK=1 — GPS то є, то нема, як під час тривоги: 15 с раз на 3 хв
    const flick = process.env.FLICK && smp.t % 180 < 15;
    if (flick && smp.t >= 20 && smp.t - lastGps >= 1) {
      lastGps = smp.t; const [lat, lon] = P.toLL(tr.x + 4 * randn(lr), tr.y + 4 * randn(lr));
      eng.pushGps({ t: smp.t, lat, lon, accuracy: 8, speed: tr.v, heading: null });
    } else if (LOG && smp.t >= 20) {
      if (smp.t >= L.nextNet) {
        const gap = 5 + lr() * 35, a = Math.exp(-gap / 40), b = Math.sqrt(1 - a * a); L.nextNet = smp.t + gap;
        L.lag = Math.max(2, Math.min(45, 17 + a * (L.lag - 17) + b * 11 * randn(lr)));
        L.nx = a * L.nx + b * L.sd * randn(lr); L.ny = a * L.ny + b * L.sd * randn(lr);
        const q = sim.truth[Math.max(0, i - Math.round(L.lag * 50))], [lat, lon] = P.toLL(q.x + L.nx, q.y + L.ny), u = lr();
        eng.pushGps({ t: smp.t, lat, lon, accuracy: u < 0.55 ? 1414 : u < 0.8 ? 450 + lr() * 500 : 1450 + lr() * 1100, speed: null });
      }
      if (smp.t >= L.nextWifi && !process.env.NOWIFI) {
        L.nextWifi = smp.t + 30 + lr() * 140;
        const [lat, lon] = P.toLL(tr.x + randn(lr) * 30, tr.y + randn(lr) * 30);
        eng.pushGps({ t: smp.t, lat, lon, accuracy: 60 + lr() * 70, speed: null });
      }
    } else if (smp.t < 20 && smp.t - lastGps >= 1) {
      lastGps = smp.t; const [lat, lon] = P.toLL(tr.x, tr.y);
      eng.pushGps({ t: smp.t, lat, lon, accuracy: 8, speed: tr.v, heading: null });
    } else if (smp.t >= 20 && smp.t - lastNet >= 30) {
      lastNet = smp.t; const [lat, lon] = P.toLL(tr.x + randn(rng) * 700, tr.y + randn(rng) * 700);
      eng.pushGps({ t: smp.t, lat, lon, accuracy: 1414, speed: null });
    }
    if (!LOG && smp.t >= 20 && smp.t - lastWifi >= 150) {
      lastWifi = smp.t; const [lat, lon] = P.toLL(tr.x + randn(rng) * 70, tr.y + randn(rng) * 70);
      eng.pushGps({ t: smp.t, lat, lon, accuracy: 120, speed: null });
      eng.pushGps({ t: smp.t + 1, lat, lon, accuracy: 120, speed: null });
    }
    if (i % 10 === 0) { eng.updateSource(); eng.tick(); }
    if (smp.t >= 25 && i % 50 === 0 && eng.state.xy) {
      const e = dist(eng.state.xy, [tr.x, tr.y]); err.push(e); if (rawXY) rawErr.push(dist(rawXY, [tr.x, tr.y])); n++; if (e > 300) off++; if (eng.rl) rlN++; if (process.env.DBG && i % 1500 === 0 && eng.rl) { const pt = eng._routeProject([tr.x, tr.y]); console.log('  t', Math.round(smp.t), 'truth s', Math.round(pt.s), 'rl.s', Math.round(eng.rl.s), 'σ', Math.round(eng.rl.sigma ?? Math.sqrt(eng.rl.P)), 'v', tr.v.toFixed(1), 'rl.v', eng.rl.v.toFixed(1), 'vBase', eng._driveSpeed(smp.t, false).toFixed(1), 'start', String(eng._startV(smp.t)), 'mov', eng._movingEvidence(smp.t), 'shown', eng.state.speed.toFixed(1), eng.state.source, 'stp', eng.state.stopped, 'idle', !!eng._idle, 'hold', !!eng.rl.holdM, 'movT', Math.round(eng.rl.movT || 0), 'err', Math.round(e)); } srcN[eng.state.source] = (srcN[eng.state.source] || 0) + 1;
      sp.push(Math.abs(eng.state.speed - tr.v) * 3.6);
    }
  }
  console.log(`поїздка ${k}: ${(sim.total / 1000).toFixed(1)} км, ${Math.round(sim.duration / 60)} хв | похибка медіана ${pct(err, .5)} м, p90 ${pct(err, .9)} м, >300 м ${Math.round(100 * off / n)}% | швидкість ±${pct(sp, .5)} км/год (p90 ${pct(sp, .9)}) | якорі ${eng.state.rlAnchors || 0}, синхр. ${eng.state.rlSyncs || 0}, фікси→маршрут ${eng.state.rlFixes || 0}, пропущ. ${eng.state.rlMissed || 0}, по маршруту ${Math.round(100 * rlN / n)}% ${JSON.stringify(srcN)}`);
  all.raw.push(...rawErr); all.err.push(...err); all.sp.push(...sp); all.off += off; all.n += n;
}
console.log(`РАЗОМ (${withRoute ? 'з маршрутом' : 'без маршруту'}): похибка медіана ${pct(all.err, .5)} м, p90 ${pct(all.err, .9)} м, >300 м ${Math.round(100 * all.off / all.n)}%, швидкість ±${pct(all.sp, .5)} км/год (p90 ${pct(all.sp, .9)}) | сира позиція iOS ${pct(all.raw, .5)}/${pct(all.raw, .9)} м`);
