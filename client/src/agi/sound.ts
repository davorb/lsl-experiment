// WebAudio synth for AGI (IBM PCjr SN76496) sound resources: three square-wave voices plus an
// authentic 15-bit LFSR noise channel (white + periodic bass, fixed shift rates & Tone 2 tracking).
import { parseSound, type NoteEvent, type ParsedSound } from '../../../shared/agi/sound';

const SN_BASE_HZ = 111860.8;
const NOISE_RATES = [SN_BASE_HZ / 16, SN_BASE_HZ / 32, SN_BASE_HZ / 64] as const;
const SAMPLES_PER_STEP = 4;
const RAMP_SEC = 0.0025;
const ULTRASONIC_HZ = 16000;

const gainOf = (att: number): number => (att >= 15 ? 0 : 0.22 * Math.pow(10, (-att * 2) / 20));

export interface NoiseBuffers {
  white: AudioBuffer;
  periodic: AudioBuffer;
}

function createNoiseBuffers(ctx: BaseAudioContext): NoiseBuffers {
  // 15-bit SN76496 LFSR white noise (32767-step maximal sequence, 4 samples per shift step).
  const whiteSteps = 32767;
  const white = ctx.createBuffer(1, whiteSteps * SAMPLES_PER_STEP, ctx.sampleRate);
  const wd = white.getChannelData(0);
  let lfsr = 0x4000;
  for (let i = 0; i < whiteSteps; i++) {
    const v = (lfsr & 1) ? 0.85 : -0.85;
    const base = i * SAMPLES_PER_STEP;
    for (let k = 0; k < SAMPLES_PER_STEP; k++) wd[base + k] = v;
    const fb = ((lfsr & 1) ^ ((lfsr >> 1) & 1)) & 1;
    lfsr = (lfsr >> 1) | (fb << 14);
  }

  // 15-step SN76496 periodic pulse (1 high, 14 low, DC-balanced) — produces PCjr's low basslines.
  const periodicSteps = 15;
  const repeats = 32;
  const periodic = ctx.createBuffer(1, periodicSteps * repeats * SAMPLES_PER_STEP, ctx.sampleRate);
  const pd = periodic.getChannelData(0);
  for (let r = 0; r < repeats; r++) {
    for (let s = 0; s < periodicSteps; s++) {
      const v = s === 0 ? 0.875 : -0.0625;
      const base = (r * periodicSteps + s) * SAMPLES_PER_STEP;
      for (let k = 0; k < SAMPLES_PER_STEP; k++) pd[base + k] = v;
    }
  }

  return { white, periodic };
}

function playbackRateForShiftHz(shiftHz: number, sampleRate: number): number {
  const r = (shiftHz * SAMPLES_PER_STEP) / sampleRate;
  return Math.max(0.005, Math.min(8, r));
}

function tone2FreqAt(tone2: NoteEvent[], time: number): number {
  // Binary search or linear scan for the Tone 2 note active at `time`.
  for (let i = tone2.length - 1; i >= 0; i--) {
    const e = tone2[i]!;
    if (e.t <= time + 1e-6) return e.freq;
  }
  return tone2[0]?.freq ?? NOISE_RATES[2];
}

function scheduleGain(gain: GainNode, events: NoteEvent[], t0: number, levelOf: (e: NoteEvent) => number): void {
  gain.gain.setValueAtTime(0, t0);
  let prevGain = 0;
  let prevEnd = t0;
  for (const e of events) {
    const t = Math.max(prevEnd, t0 + e.t);
    const target = levelOf(e);
    if (target !== prevGain) {
      const ramp = Math.min(RAMP_SEC, Math.max(0.0005, e.dur * 0.4));
      gain.gain.setValueAtTime(prevGain, t);
      gain.gain.linearRampToValueAtTime(target, t + ramp);
      prevGain = target;
      prevEnd = t + ramp;
    }
  }
  if (events.length) {
    const last = events[events.length - 1]!;
    const end = Math.max(prevEnd, t0 + last.t + last.dur);
    if (prevGain !== 0) {
      gain.gain.setValueAtTime(prevGain, end);
      gain.gain.linearRampToValueAtTime(0, end + RAMP_SEC);
    } else {
      gain.gain.setValueAtTime(0, end);
    }
  }
}

/**
 * Schedule a decoded sound on any audio context (live or offline): three square-wave tone voices plus
 * white & periodic SN76496 noise driven at exact hardware shift rates (including Tone Channel 2 tracking).
 */
export function scheduleSound(
  ctx: BaseAudioContext,
  out: AudioNode,
  snd: ParsedSound,
  t0: number,
  noiseBufs: NoiseBuffers | null = null,
): { stops: ((immediate?: boolean) => void)[]; noiseBufs: NoiseBuffers | null } {
  const stops: ((immediate?: boolean) => void)[] = [];
  const endStop = t0 + snd.length + 0.08;

  for (const voice of snd.voices) {
    if (!voice.length) continue;
    const osc = ctx.createOscillator();
    osc.type = 'square';
    const g = ctx.createGain();
    osc.connect(g);
    g.connect(out);
    for (const e of voice) {
      if (e.freq > 0 && e.freq <= ULTRASONIC_HZ) {
        osc.frequency.setValueAtTime(Math.max(20, e.freq), t0 + e.t);
      }
    }
    // Silence ultrasonic divisors (div <= 5, freq > 16 kHz) used when Channel 2 clocks noise mode 3.
    scheduleGain(g, voice, t0, (e) => (e.freq > 0 && e.freq <= ULTRASONIC_HZ ? gainOf(e.att) : 0));
    osc.onended = () => { try { osc.disconnect(); g.disconnect(); } catch { /* noop */ } };
    osc.start(t0);
    osc.stop(endStop);
    stops.push((immediate) => {
      try {
        const now = ctx.currentTime;
        if (immediate) {
          osc.stop();
          g.disconnect();
        } else {
          g.gain.cancelScheduledValues(now);
          g.gain.setTargetAtTime(0, now, 0.0025);
          osc.stop(now + 0.015);
        }
      } catch { /* already stopped */ }
    });
  }

  if (snd.noise.length) {
    const hasWhite = snd.noise.some((e) => !!e.white);
    const hasPeriodic = snd.noise.some((e) => !e.white);
    if (hasWhite || hasPeriodic) {
      noiseBufs ??= createNoiseBuffers(ctx);
      const tone2 = snd.voices[2] ?? [];
      const scheduleNoiseMode = (isWhite: boolean, buffer: AudioBuffer) => {
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.loop = true;
        const g = ctx.createGain();
        src.connect(g);
        g.connect(out);

        // Schedule shift-clock playback rates, including live Tone Channel 2 frequency tracking in mode 3.
        for (const e of snd.noise) {
          if (Boolean(e.white) !== isWhite) continue;
          const mode = e.freq & 3;
          if (mode < 3) {
            src.playbackRate.setValueAtTime(playbackRateForShiftHz(NOISE_RATES[mode]!, buffer.sampleRate), t0 + e.t);
          } else {
            const initFreq = tone2FreqAt(tone2, e.t);
            if (initFreq > 0) {
              src.playbackRate.setValueAtTime(playbackRateForShiftHz(initFreq, buffer.sampleRate), t0 + e.t);
            }
            const evEnd = e.t + e.dur;
            for (const v2 of tone2) {
              if (v2.t > e.t && v2.t < evEnd && v2.freq > 0) {
                src.playbackRate.setValueAtTime(playbackRateForShiftHz(v2.freq, buffer.sampleRate), t0 + v2.t);
              }
            }
          }
        }

        scheduleGain(g, snd.noise, t0, (e) => (Boolean(e.white) === isWhite ? gainOf(e.att) : 0));
        src.onended = () => { try { src.disconnect(); g.disconnect(); } catch { /* noop */ } };
        src.start(t0);
        src.stop(endStop);
        stops.push((immediate) => {
          try {
            const now = ctx.currentTime;
            if (immediate) {
              src.stop();
              g.disconnect();
            } else {
              g.gain.cancelScheduledValues(now);
              g.gain.setTargetAtTime(0, now, 0.0025);
              src.stop(now + 0.015);
            }
          } catch { /* already stopped */ }
        });
      };

      if (hasWhite) scheduleNoiseMode(true, noiseBufs.white);
      if (hasPeriodic) scheduleNoiseMode(false, noiseBufs.periodic);
    }
  }

  return { stops, noiseBufs };
}

export class Synth {
  private ctx: AudioContext | null = null;
  private filter: BiquadFilterNode | null = null;
  private master: GainNode | null = null;
  private stopFns: ((immediate?: boolean) => void)[] = [];
  private noiseBufs: NoiseBuffers | null = null;
  private cache = new Map<number, ParsedSound>();
  private userMuted = false;
  private gameMuted = false;
  private token = 0;

  get muted(): boolean {
    return this.userMuted;
  }

  private get effectiveMuted(): boolean {
    return this.userMuted || this.gameMuted;
  }

  /** Must be called from a user gesture so browsers allow audio playback. */
  unlock(): void {
    try {
      if (!this.ctx) {
        this.ctx = new AudioContext();
        this.filter = this.ctx.createBiquadFilter();
        this.filter.type = 'lowpass';
        this.filter.frequency.value = 7000;
        this.filter.Q.value = 0.7;
        this.master = this.ctx.createGain();
        this.master.gain.value = this.effectiveMuted ? 0 : 0.5;
        this.filter.connect(this.master);
        this.master.connect(this.ctx.destination);
      }
      this.resume();
    } catch { /* audio unavailable: the game still works */ }
  }

  /** Resume a suspended/interrupted AudioContext (important on mobile Safari/Chrome). */
  resume(): void {
    if (!this.ctx) return;
    const state = this.ctx.state as string;
    if (state === 'suspended' || state === 'interrupted') {
      void this.ctx.resume().catch(() => {});
    }
  }

  private applyGain(): void {
    if (!this.ctx || !this.master) return;
    const target = this.effectiveMuted ? 0 : 0.5;
    this.master.gain.cancelScheduledValues(this.ctx.currentTime);
    this.master.gain.setTargetAtTime(target, this.ctx.currentTime, 0.004);
  }

  setMuted(m: boolean): void {
    this.userMuted = m;
    if (!m) this.unlock();
    this.applyGain();
  }

  /** Mirrors AGI's in-game F2 sound toggle (`AgiFrame.soundOn`). */
  setGameSoundOn(on: boolean): void {
    const nextMuted = !on;
    if (this.gameMuted === nextMuted) return;
    this.gameMuted = nextMuted;
    this.applyGain();
  }

  stop(): void {
    this.token++;
    const immediate = !this.ctx || this.ctx.state !== 'running';
    for (const f of this.stopFns.splice(0)) {
      try { f(immediate); } catch { /* already stopped */ }
    }
  }

  async play(n: number | null): Promise<void> {
    this.stop();
    if (n === null || !this.ctx || !this.filter) return;
    this.resume();
    const my = this.token;
    let snd = this.cache.get(n);
    if (!snd) {
      let data: Uint8Array;
      try {
        const r = await fetch(`/content/agi/snd/${n}.bin`);
        if (!r.ok) return;
        data = new Uint8Array(await r.arrayBuffer());
      } catch { return; }
      if (my !== this.token) return; // superseded while loading
      const parsed = parseSound(data);
      if (!parsed) return;
      this.cache.set(n, parsed);
      snd = parsed;
    }
    if (my !== this.token) return;
    const nodes = scheduleSound(this.ctx, this.filter, snd, this.ctx.currentTime + 0.04, this.noiseBufs);
    this.noiseBufs ??= nodes.noiseBufs;
    this.stopFns.push(...nodes.stops);
  }
}
