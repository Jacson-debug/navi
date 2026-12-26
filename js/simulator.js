// Симулятор поїздки: з маршруту по графу породжує «правду» (позиція, курс, швидкість)
// і сирі дані датчиків телефону, закріпленого в авто під довільним кутом.
// Використовується і в консольних тестах, і в демо-режимі застосунку.
import { route } from './astar.js';
import { randn, wrapAngle, mulberry32, heading as hdgOf, dist } from './geo.js';

// Матриця повороту з кутів (рад): телефон відносно авто (осі авто: x вправо, y вперед, z вгору)
export function rotationMatrix(yaw, pitch, roll) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch), cr = Math.cos(roll), sr = Math.sin(roll);
  // R = Rz(yaw)·Rx(pitch)·Ry(roll); стовпці = осі телефону в системі авто
  const Rz = [[cy, -sy, 0], [sy, cy, 0], [0, 0, 1]];
  const Rx = [[1, 0, 0], [0, cp, -sp], [0, sp, cp]];
  const Ry = [[cr, 0, sr], [0, 1, 0], [-sr, 0, cr]];
  return mul(mul(Rz, Rx), Ry);
}
function mul(A, B) { const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[i][j] += A[i][k] * B[k][j]; return C; }
// вектор з системи авто в систему телефону: v_phone = R^T v_car
function toPhone(R, v) { return [R[0][0] * v[0] + R[1][0] * v[1] + R[2][0] * v[2], R[0][1] * v[0] + R[1][1] * v[1] + R[2][1] * v[2], R[0][2] * v[0] + R[1][2] * v[1] + R[2][2] * v[2]]; }

export function simulateDrive(graph, fromNode, toNode, opts = {}) {
  const rng = mulberry32(opts.seed ?? 1);
  const hz = opts.hz ?? 50, dt = 1 / hz;
  const cruise = opts.cruise ?? 13, vTurn = 4.5, aMax = 2.2, dMax = 3.0;
  const ios = opts.ios ?? true;            // конвенція знаку акселерометра
  const R = opts.R ?? rotationMatrix(0.4, 1.1, -0.2); // телефон у кріпленні
  const accNoise = opts.accNoise ?? 0.18, gyrNoise = opts.gyrNoise ?? 0.012;
  // «Жорсткий» режим — ближче до справжнього iPhone у машині: великий і повзучий зсув акселерометра,
  // помітний зсув гіроскопа, вібрація двигуна на холостому ходу, вибоїни.
  const harsh = !!opts.harsh;
  const accBias = harsh ? [0, 0, 0].map(() => (rng() - 0.5) * 0.8) : [0.06, -0.04, 0.03].map(b => b * (opts.biasScale ?? 1));
  const gyrBias = harsh ? [0, 0, 0].map(() => (rng() - 0.5) * 0.02) : [0.002, -0.003, 0.0025].map(b => b * (opts.biasScale ?? 1));
  const accDrift = [0, 0, 0];
  const stopProb = opts.stopProb ?? 0.35;

  const r = opts.route ?? route(graph, fromNode, toNode);   // opts.route — готовий шлях {nodes, edges}
  if (!r) throw new Error('маршрут не знайдено');
  const pts = r.nodes.map(n => graph.nodeXY(n));
  // план: сегменти з курсами, повороти на вузлах, зупинки
  const FREE = { motorway: 25, trunk: 19, primary: 14, secondary: 12.5, tertiary: 11, residential: 8.5, service: 5.5, living_street: 4 };
  const segs = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const ge = graph.edge(r.edges[i]);
    const vmax = Math.min(cruise, (FREE[ge.cls] ?? cruise) * (opts.speedK ?? 1)) * (ge.jam ?? 1);
    segs.push({ a: pts[i], b: pts[i + 1], len: dist(pts[i], pts[i + 1]), hdg: hdgOf(pts[i], pts[i + 1]), vmax: Math.max(2, vmax) });
  }
  // зупинка на початку сегмента i (перехрестя). У «жорсткому» режимі — як справжні світлофори: 10–50 с.
  const stops = segs.map(() => rng() < stopProb ? (opts.harsh ? (rng() < 0.6 ? 10 + rng() * 40 : 2 + rng() * 6) : (opts.stopLong ? 4 + rng() * 26 : 2 + rng() * 6)) : 0);
  // світлофори (opts.signals — вузли): червоне з імовірністю signalProb, стоїмо 8–60 с
  if (opts.signals) for (let i = 1; i < segs.length; i++) if (opts.signals.has(r.nodes[i]) && rng() < (opts.signalProb ?? 0.5)) stops[i] = Math.max(stops[i], 8 + rng() * 52);

  // Затор (opts.crawl): із 3-ї по 10-ту хвилину кожних 12 хв авто то стоїть 8–50 с, то сунеться 5–25 с
  // на 1.5–6 м/с — як 26.12 о 17:50–17:57.
  const cr = mulberry32((opts.seed ?? 1) + 7000); let crStop = false, crV = 0, crNext = 0;
  // Тремтіння як у журналі 26.12 (opts.realVib), СКВ за трьома осями: стоїмо 0.12–0.38, у русі від 0.5.
  const vr = mulberry32((opts.seed ?? 1) + 8000); let vibN = 0, vibK = 1;
  const truth = [], samples = [];
  let t = 0, v = 0, si = 0, s = 0; // поточний сегмент і відстань на ньому
  let hdg = segs[0].hdg, pos = pts[0].slice();
  let stopLeft = opts.initialStop ?? 3; // стоїмо на старті
  let turnFrom = null, turnTo = null, turnLen = 0, turnS = 0; // згладжений поворот
  const total = segs.reduce((p, c) => p + c.len, 0);
  let travelled = 0, wob = 0; const wr = mulberry32((opts.seed ?? 1) + 9000);
  while (si < segs.length && t < 3600) {
    const seg = segs[si];
    const remain = seg.len - s;
    const nextTurn = si + 1 < segs.length ? Math.abs(wrapAngle(segs[si + 1].hdg - seg.hdg)) : 0;
    const needStopNext = si + 1 < segs.length && stops[si + 1] > 0;
    // цільова швидкість: гальмуємо перед поворотом/зупинкою
    let vEnd = si + 1 < segs.length ? (needStopNext ? 0 : (nextTurn > 0.4 ? Math.min(vTurn, segs[si + 1].vmax) : segs[si + 1].vmax)) : 0;
    let vTarget = Math.min(seg.vmax, Math.sqrt(vEnd * vEnd + 2 * dMax * Math.max(0, remain - 3)));
    if (vTarget < 1.5) vTarget = 1.5; // доповзаємо до самого вузла, зупинка відбувається на нім
    let a = 0;
    const crawl = opts.crawl && t % 720 >= 180 && t % 720 < 600;
    if (crawl) {
      if (t >= crNext) {
        crStop = !crStop;
        const soft = opts.crawl === 2;   // 2 — рідший затор: їде 10–60 с на 3–8 м/с, стоїть 5–25 с
        crNext = t + (soft ? (crStop ? 5 + cr() * 20 : 10 + cr() * 50) : crStop ? 8 + cr() * 42 : 5 + cr() * 20);
        crV = soft ? 3 + cr() * 5 : 1.5 + cr() * 4.5;
      }
      vTarget = crStop ? 0 : Math.min(vTarget, crV);
    }
    if (stopLeft > 0) { stopLeft -= dt; v = 0; a = 0; }
    else {
      if (v < vTarget) a = Math.min(aMax, (vTarget - v) / dt);
      else a = Math.max(-dMax, (vTarget - v) / dt);
      v = Math.max(0, v + a * dt);
    }
    // курс: згладжений поворот після вузла протягом ~10 м
    let omega = 0;
    if (turnLen > 0) {
      const step = v * dt;
      const frac = Math.min(1, step / Math.max(1e-6, turnLen - turnS));
      const d = wrapAngle(turnTo - hdg) * frac;
      omega = v > 0.01 ? -d / dt : 0; // гіроскоп: + ліворуч; hdg за годинниковою, тож ω = -dhdg/dt
      hdg = wrapAngle(hdg + d); turnS += step;
      if (turnS >= turnLen - 1e-6) { turnLen = 0; hdg = turnTo; }
    }
    // рух
    const ds = v * dt;
    pos = [pos[0] + Math.sin(hdg) * ds, pos[1] + Math.cos(hdg) * ds];
    s += ds; travelled += ds;
    if (s >= seg.len) {
      s -= seg.len; si++;
      if (si < segs.length) {
        const ns = segs[si];
        const dh = Math.abs(wrapAngle(ns.hdg - hdg));
        if (dh > 0.05) { turnFrom = hdg; turnTo = ns.hdg; turnLen = Math.max(6, 9 * dh); turnS = 0; }
        else hdg = ns.hdg;
        pos = ns.a.slice(); // прив'язка до вузла (прибирає накопичену похибку інтегрування)
        pos = [pos[0] + Math.sin(hdg) * s, pos[1] + Math.cos(hdg) * s];
        if (stops[si] > 0) { stopLeft = stops[si]; v = 0; }
      }
    }
    // --- датчики ---
    // система авто: x вправо, y вперед, z вгору. Доцентрове: поворот ліворуч (ω>0) → прискорення ліворуч (x<0)
    const aCar = [-v * omega, a, 0];
    const f = [aCar[0], aCar[1], aCar[2] + 9.81];           // питома сила (W3C: показ датчика)
    if (t >= vibN) { vibN = t + 4; vibK = vr(); }
    const vib = opts.realVib ? (v > 0.3 ? (0.5 + 0.06 * v) * (1 + 1.2 * vibK * vibK) : 0.12 + 0.24 * vibK * vibK) / Math.sqrt(3)
      : v > 0.3 ? 0.3 + 0.03 * v : (harsh ? 0.07 : 0);   // вібрація дороги росте зі швидкістю; холостий хід
    if (harsh) for (let i = 0; i < 3; i++) accDrift[i] = Math.max(-0.3, Math.min(0.3, accDrift[i] + 0.004 * randn(rng)));
    const bump = harsh && v > 3 && rng() < 0.002 ? 2.5 * randn(rng) : 0;
    const fPhone = toPhone(R, f).map((x, i) => x + accBias[i] + accDrift[i] + (i === 2 ? bump : 0) + (accNoise + vib) * randn(rng));
    const acc = ios ? fPhone.map(x => -x) : fPhone;
    // Як iOS: окремо «рух без гравітації» (Core Motion) — з невеликою похибкою вертикалі й шумом.
    let lin = null;
    if (opts.osFusion) {
      const lp = toPhone(R, aCar).map((x, i) => x + (opts.realVib ? vib : vib + 0.03) * randn(rng) + (i === 2 ? bump : 0) + 0.03 * Math.sin(t / 40 + i));
      lin = ios ? lp.map(x => -x) : lp;
    }
    // водій не їде ідеально по осьовій: перебудови, об'їзди ям — курс «гуляє» (opts.wander, рад)
    if (opts.wander) { const old = wob; if (v > 1) wob += -wob * dt / 3 + opts.wander * Math.sqrt(2 * dt / 3) * randn(wr); omega += (wob - old) / dt * (v > 1 ? 1 : 0); }
    const wCar = [0.02 * randn(rng) * (v > 0.3 ? 1 : 0), 0.02 * randn(rng) * (v > 0.3 ? 1 : 0), omega];
    // opts.shaky — кріплення тремтить на бруківці (рад/с по кожній осі), щопівхвилини 5 с удвічі сильніше
    const sh = opts.shaky && v > 0.5 ? opts.shaky * (t % 30 < 5 ? 2 : 1) : 0;
    if (sh) for (let i = 0; i < 3; i++) wCar[i] += sh * randn(wr);
    const gyro = toPhone(R, wCar).map((x, i) => x + gyrBias[i] + gyrNoise * randn(rng));
    samples.push(lin ? { t, acc, gyro, lin } : { t, acc, gyro });
    truth.push({ t, x: pos[0], y: pos[1], v, hdg, seg: si });
    t += dt;
  }
  return { route: r, truth, samples, total, duration: t };
}
