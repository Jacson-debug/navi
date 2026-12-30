// Рушій позиціонування: об'єднує обробку датчиків, фільтр по графу, GPS (із захистом від підміни)
// та ручні корекції. Працює однаково на телефоні та в симуляторі.

import { MotionProcessor } from './motion.js';
import { GraphParticleFilter } from './filter.js';
import { RouteFilter } from './routefilter.js';
import { makeProjection, dist, randn } from './geo.js';

// Правдоподібна верхня межа швидкості за класом дороги, м/с
// (1 — проїзди й двори … 5 — магістралі). З запасом, щоб не різати реальний рух.
const EDGE_SPEED_CAP = { 1: 11, 2: 19, 3: 22, 4: 26, 5: 36 };
// Типова швидкість руху (м/с) за рівнем дороги — опора, коли виміряної швидкості нема:
// двір/проїзд ~18, житлова ~30, районна ~40, магістраль ~50, швидкісна ~60 км/год (місто, зі світлофорами).
const TYPICAL_SPEED = { 1: 5, 2: 8.5, 3: 11, 4: 13.5, 5: 17 };

// Ознака затору: стільки зупинок (від 3 с) за стільки секунд; їдемо без зупинки довше JAM_FREE — затор минув
// (довше тримати повільний темп не можна: у симуляції точка відставала після звичайних світлофорів).
const JAM_STOPS = 2, JAM_WINDOW = 120, JAM_FREE = 15;
export class NavEngine {
  constructor(graph, opts = {}) {
    this.g = graph;
    this.proj = makeProjection(graph.origin[0], graph.origin[1]);
    this.motion = new MotionProcessor(opts.motion);
    // Рівні тремтіння «стоїмо / їдемо» для цього авто й тримача вчаться лише за GPS. Під тривогою GPS нема,
    // тож пам'ятаємо їх між запусками (у node-тестах localStorage нема — нічого не відбувається).
    try {
      const L = JSON.parse(globalThis.localStorage?.getItem('navi.vibLevels') || 'null');
      if (L && L.v === 1) {
        if (L.p > 0 && L.m > 0) { this.motion.lvlParked = L.p; this.motion.lvlMoving = L.m; }
        if (L.r > 0) this._vibRef = L.r;
      }
    } catch { }
    this.pf = new GraphParticleFilter(graph, opts.filter);
    this.gyroHeading = 0;        // інтегрований курс гіроскопа (рад, + ліворуч)
    this.lastStepHeading = 0;
    this.lastStepT = null;
    this.stepInterval = opts.stepInterval ?? 0.5; // с між кроками фільтра
    this.pendingDist = 0;
    this.distSinceSnap = 0;
    this.state = { mode: 'init', xy: null, latlon: null, heading: 0, speed: 0, confidence: 0, spread: 0, gps: 'none', spoof: false, spoofByNet: false, net: null, hint: null, source: 'none' };
    // Час у секундах стінного годинника — ОДНА шкала для всіх джерел.
    // (Раніше фікси мали epoch, а датчики — час від старту сторінки, тож
    //  порівняння «чи давно був GPS» ніколи не спрацьовувало.)
    this.lastFixWall = 0;        // будь-який прийнятий фікс
    this.lastGnssWall = 0;       // саме супутниковий
    this.gpsLostAfter = opts.gpsLostAfter ?? 5;  // с без GNSS → Wi-Fi або автономний режим
    this.leadLostAfter = opts.leadLostAfter ?? 25; // с без Wi-Fi-фіксу → автономний режим
    this.lastWifiWall = 0;       // останній фікс Wi-Fi/мережа (40–250 м)
    this.hist = [];              // фікси за 40 с: швидкість і курс там, де система їх не дає
    // Виміряна швидкість (м/с): GPS (доплер) або з руху між фіксами. Акселерометр швидкість НЕ дає:
    // інтегрування його похибки на справжньому телефоні виганяло показ до стелі 130 км/год, а
    // детектор зупинки скидав у 0 — звідси «то 130, то 0».
    this.vMeas = 0; this.vMeasT = 0; this.vMeasKind = '';
    this._fixClockOffset = null; // різниця між часом фіксів (epoch) і часом рушія
    // Джерело часу можна підмінити — так симулятор перевіряє ті самі переходи, що й телефон.
    this._now = opts.now ?? (() => Date.now() / 1000);
    this.gpsSnap = null;     // фікс, прив'язаний до дороги — те, що показуємо в режимі GPS
    this.lastGoodGps = null;     // {t, xy} — останній довірений точний фікс
    this.lastNet = null;         // {t, xy, acc} — останній мережевий (вежі/Wi-Fi) фікс
    this.gpsTrust = 0;           // 0..1
    // Запис датчиків для розбору поїздки на комп'ютері. Семпли йдуть ~50 раз/с,
    // тому тримаємо їх не об'єктами, а колонками Float32 — це вдесятеро менше пам'яті,
    // і година їзди вміщується без проблем. Старі семпли витісняються по колу.
    this.recording = false;
    this.maxSamples = 90000;    // ~30 хв при 50 Гц (~3 МБ)
    this._rec = null;
    this.fixLog = [];
  }

  // ---------- вхід датчиків ----------
  pushMotion(sample) {
    const now = this.now();
    const gap = this.lastMotionWall ? now - this.lastMotionWall : 0;
    this.lastMotionWall = now;
    if (gap > 20) this._afterGap(gap);
    if (now - (this._lvlSaveT || 0) > 60) {
      this._lvlSaveT = now;
      const m = this.motion;
      if ((m.lvlParked > 0 && m.lvlMoving > 0) || this._vibRef > 0) {
        try { globalThis.localStorage?.setItem('navi.vibLevels', JSON.stringify({ v: 1, p: m.lvlParked, m: m.lvlMoving, r: this._vibRef })); } catch { }
      }
    }
    if (this.recording) this._recordMotion(sample);
    this.motion.onRoad = !!this._droveT && now - this._droveT < 600;
    const r = this.motion.pushSample(sample);
    if (!r || !r.ready) { if (r && !r.ready) this.state.mode = 'calibrating'; return; }
    // Поворот авто — з гіроскопа навколо вертикалі. Якщо телефон крутять у руках — це не поворот.
    if (!r.handled) this.gyroHeading += r.yawRate * r.dt;
    // Завершений поворот: за 8 с курс змінився > 40°, а зараз авто вже їде рівно.
    this._yawHist = this._yawHist || [];
    this._yawHist.push([sample.t, this.gyroHeading]);
    while (this._yawHist.length && sample.t - this._yawHist[0][0] > 8) this._yawHist.shift();
    if ((this.rl || this.state.source === 'wifi') && !r.handled && Math.abs(r.yawRate) < 0.08 && sample.t - (this._lastTurnT || -1e9) > 5 && this._yawHist.length > 10) {
      const d = this.gyroHeading - this._yawHist[0][1];
      if (Math.abs(d) > 0.7) {
        this._lastTurnT = sample.t; this._yawHist.length = 0;
        if (this.rl) this._turnMoveT = now; else this._snapTurn(-d);
      }
    }
    this.state.stopped = r.stationary;
    this.state.handled = !!r.handled;
    // Стоїмо з працюючим двигуном? Дивимось на тремтіння без постійної складової (зсув датчика його
    // не псує): на ходу дорога трусить у рази сильніше, ніж двигун на світлофорі. Еталон «у русі» вчимо,
    // коли рух достовірний: GPS-швидкість або швидкість із повороту.
    if (sample.lin && sample.gyro) {
      const w = this._vibWin || (this._vibWin = []);
      w.push(sample.lin); if (w.length > 50) w.shift();
      if (w.length >= 20) {
        let mx = 0, my = 0, mz = 0; for (const v of w) { mx += v[0]; my += v[1]; mz += v[2]; }
        const n = w.length; mx /= n; my /= n; mz /= n;
        let vv = 0; for (const v of w) vv += (v[0] - mx) ** 2 + (v[1] - my) ** 2 + (v[2] - mz) ** 2;
        const vib = Math.sqrt(vv / n), gyr = Math.hypot(sample.gyro[0], sample.gyro[1], sample.gyro[2]);
        this._vibStd = vib; this._gyrF = gyr;
        // Еталон — лише на рівному ходу за GPS: на поворотах (раніше вчили й там) у «тремтіння» потрапляло
        // доцентрове прискорення, еталон роздувався, і на малій швидкості рушій вважав, що стоїмо (симуляція 12.12).
        const trusty = this.state.source === 'gps' && this.vMeas > 6 && Math.abs(r.yawRate) < 0.05;
        if (trusty && !r.handled) this._vibRef = this._vibRef == null ? vib : this._vibRef * 0.995 + vib * 0.005;
        // Поріг: журнал 26.12 (iPhone у тримачі, двигун працює) — на стоянці 0.06–0.36 м/с², у русі від
        // 1.6 м/с — 0.49 і більше. Раніше стеля була 0.2, і стоянку не впізнавало: точка «їхала» 3–7 м/с.
        // Стеля 0.38: еталон, вивчений на трасі, не має «зупиняти» повільну їзду містом.
        const thr = this._vibRef != null ? Math.min(0.38, Math.max(0.15, 0.4 * this._vibRef)) : 0.3;
        this._gyrS = (this._gyrS ?? gyr) + (gyr - (this._gyrS ?? gyr)) * 0.05;    // ~0.4 с: миттєве значення шумить
        const quiet = vib < thr && this._gyrS < 0.1 && !r.handled;
        this._idleT = quiet ? (this._idleT || 0) + r.dt : 0;
        this._idle = this._idleT > 2;
      }
    }
    // Поштовх по вертикалі («лежачий», колії, вибоїна). Поки лише в журнал — разом з відстанню до
    // найближчої нерівності/переїзду на маршруті: так перевіримо, чи можна по них ставити точку.
    if (sample.lin && this.motion.up && !r.stationary && !r.handled) {
      const u = this.motion.up, av = Math.abs(sample.lin[0] * u[0] + sample.lin[1] * u[1] + sample.lin[2] * u[2]);
      if (av > 4.5 && now - (this._joltT || -1e9) > 5) {
        this._joltT = now;
        let info = 'поштовх ' + av.toFixed(1);
        const A = this.route && this.route.anc, rl = this.rl;
        if (A && rl) {
          let d2 = null, d3 = null;
          for (const a of A) { const d = a.s - rl.s; if (a.k === 2 && (d2 === null || Math.abs(d) < Math.abs(d2))) d2 = d; if (a.k === 3 && (d3 === null || Math.abs(d) < Math.abs(d3))) d3 = d; }
          info += ' нерівн ' + (d2 === null ? '-' : Math.round(d2)) + ' переїзд ' + (d3 === null ? '-' : Math.round(d3)) + ' σ ' + Math.round(rl.sigma);
        }
        this._event('jolt', info);
      }
    }
    // Момент рушання після зупинки: Wi-Fi ще 10–20 с «бачить» стоянку, а авто вже їде.
    const stopNow = r.stationary || !!this._idle;
    if (this._wasStopped && !stopNow) this._startT = now;
    if (stopNow) this._startT = 0;
    this._wasStopped = stopNow;
    this._imuV = r.speed || 0;     // інтегратор щойно обнулився на зупинці — на перших секундах розгону він точний
    // Курс гіроскопа за останні секунди — щоб між рідкими Wi-Fi-фіксами вибрати вулицю на перехресті.
    this._checkPendTurn(now, r.handled);
    if (!r.handled) {
      const ring = this._yawRing || (this._yawRing = []);
      ring.push([now, this.gyroHeading]);
      while (ring.length && now - ring[0][0] > 10) ring.shift();
    }
    const src = this.state.source;
    const gpsFresh = src === 'gps' && now - this.lastGnssWall < 2.5;
    const vBase = this._driveSpeed(now, r.stationary);
    this.pendingDist += vBase * r.dt;
    if (this.rl && src !== 'gps') this._rlAdvance(vBase, r.dt, r);
    if (r.vTurn != null) { this._vTurnSum = (this._vTurnSum || 0) + r.vTurn; this._vTurnN = (this._vTurnN || 0) + 1; }
    if (!gpsFresh) {
      const k = src === 'dr' ? Math.max(0.6, Math.min(1.5, this.pf.kMean())) : 1;
      this._showSpeed(this.rl && src !== 'gps' ? this.rl.v : vBase * k, r.dt);
    }
    if (this.lastStepT === null) { this.lastStepT = sample.t; this.lastStepHeading = this.gyroHeading; }
    if (sample.t - this.lastStepT >= this.stepInterval) {
      const dpsi = this.gyroHeading - this.lastStepHeading;
      if (this.pf.p.length) {
        this.pf.step(this.pendingDist, dpsi);
        // Швидкість із повороту — незалежний вимір: гіпотези з близьким темпом важчають.
        if (this._vTurnN >= 5 && src === 'dr' && vBase > 1) {
          const vt = this._vTurnSum / this._vTurnN;
          this.pf.weightBySpeed(vBase, vt, Math.max(2, 0.3 * vt));
        }
      }
      this._vTurnSum = 0; this._vTurnN = 0;
      this.pendingDist = 0;
      this.lastStepHeading = this.gyroHeading;
      this.lastStepT = sample.t;
      this._updateEstimate();
    }
  }

  // Швидкість «на довгій базі»: на трасі Wi-Fi-фікси бувають раз на 1–6 хв, вежі — раз на 20–60 с (±0.3–1.2 км).
  // Окремо кожен шумний, але лінія через усі за 3 хв дає середній темп з точністю кількох м/с.
  // Журнал 06.12 (Обухівська траса → Набережне, 70–110 км/год): без цього точка стояла й стрибала
  // від вежі до вежі на 0.3–1.8 км.
  _lbPush(xy, sigma) {
    const now = this.now(), L = this._lb || (this._lb = []);
    L.push([now, xy[0], xy[1], sigma]);
    while (L.length && now - L[0][0] > 200) L.shift();
    this._lbV = null;
  }
  _lbSpeed(now = this.now()) {
    const L = this._lb; if (!L || L.length < 3) return null;
    const last = L[L.length - 1][0];
    if (now - last > 120 || last - L[0][0] < 60) return null;
    if (this._lbV && this._lbV.n === L.length) return this._lbV.r;
    let W = 0, tm = 0, xm = 0, ym = 0;
    for (const [t, x, y, s] of L) { const w = 1 / (s * s); W += w; tm += w * t; xm += w * x; ym += w * y; }
    tm /= W; xm /= W; ym /= W;
    let stt = 0, stx = 0, sty = 0;
    for (const [t, x, y, s] of L) { const w = 1 / (s * s), dt = t - tm; stt += w * dt * dt; stx += w * dt * (x - xm); sty += w * dt * (y - ym); }
    let r = null;
    if (stt > 0) {
      const vx = stx / stt, vy = sty / stt, v = Math.hypot(vx, vy), sv = Math.sqrt(1 / stt);
      // доріжки звивисті — пряма між точками коротша за шлях, тож ±10% і не більше 40 м/с
      if (v - 2 * sv > 3) r = { v: Math.min(40, v * 1.05), sv, hdg: Math.atan2(vx, vy) };
    }
    this._lbV = { n: L.length, r };
    return r;
  }

  // Напрям руху за кілька хвилин фіксів: без гіроскопа частинки на розвилках розходяться в усі боки
  // і середнє стоїть на місці — даємо вагу тим, що їдуть у бік, куди зсуваються фікси.
  _lbHeading(now = this.now()) {
    const lb = this._lbSpeed(now);
    if (!lb || lb.v < 8 || lb.sv > 0.35 * lb.v || !this.pf.p.length) return;
    // і тим, що на дорозі, де така швидкість можлива: 90 км/год не їдуть двором чи ґрунтовкою
    // (після пересіву біля вежі частинки сідали на проїзди поруч із трасою й застрягали там)
    // Напрям — лише коли гіроскоп мовчить: з ним вибір на розвилках точніший, а середній напрям за 3 хв
    // у місті з поворотами вводить в оману.
    const g = this.g, vLow = lb.v - 1.5 * lb.sv, useHdg = !this._sensorsLive(now);
    this.pf.weightBy(q => {
      let wh = 1;
      if (useHdg) {
        let d = g.hdg[q.e] - lb.hdg;
        while (d > Math.PI) d -= 2 * Math.PI;
        while (d <= -Math.PI) d += 2 * Math.PI;
        wh = Math.exp(-(d * d) / (2 * 0.8 * 0.8)) + 1e-3;
      }
      const cap = EDGE_SPEED_CAP[g.level(q.e)] || 36;
      return wh * (vLow > cap + 2 ? 0.05 : 1);
    });
    if (this.pf.kSpread > 0) this.pf.collapseSpeed();   // темп виміряний — множники швидкості не потрібні
  }

  // Застосунок був у фоні (чи екран вимкнений): датчиків не було gap с. Де авто зараз і куди повернене —
  // невідомо. 26.12 після 1.5 хв у фоні точка поїхала у зворотний бік, а потім стрибнула на старе місце.
  // Тож: невизначеність — на всю можливу відстань, курс гіроскопа звіряємо заново, прив'язку Wi-Fi до
  // старої вулиці забуваємо (наступний фікс ставить точку сам).
  _afterGap(gap) {
    const r = Math.min(1500, 40 + 10 * gap);
    this._event('gap', 'датчиків не було ' + Math.round(gap) + ' с');
    this.gpsSnap = null; this._bigDisc = null; this._latCand = null; this._holdFar = null;
    this._yawHist = []; this._vibWin = []; this._idleT = 0; this._idle = false;
    if (this.state.xy && this.pf.p.length) this.pf.reseedAround(this.state.xy, r, 0.8);
    this.state.spread = Math.max(this.state.spread || 0, r);
    if (this.rl) { this.rl.f.afterGap(gap); this.rl.tr = []; this.rl.stopT = 0; this.rl.movT = 0; this._rlRefresh(); }
  }
  _sensorsLive(now = this.now()) { return !!(this.lastMotionWall && now - this.lastMotionWall < 1.5 && this.motion.ready); }

  // З якою швидкістю (м/с) котити гіпотези зараз.
  _driveSpeed(now, stopped) {
    if (stopped) return 0;
    const src = this.state.source;
    const age = this.vMeasT ? now - this.vMeasT : 1e9;
    if (src === 'gps' && age < 3) return this.vMeas;
    if (src === 'wifi' && age < 15) {
      if (this._idle && this._sensorsLive(now)) return 0;
      const sv = this._startV(now);
      if (sv !== null && (this._wifiStill || this.vMeas < sv)) return sv;
      if (this._wifiStill) return 0;
      // На трасі Wi-Fi-фікси приходять парою за 1 с і «бачать» майже нуль, хоча авто йде 25 м/с:
      // темп за кілька хвилин надійніший.
      const lb = this._lbSpeed(now);
      if (lb && this.vMeas < lb.v - 2 * lb.sv) return lb.v;
      return this.vMeas;
    }
    // Наосліп рух вигадувати не можна: без доказу, що авто їде (виміряна швидкість за останні 2 хв
    // або вібрація рівня «їду», вивчена з GPS), точка стоїть. Інакше вона «їхала» 50 км/год, коли
    // телефон лежав в офісі.
    if (!this._movingEvidence(now)) return 0;
    // Остання виміряна швидкість поволі (≈2 хв) переходить у типову для цієї дороги.
    // Кожна частинка ще й множить її на свій k — справжній темп відбирають повороти.
    const lvl = this.state.edge ? this.g.level(this.state.edge.id) : 3;
    const prior = TYPICAL_SPEED[lvl] || 11;
    const lb = age > 20 ? this._lbSpeed(now) : null;
    if (lb) return Math.min(lb.v, EDGE_SPEED_CAP[lvl] || 36);
    const last = this.vMeas > 2 ? this.vMeas : prior;
    const w = Math.exp(-age / 120);
    return w * last + (1 - w) * prior;
  }

  // Швидкість у перші секунди після рушання (світлофор), поки Wi-Fi ще не побачив руху. null — не рушали.
  // Інтегратор прискорення щойно обнулився й відкалібрувався на зупинці, тож на 10–20 с йому можна вірити;
  // якщо напрям «вперед» ще не вивчений — обережний розгін ~0.8 м/с².
  _startV(now) {
    if (!this._startT || this.state.stopped || this._idle || this.state.handled || !this._sensorsLive(now)) return null;
    const ts = now - this._startT;
    if (ts < 1.2 || ts > 20) return null;
    const lvl = this.state.edge ? this.g.level(this.state.edge.id) : 3;
    const prior = TYPICAL_SPEED[lvl] || 11;
    const imuOk = this.motion.fwd && (this.motion.fwdConfidence || 0) >= 0.5;
    const v = imuOk ? Math.min(this._imuV || 0, prior * 1.2) : Math.min(0.6 * prior, 1 + 0.8 * (ts - 1.2));
    return Math.max(0.5, v);
  }
  // Зміна курсу за гіроскопом за останні sec секунд (рад, + = праворуч). null — немає даних.
  _yawChange(sec, now = this.now()) {
    const ring = this._yawRing; if (!ring || ring.length < 5 || !this._sensorsLive(now)) return null;
    let i = 0; while (i < ring.length - 1 && now - ring[i][0] > sec) i++;
    if (now - ring[i][0] < sec * 0.5) return null;
    return -(ring[ring.length - 1][1] - ring[i][1]);
  }
  // Гіроскоп бачив завершений поворот, а точка між рідкими Wi-Fi-фіксами лишилась на старій вулиці
  // (у моделі вона потім «їхала» далі на 100–200 м убік від справжньої) — переносимо її на вулицю
  // з таким самим поворотом на найближчому перехресті.
  _noteSnapHdg(now) {
    const G = this.gpsSnap; if (!G || G.e < 0) return;
    const h = this._snapHdg || (this._snapHdg = []);
    if (!h.length || now - h[h.length - 1][0] > 0.5) h.push([now, this.g.hdg[G.e]]);
    while (h.length && now - h[0][0] > 15) h.shift();
  }
  _snapTurn(cw) {
    const G = this.gpsSnap, g = this.g, now = this.now();
    if (!G || G.e < 0 || now - G.t > this.leadLostAfter) return;
    const norm = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a <= -Math.PI) a += 2 * Math.PI; return a; };
    const old = (this._snapHdg || []).find(h => now - h[0] <= 12);
    if (old && Math.abs(norm(g.hdg[G.e] - old[1]) - cw) < 0.6) return;      // прив'язка вже повернула
    const h0 = old ? old[1] : g.hdg[G.e];
    let best = null; const seen = new Set();
    for (const c of g.edgesNear(G.xy, 150)) {
      const id = c.edge.id;
      if (Math.abs(norm(g.hdg[id] - h0)) > 0.6) continue;                    // під'їзд — уздовж старого курсу
      const N = g.b[id]; if (seen.has(N)) continue; seen.add(N);
      const dN = dist(g.nodeXY(N), G.xy); if (dN > 150) continue;
      const outs = g.outEdges(N);
      for (let k = 0; k < outs.length; k++) {
        const e2 = outs[k]; if (e2 === g.rev[id]) continue;
        const err = Math.abs(norm(g.hdg[e2] - g.hdg[id]) - cw); if (err > 0.6) continue;
        const sc = err * 60 + dN - (this._onRoute(e2) ? 25 : 0);
        if (!best || sc < best.sc) best = { sc, e2 };
      }
    }
    if (!best) return;
    const v = Math.max(2, this.state.speed || this.vMeas || 5);
    const s0 = Math.min(g.len[best.e2], v * 3);
    G.e = best.e2; G.s = s0; G.len = g.len[best.e2]; G.xy = g.pointOnEdge(best.e2, s0); G.hdg = null;
    this.state.turnSnaps = (this.state.turnSnaps || 0) + 1; this.state.turnSnapT = Date.now();
    this._noteSnapHdg(now);
    this._updateEstimate();
  }
  _onRoute(e) {
    const R = this.route; if (!R) return false;
    if (!R.idx) { R.idx = new Map(); R.edges.forEach((x, i) => { if (!R.idx.has(x)) R.idx.set(x, i); }); }
    return R.idx.has(e);
  }
  // Перевірка «повороту наперед» (див. _advanceSnap): гіроскоп за 7 с так і не побачив повороту — точку
  // переносимо на пряме продовження; застосунок одразу перебудує маршрут.
  _checkPendTurn(now, handled) {
    const P = this._pendTurn; if (!P) return;
    if (this.state.source !== 'wifi' || handled) { if (handled || now - P.t > 15) this._pendTurn = null; return; }
    const yaw = -(this.gyroHeading - P.yaw0);
    if (Math.sign(yaw) === Math.sign(P.cw) && Math.abs(yaw) > 0.6) { this._pendTurn = null; return; }   // повернули
    if (now - P.t < 7) return;
    this._pendTurn = null;
    const G = this.gpsSnap;
    if (Math.abs(yaw) > 0.3 || (this.state.speed || 0) < 2 || !G || G.e < 0 || this.state.stopped || this._idle) return;
    const g = this.g;
    const run = G.e === P.turnE ? G.s : (g.a[G.e] === g.b[P.turnE] ? g.len[P.turnE] + G.s : null);
    if (run == null) return;
    const s0 = Math.min(g.len[P.straight], run);
    G.e = P.straight; G.s = s0; G.len = g.len[P.straight]; G.xy = g.pointOnEdge(P.straight, s0); G.hdg = null;
    this.state.unturns = (this.state.unturns || 0) + 1; this.state.turnSnapT = Date.now();
    this._noteSnapHdg(now);
    this._updateEstimate();
  }
  _routeNext(e) {
    const R = this.route; if (!R) return -1;
    if (!R.idx) { R.idx = new Map(); R.edges.forEach((x, i) => { if (!R.idx.has(x)) R.idx.set(x, i); }); }
    const i = R.idx.get(e);
    return i != null && i + 1 < R.edges.length ? R.edges[i + 1] : -1;
  }

  // Чи є докази, що авто зараз їде: свіжа виміряна швидкість, або дорожня вібрація з телефоном,
  // що не крутиться в руках (у тримачі крен/тангаж малі), протягом кількох секунд поспіль.
  _movingEvidence(now, useLb = true) {
    if (this.vMeas > 2 && this.vMeasT && now - this.vMeasT < 120) return true;
    if (this._turnMoveT && now - this._turnMoveT < 60) return true;    // щойно повернули — авто їде
    if (useLb && this._lbSpeed(now)) return true;                       // фікси за кілька хвилин рухаються — їдемо
    if (!this._sensorsLive(now)) return false;
    const m = this.motion;
    const learned = m.lvlParked != null && m.lvlMoving != null && m.lvlMoving > m.lvlParked * 2;
    const vib = learned ? m._lvl > m.lvlParked + 0.5 * (m.lvlMoving - m.lvlParked) : m._lvl > 0.12;
    const steady = (m._tiltF ?? 1) < 0.25 && !this.state.handled;
    if (vib && steady && !m.stationary) { if (!this._vibSince) this._vibSince = now; this._vibLast = now; }
    else if (this._vibLast && now - this._vibLast > 2) this._vibSince = 0;
    if (this._vibSince && now - this._vibSince > 4) this._vibMoveT = now;
    return !!(this._vibMoveT && now - this._vibMoveT < 20);
  }

  // Показ швидкості: плавно і з фізичними межами (авто не розганяється на 50 км/год за секунду).
  _showSpeed(target, dt) {
    const cur = this.state.speed || 0;
    const up = 3.5 * dt, down = 8 * dt;
    let v = target > cur ? Math.min(target, cur + up) : Math.max(target, cur - down);
    if (this.state.edge) {
      const lvl = this.g.level(this.state.edge.id);
      // Без супутників швидкість — оцінка; вона не може бути більшою за реальну для цієї вулиці.
      const cap = this.state.source === 'gps' ? (EDGE_SPEED_CAP[lvl] || 36) : Math.min(EDGE_SPEED_CAP[lvl] || 36, (TYPICAL_SPEED[lvl] || 11) * 1.7);
      v = Math.min(v, cap);
    }
    this.state.speed = Math.max(0, v);
  }

  // Виміряна швидкість від фіксів — з перевіркою на фізику: стрибок 0→130 за 2 с відкидаємо як шум.
  _setMeasuredSpeed(v, kind, trusted = false) {
    if (!(v >= 0) || !isFinite(v)) return;
    const now = this.now();
    // Для сумнівних вимірів (Wi-Fi, слабкий фікс) — медіана трьох останніх за 8 с: поодинокий викид
    // (стрибок фіксу, вигадана iOS швидкість) її не зрушить. Добрий супутниковий фікс — як є, без затримки.
    this._vRaw = (this._vRaw || []).filter(r => now - r[0] < 8); this._vRaw.push([now, v]);
    if (!trusted && this._vRaw.length >= 3) { const l = this._vRaw.slice(-3).map(r => r[1]).sort((a, b) => a - b); v = l[1]; }
    v = Math.min(v, kind === 'gnss' ? 55 : 36);
    if (this.vMeasT && now - this.vMeasT < 10) {
      const dtm = Math.max(0.3, now - this.vMeasT);
      const hi = this.vMeas + 3.5 * dtm + 1.5, lo = this.vMeas - 8 * dtm - 1.5;
      v = Math.max(lo, Math.min(hi, v));
    }
    if (v > 2.5 && (kind === 'wifi' || kind === 'gnss')) this._droveT = now;   // не з повороту: його дає й рука
    this.vMeas = Math.max(0, v); this.vMeasT = now; this.vMeasKind = kind;
  }

  // Маршрут як підказка для ведення наосліп (як «тунельний режим» навігаторів).
  // ---------- «Тунельний режим»: наосліп ведемо ПО МАРШРУТУ ----------
  // Коли ні GPS, ні Wi-Fi немає, а маршрут прокладено — водій майже напевно їде ним. Точку ведемо вздовж
  // маршруту (вбік вона не з'їде), а похибку відстані знімаємо на кожному повороті: гіроскоп бачить
  // поворот, і точка стає на найближчий поворот маршруту в той самий бік. Так роблять навігатори в тунелях.
  setRoute(edges) {
    this.pf.routeSet = edges && edges.length ? new Set(edges) : null;
    this.rl = null; this._rlOffT = 0;
    if (!edges || !edges.length) { this.route = null; return; }
    const g = this.g, cum = [0];
    for (let i = 0; i < edges.length; i++) cum.push(cum[i] + g.len[edges[i]]);
    this.route = { edges, cum, total: cum[edges.length] };
    this.route.anc = this._routeAnchors();
  }
  _routeIdx(s) {
    const c = this.route.cum; let lo = 0, hi = this.route.edges.length - 1;
    s = Math.max(0, Math.min(this.route.total - 0.01, s));
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (c[m] <= s) lo = m; else hi = m - 1; }
    return lo;
  }
  _routePoint(s) {
    const i = this._routeIdx(s), e = this.route.edges[i], off = Math.max(0, Math.min(this.g.len[e], s - this.route.cum[i]));
    return { e, off, xy: this.g.pointOnEdge(e, off) };
  }
  _routeHdg(s) { const a = this._routePoint(s - 5).xy, b = this._routePoint(s + 5).xy; return Math.atan2(b[0] - a[0], b[1] - a[1]); }
  _routeProject(xy) {
    const R = this.route; let best = null;
    for (let i = 0; i < R.edges.length; i++) {
      const e = R.edges[i], a = this.g.pointOnEdge(e, 0), b = this.g.pointOnEdge(e, this.g.len[e]);
      const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1;
      let u = ((xy[0] - a[0]) * dx + (xy[1] - a[1]) * dy) / L2; u = Math.max(0, Math.min(1, u));
      const d = Math.hypot(xy[0] - a[0] - dx * u, xy[1] - a[1] - dy * u);
      if (!best || d < best.d) best = { d, s: R.cum[i] + u * this.g.len[e] };
    }
    return best;
  }
  _rlStart(xy) {
    if (!this.route || !xy) return false;
    if (this._rlOffT && this.now() - this._rlOffT < 15) return false;   // щойно з'їхали — не чіплятись назад
    const p = this._routeProject(xy);
    if (!p || p.d > (this._rlTry ? 60 : 80)) return false;
    // Початкова швидкість: виміряна щойно (GPS/Wi-Fi) → темп за кілька хвилин фіксів → показана.
    const now = this.now(), lb = this._lbSpeed(now);
    let v = this.state.speed || 0, sv = 4;
    if (this.vMeas > 0 && now - this.vMeasT < 20) { v = this.vMeas; sv = 2; }
    else if (lb) { v = lb.v; sv = Math.max(2, lb.sv); }
    const f = new RouteFilter(this.route.total, s => this._routeHdg(s), s => TYPICAL_SPEED[this.g.level(this._routePoint(s).e)] || 11);
    f.init(p.s, Math.max(20, 0.7 * p.d, Math.min(300, this.state.spread || 0)), v, sv);
    this.rl = { f, s: p.s, v, sigma: Math.max(20, p.d), offWifi: 0, acc: 0, vt: 0, vtN: 0, vtT: now, stopT: 0, movT: 0, net: [], netT: -1e9, tr: [], yaw0: this.gyroHeading };
    return true;
  }
  _rlStop() {
    if (!this.rl) return;
    this.pf.reseedAround(this._routePoint(this.rl.s).xy, 60 + Math.min(400, this.rl.sigma), 0.8);
    this.rl = null;
  }
  // Крок ведення по маршруту. r — вихід обробки датчиків (нема — «котимося» з темпом vBase).
  _rlAdvance(vBase, dt, r) {
    const rl = this.rl; if (!rl || !(dt > 0)) return;
    const now = this.now(), f = rl.f;
    // між кроками фільтра точка їде рівно
    rl.s = Math.min(this.route.total, rl.s + rl.v * dt); rl.acc += dt;
    let stop = false;
    if (r) {
      // «Стоїмо» — лише коли тиша тримається ≥1 с: одна мить тиші не має зупиняти точку.
      const quiet = r.stationary || (this._idle && this._sensorsLive(now));
      rl.stopT = quiet ? rl.stopT + dt : 0; rl.movT = quiet ? 0 : rl.movT + dt;
      // І рушати без доказу руху не можна: телефон у руках на стоянці — ще не поїздка.
      const evid = this._movingEvidence(now);
      if (evid && this.motion.onRoad) this._droveT = now;   // їдемо далі: без Wi-Fi фіксів можна їхати й довше 10 хв
      rl.tilt = (rl.tilt || 0) + ((this.motion._tiltF || 0) - (rl.tilt || 0)) * Math.min(1, dt / 5);   // у тримачі < 0.2 рад/с
      // Лише поки ще не їхали: у 0.8.44 це правило спрацювало від тряски на ходу, і точка завмерла (журнал 23.12).
      const inHand = rl.tilt > 0.3 && !this.motion.onRoad;
      stop = rl.stopT >= 1 || inHand || (!evid && rl.v < 1.5);
      if (rl.stopT >= 3 && !rl.stopRec) { rl.stopRec = true; rl.stop = { s: rl.s, sigma: rl.sigma }; }
      if (!quiet) rl.stopRec = false;
      // Затор: кілька окремих зупинок за короткий час, і відтоді ще не їхали довго без зупинки. 26.12
      // о 17:50–17:57 між зупинками точка розганялась до 60 км/год і забігла на 750 м уперед.
      const S = rl.stops || (rl.stops = []);
      if (rl.stopT >= 3 && !rl.stopOn) { rl.stopOn = true; S.push(now); }
      if (rl.movT >= 3) rl.stopOn = false;
      while (S.length && now - S[0] > JAM_WINDOW) S.shift();
      rl.jam = S.length >= JAM_STOPS && rl.movT < JAM_FREE;
      if (rl.stop && rl.movT >= 12) { const st = rl.stop; rl.stop = null; this._rlLightAnchor(st); }
      if (r.vTurn != null) { rl.vt += r.vTurn; rl.vtN++; }
    }
    if (rl.acc < 0.25) return;
    const T = rl.acc; rl.acc = 0;
    const lb = this._lbSpeed(now);
    f.step(T, { stopped: stop, jam: !!rl.jam, sure: rl.stopT > 60, known: r ? (lb && lb.sv < 0.25 * lb.v && lb.v > 14 ? lb.v : null) : vBase });
    if (r) {
      f.yaw(r.handled ? null : -this.gyroHeading, T);
      if (now - rl.vtT >= 1) {      // v = a/ω приходить 50 разів/с і сильно корельоване — раз на секунду
        if (rl.vtN >= 15) { const vt = rl.vt / rl.vtN; f.speed(vt, Math.max(1.5, 0.25 * vt)); }
        rl.vt = 0; rl.vtN = 0; rl.vtT = now;
      }
      if (f.lost()) { this._rlOffRoute(); return; }
    }
    this._rlRefresh();
    // слід за 16 с: якщо виявиться, що з'їхали, проїдемо його ще раз — уже по всіх вулицях
    rl.tr.push([now, rl.s, rl.sigma, rl.v * T, this.gyroHeading - rl.yaw0]); rl.yaw0 = this.gyroHeading;
    while (rl.tr.length && now - rl.tr[0][0] > 16) rl.tr.shift();
  }
  _rlRefresh() { const e = this.rl.f.estimate(); this.rl.s = e.s; this.rl.v = e.v; this.rl.sigma = e.sigma; }
  // Курс авто не пояснює жодне місце маршруту поблизу — з'їхали. Застосунок перебудує маршрут.
  _rlOffRoute() {
    const rl = this.rl, tr = rl.tr, G = this.gpsSnap, now = this.now();
    this.state.rlOffTurn = (this.state.rlOffTurn || 0) + 1;
    this._event('offroute', 'курс не як у маршруті, σ ' + Math.round(rl.sigma));
    this._rlStop();
    this._rlOffT = now;
    // Повертаємось на 16 с назад, на маршрут, і повторюємо ці секунди (відстань + гіроскоп) по карті:
    // точка опиняється на вулиці, куди авто справді повернуло, і новий маршрут будується звідти.
    const far = this._wifiFar && now - this._wifiFar.t < 15 ? this._wifiFar : null;
    if (far) this.pf.initAround(far.xy, Math.max(60, far.acc));     // щойно Wi-Fi показав, де ми насправді
    else if (tr.length > 8) {
      const pf = this.pf, [, s0, sg0] = tr[0];
      pf.routeSet = null; pf.N = pf.Nbase; pf.kSpread = 0.28; pf.p = [];
      for (let i = 0; i < pf.N; i++) {
        const q = this._routePoint(Math.max(0, Math.min(this.route.total, s0 + Math.max(15, sg0) * randn(pf.rng))));
        pf.p.push({ e: q.e, s: q.off, turn: 0, k: pf._newK(), w: 1 / pf.N });
      }
      let d = 0, dpsi = 0;
      for (let i = 0; i < tr.length; i++) { d += tr[i][3]; dpsi += tr[i][4]; if (i % 2 || i === tr.length - 1) { pf.step(d, dpsi); d = 0; dpsi = 0; } }
    }
    this.state.turnSnapT = Date.now();       // застосунок: не чекати 8 с, перебудувати одразу, щойно точка поза маршрутом
    // з Wi-Fi: точку — на вулицю, куди насправді повернули
    if (G && this.state.source === 'wifi') {
      const est = this.pf.estimate();
      if (est) { G.e = est.edge.id; G.s = est.s; G.len = est.edge.len; G.xy = est.xy; G.t = now; G.hdg = null; }
    }
    this._updateEstimate();
  }
  // Світлофор: стояли в st.s, найімовірніший світлофор маршруту поруч. Лише в журнал: у симуляції із заторами
  // прив'язка більше шкодила, ніж допомагала — спершу перевіримо на справжніх поїздках.
  _rlLightAnchor(st) {
    const A = this.route && this.route.anc;
    if (!A || !A.length) return;
    const OFF = 15, W = Math.max(80, 2.5 * st.sigma), cl = [];
    for (const a of A) {
      if (a.k !== 1 || a.s < st.s - W - 60) continue;
      if (a.s > st.s + W + 60) break;
      const c = cl[cl.length - 1];
      if (c && a.s - c.last < 50) { c.last = a.s; continue; }   // кілька світлофорів одного перехрестя
      cl.push({ s: a.s, last: a.s });
    }
    // стоп-лінія ~15 м перед світлофором (ще й черга), σ 25 м
    const var0 = st.sigma ** 2 + 25 * 25;
    const c = cl.map(x => x.s - OFF - st.s).filter(d => Math.abs(d) <= W).sort((p, q) => Math.abs(p) - Math.abs(q));
    if (!c.length) { this._event('anchor', 'стоп без світлофора ±' + Math.round(W)); return; }
    if (c.length > 1 && (c[1] * c[1] - c[0] * c[0]) / (2 * var0) < Math.log(4)) {
      this._event('anchor', 'світлофорів ' + c.length + ' ±' + Math.round(W) + ', не вгадую'); return;
    }
    this._event('anchor', 'світлофор ' + (c[0] >= 0 ? '+' : '') + Math.round(c[0]) + ' м, σ ' + Math.round(st.sigma) + ' (лише журнал)');
  }
  _event(kind, info) { try { this.onEvent && this.onEvent(kind, info); } catch { } }
  // Якорі з карти (data/anchors.json): 1 — світлофор, 2 — нерівність, 3 — переїзд через колії.
  setAnchors(d) {
    const n = d && d.x ? d.x.length : 0;
    if (!n) { this.anc = null; return; }
    const C = 200, grid = new Map(), x = Float32Array.from(d.x), y = Float32Array.from(d.y), k = Uint8Array.from(d.k);
    for (let i = 0; i < n; i++) {
      const key = Math.floor(x[i] / C) * 100000 + Math.floor(y[i] / C);
      let a = grid.get(key); if (!a) grid.set(key, a = []); a.push(i);
    }
    this.anc = { x, y, k, grid, C };
    if (this.route) this.route.anc = this._routeAnchors();
  }
  // Якорі вздовж маршруту: ті, що не далі 15 м від його ліній, з відстанню s від початку.
  _routeAnchors() {
    const A = this.anc, R = this.route; if (!A || !R) return [];
    const out = [], C = A.C, g = this.g;
    for (let i = 0; i < R.edges.length; i++) {
      const e = R.edges[i], len = g.len[e], a = g.pointOnEdge(e, 0), b = g.pointOnEdge(e, len);
      const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1;
      const cx0 = Math.floor((Math.min(a[0], b[0]) - 15) / C), cx1 = Math.floor((Math.max(a[0], b[0]) + 15) / C);
      const cy0 = Math.floor((Math.min(a[1], b[1]) - 15) / C), cy1 = Math.floor((Math.max(a[1], b[1]) + 15) / C);
      for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) {
        const list = A.grid.get(cx * 100000 + cy); if (!list) continue;
        for (const j of list) {
          let u = ((A.x[j] - a[0]) * dx + (A.y[j] - a[1]) * dy) / L2;
          if (u < -0.05 || u > 1.05) continue;
          u = Math.max(0, Math.min(1, u));
          if (Math.hypot(A.x[j] - a[0] - dx * u, A.y[j] - a[1] - dy * u) > 15) continue;
          out.push({ s: R.cum[i] + u * len, k: A.k[j], j });
        }
      }
    }
    out.sort((p, q) => p.s - q.s);
    // той самий якір на двох сусідніх ребрах (у вузлі) — один раз, якщо поруч
    const res = [], last = new Map();
    for (const o of out) { const l = last.get(o.j); if (l !== undefined && o.s - l < 30) continue; last.set(o.j, o.s); res.push(o); }
    return res;
  }
  // Позиція (вежі / Wi-Fi) уточнює, ДЕ ми на маршруті, але не зводить з нього: проєкцію беремо поблизу
  // поточної оцінки. false — фікс далеко збоку від маршруту.
  _rlMeasure(xy, sigma, trusted = false) {
    const rl = this.rl, R = this.route; if (!rl || !R) return false;
    const win = Math.max(trusted ? 4000 : 1500, 3 * rl.sigma + 2 * sigma);
    const i0 = this._routeIdx(rl.s - win), i1 = this._routeIdx(rl.s + win);
    // Маршрут почався позаду нас («розверніться»), а авто їде далі: Wi-Fi лежить ДО початку маршруту.
    if (trusted && rl.s < 400) {
      const h = this.g.hdg[R.edges[0]], a = this.g.pointOnEdge(R.edges[0], 0);
      const x = xy[0] - a[0], y = xy[1] - a[1], u = x * Math.sin(h) + y * Math.cos(h), side = Math.abs(x * Math.cos(h) - y * Math.sin(h));
      const p = this._routeProject(xy);
      if (u < -Math.max(80, 2 * sigma) && side < -u && (!p || p.d > Math.max(80, 2 * sigma))) { this._rlWrongWay(-u); return true; }
    }
    // Убік від дороги вежі помиляються на ~150 м, а не на заявлені ~800. Із заявленою похибкою точка, що відстала
    // на 1–2 км, «знаходила» вежу поруч із собою (за 1 км убік від маршруту), і вежі її не повертали.
    const side = trusted ? sigma : Math.min(sigma, 150);
    let best = null;
    for (let i = i0; i <= i1; i++) {
      const e = R.edges[i], a = this.g.pointOnEdge(e, 0), b = this.g.pointOnEdge(e, this.g.len[e]);
      const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1;
      let u = ((xy[0] - a[0]) * dx + (xy[1] - a[1]) * dy) / L2; u = Math.max(0, Math.min(1, u));
      const d = Math.hypot(xy[0] - a[0] - dx * u, xy[1] - a[1] - dy * u), s = R.cum[i] + u * this.g.len[e];
      // серед рівно близьких точок — та, що ближче до нашої оцінки (маршрут може петляти)
      const cost = d * d / (side * side) + (s - rl.s) ** 2 / (rl.sigma ** 2 + sigma * sigma);
      if (!best || cost < best.cost) best = { d, s, cost };
    }
    if (!best || best.d > 2.5 * sigma + 50) return false;
    if (trusted) { if (!this._rlWifi(best.s, sigma)) return true; }
    else {
      // Вежі: iOS пише похибку ±1400 м, але в журналах 01–11.12 центр кола лежав за 35–150 м від дороги (СКВ).
      // Раніше рушій вірив заявленій похибці (σ ≈ 780 м), і вежі майже не рухали точку. Тепер похибку міряємо
      // самі — за відхиленням веж убік від маршруту; поки вимірів мало, припускаємо 250 м.
      rl.net.push(best.d); if (rl.net.length > 8) rl.net.shift();
      let q = 0; for (const d of rl.net) q += d * d;
      const spread = (prior) => Math.hypot(1.3 * Math.sqrt((2 * prior * prior + q) / (rl.net.length + 2)), best.d, 80);
      // сусідні позиції помиляються однаково (та сама вежа) — разом вони не точніші за одну.
      // spread(100) ближче до справжньої похибки (журнал 30.12: медіана ~140 м, а заявлено 1–2 км): нею ловимо,
      // що точка від веж утекла. Звичайна вага веж лишається обережнішою.
      const now = this.now(); rl.f.net(best.s, spread(250), Math.min(1, (now - rl.netT) / 25), spread(100));
      rl.netT = now;
    }
    this._rlRefresh();
    this.state.rlFixes = (this.state.rlFixes || 0) + 1;
    return true;
  }
  // Wi-Fi на маршруті: місце, середня швидкість між двома фіксами і напрямок. false — їдемо маршрутом НАЗАД.
  _rlWifi(z, sigma) {
    const rl = this.rl, now = this.now(), W = rl.wf || (rl.wf = []);
    while (W.length && now - W[0].t > 45) W.shift();
    const p = [...W].reverse().find(w => now - w.t >= 5);
    if (p) {
      const dt = now - p.t, sg = Math.hypot(sigma, p.sigma), v = (z - p.z) / dt;
      // Фікси двічі поспіль посунулись проти маршруту (або раз, але дуже далеко): водій не розвернувся,
      // як просив маршрут, а їде далі (23.12, вул. Білоруська: точка 40 с їхала в протилежний бік).
      const back = p.z - z;
      if (back > Math.max(60, 1.2 * sg)) rl.back = (rl.back || 0) + 1; else if (back < 20) rl.back = 0;
      if (rl.back >= 2 || back > Math.max(150, 3 * sg)) {
        this._rlWrongWay(back);
        return false;
      }
      if (v > 2.5 && z - p.z > Math.max(80, 2 * sg)) this._droveT = now;
      if (v > -1) rl.f.speed(Math.max(0, v), Math.hypot(2.5, sg / dt));
    }
    W.push({ t: now, z, sigma });
    rl.f.fix(z, Math.hypot(sigma, 10));
    return true;
  }
  _rlWrongWay(m) {
    this._event('offroute', 'їдемо проти маршруту, ' + Math.round(m) + ' м');
    this.rl = null; this._rlOffT = this.now(); this.state.wrongWayT = Date.now();
  }
  _rlShow() {
    const rl = this.rl; if (!rl) return;
    // На екрані точка їде рівно: оцінку наздоганяє за ~1.5 с, дрібних відкотів назад не показує.
    const now = this.now(), dt = Math.max(0, Math.min(2, now - (rl.showT ?? now))), d0 = rl.s - (rl.show ?? rl.s); rl.showT = now;
    if (rl.show == null || Math.abs(d0) > 250) rl.show = rl.s;
    else {
      const run = rl.v * dt, next = rl.show + run + (d0 - run) * (1 - Math.exp(-dt / 1.5));
      if (next > rl.show || d0 < -40) rl.show = next;
    }
    const p = this._routePoint(rl.show);
    this.state.xy = p.xy; this.state.latlon = this.proj.toLL(p.xy[0], p.xy[1]);
    this.state.edge = this.g.edge(p.e); this.state.s = p.off; this.state.heading = this.g.hdg[p.e];
    this.state.spread = Math.max(25, rl.sigma); this.state.confidence = 0.6;
    this.state.routeLock = true;
  }

  // Фікс позиції від системи: lat, lon, accuracy (м), speed (м/с або null).
  // iOS не дає застосунку ні веж зв'язку, ні списку Wi-Fi — лише свою готову позицію через
  // geolocation. Коли супутники заглушені, iOS сама рахує місце по Wi-Fi-точках і вежах і
  // віддає його тим самим каналом, тільки з більшою похибкою. Тому класифікуємо за точністю:
  //   ≤40 м   — супутники (або дуже щільний Wi-Fi): веде, як GPS;
  //   ≤250 м  — Wi-Fi / змішаний: ТЕЖ ВЕДЕ, коли супутників нема (саме це й є «без GPS» у місті);
  //   ≤3 км   — лише вежі зв'язку: тримає від розбігання, коли нічого точнішого немає;
  //   ≤50 км  — «приблизна геопозиція» iOS: лише коло на карті;
  //   більше  — ігноруємо.
  pushGps(fix) {
    if (this.recording) { this.fixLog.push({ k: 'g', ...fix }); if (this.fixLog.length > 20000) this.fixLog.splice(0, 5000); }
    const xy = this.proj.toXY(fix.lat, fix.lon);
    // Давня позиція (iOS віддає кешовану, «вік» > 30 с): це не те, де ми зараз. 26.12 на старті прийшов
    // GPS-фікс віком 4.5 хв за 2.4 км — його прийняли як свіжий, і справжній Wi-Fi ±21 м відкидався,
    // а показана точка ще пів хвилини стояла на старому місці. Тепер такий фікс лише задає коло пошуку
    // (коли ще нічого нема), а далі ігнорується.
    const age = isFinite(fix.t) ? this.now() - fix.t : 0;
    const stale = age > 30;
    if (stale) {
      this.state.staleFixes = (this.state.staleFixes || 0) + 1;
      if (this.pf.p.length) return;
    }
    const acc = stale ? Math.min(3000, (fix.accuracy ?? 30) + 12 * age) : (fix.accuracy ?? 30);
    if (isFinite(fix.t) && !stale) this._fixClockOffset = fix.t - this.now();
    // Підміна «в Перу»: координата далеко за межами карти — одразу відкидаємо, ні на що не впливає.
    const B = this.g.bounds;
    if (B && (xy[0] < B.minX - 30000 || xy[0] > B.maxX + 30000 || xy[1] < B.minY - 30000 || xy[1] > B.maxY + 30000)) {
      this.state.spoof = true; this.state.gps = 'rejected'; this.state.spoofFar = (this.state.spoofFar || 0) + 1;
      this.gpsTrust = 0; this.lastKind = 'spoof';
      return;
    }
    // Справжній супутниковий фікс iOS приходить зі швидкістю (і курсом, коли їдемо). Wi-Fi-позиція —
    // без них, навіть якщо iOS пише похибку 25–40 м. Так було в журналі тривоги: «±38 м» без швидкості —
    // це Wi-Fi, а не GPS; раніше через них програма перемикалась «GPS ↔ Wi-Fi» і показ стрибав.
    const hasSpeed = fix.speed != null && fix.speed >= 0 && isFinite(fix.speed);
    const kind = stale ? 'net' : (acc <= 15 || (acc <= 40 && hasSpeed)) ? 'gnss' : acc <= 250 ? 'wifi' : acc <= 3000 ? 'net'
      : acc <= 50000 ? 'coarse' : 'junk';
    this.lastKind = kind; this.lastAcc = acc; this.lastAnyWall = this.now();
    if (kind === 'junk') return;
    // iOS під тривогою повертає старі позиції: ту саму координату з новим часом (часто ще й з «розмитою»
    // похибкою 480 → 1300 м) або давню, що вже була кілька хвилин тому. Нової інформації в них нема.
    if (kind !== 'gnss' && kind !== 'coarse') {
      const key = fix.lat.toFixed(6) + ',' + fix.lon.toFixed(6), nowW = this.now();
      this._seen = this._seen || new Map();
      const first = this._seen.get(key);
      if (first !== undefined) {
        // Та сама координата, що й щойно, без «розмивання» похибки — це «ви досі тут» (у приміщенні iOS
        // так і робить). Не новий рух, але й не «сигналу нема»: тримаємо Wi-Fi живим і кажемо «стоїмо».
        const L = this._lastNetFix;
        if (L && L.key === key && acc <= L.acc * 1.3 + 5 && kind === 'wifi' && !this.state.spoof && !this._movingEvidence(nowW, false) && this._startV(nowW) === null) {
          if (this.lastGoodGps) this.lastGoodGps.t = fix.t;      // місце підтверджене — це не «перерва»
          this.prevCand = { t: fix.t, xy: this.proj.toXY(fix.lat, fix.lon), acc };
          this.lastWifiWall = nowW; this.lastFixWall = nowW; L.acc = Math.min(L.acc, acc);
          this._wifiStill = true; this._setMeasuredSpeed(0, 'wifi');
          if (this.state.source !== 'gps') this.state.source = 'wifi';
          this.state.gps = 'wifi'; this.state.leadAcc = acc;
          return;
        }
        // Щойно відкинута координата повторилась — це другий узгоджений фікс: перевіряємо ще раз.
        if (!(L && L.key === key && this.state.spoof)) {
        // Давня координата, що повернулась, або та сама з «розмитою» похибкою — застаріла: ігноруємо.
        this.state.staleFixes = (this.state.staleFixes || 0) + 1; this.lastFixWall = nowW; return;
        }
      } else {
        this._seen.set(key, nowW);
        this._lastNetFix = { key, acc };
      }
      if (this._seen.size > 3000) { for (const [k, v] of this._seen) { if (nowW - v > 900) this._seen.delete(k); } }
    }

    if (kind === 'coarse') {
      this.state.hint = { xy, acc, t: fix.t };
      if (!this.pf.p.length) { this.state.gps = 'coarse'; this.state.mode = 'hint'; }
      return;
    }

    // Перший фікс будь-якої якості задає початкове коло пошуку.
    if (!this.pf.p.length) {
      this.state.hint = null;
      // Якщо поруч доріг нема (ви в глибині кварталу, у дворі, у великому ТЦ) — розширюємо коло.
      // Раніше тут гіпотез не з'являлося зовсім, і кожен наступний фікс падав з помилкою.
      let ok = false;
      for (const r of [Math.max(40, Math.min(acc * 1.2, 3000)), 150, 400, 1000]) { if (this.pf.initAround(xy, r)) { ok = true; break; } }
      if (!ok) { this.state.hint = { xy, acc: Math.max(acc, 300), t: fix.t }; this.state.mode = 'hint'; return; }
      this.state.mode = 'tracking';
      if (kind === 'net') {
        this.state.gps = 'net';
        this.lastNet = { t: fix.t, xy, acc };
        this.state.net = { xy, acc, t: fix.t };
        this.lastFixWall = this.now();
        this._updateEstimate();
        return;
      }
      // gnss / wifi — далі звичайною дорогою: прив'язка до дороги, швидкість, курс
    }

    if (kind === 'net') {
      // Лише вежі: не веде, а не дає розбігтися. Коли нічого точнішого давно немає —
      // пересіваємо гіпотези в колі, щойно власна оцінка з нього вийшла.
      // Вежі не підробляються. Якщо вони далеко від «останнього доброго» фіксу, а стільки за цей час
      // не проїхати — той фікс був застарілий (iOS віддає давню кешовану позицію) або підмінений.
      // Журнал 06.12: старт із давньої позиції за 5 км, і через неї 7 хв відкидались справжні Wi-Fi-фікси.
      if (this.lastGoodGps && dist(xy, this.lastGoodGps.xy) > acc + 500 + 35 * Math.max(0, fix.t - this.lastGoodGps.t)) {
        this.lastGoodGps = null; this.prevCand = null; this._lb = null; this.state.staleAnchor = (this.state.staleAnchor || 0) + 1;
      }
      this._lbPush(xy, 0.55 * acc);
      this.lastNet = { t: fix.t, xy, acc };
      this.state.net = { xy, acc, t: fix.t };
      this.lastFixWall = this.now();
      if (this.state.gps !== 'ok' && this.state.gps !== 'wifi') this.state.gps = 'net';
      if (this.state.xy) {
        const leadFresh = this.now() - Math.max(this.lastGnssWall, this.lastWifiWall) < this.leadLostAfter;
        const off = dist(this.state.xy, xy);
        // iOS завищує похибку «веж»: у журналі тривоги центр кола ±1400 м був ~200 м від справжнього місця.
        const rEff = Math.min(acc * 0.6, 600);
        if (!leadFresh && this.rl) this._rlMeasure(xy, 0.55 * acc);
        if (!leadFresh && off > rEff) this.pf.reseedAround(xy, Math.min(acc, 700), 0.6);
        if (!leadFresh) this.pf.weightByPosition(xy, Math.min(acc * 0.5, 450));
        if (!leadFresh) this._lbHeading();
        this._updateEstimate();
      }
      return;
    }

    // iOS під час глушіння часто віддає ту саму стару Wi-Fi-позицію знову і знову з новим часом.
    // Це не нова інформація: не тягнемо до неї точку і не вважаємо Wi-Fi «живим».

    // --- точний (gnss) або Wi-Fi-фікс: перевіряємо на підміну ---
    // Wi-Fi-позицію РЕБ не підробляє (її рахують за точками доступу): її приймаємо одразу, якщо вона
    // узгоджена з вежами або з нашою власною оцінкою. У журналі 01.12 через це правило добрий фікс
    // ±52 м відкидався, і точка ще ~30 с стояла на старому місці.
    const wifiOk = kind === 'wifi' && ((this.lastNet && fix.t - this.lastNet.t < 90 && dist(xy, this.lastNet.xy) < this.lastNet.acc + 2 * acc + 300)
      || (this.state.xy && dist(xy, this.state.xy) < Math.max(400, (this.state.spread || 0) + 2 * acc)));
    let plausible = true;
    if (this.lastGoodGps) {
      const dt = Math.max(0.5, fix.t - this.lastGoodGps.t);
      // + похибка й того фіксу: 26.12 Wi-Fi ±21 м за 130 м від щойно прийнятого ±153 м відкидався як «стрибок»
      const maxMove = 35 * dt + acc + Math.min(this.lastGoodGps.acc ?? 0, 300) + 30;   // 126 км/год у середньому
      if (dist(xy, this.lastGoodGps.xy) > maxMove) plausible = false;
    }
    // Стрибок відносно власної впевненої оцінки — лише поки останній добрий фікс свіжий.
    // Інакше після довгої їзди наосліп застосунок міг назавжди відкидати справжній GPS.
    if (plausible && this.lastGoodGps && fix.t - this.lastGoodGps.t < 30 && this.state.xy && this.state.confidence > 0.5 && this.state.spread < 60) {
      if (dist(xy, this.state.xy) > 250 + 3 * acc) {
        // Wi-Fi не підробляють: два узгоджені фікси поспіль означають, що помиляється точка, а не вони.
        const c = this.prevCand, dt = c ? fix.t - c.t : 99;
        if (!(kind === 'wifi' && dt <= 20 && dist(xy, c.xy) < 35 * Math.max(0.5, dt) + acc + c.acc + 20)) plausible = false;
      }
    }
    // Узгоджений з вежами Wi-Fi-фікс — правда, навіть якщо «останній добрий» далеко: той міг бути застарілим.
    if (!plausible && wifiOk && this.lastNet && fix.t - this.lastNet.t < 90 && dist(xy, this.lastNet.xy) < this.lastNet.acc + 2 * acc + 300) plausible = true;
    // Після довгої перерви (РЕБ) перший же «точний» фікс не приймаємо наосліп: підміна часто
    // стрибає по кілометру щосекунди. Приймаємо, лише коли два фікси поспіль узгоджені між собою.
    const cand = this.prevCand; this.prevCand = { t: fix.t, xy, acc };
    if (plausible && !wifiOk && (!this.lastGoodGps || fix.t - this.lastGoodGps.t > 30) && this.pf.p.length && this.state.xy) {
      if (!cand || fix.t - cand.t > 15 || dist(xy, cand.xy) > 35 * Math.max(0.5, fix.t - cand.t) + acc + cand.acc + 20) plausible = false;
    }
    // Перехресна перевірка вежами: РЕБ підміняє супутниковий сигнал, але не вежі зв'язку.
    // Вежі могли бути й хвилину тому — за цей час авто проїхало до ~20 м/с. А якщо фікс збігається з нашою
    // власною оцінкою — це не підміна.
    if (plausible && kind === 'gnss' && this.lastNet && fix.t - this.lastNet.t < 180) {
      const tol = this.lastNet.acc + 3 * acc + 300 + 20 * Math.max(0, fix.t - this.lastNet.t);
      const onTrack = this.state.xy && dist(xy, this.state.xy) < 150 + 2 * acc + Math.min(300, this.state.spread || 0);
      if (dist(xy, this.lastNet.xy) > tol && !onTrack) { plausible = false; this.state.spoofByNet = true; }
    }
    if (!plausible) {
      this.gpsTrust = Math.max(0, this.gpsTrust - 0.4);
      this.state.spoof = true; this.state.gps = 'rejected';
      return;
    }

    const now = this.now();
    this.gpsTrust = Math.min(1, this.gpsTrust + 0.25);
    this.state.spoof = false; this.state.spoofByNet = false;
    this.state.gps = kind === 'gnss' ? 'ok' : 'wifi';
    this.state.leadAcc = acc;
    this.lastGoodGps = { t: fix.t, xy, acc };
    if (kind === 'wifi') this._lbPush(xy, Math.max(30, 0.6 * acc)); else this._lb = null;
    // По маршруту Wi-Fi уточнює місце на маршруті. Два Wi-Fi-фікси поспіль далеко від маршруту —
    // справжній з'їзд: тоді відпускаємо маршрут і ведемо за Wi-Fi (а застосунок перебудує маршрут).
    if (kind === 'wifi' && this.rl) {
      const onR = this._rlMeasure(xy, Math.max(30, 0.6 * acc), true);
      if (onR) { if (this.rl) this.rl.offWifi = 0; this._wifiFar = null; }
      else {
        this._wifiFar = { t: now, xy, acc };
        // точний Wi-Fi (≤60 м) далеко від маршруту — досить одного (11.12 чекали другого 34 с); гірший —
        // теж одного, якщо він далеко від точки, а вежі показують туди само (23.12: точка лишилась за 1 км позаду)
        const net = this.lastNet && fix.t - this.lastNet.t < 180 && dist(xy, this.lastNet.xy) < 700 && dist(xy, this.state.xy) > 500;
        if (acc <= 60 || net || ++this.rl.offWifi >= 2) this.rl = null;
      }
    }
    this.lastFixWall = now;
    // GPS повернувся: стару оцінку по маршруту викидаємо. До 0.8.44 вона лишалась «замороженою», і коли GPS
    // глушили знову, точка стрибала туди, де була минулого разу, хоч за кілометри позаду.
    if (kind === 'gnss') { this.lastGnssWall = now; this.state.source = 'gps'; this.rl = null; }
    else {
      this.lastWifiWall = now;
      if (!(this.lastGnssWall > 0 && now - this.lastGnssWall <= this.gpsLostAfter)) {
        if (this.state.source !== 'wifi') { this.coastV = this.state.speed; this.coastSince = now; }
        this.state.source = 'wifi';
      }
    }

    // Курс: від системи (лише в русі) або з руху між Wi-Fi-фіксами.
    let hdg = (fix.heading != null && fix.heading >= 0 && isFinite(fix.heading) && (fix.speed ?? 0) > 1.5)
      ? fix.heading * Math.PI / 180 : null;

    // Історія фіксів за 40 с — швидкість і курс там, де система їх не дає (Wi-Fi).
    this.hist.push({ t: fix.t, xy });
    while (this.hist.length > 2 && fix.t - this.hist[0].t > 40) this.hist.shift();
    // Швидкість від iOS (доплер) — лише від хорошого фіксу: під глушінням вона буває вигадана.
    let vFix = (fix.speed != null && fix.speed >= 0 && isFinite(fix.speed) && acc <= 20) ? fix.speed : null;
    // Стоїмо в заторі? Порівнюємо центри Wi-Fi-фіксів першої й другої половини останніх 16 с:
    // поодинокі фікси стрибають на десятки метрів, а середнє — ні. Якщо центр не зсувається — ми стоїмо.
    if (kind === 'wifi') {
      const win = this.hist.filter(h => fix.t - h.t <= 30);
      this._wifiStill = false;
      if (win.length >= 3 && win[win.length - 1].t - win[0].t >= 12) {
        const mid = (win[0].t + win[win.length - 1].t) / 2, a = win.filter(h => h.t <= mid), b = win.filter(h => h.t > mid);
        const c = (arr) => [arr.reduce((p, h) => p + h.xy[0], 0) / arr.length, arr.reduce((p, h) => p + h.xy[1], 0) / arr.length];
        if (a.length && b.length && dist(c(a), c(b)) < Math.max(15, 0.35 * acc) && this._startV(this.now()) === null) { this._wifiStill = true; vFix = 0; }
      }
    } else this._wifiStill = false;
    // Стоїмо (світлофор, затор): Wi-Fi-фікси «гуляють» на 50–150 м, і точку зносило на поперечну вулицю.
    // Поки стоїмо — позицію тримаємо. Далекий фікс приймаємо, лише якщо другий поспіль показує те саме.
    if (kind === 'wifi' && this.gpsSnap && this.gpsSnap.e >= 0 && this.state.source === 'wifi' && now - this.gpsSnap.t < this.leadLostAfter
        && (((this.state.stopped || this._idle) && this._sensorsLive(now)) || this._wifiStill)) {
      const dd = dist(xy, this.gpsSnap.xy), lim = Math.max(120, 1.5 * acc);
      const hh = this.g.hdg[this.gpsSnap.e];
      const ahead = (p) => (p[0] - this.gpsSnap.xy[0]) * Math.sin(hh) + (p[1] - this.gpsSnap.xy[1]) * Math.cos(hh);
      // другий далекий фікс поспіль: або там само, де перший, або обидва далеко попереду (їдемо)
      // Відпускаємо: другий далекий фікс там само, де перший; або два фікси поспіль помітно попереду —
      // це не стоянка, а повільна їзда (інакше точка «підвисала» б у заторі).
      const aThr = Math.max(40, 0.4 * acc), isAhead = ahead(xy) > aThr;
      const far2 = this._holdFar && fix.t - this._holdFar.t < 25
        && ((dd >= lim && dist(this._holdFar.xy, xy) < Math.max(60, 0.8 * acc)) || (isAhead && ahead(this._holdFar.xy) > aThr));
      if (!far2) {
        this._holdFar = dd >= lim || isAhead ? { t: fix.t, xy } : null;
        // Уточнюємо лише вздовж своєї вулиці й потроху (фікси усереднюються), убік — ніколи.
        if (dd < lim) {
          const G = this.gpsSnap, e = G.e, h = this.g.hdg[e];
          const along = (xy[0] - G.xy[0]) * Math.sin(h) + (xy[1] - G.xy[1]) * Math.cos(h);
          const step = Math.max(-40, Math.min(40, 0.5 * along));
          G.s = Math.max(0, Math.min(G.len, G.s + step));
          G.xy = this.g.pointOnEdge(e, G.s);
        }
        this.gpsSnap.t = now; this._snapLag = 0; this._bigDisc = null;
        this._setMeasuredSpeed(0, 'wifi');
        this.state.hold = true; this.state.holds = (this.state.holds || 0) + 1;
        this._updateEstimate();
        return;
      }
      this._holdFar = null;
    }
    this.state.hold = false;
    const minSpan = kind === 'gnss' ? 0.3 : 4;
    // для Wi-Fi беремо найдавніший фікс у межах 25 с — шум ±65 м на 5 с дав би фантомні 40 км/год
    let ref = null;
    // Wi-Fi: вікно 15 с (зупинку видно швидко), а якщо фікси рідкі — 30 с, щоб було хоч два виміри.
    const winW = kind === 'gnss' ? 10 : (this.hist.filter(h => fix.t - h.t <= 15).length >= 3 ? 15 : 30);
    for (const h of this.hist) { if (fix.t - h.t <= winW && fix.t - h.t >= minSpan) { ref = h; break; } }
    if (ref) {
      const d = dist(xy, ref.xy), dtf = fix.t - ref.t;
      // Шум двох Wi-Fi-фіксів віднімаємо «в квадратурі»: просте віднімання занижувало швидкість на третину
      // (у журналі тривоги точка повзла 5–15 км/год, коли авто їхало 40).
      const noise = (kind === 'gnss' && hasSpeed) ? 0 : Math.min(acc, 100) * 0.6;   // без доплера — і для «GPS» шум враховуємо
      const dCorr = Math.sqrt(Math.max(0, d * d - noise * noise));
      if (vFix === null) { const v = dCorr / dtf; if (v < 55) vFix = kind === 'gnss' ? v : (this.state.speed > 0 ? 0.4 * this.state.speed + 0.6 * v : v); }
      if (hdg === null && d > Math.max(kind === 'gnss' ? 15 : 30, noise)) hdg = Math.atan2(xy[0] - ref.xy[0], xy[1] - ref.xy[1]);
    }

    if (hdg === null && kind === 'wifi' && this.hist.length >= 3) {
      const old = this.hist.filter(h => fix.t - h.t <= 30);
      if (old.length >= 3) {
        const k = Math.max(1, Math.floor(old.length / 2)), c = (arr) => [arr.reduce((p, h) => p + h.xy[0], 0) / arr.length, arr.reduce((p, h) => p + h.xy[1], 0) / arr.length];
        const a = c(old.slice(0, k)), b = c(old.slice(-k));
        if (dist(a, b) > Math.max(30, acc * 0.5)) hdg = Math.atan2(b[0] - a[0], b[1] - a[1]);
      }
    }
    // Частинки: щільно до фікса; якщо далеко відійшли — пересіваємо, а не повземо хвилину.
    const sigma = kind === 'gnss' ? Math.max(12, acc * 0.6) : Math.max(20, acc * 0.7);
    if (this.gpsTrust >= 0.5 || kind === 'wifi') this.pf.weightByPosition(xy, sigma);
    // Порівнюємо з хмарою частинок, а не з показаною точкою: показана — це сама прив'язка до фіксу,
    // і хмара могла лишитися далеко позаду (тоді при втраті сигналу точка стрибала б назад).
    const far = kind === 'gnss' ? Math.max(60, acc * 3) : Math.max(50, acc);
    const pe = this.pf.estimate();
    if (!pe || (kind === 'gnss' ? (acc <= 25 && dist(xy, this.state.xy || xy) > far) : (dist(xy, pe.xy) > far || pe.spread > acc * 3))) {
      this.pf.reseedAround(xy, kind === 'gnss' ? Math.max(40, acc * 2) : Math.max(35, acc * 0.8), 0.7);
    }
    if (hdg !== null && (fix.speed ?? vFix ?? 0) > 2.5) this.pf.weightByHeading(hdg, kind === 'gnss' ? 0.5 : 0.8);

    // Прив'язка до дороги: показуємо саме її. Неперервність — бонус тому самому ребру й наступним.
    const prevE = this.gpsSnap && this.gpsSnap.e >= 0 ? this.gpsSnap.e : -1;
    let best = null;
    for (const c of this.g.edgesNear(xy, Math.max(35, Math.min(acc * 1.2, 150)))) {
      let cost = c.d;
      if (hdg !== null) {
        let d = c.edge.hdg - hdg;
        while (d > Math.PI) d -= 2 * Math.PI;
        while (d <= -Math.PI) d += 2 * Math.PI;
        cost += Math.abs(d) * (kind === 'gnss' ? 60 : 40);
      }
      if (prevE >= 0 && kind === 'wifi') {
        let okDir = true;
        if (hdg !== null) { let d2 = c.edge.hdg - hdg; while (d2 > Math.PI) d2 -= 2 * Math.PI; while (d2 <= -Math.PI) d2 += 2 * Math.PI; okDir = Math.abs(d2) < Math.PI / 2; }
        if (okDir && (c.edge.id === prevE || this.g.a[c.edge.id] === this.g.b[prevE])) cost -= Math.min(30, acc * 0.4);
        else if (this.g.rev[prevE] === c.edge.id) cost += 25;
      }
      if (!best || cost < best.cost) best = { cost, c };
    }
    let m = best && best.c;
    // Wi-Fi: замість стрибка до кожного фіксу — зважуємо прогноз (куди ми доїхали) і фікс за їхньою
    // точністю (одновимірний фільтр Калмана), і лише результат кладемо на дорогу.
    if (kind === 'wifi' && m && this.gpsSnap && this.gpsSnap.e >= 0 && this.state.source === 'wifi' && now - this.gpsSnap.t < this.leadLostAfter) {
      const pred = this.gpsSnap.xy, dtp = now - this.gpsSnap.t;
      const sp = 15 + 3.5 * dtp, sf = Math.max(20, acc * 0.6);
      const dd = dist(pred, m.point);
      // Розрив у сотні метрів — це не «гулящий» фікс (ті стрибають на ~300 м), а зламаний прогноз (давній
      // старт, довга перерва). Wi-Fi не підробляють: ставимо точку на нього, а не тримаємось старої вулиці.
      if (dd > Math.max(800, 4 * (sp + sf))) { this._bigDisc = null; this._latCand = null; this.state.wifiResets = (this.state.wifiResets || 0) + 1; }
      else {
      // Великий розрив: один фікс може бути викидом (у журналі ±144 м «стрибнув» на 300 м і назад),
      // тож перший раз зсуваємося на третину, а повністю — коли другий фікс підтвердить.
      let K = (sp * sp) / (sp * sp + sf * sf), confirmed = false;
      if (dd > 3 * sf + sp) {
        const prevBig = this._bigDisc && fix.t - this._bigDisc.t < 15 && dist(this._bigDisc.xy, xy) < 1.5 * (this._bigDisc.acc + acc) / 2 + 30;
        K = prevBig ? 1 : 0.35;
        // другий фікс поспіль підтвердив розрив — точка на нього, без «тримаймось своєї вулиці»
        // (26.12 два узгоджені Wi-Fi ±60 м за 350 м, а точка ще пів хвилини стояла на сусідній вулиці)
        confirmed = !!prevBig;
        this._bigDisc = confirmed ? null : { t: fix.t, xy, acc };
      } else this._bigDisc = null;
      if (confirmed) { this._latCand = null; this.state.wifiJumps = (this.state.wifiJumps || 0) + 1; }
      else {
      const bxy = [pred[0] + K * (m.point[0] - pred[0]), pred[1] + K * (m.point[1] - pred[1])];
      let bb = null;
      // Напрямок руху: курс із фіксів або напрям «прогноз → фікс». На двосторонній вулиці це єдине,
      // що відрізняє «туди» від «назад» (у журналі точку інколи несло у зворотний бік).
      let dirH = hdg !== null ? hdg : (dd > 40 ? Math.atan2(m.point[0] - pred[0], m.point[1] - pred[1]) : null);
      // повільно — напрямок «прогноз → фікс» це шум фіксу, а не рух: тримаємось своєї вулиці,
      // хіба що гіроскоп бачив поворот
      if ((this.state.speed || 0) < 3) {
        const yaw = this._yawChange(8, now);
        dirH = this.g.hdg[this.gpsSnap.e] + (yaw !== null && Math.abs(yaw) > 0.6 ? yaw : 0);
      }
      // Убік (на поперечну чи сусідню вулицю) авто не перескакує: без повороту, який бачив гіроскоп,
      // такий перехід приймаємо лише тоді, коли два фікси поспіль кажуть те саме. Раніше на світлофорі
      // один «гулящий» фікс переносив точку на поперечну вулицю.
      const G0 = this.gpsSnap.e, g = this.g, curH = g.hdg[G0];
      const yawT = this._yawChange(12, now);
      let bFree = null, bAny = null;
      for (const c of this.g.edgesNear(bxy, 40)) {
        let cost = c.d, ang = 0;
        if (dirH !== null) { ang = c.edge.hdg - dirH; while (ang > Math.PI) ang -= 2 * Math.PI; while (ang <= -Math.PI) ang += 2 * Math.PI; ang = Math.abs(ang); cost += ang * 40; }
        if (ang < Math.PI / 2 && (c.edge.id === G0 || g.a[c.edge.id] === g.b[G0] || c.edge.id === m.edge.id)) cost -= 15;
        const id = c.edge.id;
        if (this._onRoute(id)) cost -= 12;      // на частих перехрестях їдемо, найімовірніше, за маршрутом
        const connected = id === G0 || id === g.rev[G0] || g.a[id] === g.b[G0] || g.b[id] === g.a[G0] || g.a[id] === g.a[G0] || g.b[id] === g.b[G0];
        let d = c.edge.hdg - curH; while (d > Math.PI) d -= 2 * Math.PI; while (d <= -Math.PI) d += 2 * Math.PI;
        const axis = Math.min(Math.abs(d), Math.PI - Math.abs(d));          // кут між осями вулиць
        const turnOk = yawT !== null && Math.abs(yawT) > 0.6 && Math.abs(d - yawT) < 0.9;
        const lateral = !connected || (axis > 0.8 && !turnOk);
        const o = { cost, c, lateral };
        if (!bAny || cost < bAny.cost) bAny = o;
        if (!lateral && (!bFree || cost < bFree.cost)) bFree = o;
      }
      if (bAny && bAny.lateral && (!bFree || bAny.cost < bFree.cost - 10)) {
        const L = this._latCand;
        const ok = L && fix.t - L.t < 20 && (L.e === bAny.c.edge.id || dist(L.pt, bAny.c.point) < 50);
        this._latCand = ok ? null : { t: fix.t, e: bAny.c.edge.id, pt: bAny.c.point.slice() };
        if (ok) m = bAny.c;
        else if (bFree) m = bFree.c;
        else {   // нічого «свого» поруч — лишаємось на своїй вулиці, зсуваючись лише вздовж неї
          const G = this.gpsSnap, h = g.hdg[G0];
          const along = (bxy[0] - G.xy[0]) * Math.sin(h) + (bxy[1] - G.xy[1]) * Math.cos(h);
          const sN = Math.max(0, Math.min(G.len, G.s + along));
          m = { edge: g.edge(G0), s: sN, point: g.pointOnEdge(G0, sN), d: 0 };
          this.state.lateralHeld = (this.state.lateralHeld || 0) + 1;
        }
        if (!ok) this.state.lateralHeld = (this.state.lateralHeld || 0) + 1;
      } else {
        if (bAny && !bAny.lateral) this._latCand = null;
        if (bAny) m = bAny.c;
      }
      }
      }
    }
    this.gpsSnap = m
      ? { xy: m.point.slice(), e: m.edge.id, s: m.s, len: m.edge.len, hdg, acc, t: now, kind }
      : { xy: xy.slice(), e: -1, s: 0, len: 0, hdg, acc, t: now, kind };
    this._noteSnapHdg(now);
    // Фікс приходить із запізненням (iOS ~0.5–1.5 с): одразу «доганяємо» його на цю відстань, інакше
    // точка щоразу відскакує назад і потім знову наздоганяє.
    this._snapLag = Math.max(0, Math.min(2, fix.lag ?? 0));

    if (vFix !== null) {
      if (m && kind !== 'gnss') vFix = Math.min(vFix, EDGE_SPEED_CAP[this.g.level(m.edge.id)] || 30);
      const trusted = kind === 'gnss' && acc <= 15;
      this._setMeasuredSpeed(vFix, kind, trusted);
      // пороги вібрації «стою/їду» вчимо лише від надійної швидкості — інакше вони псуються
      if (trusted) this.motion.setSpeed(this.vMeas);
      if (kind === 'gnss') this.state.speed = this.vMeas; else this._showSpeed(this.vMeas, 1);
      this.coastV = this.vMeas;
      if (kind === 'wifi' && this.pf.kSpread > 0) this.pf.weightBySpeed(this.vMeas || 1, this.vMeas, 4);
    }
    this._updateEstimate();
  }

  now() { return this._now(); }

  // Хто веде зараз:
  //   gps  — свіжий супутниковий фікс;
  //   wifi — супутників нема, але iOS дає позицію по Wi-Fi/вежах з похибкою до 250 м;
  //   dr   — нічого не приходить: датчики руху + карта, а без датчиків — «котимося» з останньою швидкістю.
  updateSource() {
    const now = this.now();
    const was = this.state.source;
    if (this.state.spoof || this.state.spoofByNet) {
      if (was === 'gps' || was === 'wifi') { this._enterBlind(now); if (!this.rl) this._rlStart(this.state.xy); }
      this.state.source = this.pf.p.length ? 'dr' : 'none';
      this.state.gps = 'rejected';
      return 'dr';
    }
    const hadGnss = this.lastGnssWall > 0, gAge = now - this.lastGnssWall;
    const wAge = now - this.lastWifiWall;
    const sensorsLive = this.lastMotionWall && now - this.lastMotionWall < 1.5 && this.motion.ready;
    // Коли авто стоїть, система може не надсилати нових фіксів — і це не РЕБ.
    const stopped = sensorsLive ? this.motion.stationary : this.state.speed < 1;
    if (hadGnss && was === 'gps' && gAge > this.gpsLostAfter && gAge < 60 && stopped) return 'gps';

    if (hadGnss && gAge <= this.gpsLostAfter) {
      this.state.source = 'gps';
      if (this.state.gps === 'jammed') this.state.gps = 'ok';
    } else if (this.lastWifiWall > 0 && wAge <= this.leadLostAfter) {
      this.state.source = 'wifi';
      this.state.gps = 'wifi';
    } else {
      this.state.source = this.pf.p.length ? 'dr' : 'none';
      if (this.state.gps === 'ok' || this.state.gps === 'wifi') this.state.gps = hadGnss ? 'jammed' : 'lost';
    }
    if ((this.state.source === 'dr' || this.state.source === 'wifi') && this.route && !this.rl && now - (this._rlTryT || 0) > 5) {
      this._rlTryT = now; this._rlTry = true; this._rlStart(this.pf.estimate()?.xy); this._rlTry = false;
    }
    if (was !== this.state.source) {
      if (this.state.source === 'dr' && (was === 'gps' || was === 'wifi')) { this._enterBlind(now); if (!this.rl) this._rlStart(this.state.xy); }
      if (this.state.source === 'gps') this.rl = null;
      else if (this.state.source === 'gps') this.pf.collapseSpeed();
      else if (this.state.source === 'wifi') this.pf.collapseSpeed();
    }
    return this.state.source;
  }

  // Перехід «наосліп»: авто майже напевно їде далі тим самим темпом; кожна гіпотеза — зі своїм множником.
  _enterBlind(now) {
    this.motion.coastFrom(this.vMeas);
    this.coastV = this.vMeas; this.coastSince = now;
    if (!(this.pf.kSpread > 0)) this.pf.diversifySpeed(0.28);
  }

  // Рух без датчиків (iOS не дав дозволу або вони мовчать). Без цього між фіксами точка стоїть.
  //   wifi — між Wi-Fi-фіксами їдемо з виміряною по них швидкістю;
  //   dr   — фіксів нема: 90 с рівно з останньою швидкістю, далі плавно до нуля (≈4 хв).
  coastTick() {
    const now = this.now();
    const last = this._lastCoast ?? now; this._lastCoast = now;
    const src = this.state.source;
    if (!this.pf.p.length) { this.state.coasting = false; return; }
    if (this.lastMotionWall && now - this.lastMotionWall < 1.5 && this.motion.ready) { this.state.coasting = false; return; }
    const dt = Math.min(1, now - last); if (!(dt > 0)) return;
    if (src === 'gps') {
      // GPS веде сам, але хмара частинок має їхати разом із ним — вона стане опорою, щойно GPS зникне.
      this.state.coasting = false;
      if (this.vMeas > 0.8) this.pf.step(this.vMeas * dt, 0);
      return;
    }
    if (src !== 'dr' && src !== 'wifi') { this.state.coasting = false; return; }
    // Без датчиків зупинку не видно й рушання теж: котимося лише з ВИМІРЯНОЮ швидкістю
    // (90 с рівно, далі плавно до нуля за ≈4 хв). Вигадувати рух, якого ніхто не бачив, не можна.
    let v = src === 'wifi' ? (now - this.vMeasT < 15 ? this.vMeas : 0) : (this.coastV ?? 0);
    const age = now - (this.coastSince ?? now);
    if (src === 'dr' && age > 90) v *= Math.max(0, 1 - (age - 90) / 150);
    // фікси на довгій базі показують, що їдемо, — котимося з їхнім темпом, без згасання
    const lb = this._lbSpeed(now);
    if (lb && !(src === 'wifi' && this._wifiStill) && (now - (this.vMeasT || 0) > 20 || v < lb.v - 2 * lb.sv)) v = lb.v;
    if (this.state.edge) v = Math.min(v, EDGE_SPEED_CAP[this.g.level(this.state.edge.id)] || 30);
    this.state.coasting = src === 'dr';
    if (this.state.mode === 'calibrating') this.state.mode = 'tracking';
    if (!(v > 0.8)) { if (src === 'dr') this.state.speed = 0; return; }
    this._showSpeed(this.rl && src !== 'gps' ? this.rl.v : v * (src === 'dr' ? this.pf.kMean() : 1), dt);
    if (this.rl && src !== 'gps') this._rlAdvance(v, dt);
    this.pf.step(v * dt, 0);
    if (lb && src === 'dr' && now - (this._lbHdgT || 0) > 2) { this._lbHdgT = now; this._lbHeading(now); }
    this._updateEstimate();
    if (src === 'dr') {
      // Без датчиків ми лише припускаємо, що їдемо далі тим самим темпом: чесно показуємо, що це оцінка.
      this.state.spread = Math.max(this.state.spread, 25 + age * 4);
      this.state.confidence = Math.min(this.state.confidence, 0.4);
    }
  }

  // Сумісність зі старим викликом
  noteGpsSilence() { return this.updateSource(); }

  // ---------- ручні корекції ----------
  setPositionLatLon(lat, lon, r = 80) {
    const xy = this.proj.toXY(lat, lon);
    this.setPositionXY(xy, r);
  }
  setPositionXY(xy, r = 80) {
    this.state.hint = null;
    this.pf.initAround(xy, r);
    this.state.mode = 'tracking';
    // Ручна позиція — якір: підмінені фікси, далекі від неї, тепер не перекинуть точку
    // (раніше перший же «точний» фікс з Перу чи аеропорту затирав ручне «Я тут»).
    const tFix = this.now() + (this._fixClockOffset ?? 0);
    this.lastGoodGps = { t: tFix, xy: xy.slice() };
    this.prevCand = null;
    this.gpsSnap = null;
    if (!(this.lastGnssWall > 0 && this.now() - this.lastGnssWall <= this.gpsLostAfter)) {
      this.state.source = 'dr';
      this._rlStart(xy);
      if (!(this.pf.kSpread > 0)) this.pf.diversifySpeed(0.28);
      this.coastSince = this.now();
    }
    this._updateEstimate();
  }
  // «Я на цьому перехресті»
  setAtNode(nodeId, r = 40) { this.setPositionXY(this.g.nodeXY(nodeId), r); }

  flipTurns() { this.motion.flipGravitySign(); }

  startRecording(opts = {}) {
    if (opts.maxSamples) this.maxSamples = opts.maxSamples;
    const n = this.maxSamples;
    this._rec = { n, i: 0, wrapped: false, t: new Float64Array(n), a: new Float32Array(n * 3), g: new Float32Array(n * 3) };
    this.fixLog = [];
    this.recording = true;
  }

  _recordMotion(s) {
    const r = this._rec; if (!r) return;
    const i = r.i;
    r.t[i] = s.t;
    r.a[i * 3] = s.acc[0]; r.a[i * 3 + 1] = s.acc[1]; r.a[i * 3 + 2] = s.acc[2];
    r.g[i * 3] = s.gyro[0]; r.g[i * 3 + 1] = s.gyro[1]; r.g[i * 3 + 2] = s.gyro[2];
    r.i = i + 1;
    if (r.i >= r.n) { r.i = 0; r.wrapped = true; }
  }

  get recordedSamples() { const r = this._rec; return r ? (r.wrapped ? r.n : r.i) : 0; }

  // Той самий формат, що читає tools/replay: [{k:'m',t,acc,gyro}, {k:'g',...}] у часовому порядку
  exportLog() {
    const r = this._rec, out = [];
    if (r) {
      const count = r.wrapped ? r.n : r.i;
      const start = r.wrapped ? r.i : 0;
      for (let k = 0; k < count; k++) {
        const i = (start + k) % r.n;
        out.push({ k: 'm', t: +r.t[i].toFixed(3), acc: [r.a[i * 3], r.a[i * 3 + 1], r.a[i * 3 + 2]].map(x => +x.toFixed(4)), gyro: [r.g[i * 3], r.g[i * 3 + 1], r.g[i * 3 + 2]].map(x => +x.toFixed(5)) });
      }
    }
    for (const f of this.fixLog) out.push(f);
    return out;
  }

  stopRecording() { this.recording = false; return this.exportLog(); }
  clearRecording() { this._rec = null; this.fixLog = []; if (this.recording) this.startRecording(); }

  // Викликається з циклу малювання. Між фіксами точку треба вести самим, інакше
  // рух виглядає стрибками: на телефоні фікси приходять раз на секунду, а коли iOS
  // притримує застосунок — і рідше.
  tick() {
    const t = this.now();
    if (this._lastTick) this._advanceSnap(Math.min(1.5, t - this._lastTick));
    this._lastTick = t;
    return this.state;
  }

  // Просування прив'язки між фіксами: GPS приходить раз на секунду, а точка має
  // їхати рівно, а не стрибати на 11 метрів.
  _advanceSnap(dt) {
    const g = this.gpsSnap;
    const src = this.state.source;
    if (!g || g.e < 0 || !(dt > 0) || (src !== 'gps' && src !== 'wifi')) return;
    if (src === 'wifi' && this.rl) { this._rlShow(); return; }      // по маршруту точку веде фільтр маршруту
    if (this.now() - g.t > (src === 'gps' ? 8 : this.leadLostAfter)) return;
    if (src === 'wifi' && (this.state.stopped || (this._idle && this._sensorsLive()) || (this._wifiStill && this._startV(this.now()) === null))) { this._snapLag = 0; return; }   // стоїмо — точку не штовхаємо
    let ds = this.state.speed * (dt + (this._snapLag || 0));
    this._snapLag = 0;
    if (!(ds > 0)) return;
    // Між рідкими Wi-Fi-фіксами їдемо далі за перехрестя: якщо гіроскоп бачив поворот — на вулицю з таким
    // поворотом, інакше — за маршрутом, інакше — найпрямішим продовженням.
    let guard = 0;
    const yaw = src === 'wifi' ? this._yawChange(6) : null, turned = yaw !== null && Math.abs(yaw) > 0.6;
    while (g.s + ds > g.len && guard++ < 8) {
      ds -= g.len - g.s;
      const outs = this.g.outEdges(this.g.b[g.e]);
      const rNext = src === 'wifi' ? this._routeNext(g.e) : -1;
      let nb = -1, bd = 1e9;
      for (let k = 0; k < outs.length; k++) {
        const e2 = outs[k]; if (e2 === this.g.rev[g.e]) continue;
        let d = this.g.hdg[e2] - this.g.hdg[g.e];
        while (d > Math.PI) d -= 2 * Math.PI;
        while (d <= -Math.PI) d += 2 * Math.PI;
        const sc = turned ? Math.abs(d - yaw) : e2 === rNext ? -1 : Math.abs(d);
        if (sc < bd) { bd = sc; nb = e2; }
      }
      if (nb < 0 || bd > 0.8) { ds = 0; g.s = g.len; break; }   // різкий поворот без підказки — чекаємо наступного фіксу
      // Повернули за маршрутом «наперед», а гіроскоп повороту ще не бачив: запам'ятовуємо пряме
      // продовження — якщо за кілька секунд повороту так і не буде, водій поїхав прямо.
      if (src === 'wifi' && !turned && nb === rNext && this._sensorsLive()) {
        let dn = this.g.hdg[nb] - this.g.hdg[g.e]; while (dn > Math.PI) dn -= 2 * Math.PI; while (dn <= -Math.PI) dn += 2 * Math.PI;
        if (Math.abs(dn) > 0.8) {
          let stE = -1, sb = 0.5;
          for (let k = 0; k < outs.length; k++) {
            const e2 = outs[k]; if (e2 === this.g.rev[g.e] || e2 === nb) continue;
            let d2 = this.g.hdg[e2] - this.g.hdg[g.e]; while (d2 > Math.PI) d2 -= 2 * Math.PI; while (d2 <= -Math.PI) d2 += 2 * Math.PI;
            if (Math.abs(d2) < sb) { sb = Math.abs(d2); stE = e2; }
          }
          this._pendTurn = stE >= 0 ? { t: this.now(), cw: dn, turnE: nb, straight: stE, yaw0: this.gyroHeading } : null;
        }
      }
      g.e = nb; g.s = 0; g.len = this.g.len[nb];
    }
    g.s = Math.min(g.len, g.s + ds);
    g.xy = this.g.pointOnEdge(g.e, g.s);
    this._noteSnapHdg(this.now());
    this.state.xy = g.xy;
    this.state.latlon = this.proj.toLL(g.xy[0], g.xy[1]);
    this.state.edge = this.g.edge(g.e);
    this.state.s = g.s;
    this.state.heading = this.g.hdg[g.e];
  }

  _updateEstimate() {
    const est = this.pf.estimate();
    if (!est) return;
    this.state.xy = est.xy;
    this.state.latlon = this.proj.toLL(est.xy[0], est.xy[1]);
    this.state.heading = est.heading;
    this.state.confidence = est.confidence;
    this.state.spread = est.spread;
    this.state.edge = est.edge;
    this.state.s = est.s;
    this.state.mode = (this.motion.ready || this.state.source === 'gps' || this.state.source === 'wifi' || this.state.coasting) ? 'tracking' : 'calibrating';
    this.state.routeLock = false;
    if (this.rl && (this.state.source === 'dr' || this.state.source === 'wifi')) { this._rlShow(); this.state.mode = 'tracking'; return; }

    // У режимі GPS малюємо фікс, а не хмару — хмара лишається напоготові для офлайну.
    const g = this.gpsSnap;
    const src = this.state.source;
    if (g && ((src === 'gps' && this.now() - g.t < 5) || (src === 'wifi' && this.now() - g.t < this.leadLostAfter))) {
      this.state.xy = g.xy;
      this.state.latlon = this.proj.toLL(g.xy[0], g.xy[1]);
      if (g.hdg !== null) this.state.heading = g.hdg;
      else if (g.e >= 0) this.state.heading = this.g.hdg[g.e];
      this.state.spread = Math.max(6, g.acc);
      this.state.confidence = Math.max(this.state.confidence, 0.9);
      if (g.e >= 0) { this.state.edge = this.g.edge(g.e); this.state.s = g.s; }
    }
  }
}
