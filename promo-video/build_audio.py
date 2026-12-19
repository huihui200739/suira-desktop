"""
SUIRA (随序 v0.2.91) — Studio-Grade 48kHz Stereo Cinematic Score & Synced Foley SFX Engine
124 BPM Future-Tech Minimal Electro + Apple-Keynote Precision Sound Design
"""
import os
import wave
import math
import numpy as np

SR = 48000
BPM = 124.0
BEAT = 60.0 / BPM          # 0.4838709677s
BAR = BEAT * 4.0           # 1.9354838710s
DURATION = 63.40
N_SAMPLES = int(round(DURATION * SR))

OUT_PATH = os.path.join(os.path.dirname(__file__), 'assets', 'master_audio.wav')

def midi_to_hz(m):
    return 440.0 * (2.0 ** ((m - 69.0) / 12.0))

def add_stereo(buf, start_s, sig_l, sig_r=None, gain=1.0):
    if sig_r is None:
        sig_r = sig_l
    i0 = int(round(start_s * SR))
    if i0 >= N_SAMPLES:
        return
    n = len(sig_l)
    if i0 < 0:
        sig_l = sig_l[-i0:]
        sig_r = sig_r[-i0:]
        n = len(sig_l)
        i0 = 0
    i1 = min(N_SAMPLES, i0 + n)
    m = i1 - i0
    if m <= 0:
        return
    buf[0, i0:i1] += sig_l[:m] * gain
    buf[1, i0:i1] += sig_r[:m] * gain

def pan_mono(sig, pan=0.0):
    # pan in [-1, 1]
    theta = (pan + 1.0) * 0.25 * math.pi
    return sig * math.cos(theta), sig * math.sin(theta)

def lowpass_1pole(x, cutoff_hz):
    # Fast vectorized/chunked 1-pole lowpass via FFT for crisp zero-phase or smooth tilt
    freqs = np.fft.rfftfreq(len(x), d=1.0 / SR)
    X = np.fft.rfft(x)
    H = 1.0 / np.sqrt(1.0 + (freqs / max(20.0, cutoff_hz)) ** 4)
    return np.fft.irfft(X * H, n=len(x))

def bandpass_fft(x, f_lo, f_hi):
    freqs = np.fft.rfftfreq(len(x), d=1.0 / SR)
    X = np.fft.rfft(x)
    H = (1.0 / np.sqrt(1.0 + (f_lo / np.maximum(freqs, 1.0)) ** 4)) * (
        1.0 / np.sqrt(1.0 + (freqs / max(40.0, f_hi)) ** 4)
    )
    return np.fft.irfft(X * H, n=len(x))

def synth_kick(dur=0.42):
    t = np.arange(int(dur * SR)) / SR
    # Pitch envelope 145Hz -> 44Hz
    freq = 44.0 + 110.0 * np.exp(-t * 34.0)
    phase = 2.0 * np.pi * np.cumsum(freq) / SR
    body = np.sin(phase) * np.exp(-t * 8.2)
    click = np.sin(2.0 * np.pi * 1650.0 * t) * np.exp(-t * 190.0) * 0.22
    sig = np.tanh((body + click) * 1.45) * 0.85
    return sig

def synth_hihat(dur=0.07, open_hat=False):
    rng = np.random.default_rng(1337 if not open_hat else 4242)
    n = int(dur * SR)
    t = np.arange(n) / SR
    noise = rng.standard_normal(n)
    sig = bandpass_fft(noise, 6800.0, 15000.0)
    env = np.exp(-t * (18.0 if open_hat else 68.0))
    return sig * env * (0.28 if open_hat else 0.16)

def synth_snare_clap(dur=0.22):
    rng = np.random.default_rng(77)
    n = int(dur * SR)
    t = np.arange(n) / SR
    noise = bandpass_fft(rng.standard_normal(n), 1100.0, 6200.0)
    # Tight modern layered snap
    env = np.exp(-t * 24.0) + 0.55 * np.exp(-np.maximum(0, t - 0.014) * 32.0) * (t >= 0.014)
    tone = np.sin(2.0 * np.pi * 195.0 * t) * np.exp(-t * 36.0) * 0.35
    return (noise * env * 0.55 + tone)

def synth_glass_pluck(midi_note, dur=0.85, bright=1.0):
    t = np.arange(int(dur * SR)) / SR
    f0 = midi_to_hz(midi_note)
    # Crystalline FM glass chime / marimba pluck
    mod = np.sin(2.0 * np.pi * (f0 * 2.0) * t) * np.exp(-t * 14.0) * 1.15 * bright
    c1 = np.sin(2.0 * np.pi * f0 * t + mod)
    c2 = np.sin(2.0 * np.pi * (f0 * 3.0) * t) * 0.18 * np.exp(-t * 18.0) * bright
    env = (1.0 - np.exp(-t * 280.0)) * np.exp(-t * 5.2)
    return (c1 + c2) * env

def synth_warm_pad(midi_notes, dur, swell_in=0.5, swell_out=0.6, cutoff=1800.0):
    n = int(dur * SR)
    t = np.arange(n) / SR
    left = np.zeros(n)
    right = np.zeros(n)
    for idx, m in enumerate(midi_notes):
        f = midi_to_hz(m)
        # Dual detuned lush stereo saw-sine blend
        for det, pan in [(-0.0022, -0.65), (0.0022, 0.65), (0.0, 0.0)]:
            ff = f * (1.0 + det)
            ph = 2.0 * np.pi * ff * t + idx * 0.7
            # Soft warm harmonic stack
            wave_s = (
                np.sin(ph) * 0.62
                + np.sin(2.0 * ph) * 0.24
                + np.sin(3.0 * ph) * 0.10
                + np.sin(4.0 * ph) * 0.04
            )
            l, r = pan_mono(wave_s, pan)
            left += l
            right += r
    left = lowpass_1pole(left / max(1, len(midi_notes)), cutoff)
    right = lowpass_1pole(right / max(1, len(midi_notes)), cutoff)
    env = np.minimum(1.0, t / max(0.02, swell_in)) * np.minimum(1.0, np.maximum(0.0, (dur - t) / max(0.02, swell_out)))
    return left * env, right * env

def synth_sub_bass(midi_note, dur):
    t = np.arange(int(dur * SR)) / SR
    f = midi_to_hz(midi_note)
    sig = np.sin(2.0 * np.pi * f * t) * 0.8 + np.sin(4.0 * np.pi * f * t) * 0.22
    env = (1.0 - np.exp(-t * 95.0)) * np.exp(-t * 2.4)
    return np.tanh(sig * 1.25) * env

def synth_mech_key_thock():
    """Ultra-crisp luxury mechanical glass keycap 'THOCK' sound!"""
    dur = 0.28
    n = int(dur * SR)
    t = np.arange(n) / SR
    rng = np.random.default_rng(909)
    # Tactile top click transient
    click = bandpass_fft(rng.standard_normal(n), 2200.0, 6500.0) * np.exp(-t * 140.0) * 0.85
    # Deep resonant polycarbonate/aluminum bottom-out thock
    f_thock = 148.0 + 180.0 * np.exp(-t * 65.0)
    thock = np.sin(2.0 * np.pi * np.cumsum(f_thock) / SR) * np.exp(-t * 36.0) * 0.95
    # Subtle spring rebound tick 95ms later
    t2 = np.maximum(0.0, t - 0.095)
    rebound = bandpass_fft(rng.standard_normal(n), 3200.0, 7200.0) * np.exp(-t2 * 160.0) * (t >= 0.095) * 0.28
    return np.tanh((click + thock + rebound) * 1.35)

def synth_whoosh(dur=0.65, f_start=180.0, f_peak=2600.0, pan_from=-0.7, pan_to=0.7):
    """Cinematic stereo camera whip-pan whoosh!"""
    n = int(dur * SR)
    t = np.arange(n) / SR
    u = t / dur
    rng = np.random.default_rng(int(dur * 10000) + int(f_peak))
    noise = rng.standard_normal(n)
    # Shaped bandpass whoosh with dynamic envelope
    low_n = bandpass_fft(noise, f_start, f_peak * 0.45)
    hi_n = bandpass_fft(noise, f_peak * 0.4, f_peak * 1.4)
    env = np.sin(np.pi * u) ** 1.6
    bright_env = np.sin(np.pi * np.clip((u - 0.12) / 0.76, 0.0, 1.0)) ** 2.2
    sig = (low_n * env * 0.75 + hi_n * bright_env * 0.55)
    pan_curve = pan_from + (pan_to - pan_from) * u
    theta = (pan_curve + 1.0) * 0.25 * math.pi
    return sig * np.cos(theta), sig * np.sin(theta)

def synth_sub_drop(dur=1.9, f_start=92.0, f_end=34.0):
    t = np.arange(int(dur * SR)) / SR
    freq = f_end + (f_start - f_end) * np.exp(-t * 2.8)
    phase = 2.0 * np.pi * np.cumsum(freq) / SR
    sig = np.sin(phase) * np.exp(-t * 1.95) * (1.0 - np.exp(-t * 120.0))
    return np.tanh(sig * 1.45)

def synth_riser(dur=1.8, f_start=180.0, f_end=3800.0):
    n = int(dur * SR)
    t = np.arange(n) / SR
    u = t / dur
    rng = np.random.default_rng(5150)
    noise = bandpass_fft(rng.standard_normal(n), 400.0, 6800.0)
    freq = f_start * ((f_end / f_start) ** (u ** 1.6))
    tone = np.sin(2.0 * np.pi * np.cumsum(freq) / SR) * 0.32
    env = (u ** 2.6) * (1.0 - np.exp(-(dur - t) * 45.0))
    return (noise * 0.35 + tone) * env

def synth_shutter_snap():
    dur = 0.16
    n = int(dur * SR)
    t = np.arange(n) / SR
    rng = np.random.default_rng(2026)
    s1 = bandpass_fft(rng.standard_normal(n), 2800.0, 9500.0) * np.exp(-t * 165.0)
    t2 = np.maximum(0.0, t - 0.032)
    s2 = bandpass_fft(rng.standard_normal(n), 3500.0, 11000.0) * np.exp(-t2 * 190.0) * (t >= 0.032) * 0.72
    ping = np.sin(2.0 * np.pi * 2400.0 * t) * np.exp(-t * 90.0) * 0.25
    return (s1 + s2 + ping) * 0.9

def synth_laser_scan(dur=1.45):
    n = int(dur * SR)
    t = np.arange(n) / SR
    u = t / dur
    f1 = 980.0 + 1320.0 * np.sin(np.pi * u)
    f2 = f1 * 1.502
    sig = (np.sin(2.0 * np.pi * np.cumsum(f1) / SR) * 0.55 +
           np.sin(2.0 * np.pi * np.cumsum(f2) / SR) * 0.30)
    shimmer = 0.65 + 0.35 * np.sin(2.0 * np.pi * 18.0 * t)
    env = np.sin(np.pi * u) ** 1.3
    l, r = pan_mono(sig * shimmer * env, 0.25)
    return l, r

def apply_stereo_reverb(stereo, wet=0.22):
    """Lush vectorized multi-tap stereo shimmer reverb tail"""
    out = stereo.copy()
    taps_l = [(0.031, 0.34), (0.067, 0.26), (0.119, 0.21), (0.193, 0.16), (0.289, 0.12), (0.419, 0.08)]
    taps_r = [(0.037, 0.34), (0.073, 0.26), (0.131, 0.21), (0.211, 0.16), (0.311, 0.12), (0.443, 0.08)]
    rev_l = np.zeros_like(stereo[0])
    rev_r = np.zeros_like(stereo[1])
    for d, g in taps_l:
        k = int(d * SR)
        rev_l[k:] += stereo[0, :-k] * g + stereo[1, :-k] * (g * 0.35)
    for d, g in taps_r:
        k = int(d * SR)
        rev_r[k:] += stereo[1, :-k] * g + stereo[0, :-k] * (g * 0.35)
    rev_l = lowpass_1pole(rev_l, 4200.0)
    rev_r = lowpass_1pole(rev_r, 4200.0)
    out[0] += rev_l * wet
    out[1] += rev_r * wet
    return out

def main():
    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    music = np.zeros((2, N_SAMPLES), dtype=np.float64)
    sfx = np.zeros((2, N_SAMPLES), dtype=np.float64)

    # Chord progression in A minor / C major (rich cinematic 9th / maj7 voicings)
    # 4-bar cycle: Am9 -> Fmaj7 -> Cmaj9 -> G6
    CHORDS = [
        ([45, 52, 57, 60, 64, 71], 33),  # Am9  (bass A1)
        ([41, 48, 53, 57, 60, 64], 29),  # Fmaj7 (bass F1)
        ([48, 55, 60, 64, 67, 74], 36),  # Cmaj9 (bass C2)
        ([43, 50, 55, 59, 64, 67], 31),  # G6   (bass G1)
    ]

    kick = synth_kick()
    hat_c = synth_hihat(0.065, False)
    hat_o = synth_hihat(0.16, True)
    clap = synth_snare_clap()

    # =========================================================================
    # 1. ATMOSPHERIC STEREO PADS & HARMONIC BED (0.0s .. 63.0s)
    # =========================================================================
    # Act 1 suspense warm pad (0.0 .. 5.80s, then dramatic breath before Alt strike!)
    pl, pr = synth_warm_pad([45, 52, 60, 64, 71], 5.85, swell_in=1.6, swell_out=0.35, cutoff=950.0)
    add_stereo(music, 0.0, pl, pr, gain=0.42)

    # Main Acts 2..6 harmonic progression (Bars 5..28 -> 7.74s .. 54.19s)
    for bar_idx in range(4, 28):
        t_bar = bar_idx * BAR
        chord_notes, bass_note = CHORDS[(bar_idx - 4) % 4]
        is_breakdown = (20 <= bar_idx < 24)
        cutoff = 2400.0 if (bar_idx >= 24 or is_breakdown) else 1650.0
        pl, pr = synth_warm_pad(chord_notes, BAR + 0.15, swell_in=0.22, swell_out=0.25, cutoff=cutoff)
        add_stereo(music, t_bar, pl, pr, gain=0.34 if is_breakdown else 0.25)

        # Rolling analog sub-bass (syncopated energetic pattern!)
        if not (bar_idx == 20 or bar_idx == 21):
            bass_pattern = [(0.0, 0.9), (0.75, 0.72), (1.5, 0.82), (2.0, 0.85), (2.75, 0.72), (3.5, 0.8)]
            for b_off, vel in bass_pattern:
                sb = synth_sub_bass(bass_note, BEAT * 0.72)
                add_stereo(music, t_bar + b_off * BEAT, sb, sb, gain=0.46 * vel)

    # Act 7 Epic Finale Chord Bloom (Cmaj9 soaring shimmer: 54.2s .. 63.1s)
    pl1, pr1 = synth_warm_pad([36, 48, 55, 60, 64, 67, 71, 74], 8.8, swell_in=0.5, swell_out=2.6, cutoff=2800.0)
    add_stereo(music, 54.20, pl1, pr1, gain=0.44)
    # High crystal octave halo locking at 56.13s (Bar 30)
    pl2, pr2 = synth_warm_pad([72, 76, 79, 83, 86], 6.8, swell_in=0.35, swell_out=2.8, cutoff=4200.0)
    add_stereo(music, 56.13, pl2, pr2, gain=0.22)

    # =========================================================================
    # 2. CRYSTALLINE GLASS ARPEGGIO & PERCUSSIVE GROOVE (124 BPM)
    # =========================================================================
    # Subtle anticipation ticks in Act 1 (1.93s .. 5.70s)
    for step in range(16):
        ts = BAR + step * (BEAT * 0.5)
        if ts >= 5.75:
            break
        note = [69, 72, 76, 79][step % 4]
        sig = synth_glass_pluck(note, 0.36, bright=0.65)
        l, r = pan_mono(sig, -0.35 if step % 2 == 0 else 0.35)
        add_stereo(music, ts, l, r, gain=0.14 * (0.4 + 0.6 * (step / 16.0)))

    # Main driving 16th/8th crystalline glass arpeggio & crisp drums (Bars 5..28)
    arp_patterns = [
        [69, 72, 76, 83, 76, 72, 79, 76],  # Am9
        [65, 69, 72, 76, 72, 69, 79, 76],  # Fmaj7
        [67, 72, 76, 79, 86, 79, 76, 72],  # Cmaj9
        [67, 71, 74, 79, 83, 79, 74, 71],  # G6
    ]
    for bar_idx in range(4, 28):
        t_bar = bar_idx * BAR
        arp = arp_patterns[(bar_idx - 4) % 4]
        high_energy = (bar_idx >= 24)
        soft_gallery = (20 <= bar_idx < 23)

        # Arpeggio 8th notes
        for s in range(8):
            note = arp[s] + (12 if high_energy and s % 2 == 1 else 0)
            sig = synth_glass_pluck(note, 0.52, bright=1.15 if high_energy else 0.9)
            pan = math.sin((bar_idx * 8 + s) * 0.85) * 0.58
            l, r = pan_mono(sig, pan)
            add_stereo(music, t_bar + s * BEAT * 0.5, l, r, gain=0.19 if soft_gallery else 0.23)

        # Precision Four-on-the-Floor Kick + Crisp Snare/Clap + Syncopated Hats
        if not soft_gallery:
            for b in range(4):
                tb = t_bar + b * BEAT
                # Skip final beat before big transitions for dramatic punch!
                if bar_idx in (8, 13, 19, 27) and b == 3:
                    continue
                add_stereo(music, tb, kick, kick, gain=0.58 if high_energy else 0.48)
                if b in (1, 3):
                    add_stereo(music, tb, clap, clap, gain=0.28)
                # Off-beat hats
                add_stereo(music, tb + BEAT * 0.5, hat_o if b == 3 else hat_c, hat_o if b == 3 else hat_c, gain=0.34)
                add_stereo(music, tb + BEAT * 0.25, hat_c, hat_c, gain=0.14)
                add_stereo(music, tb + BEAT * 0.75, hat_c, hat_c, gain=0.18)
        else:
            # Gentle cinematic heartbeat kick in Act 5 gallery
            add_stereo(music, t_bar, kick, kick, gain=0.32)
            add_stereo(music, t_bar + 2 * BEAT, kick, kick, gain=0.28)

    # =========================================================================
    # 3. FRAME-ACCURATE CINEMATIC FOLEY SFX (SYNCED TO EXACT 3D EVENTS!)
    # =========================================================================
    # 6.29s: HERO Alt KEYCAP MECHANICAL THOCK + RADIAL SHOCKWAVE SUB-DROP!
    thock = synth_mech_key_thock()
    add_stereo(sfx, 6.29, thock, thock, gain=0.95)
    drop1 = synth_sub_drop(1.6, 108.0, 36.0)
    add_stereo(sfx, 6.29, drop1, drop1, gain=0.82)
    riser1 = synth_riser(1.38, 220.0, 3400.0)
    add_stereo(sfx, 6.35, riser1, riser1, gain=0.52)

    # 7.74s: Act 2 Quick Panel arrival impact + wide glass shimmer!
    drop2 = synth_sub_drop(1.3, 88.0, 38.0)
    add_stereo(sfx, 7.74, drop2, drop2, gain=0.72)
    wl, wr = synth_whoosh(0.68, 260.0, 3600.0, -0.8, 0.8)
    add_stereo(sfx, 7.50, wl, wr, gain=0.55)

    # 9.5s..11.8s: Subtle sparkling glass chimes synced to Fluent keycap light wave
    for i, note in enumerate([76, 79, 81, 83, 84, 88, 91]):
        ch = synth_glass_pluck(note, 0.45, bright=1.35)
        l, r = pan_mono(ch, -0.45 + i * 0.15)
        add_stereo(sfx, 9.50 + i * 0.38, l, r, gain=0.24)

    # 14.10s..16.10s: Luminous Dark->Light glass prism morph shimmer whoosh
    wl, wr = synth_whoosh(1.65, 420.0, 4600.0, -0.75, 0.75)
    add_stereo(sfx, 14.20, wl, wr, gain=0.45)

    # 17.42s: Whip-pan match-cut into Act 3 Capture!
    wl, wr = synth_whoosh(0.58, 220.0, 3200.0, 0.75, -0.75)
    add_stereo(sfx, 17.15, wl, wr, gain=0.62)

    # 18.85s: Crisp metallic camera shutter snap as selection box locks & toolbar rises!
    shutter = synth_shutter_snap()
    add_stereo(sfx, 18.85, shutter, shutter, gain=0.78)

    # 20.65s: Subtle precision glass ping as Color Loupe appears
    ping = synth_glass_pluck(88, 0.55, bright=1.4)
    add_stereo(sfx, 20.65, ping, ping, gain=0.28)

    # 23.20s..24.65s: WinRT Offline OCR futuristic laser scan curtain!
    ll, lr = synth_laser_scan(1.45)
    add_stereo(sfx, 23.20, ll, lr, gain=0.34)
    # 24.45s: Clean harmonic confirmation chime on In-Place Chinese Translation!
    for idx, m in enumerate([72, 76, 79, 84]):
        c_sig = synth_glass_pluck(m, 0.85, bright=1.1)
        l, r = pan_mono(c_sig, -0.3 + idx * 0.2)
        add_stereo(sfx, 24.45 + idx * 0.045, l, r, gain=0.20)

    # 27.10s: Whip-pan into Act 4 Clipboard Dark Ribbon!
    wl, wr = synth_whoosh(0.60, 200.0, 3000.0, -0.8, 0.8)
    add_stereo(sfx, 26.85, wl, wr, gain=0.62)

    # 31.60s..33.80s: Rising energy data-beam shooting from Clipboard into 6-Color Tasks!
    wl, wr = synth_whoosh(1.85, 300.0, 3800.0, -0.6, 0.6)
    add_stereo(sfx, 31.65, wl, wr, gain=0.46)
    c_snap = synth_glass_pluck(79, 0.7, bright=1.2)
    add_stereo(sfx, 33.65, c_snap, c_snap, gain=0.28)

    # 38.71s: Whip-pan into Act 5 3-Monolith Gallery!
    wl, wr = synth_whoosh(0.65, 220.0, 3200.0, 0.7, -0.7)
    add_stereo(sfx, 38.42, wl, wr, gain=0.58)

    # 47.00s..48.39s: Dramatic vertical plunge riser into Act 6 Native C++20 Vault!
    riser2 = synth_riser(1.38, 190.0, 3900.0)
    add_stereo(sfx, 47.00, riser2, riser2, gain=0.58)
    drop3 = synth_sub_drop(1.4, 96.0, 35.0)
    add_stereo(sfx, 48.39, drop3, drop3, gain=0.80)

    # 48.45s..49.05s: 4 precision architectural lock-in hits for the 4 C++20 DLL monoliths!
    for idx in range(4):
        hit = synth_mech_key_thock()
        p_note = synth_glass_pluck([72, 76, 79, 84][idx], 0.55, bright=1.35)
        pan_val = -0.55 + idx * 0.36
        lh, rh = pan_mono(hit, pan_val)
        lp, rp = pan_mono(p_note, pan_val)
        add_stereo(sfx, 48.48 + idx * 0.16, lh, rh, gain=0.45)
        add_stereo(sfx, 48.48 + idx * 0.16, lp, rp, gain=0.35)

    # 52.60s..54.19s: Epic Finale Riser!
    riser3 = synth_riser(1.58, 200.0, 4600.0)
    add_stereo(sfx, 52.60, riser3, riser3, gain=0.68)

    # 54.19s & 56.13s: Grand Finale Dual-Wing Convergence & Hero Lock Impact!
    drop4 = synth_sub_drop(2.4, 104.0, 32.0)
    add_stereo(sfx, 54.19, drop4, drop4, gain=0.85)
    wl, wr = synth_whoosh(1.2, 340.0, 4400.0, -0.6, 0.6)
    add_stereo(sfx, 54.10, wl, wr, gain=0.50)

    # Radiant harmonic crystal arpeggio blooming on Logo Lock (56.13s)!
    for idx, m in enumerate([60, 67, 72, 76, 79, 84, 88]):
        ch = synth_glass_pluck(m, 2.2, bright=1.15)
        l, r = pan_mono(ch, -0.5 + idx * 0.16)
        add_stereo(sfx, 56.13 + idx * 0.055, l, r, gain=0.22)

    # =========================================================================
    # 4. MASTERING CHAIN (REVERB + SOFT TAPE SATURATION + -1 dBFS NORMALIZE)
    # =========================================================================
    music_wet = apply_stereo_reverb(music, wet=0.24)
    sfx_wet = apply_stereo_reverb(sfx, wet=0.16)
    mix = music_wet + sfx_wet

    # Smooth master fade-in (0.0..0.4s) and fade-out (61.5..63.4s)
    t_all = np.arange(N_SAMPLES) / SR
    fade_in = np.clip(t_all / 0.45, 0.0, 1.0)
    fade_out = np.clip((DURATION - t_all) / 1.9, 0.0, 1.0) ** 1.4
    mix *= (fade_in * fade_out)

    # Warm analog limiter / soft saturation
    mix = np.tanh(mix * 1.18)
    peak = np.max(np.abs(mix))
    if peak > 1e-6:
        mix = mix * (0.89 / peak)  # -1.0 dBFS headroom

    pcm = np.clip(mix * 32767.0, -32768, 32767).astype(np.int16)
    interleaved = np.empty(N_SAMPLES * 2, dtype=np.int16)
    interleaved[0::2] = pcm[0]
    interleaved[1::2] = pcm[1]

    with wave.open(OUT_PATH, 'wb') as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(interleaved.tobytes())

    mb = os.path.getsize(OUT_PATH) / 1e6
    print(f'[Audio] Synthesized 48kHz stereo master: {OUT_PATH} ({DURATION:.2f}s, {mb:.2f} MB)')

if __name__ == '__main__':
    main()
