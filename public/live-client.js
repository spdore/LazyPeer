import {LiveTranscriptWindow} from './live-transcript.js';

const FRAME_SAMPLES = 160; // 10ms @ 16kHz (320 bytes/frame)
const MAX_PREBUFFER_FRAMES = 60; // Up to 600ms buffered while upstream connects
const BACKPRESSURE_LIMIT = 64000;

export class LiveRecordingClient {
  constructor(options) {
    this.window = new LiveTranscriptWindow(options);
    this.running = false;
    this.generation = 0;
    this.prewarmed = false;
  }
  prewarm() {
    if (this.prewarmed) return;
    this.prewarmed = true;
    void fetch('/live-audio-worklet.js', {cache: 'no-cache'}).catch(() => { this.prewarmed = false; });
  }
  async start(stream) {
    this.abort();
    const generation = ++this.generation;
    this.running = true;
    this.window.start();

    const wsUrl = (location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/api/live-transcription';
    const socket = this.socket = new WebSocket(wsUrl);
    socket.binaryType = 'arraybuffer';
    let ready = false;
    let socketOpen = false;
    let pendingFrames = [];

    const sendFrame = data => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount >= BACKPRESSURE_LIMIT) {
        this.error('网络发送较慢，实时识别已停止，录音仍在继续。');
        return;
      }
      socket.send(data);
    };

    // Stream PCM frames to the server as soon as the WebSocket opens (without waiting for
    // upstream `ready`), so the server flushes audio on the exact microsecond `ready` arrives.
    socket.onopen = () => {
      if (generation !== this.generation) return;
      socketOpen = true;
      if (pendingFrames.length) {
        const buffered = pendingFrames;
        pendingFrames = [];
        for (const frame of buffered) sendFrame(frame);
      }
    };

    // Initialize AudioContext and AudioWorklet in parallel with WebSocket handshake
    // so capture starts immediately once the upstream reports ready.
    void (async () => {
      const context = this.context = new AudioContext({latencyHint: 'interactive'});
      await context.audioWorklet.addModule('/live-audio-worklet.js');
      if (generation !== this.generation) { void context.close(); return; }
      const source = this.source = context.createMediaStreamSource(stream);
      const node = this.node = new AudioWorkletNode(context, 'live-pcm', {
        channelCount: 1,
        channelCountMode: 'explicit',
        processorOptions: {frameSamples: FRAME_SAMPLES},
      });
      const gain = this.gain = context.createGain();
      gain.gain.value = 0;
      node.port.onmessage = event => {
        if (generation !== this.generation) return;
        if (ready || socketOpen) {
          sendFrame(event.data);
          return;
        }
        if (this.paused) return;
        pendingFrames.push(event.data);
        if (pendingFrames.length > MAX_PREBUFFER_FRAMES) pendingFrames.shift();
      };
      source.connect(node);
      node.connect(gain);
      gain.connect(context.destination);
      await context.resume();
      this.pause(this.paused || false);
    })().catch(() => {
      if (generation === this.generation) {
        this.error('当前浏览器无法开启实时识别，录音仍在继续，可结束后提交转写。');
      }
    });

    socket.onmessage = event => {
      let value;
      try { value = JSON.parse(event.data); } catch { return; }
      if (generation !== this.generation) return;
      if (value.type === 'status' && value.status === 'listening' && !ready) {
        ready = true;
        if (pendingFrames.length) {
          const buffered = pendingFrames;
          pendingFrames = [];
          for (const frame of buffered) sendFrame(frame);
        }
      }
      this.window.update(value);
    };
    socket.onerror = () => {
      if (generation !== this.generation) return;
      this.error('实时识别连接失败，录音仍在继续，可结束后提交转写。');
    };
    socket.onclose = () => {
      if (generation !== this.generation) return;
      if (this.running && this.window.state.status !== 'finished' && this.window.state.status !== 'error') {
        this.error('实时识别已断开，录音仍在继续。');
      }
      this.releaseAudio();
    };
  }
  pause(value) {
    this.paused = value;
    this.node?.port.postMessage({type: 'pause', value});
    if (this.running && this.window.state.status !== 'connecting' && this.window.state.status !== 'error' && this.window.state.status !== (value ? 'paused' : 'listening')) {
      this.window.update({type: 'status', status: value ? 'paused' : 'listening'});
    }
  }
  finish() {
    if (!this.running) return;
    this.running = false;
    this.window.active = false;
    this.window.update({type: 'status', status: 'finishing'});
    this.node?.port.postMessage({type: 'flush'});
    const generation = this.generation;
    setTimeout(() => {
      if (generation !== this.generation) return;
      if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({type: 'end'}));
      else this.window.finish();
      this.releaseAudio();
    }, 15);
  }
  releaseAudio() {
    this.source?.disconnect();
    this.node?.disconnect();
    this.gain?.disconnect();
    void this.context?.close().catch(() => {});
    this.source = this.node = this.gain = this.context = null;
  }
  error(message) {
    this.running = false;
    this.window.update({type: 'error', message});
    this.releaseAudio();
    this.socket?.close();
  }
  abort() {
    this.running = false;
    this.generation++;
    this.socket?.close();
    this.releaseAudio();
    this.paused = false;
  }
  show() { this.window.show(); }
}
