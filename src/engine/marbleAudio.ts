// Pure TypeScript, zero-asset Physical Glass Marble Web Audio Synthesizer
// Synthesizes modal glass-on-glass & glass-on-aluminum acoustics via native AudioContext.

const AUDIO_STORAGE_KEY = 'braun_graph_01_audio_v1';

interface PersistedAudioPrefs {
  muted: boolean;
  volume: number;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function loadAudioPrefs(): PersistedAudioPrefs {
  try {
    const raw = localStorage.getItem(AUDIO_STORAGE_KEY);
    if (!raw) return { muted: false, volume: 0.85 };
    const parsed = JSON.parse(raw) as Partial<PersistedAudioPrefs>;
    return {
      muted: Boolean(parsed.muted),
      volume:
        typeof parsed.volume === 'number' && Number.isFinite(parsed.volume)
          ? clamp(parsed.volume, 0, 1)
          : 0.85,
    };
  } catch {
    return { muted: false, volume: 0.85 };
  }
}

function saveAudioPrefs(prefs: PersistedAudioPrefs): void {
  try {
    localStorage.setItem(AUDIO_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota / sandbox restrictions
  }
}

interface WindowWithWebkitAudio extends Window {
  webkitAudioContext?: typeof AudioContext;
}

export class MarbleAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  private muted: boolean;
  private volume: number;
  private lastAimRollMs = 0;

  constructor() {
    const prefs = loadAudioPrefs();
    this.muted = prefs.muted;
    this.volume = prefs.volume;
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public getVolume(): number {
    return this.volume;
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    saveAudioPrefs({ muted: this.muted, volume: this.volume });
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(
        this.muted ? 0 : this.volume,
        this.ctx.currentTime,
        0.012
      );
    }
  }

  public toggleMuted(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  public setVolume(volume: number): void {
    this.volume = clamp(volume, 0, 1);
    saveAudioPrefs({ muted: this.muted, volume: this.volume });
    if (this.masterGain && this.ctx && !this.muted) {
      this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.015);
    }
  }

  /**
   * Lazily instantiates AudioContext & resumes on first user gesture.
   * Routes all voices through Master Gain -> DynamicsCompressorNode -> destination.
   */
  public unlock(): AudioContext | null {
    if (typeof window === 'undefined') return null;

    if (!this.ctx) {
      const AudioCtor =
        window.AudioContext || (window as WindowWithWebkitAudio).webkitAudioContext;
      if (!AudioCtor) return null;

      try {
        const ctx = new AudioCtor();
        const masterGain = ctx.createGain();
        masterGain.gain.value = this.muted ? 0 : this.volume;

        const compressor = ctx.createDynamicsCompressor();
        compressor.threshold.setValueAtTime(-10, ctx.currentTime);
        compressor.knee.setValueAtTime(12, ctx.currentTime);
        compressor.ratio.setValueAtTime(8, ctx.currentTime);
        compressor.attack.setValueAtTime(0.002, ctx.currentTime);
        compressor.release.setValueAtTime(0.08, ctx.currentTime);

        masterGain.connect(compressor);
        compressor.connect(ctx.destination);

        // Pre-allocate short reusable mono white-noise buffer (160ms)
        const sampleCount = Math.max(1, Math.floor(ctx.sampleRate * 0.16));
        const noiseBuffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
        const data = noiseBuffer.getChannelData(0);
        for (let i = 0; i < sampleCount; i++) {
          data[i] = Math.random() * 2 - 1;
        }

        this.ctx = ctx;
        this.masterGain = masterGain;
        this.compressor = compressor;
        this.noiseBuffer = noiseBuffer;
      } catch {
        return null;
      }
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {
        // Ignore resume rejection if outside user gesture
      });
    }

    return this.ctx;
  }

  private jitterFreq(freq: number): number {
    // ±3.5% organic pitch variation to prevent ear fatigue
    const factor = 1 + (Math.random() * 2 - 1) * 0.035;
    return freq * factor;
  }

  private computeMassBaseFreq(sizeBytes?: number): number {
    const safeBytes = Math.max(1024, sizeBytes ?? 32768);
    const massFactor = clamp(Math.log10(safeBytes) / 8.5, 0.35, 1.0);
    // Light files (~0.35) -> bright ~3150Hz; Heavy 100MB+ PSDs (~1.0) -> deeper ~2450Hz
    const norm = (massFactor - 0.35) / (1.0 - 0.35);
    const base = 3150 - norm * (3150 - 2450);
    return this.jitterFreq(base);
  }

  private createVoiceOutput(pan: number): AudioNode | null {
    if (!this.ctx || !this.masterGain) return null;
    const clampedPan = clamp(pan, -0.8, 0.8);
    if (typeof this.ctx.createStereoPanner === 'function') {
      const panner = this.ctx.createStereoPanner();
      panner.pan.setValueAtTime(clampedPan, this.ctx.currentTime);
      panner.connect(this.masterGain);
      return panner;
    }
    return this.masterGain;
  }

  /**
   * Core modal glass sphere strike:
   * - 3.5ms Hertzian bandpass white-noise clink + 3ms sine pitch-drop impulse
   * - 3 parallel inharmonic glass sphere modes at [1.0, 1.52, 2.19] * baseFreq
   */
  public strikeGlassSphere(
    time: number,
    baseFreq: number,
    gain: number,
    pan: number,
    decayScale = 1.0
  ): void {
    if (this.muted || gain <= 0.0001) return;
    const ctx = this.unlock();
    if (!ctx || !this.masterGain || !this.noiseBuffer) return;

    const voiceOut = this.createVoiceOutput(pan);
    if (!voiceOut) return;

    const nyquist = ctx.sampleRate * 0.5;
    const t0 = Math.max(ctx.currentTime, time);

    // 1A. Hertzian Contact Transient: 3.5ms bandpass white-noise burst
    const noiseSrc = ctx.createBufferSource();
    noiseSrc.buffer = this.noiseBuffer;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(clamp(baseFreq * 1.65, 220, nyquist * 0.9), t0);
    bp.Q.setValueAtTime(3.4, t0);

    const noiseGain = ctx.createGain();
    noiseGain.gain.setValueAtTime(Math.max(0.0001, gain * 0.55), t0);
    noiseGain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.0038);

    noiseSrc.connect(bp);
    bp.connect(noiseGain);
    noiseGain.connect(voiceOut);
    noiseSrc.start(t0);
    noiseSrc.stop(t0 + 0.01);

    // 1B. 3ms Sine Pitch-Drop Contact Impulse (baseFreq * 1.9 -> baseFreq * 0.8)
    const clickOsc = ctx.createOscillator();
    clickOsc.type = 'sine';
    clickOsc.frequency.setValueAtTime(clamp(baseFreq * 1.9, 200, nyquist * 0.92), t0);
    clickOsc.frequency.exponentialRampToValueAtTime(
      clamp(baseFreq * 0.8, 120, nyquist * 0.9),
      t0 + 0.003
    );

    const clickGain = ctx.createGain();
    clickGain.gain.setValueAtTime(Math.max(0.0001, gain * 0.42), t0);
    clickGain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.0036);

    clickOsc.connect(clickGain);
    clickGain.connect(voiceOut);
    clickOsc.start(t0);
    clickOsc.stop(t0 + 0.008);

    // 2. Three Parallel Inharmonic Glass Sphere Resonance Modes
    const modeRatios = [1.0, 1.52, 2.19];
    const modeGains = [1.0, 0.42, 0.18];
    const modeDecays = [0.062, 0.038, 0.022];

    for (let i = 0; i < modeRatios.length; i++) {
      const freq = baseFreq * modeRatios[i];
      if (freq >= nyquist * 0.94) continue;

      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t0);

      const modeDecay = Math.max(0.006, modeDecays[i] * decayScale);
      const peakGain = Math.max(0.0001, gain * modeGains[i]);

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, t0);
      env.gain.linearRampToValueAtTime(peakGain, t0 + 0.0008);
      env.gain.exponentialRampToValueAtTime(0.0001, t0 + modeDecay);

      osc.connect(env);
      env.connect(voiceOut);
      osc.start(t0);
      osc.stop(t0 + modeDecay + 0.014);
    }
  }

  /**
   * 1. Aim Roll: Throttled (>= 38ms cooldown) glass roll + aluminum detent click.
   */
  public playAimRoll(panNormalized: number): void {
    if (this.muted) return;
    const nowMs = performance.now();
    if (nowMs - this.lastAimRollMs < 38) return;
    this.lastAimRollMs = nowMs;

    const ctx = this.unlock();
    if (!ctx) return;
    const t0 = ctx.currentTime;

    this.strikeGlassSphere(t0, this.jitterFreq(3600), 0.05, panNormalized, 0.28);

    // Subtle precision aluminum detent tick
    const voiceOut = this.createVoiceOutput(panNormalized);
    if (!voiceOut) return;
    const detentOsc = ctx.createOscillator();
    detentOsc.type = 'triangle';
    detentOsc.frequency.setValueAtTime(this.jitterFreq(1850), t0);
    detentOsc.frequency.exponentialRampToValueAtTime(980, t0 + 0.008);

    const detentGain = ctx.createGain();
    detentGain.gain.setValueAtTime(0.02, t0);
    detentGain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.011);

    detentOsc.connect(detentGain);
    detentGain.connect(voiceOut);
    detentOsc.start(t0);
    detentOsc.stop(t0 + 0.016);
  }

  /**
   * 2. Plunger Launch: Taut low-mid spring release thump (145Hz -> 68Hz in 45ms) + 90ms airy whoosh.
   */
  public playPlungerLaunch(panNormalized: number, sizeBytes?: number): void {
    if (this.muted) return;
    const ctx = this.unlock();
    if (!ctx || !this.noiseBuffer) return;
    const t0 = ctx.currentTime;

    // Low-mid spring release thump
    const thumpOut = this.createVoiceOutput(panNormalized * 0.35);
    if (thumpOut) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(145, t0);
      osc.frequency.exponentialRampToValueAtTime(68, t0 + 0.045);

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.001, t0);
      env.gain.linearRampToValueAtTime(0.18, t0 + 0.003);
      env.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.062);

      osc.connect(env);
      env.connect(thumpOut);
      osc.start(t0);
      osc.stop(t0 + 0.075);
    }

    // Brief 90ms airy filtered noise whoosh
    const whooshOut = this.createVoiceOutput(panNormalized * 0.6);
    if (whooshOut) {
      const noiseSrc = ctx.createBufferSource();
      noiseSrc.buffer = this.noiseBuffer;

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(1050, t0);
      filter.frequency.exponentialRampToValueAtTime(2250, t0 + 0.088);
      filter.Q.setValueAtTime(1.7, t0);

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.001, t0);
      env.gain.linearRampToValueAtTime(0.055, t0 + 0.016);
      env.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.09);

      noiseSrc.connect(filter);
      filter.connect(env);
      env.connect(whooshOut);
      noiseSrc.start(t0);
      noiseSrc.stop(t0 + 0.105);
    }

    // Subtle plunger-on-marble release kiss
    const kissFreq = this.computeMassBaseFreq(sizeBytes) * 0.92;
    this.strikeGlassSphere(t0, kissFreq, 0.055, panNormalized * 0.2, 0.32);
  }

  /**
   * 3. Target Pocket Impact: Crystalline mass-aware impact + 24ms settle clink.
   *    Steps pitch up by 1.06^comboStep (max 6) on Shift multi-tag shots.
   */
  public playTargetPocket(panNormalized: number, sizeBytes?: number, comboStep = 0): void {
    if (this.muted) return;
    const ctx = this.unlock();
    if (!ctx) return;

    const t0 = ctx.currentTime;
    const comboMult = Math.pow(1.06, Math.min(Math.max(0, comboStep), 6));
    const baseFreq = this.computeMassBaseFreq(sizeBytes) * comboMult;

    this.strikeGlassSphere(t0, baseFreq, 0.22, panNormalized, 1.0);
    this.strikeGlassSphere(t0 + 0.024, baseFreq * 1.03, 0.08, panNormalized, 0.56);
  }

  /**
   * 4. Magazine Cascade: 2 to 3 micro glass-on-glass taps (+45ms, +74ms, +96ms)
   *    as queued marbles roll up and kiss the chamber ring.
   */
  public playMagazineCascade(remainingCount: number): void {
    if (this.muted || remainingCount <= 0) return;
    const ctx = this.unlock();
    if (!ctx) return;

    const t0 = ctx.currentTime;
    const taps: Array<{ delay: number; freq: number; gain: number; decay: number }> = [
      { delay: 0.045, freq: 2950, gain: 0.11, decay: 0.56 },
      { delay: 0.074, freq: 3180, gain: 0.065, decay: 0.46 },
      { delay: 0.096, freq: 3360, gain: 0.035, decay: 0.38 },
    ];

    const count = remainingCount >= 3 ? 3 : remainingCount === 2 ? 2 : 1;
    for (let i = 0; i < count; i++) {
      const tap = taps[i];
      this.strikeGlassSphere(t0 + tap.delay, this.jitterFreq(tap.freq), tap.gain, 0, tap.decay);
    }
  }

  /**
   * 5A. Trash Clunk: Left-panned glass strike + damped hollow metallic bin resonance (320Hz, 130ms).
   */
  public playTrashClunk(): void {
    if (this.muted) return;
    const ctx = this.unlock();
    if (!ctx) return;

    const t0 = ctx.currentTime;
    const pan = -0.75;

    this.strikeGlassSphere(t0, this.jitterFreq(2350), 0.16, pan, 0.7);

    const voiceOut = this.createVoiceOutput(pan);
    if (!voiceOut) return;

    const binStart = t0 + 0.012;
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(320, binStart);
    osc.frequency.exponentialRampToValueAtTime(225, binStart + 0.13);

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(340, binStart);
    bp.Q.setValueAtTime(2.6, binStart);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.001, binStart);
    env.gain.linearRampToValueAtTime(0.18, binStart + 0.004);
    env.gain.exponentialRampToValueAtTime(0.0001, binStart + 0.13);

    osc.connect(bp);
    bp.connect(env);
    env.connect(voiceOut);
    osc.start(binStart);
    osc.stop(binStart + 0.145);
  }

  /**
   * 5B. Undo Chime: Clean 2-note ascending crystalline double-tap (2600Hz -> 3350Hz).
   */
  public playUndoChime(): void {
    if (this.muted) return;
    const ctx = this.unlock();
    if (!ctx) return;

    const t0 = ctx.currentTime;
    this.strikeGlassSphere(t0, this.jitterFreq(2600), 0.13, -0.14, 0.85);
    this.strikeGlassSphere(t0 + 0.068, this.jitterFreq(3350), 0.15, 0.14, 0.95);
  }

  /**
   * 5C. Queue Complete: Subtle 3-marble harmonic chord arpeggio when magazine hits [0].
   */
  public playQueueComplete(): void {
    if (this.muted) return;
    const ctx = this.unlock();
    if (!ctx) return;

    const t0 = ctx.currentTime;
    this.strikeGlassSphere(t0, this.jitterFreq(2460), 0.13, -0.35, 1.35);
    this.strikeGlassSphere(t0 + 0.085, this.jitterFreq(3080), 0.14, 0.0, 1.45);
    this.strikeGlassSphere(t0 + 0.175, this.jitterFreq(3690), 0.15, 0.35, 1.7);
  }
}

export const marbleAudio = new MarbleAudioEngine();
