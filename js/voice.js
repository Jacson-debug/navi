// Голосові підказки.
//
// Головне правило: підказка НЕ зупиняє музику.
//   voice  — готові записані фрази (data/voice.json + voice-*.mp3, диктори Piper) через Web Audio в
//            режимі «ambient»: звук накладається на музику, нічого не ставить на паузу. Типовий режим.
//   system — голос iPhone (speechSynthesis). Може назвати вулицю, але iOS ставить чужу музику на паузу
//            і часто не повертає її (особливість Safari/WebKit). Лише за бажанням.
//   chime  — короткі тони (теж «ambient»): праворуч — два вгору, ліворуч — два вниз.
//   off    — тиша.
// Увага: у режимі «ambient» iOS глушить звук, якщо телефон на беззвучному (перемикач/кнопка дії).

const AS = (typeof navigator !== 'undefined' && navigator.audioSession) || null;
function setSession(type) { try { if (AS && AS.type !== type) AS.type = type; } catch { } }
export function audioSessionInfo() { return AS ? AS.type : 'немає (стара iOS)'; }

// Беззвучний WAV — лише для режиму «голос iPhone»: на час фрази сторінка сама «тримає» звук, щоб
// після неї iOS повідомила музиці, що можна грати далі.
function silentWavUrl(sec = 1) {
  const sr = 8000, n = Math.floor(sr * sec), buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, (i & 1) ? 1 : -1, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

export const VOICE_MODES = {
  voice: 'голос поверх музики',
  chime: 'сигнали (музика не зупиняється)',
  off: 'вимкнено',
  system: 'голос iPhone (ставить музику на паузу)',
};
const QUICK = ['voice', 'chime', 'off'];

function decode(c, ab) {
  return new Promise((res, rej) => {
    try { const p = c.decodeAudioData(ab, res, rej); if (p && p.then) p.then(res, rej); } catch (e) { rej(e); }
  });
}

export class Voice {
  constructor() {
    let m = null;
    try { m = localStorage.getItem('navi.voiceMode'); } catch { }
    if (!VOICE_MODES[m]) { let on = true; try { on = JSON.parse(localStorage.getItem('navi.voice') || 'true'); } catch { } m = on ? 'voice' : 'off'; }
    this.mode = m;
    this.enabled = this.mode !== 'off';
    this.ctx = null;
    this.hold = null;
    this.ok = typeof speechSynthesis !== 'undefined' && typeof SpeechSynthesisUtterance !== 'undefined';
    this.voice = null; this.hasUk = false;
    this.last = { key: '', t: 0 };
    this._restore = null;
    this.pack = null;                 // data/voice.json
    try { this.voiceId = localStorage.getItem('navi.voiceId') || null; } catch { this.voiceId = null; }
    this.buf = [null, null];          // розпаковані частини: 0 — основні фрази, 1 — «час у дорозі»
    this.loading = [null, null];
    this.srcs = [];
    this.err = '';
    this.gain = 1.0;
    setSession('ambient');
    if (this.ok) { this._pick(); try { speechSynthesis.onvoiceschanged = () => this._pick(); } catch { } }
  }
  _pick() {
    const vs = speechSynthesis.getVoices();
    this.voice = vs.find(v => /^uk/i.test(v.lang)) || vs.find(v => /ukrain/i.test(v.name)) || null;
    this.hasUk = !!this.voice;
  }

  // ---------- готові фрази ----------
  async loadPack() {
    if (this.pack) return this.pack;
    if (this._packP) return this._packP;
    if (this._noPack && Date.now() - this._noPack < 120000) return null;   // файлу ще немає — не смикаємо сервер щосекунди
    this._packP = (async () => {
      try {
        const r = await fetch('data/voice.json');
        if (!r.ok) { this.err = 'готового голосу ще немає на сайті'; this._noPack = Date.now(); return null; }
        this.pack = await r.json();
        if (!this.speaker) this.voiceId = this.pack.voices?.[0]?.id || null;
        this._loadPart(0);
        return this.pack;
      } catch (e) { this.err = e.message; return null; }
      finally { this._packP = null; }
    })();
    return this._packP;
  }
  get speaker() { return this.pack?.voices?.find(v => v.id === this.voiceId) || null; }
  speakers() { return (this.pack?.voices || []).map(v => ({ id: v.id, label: v.label })); }
  setSpeaker(id) {
    if (!this.pack?.voices?.some(v => v.id === id)) return Promise.resolve(null);
    this.stop();
    this.voiceId = id; this.buf = [null, null]; this.loading = [null, null];
    try { localStorage.setItem('navi.voiceId', id); } catch { }
    return this._loadPart(0);
  }
  nextSpeaker() {
    const vs = this.pack?.voices || []; if (!vs.length) return null;
    const i = vs.findIndex(v => v.id === this.voiceId);
    const v = vs[(i + 1) % vs.length]; this.setSpeaker(v.id); return v;
  }
  clipsReady() { return !!this.buf[0]; }
  status() {
    if (!this.pack) return this.err || 'готові фрази не завантажені';
    const sp = this.speaker;
    return `${sp ? sp.label : '?'} · ${this.buf[0] ? 'готовий' : this.loading[0] ? 'завантажується' : (this.err || 'не завантажений')}`;
  }
  _loadPart(pi) {
    const sp = this.speaker; if (!sp || !sp.files || !sp.files[pi]) return Promise.resolve(null);
    if (this.buf[pi]) return Promise.resolve(this.buf[pi]);
    if (!this.loading[pi]) {
      const p = (async () => {
        const r = await fetch('data/' + sp.files[pi]);
        if (!r.ok) throw new Error(sp.files[pi] + ' ' + r.status);
        const ab = await r.arrayBuffer();
        const c = this._ctx(true, false); if (!c) throw new Error('немає Web Audio');
        const b = await decode(c, ab);
        if (this.speaker === sp) this.buf[pi] = b;
        return b;
      })().catch(e => { this.err = 'голос: ' + e.message; return null; })
        .finally(() => { if (this.loading[pi] === p) this.loading[pi] = null; });
      this.loading[pi] = p;
    }
    return this.loading[pi];
  }
  stop() { for (const s of this.srcs) { try { s.stop(); } catch { } } this.srcs = []; this.busyEnd = 0; }
  // Програти фрази підряд. true — зіграно (або буде зіграно, щойно довантажиться друга частина).
  playKeys(keys) {
    const sp = this.speaker; if (!sp) return false;
    const list = (keys || []).filter(k => k && sp.clips[k]);
    if (!list.length) return false;
    const need = [...new Set(list.map(k => sp.clips[k][0]))];
    if (!this.buf[0]) { this._loadPart(0); return false; }
    if (need.some(pi => !this.buf[pi])) {
      const t0 = Date.now();
      Promise.all(need.map(pi => this._loadPart(pi))).then(() => {
        const ready = list.filter(k => this.buf[sp.clips[k][0]]);
        this._play(sp, Date.now() - t0 < 6000 ? ready : ready.filter(k => sp.clips[k][0] === 0));
      });
      return true;
    }
    return this._play(sp, list);
  }
  _play(sp, list) {
    const c = this._ctx(); if (!c || !list.length) return false;
    setSession('ambient');
    // якщо ще звучить попередня фраза — нова стає в чергу, а не обриває її
    const now = c.currentTime;
    let t = Math.max(now + 0.06, (this.busyEnd || 0) + 0.15);
    if (t - now > 6) { this.stop(); t = now + 0.06; }
    this.srcs = this.srcs.filter(s => s._end > now);
    for (const k of list) {
      const [pi, st, du] = sp.clips[k];
      const b = this.buf[pi]; if (!b) continue;
      const s = c.createBufferSource(); s.buffer = b;
      const g = c.createGain(); g.gain.value = this.gain;
      s.connect(g).connect(c.destination);
      const pre = Math.min(0.05, st);
      s.start(t, st - pre, du + pre + 0.08);
      s._end = t + du + pre + 0.08;
      this.srcs.push(s);
      t += du + 0.1;
    }
    this.busyEnd = t;
    this.lastPlayed = list.join('+');
    clearTimeout(this._free);
    if (this.buf[1]) this._free = setTimeout(() => { this.buf[1] = null; }, 30000);   // «час у дорозі» не тримаємо в пам'яті
    return true;
  }

  // ---------- режими ----------
  setEnabled(v) { this.setMode(v ? 'voice' : 'off'); }
  setMode(m) {
    this.mode = VOICE_MODES[m] ? m : 'voice'; this.enabled = this.mode !== 'off';
    try { localStorage.setItem('navi.voiceMode', this.mode); localStorage.setItem('navi.voice', JSON.stringify(this.enabled)); } catch { }
    if (this.mode !== 'system' && this.ok) { try { speechSynthesis.cancel(); } catch { } this._done(); }
    if (this.mode === 'off') this.stop();
    if (this.mode === 'voice') this.loadPack();
  }
  // кнопка 🔊 на карті: голос → сигнали → тиша (голос iPhone — лише з меню)
  nextQuick() { const i = QUICK.indexOf(this.mode); this.setMode(QUICK[(i + 1) % QUICK.length]); return this.mode; }
  nextMode() { const ks = Object.keys(VOICE_MODES); this.setMode(ks[(ks.indexOf(this.mode) + 1) % ks.length]); return this.mode; }

  _ctx(create = true, resume = true) {
    try {
      if (!this.ctx && create) {
        const C = window.AudioContext || window.webkitAudioContext; if (!C) return null;
        try { this.ctx = new C({ sampleRate: 22050 }); } catch { this.ctx = new C(); }
      }
      if (resume && this.ctx && this.ctx.state !== 'running') { const p = this.ctx.resume(); if (p && p.catch) p.catch(() => { }); }
      return this.ctx;
    } catch { return null; }
  }
  chime(kind) {
    setSession('ambient');
    const c = this._ctx(); if (!c) return;
    const seq = kind === 'right' ? [660, 880] : kind === 'left' ? [880, 660] : kind === 'arrive' ? [660, 830, 990] : kind === 'uturn' ? [520, 520] : [740];
    let t = c.currentTime + 0.02;
    for (const f of seq) {
      const o = c.createOscillator(), g = c.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.7, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      o.connect(g).connect(c.destination); o.start(t); o.stop(t + 0.25);
      t += 0.28;
    }
  }
  // Викликати з дотику: iOS дозволяє звук лише після дії користувача.
  warmup() {
    setSession('ambient');
    const c = this._ctx();
    try {   // беззвучний відлік розблоковує Web Audio
      if (c && !this._unlocked) { const b = c.createBuffer(1, 1, c.sampleRate), s = c.createBufferSource(); s.buffer = b; s.connect(c.destination); s.start(0); this._unlocked = true; }
    } catch { }
    if (this.mode === 'voice') this.loadPack();
    if (this.mode !== 'system') return;
    try {
      if (!this.hold && typeof Audio !== 'undefined') { this.hold = new Audio(silentWavUrl(1)); this.hold.loop = true; this.hold.preload = 'auto'; }
      if (this.hold && !this._holdUnlocked) {
        const p = this.hold.play(); this._holdUnlocked = true;
        if (p && p.then) p.then(() => { this.hold.pause(); this.hold.currentTime = 0; setSession('ambient'); }).catch(() => { this._holdUnlocked = false; });
      }
    } catch { }
    if (this.ok) { const u = new SpeechSynthesisUtterance(''); speechSynthesis.speak(u); }
  }
  _done() {
    clearTimeout(this._restore);
    this._restore = setTimeout(() => {
      if (this.ok && (speechSynthesis.speaking || speechSynthesis.pending)) return;
      try { if (this.hold) { this.hold.pause(); this.hold.currentTime = 0; } } catch { }
      setSession('ambient');
    }, 500);
  }

  // text — для голосу iPhone; keys — готові фрази для типового режиму.
  say(text, key = text, minGap = 8, keys = null) {
    if (!this.enabled || window.NAVI_SAFE) return;
    const now = Date.now();
    if (key === this.last.key && now - this.last.t < minGap * 1000) return;
    this.last = { key, t: now };
    const t = (text || '').toLowerCase();
    const kind = /праворуч|правіше/.test(t) ? 'right' : /ліворуч|лівіше/.test(t) ? 'left' : /прибу/.test(t) ? 'arrive' : /розворот|розверні/.test(t) ? 'uturn' : 'other';
    if (this.mode === 'chime') { this.chime(kind); return; }
    if (this.mode === 'voice') {
      if (keys && this.playKeys(keys)) return;
      if (!this.pack) this.loadPack();
      if (kind !== 'other') this.chime(kind);      // фрази ще не готові — тон, музику не чіпаємо
      return;
    }
    if (!this.ok) return;
    try {   // system
      clearTimeout(this._restore);
      setSession('transient-solo');
      try { if (this.hold) { const p = this.hold.play(); if (p && p.catch) p.catch(() => { }); } } catch { }
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      if (this.voice) u.voice = this.voice;
      u.lang = 'uk-UA'; u.rate = 1.0;
      u.onend = () => this._done();
      u.onerror = () => this._done();
      speechSynthesis.speak(u);
      this._restore = setTimeout(() => this._done(), 1500 + text.length * 90);
    } catch { this._done(); }
  }
}

// ---------- як сказати ----------
const DIST = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1500, 2000, 3000];
export function distKey(d) {
  if (!(d >= 70)) return null;
  let best = DIST[0];
  for (const v of DIST) if (Math.abs(v - d) < Math.abs(best - d)) best = v;
  return 'd' + best;
}
const MIN = [];
for (let m = 1; m <= 15; m++) MIN.push(m);
for (let m = 20; m < 60; m += 5) MIN.push(m);
for (let m = 60; m < 120; m += 5) MIN.push(m);
for (let m = 120; m < 250; m += 10) MIN.push(m);
export function minutesKey(min) {
  if (min > 245) return 'long';
  let best = MIN[0];
  for (const v of MIN) if (Math.abs(v - min) < Math.abs(best - min)) best = v;
  return 'min' + best;
}
// Маневр за кутом повороту (градуси, + праворуч)
export function maneuverOf(deg) {
  const a = Math.abs(deg), side = deg > 0 ? 'right' : 'left';
  if (a < 30) return 'straight';
  if (a < 55) return 's' + side;
  if (a < 140) return side;
  if (a < 168) return 'h' + side;
  return 'uturn';
}
export const MANEUVER_TEXT = {
  right: 'праворуч', left: 'ліворуч', sright: 'тримайтеся правіше', sleft: 'тримайтеся лівіше',
  hright: 'різко праворуч', hleft: 'різко ліворуч', uturn: 'розворот', straight: 'прямо', dest: 'прибуття',
};
export const MANEUVER_ARROW = { right: '↱', left: '↰', sright: '↗', sleft: '↖', hright: '↱', hleft: '↰', uturn: '↶', straight: '↑', dest: '🏁' };
// Фраза про смуги: які смуги (індекси зліва) ведуть куди треба, з n
export function laneKey(active, n) {
  if (!active || !active.length || active.length >= n) return null;
  const a = active[0], b = active[active.length - 1];
  if (b - a + 1 !== active.length) return null;            // смуги не поспіль — краще промовчати
  if (a === 0 && b === 0) return 'lane_l1';
  if (a === n - 1 && b === n - 1) return 'lane_r1';
  if (a === 0) return 'lane_ls';
  if (b === n - 1) return 'lane_rs';
  if (a === b && a + 1 <= 5) return 'lane_' + (a + 1);
  return 'lane_mid';
}
export const LANE_TEXT = {
  lane_l1: 'займіть крайню ліву смугу', lane_r1: 'займіть крайню праву смугу', lane_ls: 'тримайтеся лівих смуг',
  lane_rs: 'тримайтеся правих смуг', lane_mid: 'тримайтеся середніх смуг', lane_2: 'займіть другу смугу зліва',
  lane_3: 'займіть третю смугу зліва', lane_4: 'займіть четверту смугу зліва', lane_5: 'займіть пʼяту смугу зліва',
};

// Текст підказки для голосу iPhone: відстань округлюємо як у навігаторах
export function turnPhrase(distM, text) {
  let d;
  if (distM < 40) d = '';
  else if (distM < 1000) d = `через ${Math.round(distM / 50) * 50} метрів `;
  else d = `через ${(distM / 1000).toFixed(1).replace('.0', '').replace('.', ' і ')} кілометра `;
  if (text === 'Прибуття') return distM < 40 ? 'Ви прибули' : `${d}прибуття`;
  return `${d}${text}`;
}
