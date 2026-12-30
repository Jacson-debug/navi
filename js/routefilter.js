// «Де я на маршруті і як швидко їду» без GPS: багато гіпотез (s — метри від початку маршруту, v — швидкість)
// замість однієї. Кожна гіпотеза їде по маршруту зі своїм темпом, а докази відсіюють хибні:
//   • гіроскоп — курс авто звіряється з курсом маршруту ПОСТІЙНО: гіпотези, що вже «повернули», поки авто
//     їде прямо (або навпаки), зникають. Так само працюють і плавні вигини траси;
//   • швидкість із повороту (v = a/ω), зупинка за тремтінням;
//   • Wi-Fi і вежі. Позиція за вежами запізнюється, тож порівнюємо її з тим, де гіпотеза БУЛА.
// Якщо докази не пояснює жодна гіпотеза — авто не на маршруті (lost()).
import { mulberry32, randn, wrapAngle } from './geo.js';

const N = 500;
const STEP = 5;             // м, крок таблиць уздовж маршруту
const NET_TAU = 15;         // с, типове запізнення позиції за вежами (журнали 01–11.12: 5–40 с)
const NET_NEAR = 0.15, NET_TIMES = 2;   // стільки веж поспіль, біля яких майже нема гіпотез, — точка втекла
const YAW_SIGMA = 0.3;      // рад, допуск «курс авто ↔ курс маршруту»
const TRUST_STRAIGHT = 0.06, TRUST_MAX = 5, TRUST_LOST = -4;   // логарифм шансів «ми на маршруті»: приріст на прямій за с, стеля, межа з'їзду
const JAM_SPEED = 4;         // м/с, між зупинками в заторі (журнал 26.12: ~1–1.5 км за 7 хв разом із зупинками)
const ALWAYS_DRIVE = 0.06;  // частка гіпотез, що не вірять датчику зупинки (він уже двічі помилково «зупиняв» точку)

export class RouteFilter {
  // hdgAt(s) — курс маршруту (рад), speedAt(s) — типова швидкість дороги (м/с), total — довжина (м)
  constructor(total, hdgAt, speedAt, seed = 7) {
    this.total = total; this.rng = mulberry32(seed);
    const n = Math.max(2, Math.ceil(total / STEP) + 1);
    this.H = new Float32Array(n); this.V = new Float32Array(n);
    let h = hdgAt(0);
    for (let i = 0; i < n; i++) {
      const s = Math.min(total, i * STEP);
      h += wrapAngle(hdgAt(s) - h);          // безперервний курс, без стрибків ±π
      this.H[i] = h; this.V[i] = speedAt(s);
    }
    // Перед крутим поворотом усі пригальмовують: стеля швидкості v² = v₀² + 2·a·d, a = 1.5 м/с².
    for (let i = 0; i < n; i++) {
      const a = this.H[Math.max(0, i - 3)], b = this.H[Math.min(n - 1, i + 3)], t = Math.abs(b - a);
      if (t > 0.6) this.V[i] = Math.min(this.V[i], t > 1.2 ? 5 : 7);
    }
    for (let i = n - 2; i >= 0; i--) this.V[i] = Math.min(this.V[i], Math.sqrt(this.V[i + 1] ** 2 + 2 * 1.5 * STEP));
    this.s = new Float64Array(N); this.v = new Float64Array(N); this.k = new Float64Array(N);
    this.lag = new Float64Array(N);          // де гіпотеза була ~NET_TAU с тому
    this.o = new Float64Array(N);            // курс гіроскопа − курс маршруту
    this.free = new Uint8Array(N);           // не вірить датчику зупинки
    this.w = new Float64Array(N).fill(1 / N);
    this.yawSet = false; this.trust = TRUST_MAX;     // логарифм шансів «ми на маршруті»
  }
  _at(T, s) { const x = Math.max(0, Math.min(T.length - 1.001, s / STEP)), i = x | 0; return T[i] + (T[i + 1] - T[i]) * (x - i); }

  init(s, sigma, v, sigmaV) {
    for (let i = 0; i < N; i++) {
      this.s[i] = this._cl(s + sigma * randn(this.rng));
      this.v[i] = Math.max(0, v + sigmaV * randn(this.rng));
      this._newK(i); this.lag[i] = this.s[i]; this.w[i] = 1 / N;
      this.free[i] = this.rng() < ALWAYS_DRIVE ? 1 : 0;
    }
    this.yawSet = false;
  }
  _newK(i) { this.k[i] = Math.exp(0.3 * randn(this.rng)); }
  _cl(s) { return Math.max(0, Math.min(this.total, s)); }

  // Крок руху. stopped — датчики кажуть «стоїмо» (sure — уже довго, тоді вірять усі гіпотези),
  // known = виміряний темп (м/с) або null (тоді — типовий для дороги), jam — тягнемось у заторі: рух між
  // зупинками повільний. Чверть гіпотез затору не вірить — на випадок, якщо дорога вже вільна.
  step(dt, { stopped = false, sure = false, known = null, jam = false } = {}) {
    const q = 0.9 * Math.sqrt(dt), a = 1 - Math.exp(-dt / NET_TAU), kk = 0.02 * Math.sqrt(dt);
    for (let i = 0; i < N; i++) {
      let v = this.v[i];
      if (stopped && (sure || !this.free[i])) v *= Math.exp(-dt / 0.4);
      else {
        const typ = this._at(this.V, this.s[i]), cap = typ * this.k[i];
        let goal = known === null ? cap : Math.min(known * (0.5 + 0.5 * this.k[i]), Math.max(typ, 8) * 2);
        if (jam && i % 4) goal = Math.min(goal, JAM_SPEED * this.k[i]);
        // розганяємось не швидше ~2 м/с², гальмуємо не різкіше ~3
        v += Math.max(-3 * dt, Math.min(2 * dt, (goal - v) * dt / 5)) + q * randn(this.rng);
        this.k[i] = Math.max(0.35, Math.min(2.6, this.k[i] * Math.exp(kk * randn(this.rng))));
      }
      v = Math.max(0, Math.min(45, v));
      this.v[i] = v; this.s[i] = this._cl(this.s[i] + v * dt);
      this.lag[i] += (this.s[i] - this.lag[i]) * a;
    }
  }

  // Курс гіроскопа psi (рад, + = праворуч, накопичений). null — телефон крутять у руках, починаємо звіряти знову.
  yaw(psi, dt) {
    this.psi = psi;
    if (psi === null) { this.yawSet = false; this.psiH = null; return; }
    if (!this.yawSet) { for (let i = 0; i < N; i++) this.o[i] = psi - this._at(this.H, this.s[i]); this.yawSet = true; return; }
    const a = 1 - Math.exp(-dt / 10);          // повільний дрейф гіроскопа вчимо на ходу
    let L = 0;
    for (let i = 0; i < N; i++) {
      const e = psi - this._at(this.H, this.s[i]) - this.o[i], z = e / YAW_SIGMA;
      const l = Math.pow(Math.exp(-0.5 * z * z) + 0.05, dt);   // сусідні відліки залежні — вага за секунду, а не за відлік
      this.w[i] *= l; L += this.w[i]; this.o[i] += a * e;
    }
    // Альтернатива «ми не на маршруті»: здебільшого теж їдуть прямо, повертають рідко. Тому, коли авто
    // повертає разом із маршрутом, віра росте швидко, а на прямій — поволі.
    const h = this.psiH || (this.psiH = []); h.push(psi); if (h.length > 20) h.shift();
    const turning = Math.abs(psi - h[0]) > 0.5;
    this.trust = Math.min(TRUST_MAX, this.trust + Math.log(L) + (turning ? 0.6 : TRUST_STRAIGHT) * dt);
    this._norm();
  }
  // Перерва без датчиків gap с (застосунок у фоні). У журналах 26.12 і 30.12 водій перемикав застосунки,
  // коли стояв чи плентався в заторі: за перерву авто проїжджало 0–5 м/с. Тож гіпотези розкидаємо вперед
  // рівномірно до min(власний темп, 8 м/с)·gap (у 0.8.46 — до 20 м/с·gap, і в заторі точка стрибала на
  // 0.7–1.4 км уперед). Курс звіряємо заново.
  afterGap(gap) {
    for (let i = 0; i < N; i++) {
      const d = gap * this.rng() * Math.max(2, Math.min(8, this.v[i]));
      this.s[i] = this._cl(this.s[i] + d); this.lag[i] = this.s[i];
    }
    this.yawSet = false; this.psiH = null; this.trust = Math.max(this.trust, 0);
  }
  speed(z, sigma) { this._weigh(i => Math.exp(-0.5 * ((z - this.v[i]) / sigma) ** 2) + 0.05); }

  // Точна позиція (Wi-Fi) на маршруті. Якщо гіпотез там майже нема — помилялись ми: пересіваємо навколо неї.
  fix(z, sigma) {
    let m = 0;
    for (let i = 0; i < N; i++) if (Math.abs(this.s[i] - z) < 2.5 * sigma) m += this.w[i];
    if (m < 0.1) {
      const late = this.mean() < z;            // відставали — значить, їхали швидше
      for (let i = 0; i < N; i++) if (this.rng() < 0.85) {
        const old = this.s[i]; this.s[i] = this._cl(z + sigma * randn(this.rng)); this.lag[i] += this.s[i] - old;
        if (late) this.v[i] = Math.max(this.v[i], Math.min(this._at(this.V, this.s[i]), 25) * (0.6 + 0.6 * this.rng()));
        this.w[i] = 1 / N;
      }
      this._norm(); this.yawSet = false; this.trust = TRUST_MAX;
    }
    this._weigh(i => Math.exp(-0.5 * ((z - this.s[i]) / sigma) ** 2) + 0.01);
  }
  // Позиція за вежами: проєкція z із запізненням. power < 1 — нової інформації мало (щойно була сусідня).
  // tight — справжня (менша) похибка веж: нею перевіряємо, чи хмара гіпотез узагалі там, де вежі.
  net(z, sigma, power = 1, tight = sigma) {
    // Вежі двічі поспіль не там, де вся хмара гіпотез, — помиляється хмара (30.12 о 19:05, коли Наві 21 с була
    // згорнута, точка забігла вперед). Самі ваги тут не рятують: біля веж гіпотез уже нема. Підсаджуємо.
    let near = 0;
    for (let i = 0; i < N; i++) near += this.w[i] * Math.exp(-0.5 * ((z - this.lag[i]) / tight) ** 2);
    if (near < NET_NEAR) this.netBad = (this.netBad || 0) + 1; else this.netBad = 0;
    if (this.netBad >= NET_TIMES) { this._seedNet(z, tight); this.netBad = 0; power = 1; }
    this._weigh(i => {
      const d = this.s[i] - this.lag[i], sg = Math.hypot(sigma, 0.7 * d);
      return Math.pow(Math.exp(-0.5 * ((z - this.lag[i]) / sg) ** 2) * sigma / sg + 0.03, power);
    });
  }

  // Чверть гіпотез — туди, де авто за вежами (з поправкою на їхнє запізнення).
  _seedNet(z, sigma) {
    this._resample();
    for (let i = 0; i < N; i++) if (this.rng() < 0.25) {
      this.lag[i] = this._cl(z + 0.7 * sigma * randn(this.rng));
      this.v[i] = this._at(this.V, this.lag[i]) * (0.2 + 0.9 * this.rng());
      this.s[i] = this._cl(this.lag[i] + this.v[i] * NET_TAU);
      if (this.yawSet && this.psi != null) this.o[i] = this.psi - this._at(this.H, this.s[i]);
    }
  }
  _weigh(f) { for (let i = 0; i < N; i++) this.w[i] *= f(i); this._norm(); }
  _norm() {
    let S = 0; for (let i = 0; i < N; i++) S += this.w[i];
    if (!(S > 0)) { this.w.fill(1 / N); return; }
    let q = 0; for (let i = 0; i < N; i++) { this.w[i] /= S; q += this.w[i] ** 2; }
    if (1 / q < N / 2) this._resample();
  }
  _resample() {
    const src = ['s', 'v', 'k', 'lag', 'o'].map(n => [this[n], Float64Array.from(this[n])]);
    let c = this.w[0], j = 0; const u0 = this.rng() / N;
    for (let i = 0; i < N; i++) {
      const u = u0 + i / N; while (u > c && j < N - 1) c += this.w[++j];
      for (const [dst, old] of src) dst[i] = old[j];
      const ds = 3 * randn(this.rng); this.s[i] = this._cl(this.s[i] + ds); this.lag[i] += ds;
      this.v[i] = Math.max(0, this.v[i] + 0.3 * randn(this.rng));
      this.k[i] *= Math.exp(0.05 * randn(this.rng));
      this.free[i] = this.rng() < ALWAYS_DRIVE ? 1 : 0;
    }
    this.w.fill(1 / N);
  }
  mean() { let m = 0; for (let i = 0; i < N; i++) m += this.w[i] * this.s[i]; return m; }
  // Точка на екрані — медіана: одинока далека група гіпотез її не зсуває.
  estimate() {
    const id = Array.from({ length: N }, (_, i) => i).sort((a, b) => this.s[a] - this.s[b]);
    let c = 0, s = this.s[id[N - 1]]; for (const i of id) { c += this.w[i]; if (c >= 0.5) { s = this.s[i]; break; } }
    let v = 0, P = 0; for (let i = 0; i < N; i++) { v += this.w[i] * this.v[i]; P += this.w[i] * (this.s[i] - s) ** 2; }
    return { s, v, sigma: Math.sqrt(P) };
  }
  lost() { return this.trust < TRUST_LOST; }
}
