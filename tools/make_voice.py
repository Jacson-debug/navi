#!/usr/bin/env python3
"""
Готові голосові фрази «Наві» — записуються на GitHub (див. .github/workflows/build-extra.yml).

Навіщо: голос iPhone (speechSynthesis) ставить музику на паузу і не повертає її. Готові записи
програються через Web Audio в режимі «ambient» — накладаються на музику й нічого не зупиняють.

Синтезатор — Piper, голос uk_UA-ukrainian_tts-medium (3 диктори: Лада, Микита, Тетяна; набір даних CC0,
модель MIT). Кожен диктор — один mp3 «спрайт» з усіма фразами + data/voice.json з позиціями фраз.

  pip install piper-tts
  python tools/make_voice.py --out data
"""
import argparse, io, json, math, os, subprocess, sys, time, urllib.request, wave

MODEL_URL = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/uk/uk_UA/ukrainian_tts/medium/'
MODEL = 'uk_UA-ukrainian_tts-medium.onnx'
LABELS = {'lada': 'Лада', 'mykyta': 'Микита', 'tetiana': 'Тетяна'}
ACC = '́'   # наголос: «+» після голосної у фразах нижче


# ---------- фрази ----------
NUM_F = {1: 'одна+', 2: 'дві', 3: 'три', 4: 'чоти+ри', 5: 'п\'ять', 6: 'шість', 7: 'сім', 8: 'ві+сім',
         9: 'де+в\'ять', 10: 'де+сять', 11: 'одина+дцять', 12: 'двана+дцять', 13: 'трина+дцять',
         14: 'чотирна+дцять', 15: 'п\'ятна+дцять', 16: 'шістна+дцять', 17: 'сімна+дцять',
         18: 'вісімна+дцять', 19: 'дев\'ятна+дцять', 20: 'два+дцять', 30: 'три+дцять', 40: 'со+рок',
         50: 'п\'ятдеся+т'}


def num_f(n):
    if n in NUM_F:
        return NUM_F[n]
    return NUM_F[n // 10 * 10] + ' ' + NUM_F[n % 10]


def minutes_word(n):
    if n % 10 == 1 and n % 100 != 11:
        return 'хвили+на'
    if 2 <= n % 10 <= 4 and not 12 <= n % 100 <= 14:
        return 'хвили+ни'
    return 'хвили+н'


def hours_phrase(h):
    return {1: 'годи+на', 2: 'дві годи+ни', 3: 'три годи+ни', 4: 'чоти+ри годи+ни'}[h]


MINUTES = list(range(1, 16)) + list(range(20, 60, 5)) + list(range(60, 120, 5)) + list(range(120, 250, 10))


def minutes_text(m):
    if m < 60:
        return f'у доро+зі прибли+зно {num_f(m)} {minutes_word(m)}'
    h, r = divmod(m, 60)
    if h == 1 and r == 30:
        return 'у доро+зі прибли+зно півтори+ годи+ни'
    t = f'у доро+зі прибли+зно {hours_phrase(h)}'
    if r:
        t += f' {num_f(r)} {minutes_word(r)}'
    return t


PHRASES = {
    # відстані
    'd100': 'че+рез сто ме+трів', 'd200': 'че+рез дві+сті ме+трів', 'd300': 'че+рез три+ста ме+трів',
    'd400': 'че+рез чоти+риста ме+трів', 'd500': 'че+рез п\'ятсо+т ме+трів', 'd600': 'че+рез шістсо+т ме+трів',
    'd700': 'че+рез сімсо+т ме+трів', 'd800': 'че+рез вісімсо+т ме+трів', 'd900': 'че+рез дев\'ятсо+т ме+трів',
    'd1000': 'че+рез кіломе+тр', 'd1500': 'че+рез півтора+ кіломе+тра', 'd2000': 'че+рез два кіломе+три',
    'd3000': 'че+рез три кіломе+три',
    # дії
    'right': 'поверні+ть право+руч', 'left': 'поверні+ть ліво+руч',
    'sright': 'трима+йтеся праві+ше', 'sleft': 'трима+йтеся ліві+ше',
    'hright': 'поверні+ть рі+зко право+руч', 'hleft': 'поверні+ть рі+зко ліво+руч',
    'uturn': 'розверні+ться', 'straight': 'ї+дьте пря+мо', 'dest': 'пункт призна+чення',
    'arrived': 'ви прибули+.', 'then': 'по+тім',
    # смуги
    'lane_l1': 'займі+ть кра+йню лі+ву сму+гу', 'lane_r1': 'займі+ть кра+йню пра+ву сму+гу',
    'lane_ls': 'трима+йтеся лі+вих смуг', 'lane_rs': 'трима+йтеся пра+вих смуг',
    'lane_mid': 'трима+йтеся сере+дніх смуг',
    'lane_2': 'займі+ть дру+гу сму+гу злі+ва', 'lane_3': 'займі+ть тре+тю сму+гу злі+ва',
    'lane_4': 'займі+ть четве+рту сму+гу злі+ва', 'lane_5': 'займі+ть п\'я+ту сму+гу злі+ва',
    # інше
    'route': 'маршру+т побудо+вано.', 'reroute': 'маршру+т перебудо+вано.',
    'voice_on': 'голосові+ підка+зки уві+мкнено.',
    'gps_lost': 'сигна+л супу+тників зник. веду+ за да+тчиками.',
    'gps_back': 'супу+тники зно+ву на зв\'язку+.',
    'long': 'у доро+зі по+над чоти+ри годи+ни',
}
for m in MINUTES:
    PHRASES[f'min{m}'] = minutes_text(m)


def prep(text):
    return text.lower().replace('+', ACC).replace('’', "'")


# ---------- синтез ----------
def download(dst):
    os.makedirs(dst, exist_ok=True)
    for f in (MODEL, MODEL + '.json'):
        p = os.path.join(dst, f)
        if not os.path.exists(p):
            print('завантажую', f, flush=True)
            urllib.request.urlretrieve(MODEL_URL + f, p)
    return os.path.join(dst, MODEL)


class PiperSynth:
    """Обгортка над Piper: підтримує і новий (1.3+, synthesize_wav), і старий (1.2, synthesize) інтерфейс."""
    def __init__(self, model):
        try:
            from piper import PiperVoice
        except ImportError:
            from piper.voice import PiperVoice
        self.voice = PiperVoice.load(model)
        cfg = json.load(open(model + '.json', encoding='utf-8'))
        self.speakers = cfg.get('speaker_id_map') or {'default': 0}
        self.rate = cfg.get('audio', {}).get('sample_rate', 22050)

    def __call__(self, text, sid):
        buf = io.BytesIO()
        with wave.open(buf, 'wb') as wf:
            done = False
            try:
                from piper import SynthesisConfig
                self.voice.synthesize_wav(text, wf, syn_config=SynthesisConfig(speaker_id=sid, length_scale=1.05))
                done = True
            except (ImportError, AttributeError, TypeError):
                pass
            if not done:
                self.voice.synthesize(text, wf, speaker_id=sid, length_scale=1.05)
        buf.seek(0)
        with wave.open(buf, 'rb') as rf:
            sr = rf.getframerate()
            data = rf.readframes(rf.getnframes())
        return pcm_list(data), sr


def pcm_list(data):
    import array
    a = array.array('h'); a.frombytes(data)
    if sys.byteorder == 'big':
        a.byteswap()
    return a


def trim_norm(a, sr):
    """Обрізати тишу на краях (лишити 40 мс) і вирівняти гучність."""
    import array
    win = max(1, sr // 100)
    thr = 500
    n = len(a)
    s = 0
    while s + win < n and max(abs(v) for v in a[s:s + win]) < thr:
        s += win
    e = n
    while e - win > s and max(abs(v) for v in a[e - win:e]) < thr:
        e -= win
    pad = sr * 40 // 1000
    s = max(0, s - pad); e = min(n, e + pad)
    seg = a[s:e]
    peak = max((abs(v) for v in seg), default=0)
    k = (0.93 * 32767 / peak) if peak else 1.0
    out = array.array('h', (max(-32767, min(32767, int(v * k))) for v in seg))
    # плавні краї, щоб не клацало
    f = min(len(out) // 4, sr * 8 // 1000)
    for i in range(f):
        out[i] = int(out[i] * i / f); out[-1 - i] = int(out[-1 - i] * i / f)
    return out


def build_sprite(synth, sid, keys, gap=0.4):
    import array
    sprite = array.array('h')
    clips = {}
    sr = None
    for k in keys:
        a, sr = synth(prep(PHRASES[k]), sid)
        a = trim_norm(a, sr)
        g = array.array('h', [0]) * int(sr * gap)
        sprite.extend(g)
        start = len(sprite) / sr
        sprite.extend(a)
        clips[k] = [round(start, 3), round(len(a) / sr, 3)]
    sprite.extend(array.array('h', [0]) * int(sr * gap))
    return sprite, sr, clips


def encode_mp3(sprite, sr, path):
    raw = path + '.raw'
    with open(raw, 'wb') as f:
        b = sprite
        if sys.byteorder == 'big':
            import array
            b = array.array('h', sprite); b.byteswap()
        f.write(b.tobytes())
    subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-f', 's16le', '-ar', str(sr), '-ac', '1', '-i', raw,
                    '-codec:a', 'libmp3lame', '-b:a', '48k', path], check=True)
    os.remove(raw)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default='data')
    ap.add_argument('--models', default='voice-model')
    ap.add_argument('--report', default=None)
    a = ap.parse_args()
    t0 = time.time()
    synth = PiperSynth(download(a.models))
    keys = list(PHRASES)
    voices = []
    order = ['tetiana', 'lada', 'mykyta']
    names = sorted(synth.speakers, key=lambda n: order.index(n) if n in order else 9)
    # Два файли на диктора: основні фрази (вантажаться одразу) і «час у дорозі» (лише після
    # побудови маршруту) — розпакований звук займає пам'ять, тож зайве не тримаємо.
    parts = [[k for k in keys if not k.startswith('min')], [k for k in keys if k.startswith('min')]]
    for name in names:
        sid = synth.speakers[name]
        files, clips, size, secs = [], {}, 0, 0
        for pi, pkeys in enumerate(parts):
            sprite, sr, cl = build_sprite(synth, sid, pkeys, gap=0.3)
            fn = f'voice-{name}.mp3' if pi == 0 else f'voice-{name}-min.mp3'
            encode_mp3(sprite, sr, os.path.join(a.out, fn))
            files.append(fn); size += os.path.getsize(os.path.join(a.out, fn)); secs += len(sprite) / sr
            for k, v in cl.items():
                clips[k] = [pi] + v
        voices.append({'id': name, 'label': LABELS.get(name, name.capitalize()), 'files': files,
                       'size': size, 'clips': clips})
        print(f'{name}: {len(clips)} фраз, {secs:.0f} с, {size / 1e6:.2f} МБ', flush=True)
    meta = {'v': 1, 'built': time.strftime('%Y-%m-%d'), 'engine': 'Piper uk_UA-ukrainian_tts-medium',
            'voices': voices}
    with open(os.path.join(a.out, 'voice.json'), 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False, separators=(',', ':'))
    rep = f'голос: {", ".join(v["label"] + " " + str(round(v["size"] / 1e6, 2)) + " МБ" for v in voices)}, {len(keys)} фраз, {time.time() - t0:.0f} с'
    print(rep)
    if a.report:
        with open(a.report, 'a', encoding='utf-8') as f:
            f.write(rep + '\n')


if __name__ == '__main__':
    main()
