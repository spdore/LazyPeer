class LivePCM extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const requested = Number(options?.processorOptions?.frameSamples);
    this.frameSamples = Number.isInteger(requested) && requested >= 160 && requested <= 3200 ? requested : 1600;
    this.ratio = sampleRate / 16000;
    this.phase = 0;
    this.sum = 0;
    this.buffer = new Int16Array(this.frameSamples);
    this.offset = 0;
    this.paused = false;
    this.port.onmessage = event => {
      if (event.data.type === 'pause') this.paused = event.data.value;
      if (event.data.type === 'flush') this.flush();
    };
  }
  flush() {
    if (!this.offset) return;
    const out = this.offset === this.frameSamples ? this.buffer : this.buffer.subarray(0, this.offset);
    const frame = new Int16Array(out);
    this.offset = 0;
    this.port.postMessage(frame.buffer, [frame.buffer]);
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    const ratio = this.ratio;
    const paused = this.paused;
    const frameSamples = this.frameSamples;
    const buffer = this.buffer;
    for (let i = 0; i < input.length; i++) {
      const sample = paused ? 0 : input[i];
      let remaining = 1;
      while (remaining > 0) {
        const take = remaining < ratio - this.phase ? remaining : ratio - this.phase;
        this.sum += sample * take;
        this.phase += take;
        remaining -= take;
        if (this.phase >= ratio - 1e-8) {
          const v = this.sum / ratio;
          const clamped = v > 1 ? 1 : v < -1 ? -1 : v;
          buffer[this.offset++] = Math.round(clamped * 32767);
          this.phase = 0;
          this.sum = 0;
          if (this.offset >= frameSamples) this.flush();
        }
      }
    }
    return true;
  }
}
registerProcessor('live-pcm', LivePCM);
