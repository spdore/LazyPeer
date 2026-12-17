import {fileURLToPath} from 'node:url';
import {createHttpServer} from './http-server.js';
import {json} from './http-response.js';
import {serveStatic} from './static-files.js';
import {attachStreaming} from './streaming.js';
import {transcribe, transcriptionConfigured} from './transcription.js';
import {serveTeleaiTransfer, transferPath} from './teleai.js';
import {Workbench} from './workbench.js';

async function summarize() {
  return json({error: '指定接口的总结能力尚未接入'}, 503);
}

export async function handleRequest(request, env = process.env, workbench) {
  const {pathname, origin} = new URL(request.url);
  if (pathname === '/health') return json({ok: true, transcriptionConfigured: transcriptionConfigured(env)});
  if (pathname.startsWith(transferPath)) return serveTeleaiTransfer(request, pathname);
  if (pathname.startsWith('/api/')) {
    if (request.headers.get('origin') && request.headers.get('origin') !== origin) return json({error: '请求来源无效'}, 403);
    if (pathname.startsWith('/api/admin/')) return workbench ? workbench.analytics.route(request) : json({error: '统计服务尚未启动'}, 503);
    if (pathname.startsWith('/api/vocabulary') || pathname === '/api/visit' || pathname === '/api/session' || pathname === '/api/jobs' || pathname.startsWith('/api/jobs/')) {
      return workbench ? workbench.route(request) : json({error: '任务服务尚未启动'}, 503);
    }
    if (pathname === '/api/transcribe' && workbench) return json({error: '页面已更新，请刷新后重新提交文件'}, 426);
    if (request.method !== 'POST') return json({error: '请求方式不支持'}, 405);
    if (pathname === '/api/transcribe') return transcribe(request, env);
    if (pathname === '/api/summary') return summarize(request, env);
    return json({error: '接口不存在'}, 404);
  }
  return serveStatic(request, pathname);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const workbench = new Workbench({
    directory: process.env.DATA_DIRECTORY || fileURLToPath(new URL('../data/', import.meta.url)),
    env: process.env, recognize: transcribe,
  });
  workbench.start();
  const server = createHttpServer(request => handleRequest(request, process.env, workbench));
  attachStreaming(server,workbench,process.env);
  server.listen(Number(process.env.PORT || 8080), process.env.HOST || '0.0.0.0', () => console.log('Lazy Peer is listening'));
}
