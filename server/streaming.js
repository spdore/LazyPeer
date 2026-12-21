import {WebSocketServer, WebSocket} from 'ws';
import {createHash, randomUUID} from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import {liveUrl, teleaiHeaders} from './teleai.js';

const liveBackpressureBytes = 64000;
const maxPreReadyFrames = 60; // Up to 600ms @ 10ms frames buffered server-side
const dnsCacheTtlMs = 60_000;
const probeTimeoutMs = 800;
const standbyMaxAgeMs = 25_000;
const standbyRetryDelayMs = 5_000;

export function streamingUpstream(env) {
  if (env.TELEAI_API_KEY) return {url: liveUrl, headers: teleaiHeaders(env)};
  if (!env.SILICONFLOW_TRANSCRIPTION_API_KEY) return null;
  return {
    url: env.STREAMING_ASR_URL || 'wss://fnt0ndwp9a.fn.6scloud.com/v1/llm-asr',
    headers: {Authorization: 'Bearer ' + env.SILICONFLOW_TRANSCRIPTION_API_KEY},
  };
}

export function packet(type, sequence, payload) {
  const isJson = type === 1 || type === 4;
  const header = (0x11 << 24) | (((type << 4) | (isJson ? 1 : 0)) << 16);
  if (payload === undefined) {
    const frame = Buffer.allocUnsafe(12);
    frame.writeUInt32BE(header, 0);
    frame.writeUInt32BE(sequence, 4);
    frame.writeUInt32BE(0, 8);
    return frame;
  }
  if (isJson) {
    const text = JSON.stringify(payload);
    const length = Buffer.byteLength(text, 'utf8');
    const frame = Buffer.allocUnsafe(12 + length);
    frame.writeUInt32BE(header, 0);
    frame.writeUInt32BE(sequence, 4);
    frame.writeUInt32BE(length, 8);
    frame.write(text, 12, 'utf8');
    return frame;
  }
  const source = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const frame = Buffer.allocUnsafe(12 + source.length);
  frame.writeUInt32BE(header, 0);
  frame.writeUInt32BE(sequence, 4);
  frame.writeUInt32BE(source.length, 8);
  source.copy(frame, 12);
  return frame;
}

function tuneSocket(socket) {
  if (!socket || socket.destroyed) return;
  socket.setNoDelay?.(true);
  socket.setKeepAlive?.(true, 15_000);
}

function rankAddressesByRtt(addresses, port, onRanked) {
  if (!addresses || addresses.length <= 1) return;
  const results = [];
  let remaining = addresses.length;
  for (const entry of addresses) {
    const start = performance.now();
    const sock = net.connect({host: entry.address, port});
    sock.unref?.();
    let settled = false;
    const finish = rtt => {
      if (settled) return;
      settled = true;
      sock.destroy();
      results.push({entry, rtt});
      if (--remaining === 0) {
        results.sort((a, b) => a.rtt - b.rtt);
        onRanked(results.map(r => r.entry));
      }
    };
    sock.setTimeout(probeTimeoutMs);
    sock.once('connect', () => finish(performance.now() - start));
    sock.once('timeout', () => finish(Infinity));
    sock.once('error', () => finish(Infinity));
  }
}

function createCachedLookup(hostname, port = 443) {
  if (!hostname || net.isIP(hostname)) return undefined;
  let cached = null;
  let refreshing = false;

  const refresh = (cb) => {
    if (refreshing && !cb) return;
    refreshing = true;
    dns.lookup(hostname, {all: true, family: 4}, (error, addresses) => {
      refreshing = false;
      if (!error && addresses?.length) {
        cached = {addresses, expiresAt: Date.now() + dnsCacheTtlMs};
        rankAddressesByRtt(addresses, port, ranked => {
          if (cached) cached.addresses = ranked;
        });
      }
      if (cb) {
        if (error || !addresses?.length) return cb(error || Error('DNS lookup returned no addresses'));
        cb(null, addresses[0].address, addresses[0].family);
      }
    });
  };

  // Pre-warm DNS and rank IPs by TCP RTT so the first session picks the fastest node.
  refresh();

  return (host, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'object' && options ? options : {};
    if (host !== hostname) return dns.lookup(host, opts, cb);
    if (cached && cached.addresses.length) {
      if (Date.now() >= cached.expiresAt) refresh();
      if (opts.all) return process.nextTick(cb, null, cached.addresses);
      const best = cached.addresses[0];
      return process.nextTick(cb, null, best.address, best.family);
    }
    if (opts.all) return dns.lookup(host, opts, cb);
    refresh(cb);
  };
}

function createUpstreamTransport(configuration) {
  if (!configuration) return {options: {}, preconnect: false};
  let parsed;
  try { parsed = new URL(configuration.url); } catch { return {options: {}, preconnect: false}; }
  const port = Number(parsed.port) || (parsed.protocol === 'wss:' ? 443 : 80);
  const lookup = createCachedLookup(parsed.hostname, port);
  const options = {};
  if (parsed.protocol === 'wss:') {
    // Reuse TLS session tickets across WebSocket upgrades while leaving sockets unpooled.
    options.agent = new https.Agent({
      keepAlive: false,
      maxCachedSessions: 16,
      timeout: 15_000,
      ...(lookup ? {lookup} : {}),
    });
  } else if (lookup) {
    options.lookup = lookup;
  }
  return {options, preconnect: parsed.protocol === 'wss:'};
}

const sendPlain = {compress: false};
const sendBinary = {binary: true, compress: false};
const MSG_LISTENING = JSON.stringify({type: 'status', status: 'listening'});
const MSG_FINISHED = JSON.stringify({type: 'status', status: 'finished'});
const MSG_ERR_UNFINISHED = JSON.stringify({type: 'error', message: '部分片段未返回润色结果，录音已保留，可提交完整转写。'});

function extractPathname(url) {
  const raw = url || '/';
  const q = raw.indexOf('?');
  return q === -1 ? raw : raw.slice(0, q);
}

export function attachStreaming(server, workbench, env) {
  const wss = new WebSocketServer({noServer: true, maxPayload: 16384, perMessageDeflate: false});
  const owners = new Set();
  let draining = false;
  const drainWaiters = new Set();
  const notifyDrain = () => {
    if (!owners.size) {
      for (const resolve of drainWaiters) resolve();
      drainWaiters.clear();
    }
  };
  wss.activeSessions = () => owners.size;
  const configuration = streamingUpstream(env);
  const transport = createUpstreamTransport(configuration);
  const preconnectEnabled = Boolean(configuration && transport.preconnect && env.STREAMING_PRECONNECT !== '0');
  let standby = null;
  let standbyTimer = null;
  let standbyRetry = null;

  const openUpstream = () => new WebSocket(configuration.url, {
    headers: configuration.headers,
    handshakeTimeout: 15000,
    maxPayload: 1024 * 1024,
    perMessageDeflate: false,
    ...transport.options,
  });

  const disposeStandby = () => {
    clearTimeout(standbyTimer);
    clearTimeout(standbyRetry);
    standbyTimer = null;
    standbyRetry = null;
    const old = standby;
    standby = null;
    if (old) {
      old.removeAllListeners();
      old.on('error', () => {});
      old.terminate();
    }
  };

  const warmStandby = () => {
    // Do not compete with active sessions for single-connection-per-key upstream quotas.
    if (!preconnectEnabled || draining || standby || owners.size > 0) return;
    const socket = openUpstream();
    const createdAt = Date.now();
    standby = socket;
    standby._lpCreatedAt = createdAt;
    socket.on('upgrade', () => tuneSocket(socket._socket));
    socket.on('open', () => {
      if (standby !== socket) return;
      tuneSocket(socket._socket);
      standbyTimer = setTimeout(() => {
        if (standby === socket) {
          disposeStandby();
          warmStandby();
        }
      }, standbyMaxAgeMs);
      standbyTimer.unref?.();
    });
    const onDrop = () => {
      if (standby !== socket) return;
      disposeStandby();
      if (!draining && owners.size === 0) {
        standbyRetry = setTimeout(warmStandby, standbyRetryDelayMs);
        standbyRetry.unref?.();
      }
    };
    socket.on('error', onDrop);
    socket.on('close', onDrop);
  };

  const acquireUpstream = () => {
    const candidate = standby;
    if (candidate && candidate.readyState === WebSocket.OPEN && (Date.now() - (candidate._lpCreatedAt || 0)) < standbyMaxAgeMs) {
      clearTimeout(standbyTimer);
      standbyTimer = null;
      standby = null;
      candidate.removeAllListeners();
      return {socket: candidate, preconnected: true};
    }
    if (candidate) disposeStandby();
    return {socket: openUpstream(), preconnected: false};
  };

  if (preconnectEnabled) warmStandby();

  wss.beginDrain = () => { draining = true; disposeStandby(); };
  wss.on('close', disposeStandby);
  wss.waitForDrain = (timeoutMs = 120000) => {
    draining = true;
    disposeStandby();
    if (!owners.size) return Promise.resolve();
    return Promise.race([
      new Promise(resolve => drainWaiters.add(resolve)),
      new Promise(resolve => setTimeout(resolve, timeoutMs)),
    ]);
  };

  server.on('upgrade', (req, socket, head) => {
    if (extractPathname(req.url) !== '/api/live-transcription') {
      socket.destroy();
      return;
    }
    if (draining) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    const origin = req.headers.origin;
    const expected = (req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http') + '://' + req.headers.host;
    const token = req.headers.cookie?.match(/(?:^|;\s*)lp_guest=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
    const owner = token && createHash('sha256').update(token).digest('hex');
    const valid = owner && workbench.db.prepare('SELECT id FROM visitors WHERE id=?').get(owner);
    if (origin !== expected || !valid || !configuration || owners.has(owner) || owners.size >= 4) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    tuneSocket(socket);
    owners.add(owner);

    wss.handleUpgrade(req, socket, head, client => {
      const startedAt = performance.now();
      let sequence = 1, ready = false, ended = false, closed = false;
      let upstreamOpenMs = null, readyMs = null, firstAudioMs = null, firstTextMs = null;
      const id = randomUUID(), pending = new Set(), hotwords = workbench.vocabulary?.(owner) || [];
      const preReadyFrames = [];
      const {socket: upstream, preconnected} = acquireUpstream();
      const sendRaw = payload => {
        if (client.readyState === WebSocket.OPEN) client.send(payload, sendPlain);
      };
      const send = data => sendRaw(JSON.stringify(data));
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearTimeout(timeout);
        clearTimeout(readyTimeout);
        clearTimeout(endTimeout);
        owners.delete(owner);
        console.info(JSON.stringify({
          event: 'streaming_session_timing',
          request: id,
          preconnected,
          upstreamOpenMs,
          readyMs,
          firstAudioMs,
          firstTextMs,
          totalMs: Math.round(performance.now() - startedAt),
        }));
        upstream.terminate();
        if (client.isPaused) client.resume();
        if (client.readyState === WebSocket.OPEN) client.close(1000);
        notifyDrain();
        if (preconnectEnabled && !draining && owners.size === 0) setImmediate(warmStandby);
      };
      const fail = message => { send({type: 'error', message}); cleanup(); };
      const sendAudio = data => {
        const len = data.length;
        if ((len & 1) || len > 6400) {
          console.warn(JSON.stringify({event: 'streaming_frame_invalid', request: id, bytes: len}));
          fail('实时音频格式异常，录音仍会保留。');
          return;
        }
        if (firstAudioMs === null) firstAudioMs = Math.round(performance.now() - startedAt);
        upstream.send(packet(2, sequence++, data), sendBinary, error => {
          if (error || closed) return;
          if (client.isPaused && upstream.bufferedAmount < liveBackpressureBytes) client.resume();
        });
        if (!client.isPaused && upstream.bufferedAmount >= liveBackpressureBytes) {
          client.pause();
          console.info(JSON.stringify({event: 'streaming_backpressure', request: id, bufferedBytes: upstream.bufferedAmount}));
        }
      };
      const timeout = setTimeout(() => fail('已达到实时识别时长上限，录音仍会保留。'), 3600 * 1000);
      const readyTimeout = setTimeout(() => fail('实时识别连接超时，录音仍在继续，可结束后提交转写。'), 20000);
      let endTimeout;

      const sendConfig = () => {
        tuneSocket(upstream._socket);
        upstreamOpenMs = Math.round(performance.now() - startedAt);
        upstream.send(packet(1, sequence++, {
          req_id: id,
          audio: {format: 'pcm', sample_rate: 16000, num_channels: 1, bit_depth: 16},
          option: {smart_level: 1, enable_dialect_trans: true},
          ...(hotwords.length ? {context: {hotwords}} : {}),
        }), sendBinary);
      };

      upstream.on('upgrade', () => tuneSocket(upstream._socket));
      if (preconnected && upstream.readyState === WebSocket.OPEN) {
        sendConfig();
      } else {
        upstream.on('open', sendConfig);
      }
      upstream.on('message', data => {
        let value;
        try { value = JSON.parse(data.toString()); } catch { fail('实时识别返回格式异常，录音仍会保留。'); return; }
        if (value.code !== 10000) {
          console.warn(JSON.stringify({event: 'streaming_error', request: id, code: value.code}));
          fail('实时识别服务暂时不可用，录音仍在继续。');
          return;
        }
        const status = value.res_status;
        if (status === 'ready') {
          ready = true;
          readyMs = Math.round(performance.now() - startedAt);
          clearTimeout(readyTimeout);
          // Flush any audio frames already waiting on the server in the same microsecond as ready
          // (eliminates an entire browser <-> server RTT on startup).
          if (preReadyFrames.length) {
            for (const buffered of preReadyFrames) {
              if (closed || ended) break;
              sendAudio(buffered);
            }
            preReadyFrames.length = 0;
          }
          sendRaw(MSG_LISTENING);
        }
        const segments = value.result?.segments;
        if (segments?.length) {
          let paragraphIds;
          if (status === 'paragraph') {
            paragraphIds = [];
            for (const s of segments) {
              if (Number.isInteger(s.sn) && (s.smart_text?.trim() || s.refined_text?.trim() || s.raw_text?.trim())) {
                paragraphIds.push(s.sn);
              }
            }
          }
          for (const segment of segments) {
            if (!Number.isInteger(segment.sn)) continue;
            if (status === 'paragraph') {
              const text = segment.smart_text?.trim() ? segment.smart_text : segment.refined_text || segment.raw_text;
              if (text?.trim()) {
                if (firstTextMs === null) firstTextMs = Math.round(performance.now() - startedAt);
                pending.delete(segment.sn);
                send({type: 'final', id: segment.sn, text, paragraphIds});
              }
            } else if (status === 'speech_begin' || status === 'partial' || status === 'speech_end') {
              const text = segment.refined_text || segment.raw_text;
              if (text?.trim()) {
                if (firstTextMs === null) firstTextMs = Math.round(performance.now() - startedAt);
                pending.add(segment.sn);
                send({type: 'partial', id: segment.sn, text});
              }
            }
          }
        }
        if (status === 'eos') {
          sendRaw(pending.size ? MSG_ERR_UNFINISHED : MSG_FINISHED);
          cleanup();
        }
      });
      upstream.on('error', () => fail('实时识别连接中断，录音仍在继续，可结束后提交转写。'));
      upstream.on('close', () => {
        if (!closed) fail(ended ? '最后一句暂未确认，录音已保留。' : '实时识别连接断开，录音仍在继续。');
      });
      client.on('message', (data, binary) => {
        if (binary) {
          if (ended || closed) return;
          if (ready) {
            sendAudio(data);
            return;
          }
          const len = data.length;
          if ((len & 1) || len > 6400) {
            console.warn(JSON.stringify({event: 'streaming_frame_invalid', request: id, bytes: len}));
            fail('实时音频格式异常，录音仍会保留。');
            return;
          }
          if (preReadyFrames.length >= maxPreReadyFrames) preReadyFrames.shift();
          preReadyFrames.push(data);
          return;
        }
        let command;
        try { command = JSON.parse(data.toString()); } catch { return; }
        if (command.type === 'end' && !ended) {
          ended = true;
          if (!ready) { cleanup(); return; }
          upstream.send(packet(8, sequence++), sendBinary);
          endTimeout = setTimeout(() => fail('最后一句等待超时，录音已保留，可提交完整转写。'), 30000);
        }
      });
      client.on('close', cleanup);
      client.on('error', cleanup);
    });
  });
  return wss;
}
