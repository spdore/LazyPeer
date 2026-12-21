class LivePCM extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const requested = Number(options?.processorOptions?.frameSamples);
    this.frameSamples = Number.isInteger(requested) && requested >= 160 && requested <= 3200 ? requested : 1600;
    this.ratio = sampleRate / 16000;
    this.isRatio3 = sampleRate === 48000;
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
    if (this.offset === this.frameSamples) {
      // Zero-copy ownership transfer of the completed frame buffer.
      const transfer = this.buffer.buffer;
      this.buffer = new Int16Array(this.frameSamples);
      this.offset = 0;
      this.port.postMessage(transfer, [transfer]);
      return;
    }
    const frame = new Int16Array(this.buffer.subarray(0, this.offset));
    this.offset = 0;
    this.port.postMessage(frame.buffer, [frame.buffer]);
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    const paused = this.paused;
    const frameSamples = this.frameSamples;
    const len = input.length;

    if (this.isRatio3) {
      // Fast integer 3:1 downsampling path for 48kHz microphones (no float phase loop).
      let phase = this.phase | 0;
      let sum = this.sum;
      let offset = this.offset;
      let buffer = this.buffer;
      const scale = 32767 / 3;
      let i = 0;
      if (paused) {
        for (; i < len; i++) {
          if (++phase === 3) {
            buffer[offset++] = 0;
            phase = 0;
            if (offset === frameSamples) {
              this.offset = offset;
              this.flush();
              buffer = this.buffer;
              offset = 0;
            }
          }
        }
        this.phase = phase;
        this.sum = 0;
        this.offset = offset;
        return true;
      }
      if (phase) {
        while (i < len && phase < 3) {
          sum += input[i++];
          phase++;
        }
        if (phase === 3) {
          const scaled = sum * scale;
          buffer[offset++] = scaled > 32767 ? 32767 : scaled < -32767 ? -32767 : Math.round(scaled);
          phase = 0;
          sum = 0;
          if (offset === frameSamples) {
            this.offset = offset;
            this.flush();
            buffer = this.buffer;
            offset = 0;
          }
        }
      }
      for (; i + 2 < len; i += 3) {
        const scaled = (input[i] + input[i + 1] + input[i + 2]) * scale;
        buffer[offset++] = scaled > 32767 ? 32767 : scaled < -32767 ? -32767 : Math.round(scaled);
        if (offset === frameSamples) {
          this.offset = offset;
          this.flush();
          buffer = this.buffer;
          offset = 0;
        }
      }
      for (; i < len; i++) {
        sum += input[i];
        phase++;
      }
      this.phase = phase;
      this.sum = sum;
      this.offset = offset;
      return true;
    }

    const ratio = this.ratio;
    let buffer = this.buffer;
    for (let i = 0; i < len; i++) {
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
          if (this.offset >= frameSamples) {
            this.flush();
            buffer = this.buffer;
          }
        }
      }
    }
    return true;
  }
}
registerProcessor('live-pcm', LivePCM);
