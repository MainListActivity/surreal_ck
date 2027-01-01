import wave

import numpy as np

rate = 48000
freqs = {"a": [440, 680, 920, 1160], "b": [560, 800, 1040, 1280]}


def signal(role, nonce):
    rng = np.random.default_rng(int(nonce) * 2 + (role == "b"))
    code = rng.integers(0, 4, 31)
    t = np.arange(rate // 5) / rate
    pulse = np.minimum(1, np.minimum(t, 0.2 - t) * 100)
    raw = np.concatenate([pulse * np.sin(2 * np.pi * freqs[role][i] * t) for i in code])
    return code, (raw * 14000).astype("<i2")


def save(p, data):
    with wave.open(str(p), "wb") as f:
        f.setparams((1, 2, rate, 0, "NONE", ""))
        f.writeframes(data.tobytes())


def score(samples, role, nonce):
    x = samples[: len(samples) // 2400 * 2400].reshape(-1, 2400).astype(float)
    if len(x) < 40:
        return {"short": len(x)}
    spec = abs(np.fft.rfft(x * np.hanning(2400), axis=1)) / 600
    out = {"rms": round(float(np.sqrt((x * x).mean())), 1)}
    for r in "ab":
        s = spec[:, np.array(freqs[r]) // 20]
        code = np.repeat(signal(r, nonce)[0], 4)
        ts = np.arange(len(s))
        peak = s.max(axis=1)
        hits = max(
            np.mean((s.argmax(axis=1) == code[(ts + i) % len(code)]) & (peak > 50))
            for i in range(len(code))
        )
        out[r] = [round(float(np.median(peak)), 1), round(float(hits), 3)]
    return out
