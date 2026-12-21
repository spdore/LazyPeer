import {createHash} from 'node:crypto';
import {realpathSync, statSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createHttpServer} from './http-server.js';
import {json} from './http-response.js';
import {prewarmStaticAssets, serveStatic, tryServeStaticFast} from './static-files.js';
import {attachStreaming} from './streaming.js';
import {transcribe, transcriptionConfigured} from './transcription.js';
import {serveTeleaiTransfer, transferPath} from './teleai.js';
import {Workbench} from './workbench.js';

const versionFiles = ['../public/index.html', '../public/workbench.css', './index.js'].map(
  relative => ({relative, url: new URL(relative, import.meta.url)})
);
let serviceDraining = false;
let cachedVersion = null;
let cachedVersionUntil = 0;

export function currentAppVersion(env = process.env) {
  if (env.LAZYPEER_BUILD_ID) return String(env.LAZYPEER_BUILD_ID);
  const now = Date.now();
  if (cachedVersion && now < cachedVersionUntil) return cachedVersion;
  const hash = createHash('sha256');
  for (const file of versionFiles) {
    try {
      const info = statSync(file.url);
      hash.update(file.relative + ':' + info.size + ':' + Math.floor(info.mtimeMs) + ';');
    } catch {}
  }
  cachedVersion = hash.digest('hex').slice(0, 12);
  cachedVersionUntil = now + 2000;
  return cachedVersion;
}

async function summarize() {
  return json({error: '指定接口的总结能力尚未接入'}, 503);
}

function withVersionHeader(response, version) {
  if (response?.headers) response.headers.set('X-App-Version', version);
  return response;
}

export async function handleRequest(request, env = process.env, workbench) {
  const {pathname, origin} = new URL(request.url);
  const version = currentAppVersion(env);
  if (pathname === '/health') {
    if (serviceDraining) return json({ok: false, draining: true, version}, 503);
    return json({ok: true, version, transcriptionConfigured: transcriptionConfigured(env)});
  }
  if (pathname === '/api/version' && request.method === 'GET') {
    return withVersionHeader(json({version, draining: serviceDraining}), version);
  }
  if (pathname.startsWith(transferPath)) return serveTeleaiTransfer(request, pathname);
  if (pathname.startsWith('/api/')) {
    if (request.headers.get('origin') && request.headers.get('origin') !== origin) return json({error: '请求来源无效'}, 403);
    if (pathname.startsWith('/api/admin/')) return withVersionHeader(workbench ? await workbench.analytics.route(request) : json({error: '统计服务尚未启动'}, 503), version);
    if (pathname.startsWith('/api/vocabulary') || pathname === '/api/visit' || pathname === '/api/session' || pathname === '/api/jobs' || pathname.startsWith('/api/jobs/')) {
      return withVersionHeader(workbench ? await workbench.route(request) : json({error: '任务服务尚未启动'}, 503), version);
    }
    if (pathname === '/api/transcribe' && workbench) return withVersionHeader(json({error: '页面已更新，请刷新后重新提交文件'}, 426), version);
    if (request.method !== 'POST') return json({error: '请求方式不支持'}, 405);
    if (pathname === '/api/transcribe') return withVersionHeader(await transcribe(request, env), version);
    if (pathname === '/api/summary') return withVersionHeader(await summarize(request, env), version);
    return json({error: '接口不存在'}, 404);
  }
  return serveStatic(request, pathname);
}

const isMainEntry = () => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return process.argv[1] === fileURLToPath(import.meta.url); }
};

if (isMainEntry()) {
  const workbench = new Workbench({
    directory: process.env.DATA_DIRECTORY || fileURLToPath(new URL('../data/', import.meta.url)),
    env: process.env, recognize: transcribe,
  });
  workbench.start();
  const configured = transcriptionConfigured(process.env);
  const fastHandler = (incoming, outgoing, pathname) => {
    if (pathname === '/health') {
      const version = currentAppVersion(process.env);
      const body = serviceDraining
        ? Buffer.from(JSON.stringify({ok: false, draining: true, version}))
        : Buffer.from(JSON.stringify({ok: true, version, transcriptionConfigured: configured}));
      outgoing.writeHead(serviceDraining ? 503 : 200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Content-Length': String(body.length),
      });
      outgoing.end(incoming.method === 'HEAD' ? undefined : body);
      return true;
    }
    if (pathname === '/api/version') {
      const version = currentAppVersion(process.env);
      const body = Buffer.from(JSON.stringify({version, draining: serviceDraining}));
      outgoing.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-App-Version': version,
        'Content-Length': String(body.length),
      });
      outgoing.end(incoming.method === 'HEAD' ? undefined : body);
      return true;
    }
    if (pathname.startsWith('/api/') || pathname.startsWith(transferPath)) return false;
    return tryServeStaticFast(incoming, outgoing, pathname);
  };
  const server = createHttpServer(request => handleRequest(request, process.env, workbench), fastHandler);
  const wss = attachStreaming(server, workbench, process.env);
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '0.0.0.0';
  await prewarmStaticAssets();
  server.listen(port, host, () => console.log(`Lazy Peer is listening on ${host}:${port} (version ${currentAppVersion()})`));

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    serviceDraining = true;
    const timeoutMs = Number(process.env.GRACEFUL_SHUTDOWN_MS || 120000);
    console.log(`Received ${signal}, draining active requests, streams (${wss.activeSessions()}), and jobs...`);
    wss.beginDrain();
    const serverClosed = new Promise(resolve => server.close(() => resolve()));
    await Promise.all([
      Promise.race([serverClosed, new Promise(resolve => setTimeout(resolve, timeoutMs))]),
      wss.waitForDrain(timeoutMs),
      workbench.gracefulClose(timeoutMs),
    ]);
    console.log('Lazy Peer drained cleanly.');
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}
