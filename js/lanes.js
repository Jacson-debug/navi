// Смуги руху перед перехрестями — з OSM turn:lanes (data/lanes.json, збирається на GitHub).
// Запис: точка перехрестя J, точка P за ~20 м до нього (звідки під'їжджаємо) і смуги зліва направо,
// у кожній — куди з неї можна: left, through, right, slight_*, sharp_*, reverse, none…

import { angleDiff } from './geo.js';

const CELL = 40;
const key = (cx, cy) => cx * 1000003 + cy;

export class Lanes {
  constructor(d) {
    const n = d.jx.length;
    this.n = n;
    this.jx = Float32Array.from(d.jx); this.jy = Float32Array.from(d.jy);
    this.px = Float32Array.from(d.px); this.py = Float32Array.from(d.py);
    this.raw = d.v_;
    this.v = new Array(n);
    this.grid = new Map();
    for (let i = 0; i < n; i++) {
      const k = key(Math.floor(this.jx[i] / CELL), Math.floor(this.jy[i] / CELL));
      let a = this.grid.get(k); if (!a) this.grid.set(k, a = []); a.push(i);
    }
  }
  lanes(i) {
    if (!this.v[i]) this.v[i] = this.raw[i].split('|').map(l => l.split(';').map(t => t.trim()).filter(t => t !== '' ) );
    return this.v[i];
  }
  // Смуги на під'їзді до точки (x,y) за курсом hdg (рад, як у графа: atan2(dx, dy)).
  at(x, y, hdg, r = 8) {
    const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
    let best = -1, bs = 1e9;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const a = this.grid.get(key(cx + dx, cy + dy)); if (!a) continue;
      for (const i of a) {
        const d = Math.hypot(this.jx[i] - x, this.jy[i] - y); if (d > r) continue;
        const h = Math.atan2(this.jx[i] - this.px[i], this.jy[i] - this.py[i]);
        const dh = Math.abs(angleDiff(h, hdg)); if (dh > 0.7) continue;
        const s = d + dh * 10;
        if (s < bs) { bs = s; best = i; }
      }
    }
    return best >= 0 ? this.lanes(best) : null;
  }
}

// Які значення OSM підходять під маневр — від точного до запасного
const WANT = {
  straight: [['through'], ['none'], ['slight_left', 'slight_right']],
  right: [['right'], ['sharp_right', 'slight_right']],
  left: [['left'], ['sharp_left', 'slight_left']],
  sright: [['slight_right'], ['right', 'merge_to_right'], ['through']],
  sleft: [['slight_left'], ['left', 'merge_to_left'], ['through']],
  hright: [['sharp_right'], ['right']],
  hleft: [['sharp_left'], ['left']],
  uturn: [['reverse'], ['left']],
};
const norm = (t) => (t === '' || t === 'none') ? 'none' : t;

// → { lanes, active:[індекси], want:Set } або null, якщо смуги нічого не підказують
export function activeLanes(lanes, man) {
  const chain = WANT[man]; if (!lanes || !chain || lanes.length < 2) return null;
  const L = lanes.map(l => (l.length ? l : ['none']).map(norm));
  for (const group of chain) {
    const want = new Set(group);
    const active = [];
    L.forEach((l, i) => { if (l.some(t => want.has(t))) active.push(i); });
    if (active.length) {
      if (active.length >= L.length) return null;          // усі смуги годяться — нема що підказувати
      return { lanes: L, active, want };
    }
  }
  return null;
}

// Картинка смуг для картки маневру
const PATH = {
  through: 'M12 32 V10', none: 'M12 32 V10',
  right: 'M12 32 V21 Q12 13 18 13', left: 'M12 32 V21 Q12 13 6 13',
  slight_right: 'M12 32 V22 L16.5 13', slight_left: 'M12 32 V22 L7.5 13',
  merge_to_right: 'M12 32 V22 L16.5 13', merge_to_left: 'M12 32 V22 L7.5 13',
  sharp_right: 'M12 32 V15 Q12 10 15 12 L17 17', sharp_left: 'M12 32 V15 Q12 10 9 12 L7 17',
  reverse: 'M14 32 V14 Q14 8 10.5 8 Q7 8 7 14 V18',
};
export function lanesHtml(info) {
  if (!info) return '';
  const act = new Set(info.active);
  return info.lanes.map((l, i) => {
    const on = act.has(i);
    const paths = l.map(t => {
      const d = PATH[t] || PATH.through;
      const hot = on && info.want.has(t);
      return `<path d="${d}" class="${hot ? 'on' : 'off'}" marker-end="url(#${hot ? 'laOn' : 'laOff'})"/>`;
    });
    // гаряча стрілка — зверху, щоб її не перекривали
    paths.sort((a, b) => (a.includes('class="on"') ? 1 : 0) - (b.includes('class="on"') ? 1 : 0));
    return `<svg class="lane${on ? ' act' : ''}" viewBox="0 0 24 34" width="30" height="42">${paths.join('')}</svg>`;
  }).join('');
}
