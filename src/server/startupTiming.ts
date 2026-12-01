type Detail = Record<string, string | number | undefined>;

class StartupTiming {
  private phase = 'boot';
  private readonly started = performance.now();
  pending = true;

  mark(phase: string, detail: Detail = {}) {
    if (!this.pending) return;
    this.phase = phase;
    this.emit('starting', detail);
  }

  ready() {
    if (!this.pending) return;
    this.phase = 'first_frame_listening';
    this.emit('ready');
    this.pending = false;
  }

  failed() {
    if (!this.pending) return;
    this.emit('failed');
    this.pending = false;
  }

  private emit(state: 'starting' | 'ready' | 'failed', detail: Detail = {}) {
    console.log('LETOPIS_STARTUP ' + JSON.stringify({
      state, phase: this.phase, elapsedMs: rounded(performance.now() - this.started), ...detail,
    }));
  }
}

export const rounded = (ms: number) => Math.round(ms * 10) / 10;
export const startupTiming = process.env.LETOPIS_STARTUP_TIMING === '1' ? new StartupTiming() : undefined;
