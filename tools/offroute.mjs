// З'їзд з маршруту без GPS: авто їде маршрутом, а на випадковому перехресті звертає не туди (або їде прямо там,
// де маршрут повертає). Міряємо, за скільки секунд рушій це помітить і чи стане точка на правильну вулицю.
// node tools/offroute.mjs [кількість]     вежі — як у журналах (±100 м убік, запізнення ~17 с)
import fs from 'fs';
import { RoadGraph } from '../js/graph.js';
import { NavEngine } from '../js/engine.js';
import { route } from '../js/astar.js';
import { simulateDrive, rotationMatrix } from '../js/simulator.js';
import { mulberry32, dist, randn, wrapAngle } from '../js/geo.js';
const N = +(process.argv[2] || 12), g = RoadGraph.fromBinary(fs.readFileSync(new URL('../data/graph.bin', import.meta.url)).buffer.slice(0));
const P = new NavEngine(g).proj, rng = mulberry32(31), C = [[50.4530, 30.4570], [50.4270, 30.5390], [50.5050, 30.4980], [50.4420, 30.4890], [50.4280, 30.6230], [50.4470, 30.5220], [50.4650, 30.5150]];
const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.floor(q * (s.length - 1))]) : null; };
const det = [], after = []; let miss = 0, early = 0, onNew = 0, tot = 0;
for (let k = 0, tries = 0; k < N && tries < 200; tries++) {
  const a = C[Math.floor(rng() * C.length)], b = C[Math.floor(rng() * C.length)]; if (a === b) continue;
  const plan = route(g, g.nearestNode(P.toXY(...a)), g.nearestNode(P.toXY(...b))); if (!plan) continue;
  // перехрестя, де можна звернути на ребро, курс якого помітно інший, ніж у маршруту
  let i = Math.floor(plan.edges.length * (0.25 + rng() * 0.4)), e2 = -1;
  for (; i < plan.edges.length - 5 && e2 < 0; i++) for (const e of g.outEdges(plan.nodes[i + 1])) {
    if (e === plan.edges[i + 1] || e === g.rev[plan.edges[i]] || g.level(e) < 2 || Math.abs(wrapAngle(g.hdg[e] - g.hdg[plan.edges[i + 1]])) < 1) continue;
    e2 = e; break;
  }
  if (e2 < 0) continue; i--;
  const h = g.hdg[e2], p0 = g.nodeXY(g.b[e2]), far = g.nearestNode([p0[0] + Math.sin(h) * 1500, p0[1] + Math.cos(h) * 1500]);
  const rest = route(g, g.b[e2], far); if (!rest || rest.edges.length < 4 || rest.edges[0] === g.rev[e2]) continue;
  const path = { nodes: [...plan.nodes.slice(0, i + 2), ...rest.nodes], edges: [...plan.edges.slice(0, i + 1), e2, ...rest.edges] };
  const sim = simulateDrive(g, 0, 0, { route: path, seed: 900 + k, cruise: 14, stopProb: 0.02, osFusion: true, harsh: true, wander: 0.06, initialStop: 2, R: rotationMatrix(rng() * 6.28, 0.6 + rng() * 0.9, 0.1) });
  const off = sim.truth.find(t => t.seg === i + 1).t;
  let T = 0, er0 = 0; const eng = new NavEngine(g, { motion: { gravitySign: -1 }, filter: { rng: mulberry32(9 + k) }, now: () => T });
  eng.setRoute(plan.edges); let nextNet = 20, lag = 17, lastG = -9, seen = null, bad = false, end = Math.min(sim.duration, off + 60); const er = [];
  for (let j = 0; j < sim.samples.length && T < end; j++) {
    const sm = sim.samples[j], tr = sim.truth[j]; T = sm.t; eng.pushMotion(sm);
    if (T < 20) { if (T - lastG >= 1) { lastG = T; const [lat, lon] = P.toLL(tr.x, tr.y); eng.pushGps({ t: T, lat, lon, accuracy: 8, speed: tr.v }); } }
    else if (T >= nextNet) { nextNet = T + 5 + rng() * 35; lag = 5 + rng() * 25; const q = sim.truth[Math.max(0, j - Math.round(lag * 50))], [lat, lon] = P.toLL(q.x + randn(rng) * 100, q.y + randn(rng) * 100); eng.pushGps({ t: T, lat, lon, accuracy: 1414, speed: null }); }
    if (j % 10 === 0) { eng.updateSource(); eng.tick(); }
    if (T > 25 && j % 10 === 0) {
      if (!eng.rl && T > 32 && T < off && !bad) { bad = true; if (process.env.V) console.log('   хибно о', Math.round(T), 'з', Math.round(off), 'σ', eng.state.spread | 0, 'похибка', Math.round(er0)); }
      if (eng.rl) er0 = dist(eng.state.xy, [tr.x, tr.y]);
      if (!eng.rl && T >= off && seen === null) seen = T - off;
      if (seen !== null && T - off > seen + 2 && T - off < seen + 12) { const e = dist(eng.state.xy, [tr.x, tr.y]); er.push(e); tot++; const c = eng.state.edge.id, t2 = path.edges[tr.seg]; if (c === t2 || c === path.edges[tr.seg + 1] || c === path.edges[tr.seg - 1]) onNew++; }
    }
  }
  if (bad) early++; if (seen === null) miss++; else { det.push(seen); after.push(pct(er, 0.5) ?? 0); }
  k++;
  if (process.env.V) console.log(k, 'поворот', Math.round(wrapAngle(g.hdg[e2] - g.hdg[path.edges[i]]) * 57), '° замість', Math.round(wrapAngle(g.hdg[plan.edges[i + 1]] - g.hdg[path.edges[i]]) * 57), '° | помітив через', seen === null ? '—' : seen.toFixed(0) + ' с', '| після: ' + pct(er, 0.5) + ' м', bad ? '| раніше хибно' : '');
}
console.log(`З'ЇЗД: помічено ${det.length}/${det.length + miss}, через ${pct(det, .5)} с (p90 ${pct(det, .9)}); після цього похибка ${pct(after, .5)} м (p90 ${pct(after, .9)}), на правильній вулиці ${Math.round(100 * onNew / Math.max(1, tot))}%; хибних відпускань до з'їзду ${early}`);
