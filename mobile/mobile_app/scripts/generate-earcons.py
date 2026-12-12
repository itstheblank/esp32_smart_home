#!/usr/bin/env python3
"""
Deterministic Smart Home Earcon Generator (16kHz 16-bit mono PCM WAV).
Mirrors `src/services/soundSpecs.ts` so Native (`expo-audio`) and Web (`Web Audio API`)
share the exact same acoustic palette.

Usage:
    python mobile/mobile_app/scripts/generate-earcons.py
"""
from __future__ import annotations

import math
import struct
import wave
from pathlib import Path

SAMPLE_RATE = 16000

# Mirrors SOUND_CUE_SPECS in src/services/soundSpecs.ts
SPECS: dict[str, list[tuple[float, float, float, float | None, str, float]]] = {
    # cue: [(start_sec, duration_sec, freq_start, freq_end, wave, peak), ...]
    "uiClick": [(0.0, 0.024, 780.0, 520.0, "sine", 0.16)],
    "modalOpen": [(0.0, 0.065, 420.0, 620.0, "sine", 0.18)],
    "switchTap": [(0.0, 0.028, 920.0, 380.0, "triangle", 0.22)],
    "lightOn": [
        (0.0, 0.065, 523.25, None, "sine", 0.24),
        (0.055, 0.095, 783.99, None, "sine", 0.26),
    ],
    "lightOff": [
        (0.0, 0.055, 783.99, None, "triangle", 0.20),
        (0.045, 0.075, 587.33, None, "sine", 0.20),
    ],
    "doorActuate": [(0.0, 0.040, 340.0, 200.0, "triangle", 0.24)],
    "doorOpen": [
        (0.0, 0.032, 300.0, 460.0, "triangle", 0.20),
        (0.040, 0.065, 659.25, None, "sine", 0.24),
        (0.095, 0.090, 880.0, None, "sine", 0.26),
    ],
    "doorClose": [
        (0.0, 0.060, 440.0, None, "triangle", 0.24),
        (0.075, 0.085, 329.63, 261.63, "sine", 0.26),
    ],
    "externalSync": [(0.0, 0.085, 880.0, 932.33, "sine", 0.15)],
    "motionPing": [
        (0.0, 0.060, 620.0, None, "sine", 0.18),
        (0.065, 0.075, 740.0, None, "sine", 0.16),
    ],
    "rfidGranted": [
        (0.0, 0.070, 659.25, None, "sine", 0.25),
        (0.065, 0.110, 987.77, None, "sine", 0.28),
    ],
    "securityDenied": [
        (0.0, 0.090, 698.46, None, "triangle", 0.34),
        (0.100, 0.090, 493.88, None, "triangle", 0.34),
        (0.220, 0.090, 698.46, None, "triangle", 0.36),
        (0.320, 0.110, 493.88, None, "triangle", 0.36),
    ],
    "criticalAlert": [
        (0.0, 0.095, 587.33, None, "triangle", 0.34),
        (0.120, 0.095, 466.16, None, "triangle", 0.34),
        (0.250, 0.150, 587.33, 466.16, "triangle", 0.36),
    ],
    "blocked": [
        (0.0, 0.050, 170.0, 120.0, "sine", 0.28),
        (0.060, 0.055, 140.0, 105.0, "sine", 0.24),
    ],
    "rollback": [
        (0.0, 0.085, 349.23, None, "triangle", 0.24),
        (0.090, 0.105, 261.63, None, "sine", 0.24),
    ],
    "reminderDouble": [
        (0.0, 0.095, 440.0, None, "sine", 0.24),
        (0.120, 0.120, 349.23, None, "sine", 0.24),
    ],
    "disconnectDrop": [
        (0.0, 0.075, 523.25, None, "sine", 0.22),
        (0.080, 0.075, 392.0, None, "sine", 0.22),
        (0.160, 0.105, 293.66, None, "sine", 0.22),
    ],
    "reconnectRise": [
        (0.0, 0.065, 293.66, None, "sine", 0.20),
        (0.070, 0.065, 440.0, None, "sine", 0.22),
        (0.140, 0.100, 587.33, None, "sine", 0.25),
    ],
    "confirmNeutral": [(0.0, 0.110, 523.25, 659.25, "sine", 0.22)],
    "gatewayUnlock": [
        (0.0, 0.055, 523.25, None, "sine", 0.22),
        (0.055, 0.055, 659.25, None, "sine", 0.24),
        (0.110, 0.095, 783.99, None, "sine", 0.26),
    ],
}


def sample_wave(phase: float, wave_type: str) -> float:
    if wave_type == "triangle":
        return (2.0 / math.pi) * math.asin(math.sin(phase))
    return math.sin(phase)


def render_cue(tones: list[tuple[float, float, float, float | None, str, float]]) -> bytes:
    total_sec = max(start + dur for start, dur, *_ in tones) + 0.015
    total_samples = int(math.ceil(total_sec * SAMPLE_RATE))
    buf = [0.0] * total_samples

    for start_sec, dur_sec, f_start, f_end, wave_type, peak in tones:
        start_idx = int(start_sec * SAMPLE_RATE)
        count = max(1, int(dur_sec * SAMPLE_RATE))
        attack_samples = max(1, min(int(0.008 * SAMPLE_RATE), count // 3))
        phase = 0.0

        for i in range(count):
            idx = start_idx + i
            if idx >= total_samples:
                break
            t = i / count
            freq = f_start if f_end is None else f_start * ((f_end / f_start) ** t)
            phase += 2.0 * math.pi * freq / SAMPLE_RATE

            if i < attack_samples:
                env = i / attack_samples
            else:
                decay_t = (i - attack_samples) / max(1, count - attack_samples)
                env = math.exp(-4.5 * decay_t) * (1.0 - decay_t * 0.15)

            # Scale up slightly for 16-bit PCM headroom (native player controls final volume)
            buf[idx] += sample_wave(phase, wave_type) * peak * 2.1 * env

    frames = bytearray()
    for val in buf:
        clamped = max(-0.98, min(0.98, val))
        frames.extend(struct.pack("<h", int(clamped * 32767)))
    return bytes(frames)


def main() -> None:
    out_dir = Path(__file__).resolve().parent.parent / "assets" / "sounds"
    out_dir.mkdir(parents=True, exist_ok=True)
    total_bytes = 0

    for cue, tones in SPECS.items():
        pcm = render_cue(tones)
        wav_path = out_dir / f"{cue}.wav"
        with wave.open(str(wav_path), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(SAMPLE_RATE)
            wf.writeframes(pcm)
        total_bytes += wav_path.stat().st_size

    print(f"Generated {len(SPECS)} earcon WAV files in {out_dir} ({total_bytes / 1024:.1f} KB total)")


if __name__ == "__main__":
    main()
