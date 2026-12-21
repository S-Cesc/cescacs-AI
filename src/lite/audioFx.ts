/**
 * Minimal Web Audio API synthesizer for subtle board feedback (no external audio assets).
 */
export class LiteAudioFx {
  private ctx: AudioContext | null = null;
  public enabled = true;

  private ensureContext(): AudioContext | null {
    if (!this.enabled || typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  private beep(freq: number, durationSec: number, gainPeak = 0.06, type: OscillatorType = 'sine'): void {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + durationSec + 0.01);
  }

  public playMove(): void {
    this.beep(390, 0.075, 0.045, 'triangle');
  }

  public playCapture(): void {
    this.beep(260, 0.095, 0.065, 'triangle');
  }

  public playCheck(): void {
    this.beep(560, 0.12, 0.06, 'sine');
  }

  public playCheckmate(): void {
    this.beep(440, 0.14, 0.065, 'sine');
    window.setTimeout(() => this.beep(660, 0.22, 0.065, 'sine'), 110);
  }
}
