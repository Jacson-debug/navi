// Траса без GPS на справжньому графі Києва: правда — симуляція авто з датчиками телефону,
// позиції — лише вежі (±0.7 км, раз на 30 с) і зрідка Wi-Fi (±70 м, раз на ~2.5 хв), як у журналі 06.12.
// node tools/hwsim.mjs [кількість поїздок] [route|noroute]
import fs from 'fs';
import { RoadGraph } from '../js/graph.js';
import { NavEngine } from '../js/engine.js';
import { simulateDrive, rotationMatrix } from '../js/simulator.js';
import { mulberry32, dist, randn } from '../js/geo.js';
if (process.env.NOSOFT) globalThis.NAVI_NOSOFT = 1;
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
const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.floor(q * (s.length - 1))]) : null; };
const all = { err: [], sp: [], off: 0, n: 0 };
for (let k = +(process.env.K0 || 0); k < N; k++) {
  const [A, B] = TRIPS[k % TRIPS.length], rng = mulberry32(77 + k);
  const sim = simulateDrive(g, nearNode(...A), nearNode(...B), { seed: 500 + k, cruise: process.env.CRUISE ? +process.env.CRUISE + rng() * 4 : 22 + rng() * 8, stopProb: 0.004, initialStop: +(process.env.STOP0 || 2), R: rotationMatrix(rng() * 6.28, 0.6 + rng() * 0.9, (rng() - 0.5) * 0.6), harsh: !!process.env.HARSH });
  let simT = 0;
  const eng = new NavEngine(g, { motion: { gravitySign: -1 }, filter: { rng: mulberry32(9 + k) }, now: () => simT });
  if (withRoute) eng.setRoute(sim.route.edges);
  let lastNet = -100, lastWifi = 0, lastGps = -10;
  const err = [], sp = []; let off = 0, n = 0, rlN = 0; const srcN = {};
  for (let i = 0; i < sim.samples.length; i++) {
    const smp = sim.samples[i], tr = sim.truth[i]; simT = smp.t;
    eng.pushMotion(smp);
    if (smp.t < 20 && smp.t - lastGps >= 1) {
      lastGps = smp.t; const [lat, lon] = P.toLL(tr.x, tr.y);
      eng.pushGps({ t: smp.t, lat, lon, accuracy: 8, speed: tr.v, heading: null });
    } else if (smp.t >= 20 && smp.t - lastNet >= 30) {
      lastNet = smp.t; const [lat, lon] = P.toLL(tr.x + randn(rng) * 700, tr.y + randn(rng) * 700);
      eng.pushGps({ t: smp.t, lat, lon, accuracy: 1414, speed: null });
    }
    if (smp.t >= 20 && smp.t - lastWifi >= 150) {
      lastWifi = smp.t; const [lat, lon] = P.toLL(tr.x + randn(rng) * 70, tr.y + randn(rng) * 70);
      eng.pushGps({ t: smp.t, lat, lon, accuracy: 120, speed: null });
      eng.pushGps({ t: smp.t + 1, lat, lon, accuracy: 120, speed: null });
    }
    if (i % 10 === 0) { eng.updateSource(); eng.tick(); }
    if (smp.t >= 25 && i % 50 === 0 && eng.state.xy) {
      const e = dist(eng.state.xy, [tr.x, tr.y]); err.push(e); n++; if (e > 300) off++; if (eng.rl) rlN++; if (process.env.DBG && i % 1500 === 0 && eng.rl) { const pt = eng._routeProject([tr.x, tr.y]); console.log('  t', Math.round(smp.t), 'truth s', Math.round(pt.s), 'rl.s', Math.round(eng.rl.s), 'σ', Math.round(Math.sqrt(eng.rl.P)), 'v', tr.v.toFixed(1), 'rl.v', eng.rl.v.toFixed(1), 'vBase', eng._driveSpeed(smp.t, false).toFixed(1), 'start', String(eng._startV(smp.t)), 'mov', eng._movingEvidence(smp.t), 'σv', Math.sqrt(eng.rl.Pvv).toFixed(1), 'shown', eng.state.speed.toFixed(1), eng.state.source, 'err', Math.round(e)); } srcN[eng.state.source] = (srcN[eng.state.source] || 0) + 1;
      sp.push(Math.abs(eng.state.speed - tr.v) * 3.6);
    }
  }
  console.log(`поїздка ${k}: ${(sim.total / 1000).toFixed(1)} км, ${Math.round(sim.duration / 60)} хв | похибка медіана ${pct(err, .5)} м, p90 ${pct(err, .9)} м, >300 м ${Math.round(100 * off / n)}% | швидкість ±${pct(sp, .5)} км/год (p90 ${pct(sp, .9)}) | синхр. ${eng.state.rlSyncs || 0}, фікси→маршрут ${eng.state.rlFixes || 0}, пропущ. ${eng.state.rlMissed || 0}, по маршруту ${Math.round(100 * rlN / n)}% ${JSON.stringify(srcN)}`);
  all.err.push(...err); all.sp.push(...sp); all.off += off; all.n += n;
}
console.log(`РАЗОМ (${withRoute ? 'з маршрутом' : 'без маршруту'}): похибка медіана ${pct(all.err, .5)} м, p90 ${pct(all.err, .9)} м, >300 м ${Math.round(100 * all.off / all.n)}%, швидкість ±${pct(all.sp, .5)} км/год (p90 ${pct(all.sp, .9)})`);
