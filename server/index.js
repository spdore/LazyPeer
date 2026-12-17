import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Workbench} from './workbench.js';
import {normalizeHotwords} from './vocabulary.js';
import {attachStreaming} from './streaming.js';
import {request as httpsRequest} from 'node:https';

const publicDirectory = new URL('../public/', import.meta.url);
const htmlType = 'text/html; charset=utf-8';
const scriptType = 'text/javascript; charset=utf-8';
const stylesheetType = 'text/css; charset=utf-8';
const publicFiles = new Map([
  ['/', ['index.html', htmlType]],
  ['/index.html', ['index.html', htmlType]],
  ['/admin', ['admin.html', htmlType]],
  ['/logo.png', ['logo.png', 'image/png']],
  ...['workbench.css', 'admin.css'].map(file => ['/' + file, [file, stylesheetType]]),
  ...[
    'admin.js', 'recording.js', 'live-client.js', 'live-transcript.js',
    'live-audio-worklet.js', 'vocabulary.js', 'workbench/records.js',
    'workbench/editor.js', 'workbench/media.js', 'workbench/cloud.js',
    'workbench/submission.js', 'workbench/recording-page.js',
  ].map(file => ['/' + file, [file, scriptType]]),
]);
const transcriptionURL = 'https://fnn9wyp3ab.fn.6scloud.com/v1/audio/transcriptions';
const maxBytes = 26 * 1024 * 1024;

// Background recognition can take longer than fetch's default header timeout.
async function postRecognition(form, key, signal, timeoutMs, taskId, level) {
  const started=Date.now();
  const encoded = new Request(transcriptionURL, {method: 'POST', body: form});
  const bytes = Buffer.from(await encoded.arrayBuffer());
  return new Promise((resolve, reject) => {
    const request = httpsRequest(transcriptionURL, {
      method: 'POST', signal,
      headers: {Authorization: 'Bearer ' + key, 'Content-Type': encoded.headers.get('content-type'), 'Content-Length': bytes.length},
    }, response => {
      const headerMs=Date.now()-started;
      console.info(JSON.stringify({event:'asr_headers',job:taskId,level,httpStatus:response.statusCode,headerMs}));
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 20 * 1024 * 1024) request.destroy(Error('识别结果超过服务限制'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), {status: response.statusCode,headers:{'x-asr-upstream-status':String(response.statusCode),'x-asr-header-ms':String(headerMs),'x-asr-total-ms':String(Date.now()-started)}})));
    });
    request.setTimeout(timeoutMs, () => request.destroy(Error('识别服务长时间未响应')));
    request.on('error', error => reject(signal.aborted ? signal.reason : error));
    request.end(bytes);
  });
}

function json(value, status = 200) {
  return Response.json(value, {status, headers: {'Cache-Control': 'no-store'}});
}

function normalizeSegments(result) {
  const native = Array.isArray(result.result?.sentences);
  const source = native ? result.result.sentences : Array.isArray(result.segments) ? result.segments : [];
  return source.flatMap(segment => {
    const {text} = segment ?? {};
    const numericTime = value => typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : NaN;
    const start = numericTime(native ? segment?.begin_time : segment?.start) / (native ? 1000 : 1);
    const end = numericTime(native ? segment?.end_time : segment?.end) / (native ? 1000 : 1);
    if (typeof text !== 'string' || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return [];
    const speaker = segment.speaker ?? segment.speaker_id ?? segment.speaker_label;
    return [{start, end, text, ...(typeof speaker === 'string' || Number.isInteger(speaker) ? {speaker} : {})}];
  }).sort((a, b) => a.start - b.start);
}

async function transcribe(request, env) {
  if (!env.SILICONFLOW_TRANSCRIPTION_API_KEY) return json({error: '转写服务尚未配置'}, 503);
  if (Number(request.headers.get('content-length')) > maxBytes) return json({error: '音频分段超过服务限制'}, 413);
  const input = await request.formData();
  const file = input.get('file');
  if (!file || typeof file === 'string' || !file.size || file.size > 25 * 1024 * 1024) {
    return json({error: '音频分段无效或超过服务限制'}, 400);
  }
  const configuredTimeout = Number(env.TRANSCRIPTION_TIMEOUT_SECONDS || 1800);
  const timeoutMs = Math.max(180, Math.min(3600, Number.isFinite(configuredTimeout) ? configuredTimeout : 1800)) * 1000;
  const signal = AbortSignal.timeout(timeoutMs);
  const startedAt = Date.now();
  let hotwords;try{hotwords=normalizeHotwords(JSON.parse(input.get('hotwords')||'[]'))}catch(error){return json({error:error.message},400)}
  async function recognize(model) {
    const form = new FormData();
    form.set('file', file, file.name);
    form.set('model', model);
    form.set('response_format', 'verbose_json');
    const smartLevel = Number(input.get('smart_level') || 0);
    if (![0, 1, 2].includes(smartLevel)) throw Error('润色等级无效');
    form.set('extra_body', JSON.stringify({smart_level: smartLevel, enable_sd: input.get('diarize') === '1', enable_dialect_trans: input.get('dialect') === '1',...(hotwords.length?{hotwords}:{})}));
    form.append('timestamp_granularities[]', 'segment');
    return postRecognition(form, env.SILICONFLOW_TRANSCRIPTION_API_KEY, signal, timeoutMs, request.headers.get('x-task-id')||'direct',smartLevel);
  }
  const model = input.get('diarize') === '1' ? 'XingChenAGI/XingChenASR-Diarize-V3.0' : 'XingChenAGI/XingChenASR-V3.2-Ultra';
  const response = await recognize(model);
  const timingHeaders=Object.fromEntries(['x-asr-upstream-status','x-asr-header-ms','x-asr-total-ms'].map(key=>[key,response.headers.get(key)||'0']));
  const resultJSON=(value,status=200)=>{const out=json(value,status);for(const[key,value]of Object.entries(timingHeaders))out.headers.set(key,value);return out;};
  if (!response.ok) {
    const errors = {401: '转写密钥无效', 403: '转写服务访问被拒绝', 429: '请求过于频繁，请稍后重试', 413: '音频分段超过服务限制'};
    return resultJSON({error: errors[response.status] || '转写服务暂时不可用，请重试'}, 502);
  }
  let result = await response.json();
  if ((typeof result.text !== 'string'||!result.text.trim()) && Array.isArray(result.result?.sentences)) result.text = result.result.sentences.map(s => s.text || '').join('\n');
  if (typeof result.text !== 'string')result.text=normalizeSegments(result).map(s=>s.text).join('\n');
  let segments = normalizeSegments(result);
  if(!result.text.trim()&&segments.length)result.text=segments.map(s=>s.text).join('\n');
  if (!segments.length && result.text.trim() && Date.now() - startedAt < 120000) {
    console.warn('Transcription returned no usable timestamps', {
      model, rawSegmentCount: Array.isArray(result.segments) ? result.segments.length : 0,
    });
    try {
      const retried = await recognize('XingChenAGI/XingChenASR-Diarize-V3.0');
      if (retried.ok) {
        const candidate = await retried.json();
        const candidateSegments = normalizeSegments(candidate);
        if (typeof candidate.text === 'string' && candidateSegments.length) {
          result = candidate;
          segments = candidateSegments;
        }
      }
    } catch (error) {
      console.warn('Timestamp retry failed', error.name);
    }
  }
  if (Number(input.get('smart_level')) > 0 && typeof result.smart_text === 'string' && result.smart_text !== segments.map(s=>s.text).join('\n')) segments = [];
  const outputText=Number(input.get('smart_level'))>0&&typeof result.smart_text==='string'&&result.smart_text.trim()?result.smart_text:result.text;
  if(!outputText.trim()){
    const describe=value=>Array.isArray(value)?{type:'array',count:value.length}:value&&typeof value==='object'?{type:'object',keys:Object.keys(value)}:typeof value==='string'?{type:'string',chars:value.length}:{type:typeof value};
    console.warn(JSON.stringify({event:'asr_empty_payload',job:request.headers.get('x-task-id')||'direct',level:Number(input.get('smart_level')||0),fields:Object.fromEntries(Object.entries(result).map(([name,value])=>[name,describe(value)])),resultFields:result.result&&typeof result.result==='object'?Object.fromEntries(Object.entries(result.result).map(([name,value])=>[name,describe(value)])):undefined}));
    return resultJSON({error:'未识别到有效文字，录音已保留，可稍后重试。'},502);
  }
  return resultJSON({
    text: outputText, segments, source: 'designated-asr',
    duration: Number.isFinite(result.duration) ? result.duration : null,
    timestampStatus: segments.length ? 'available' : 'unavailable',
  });
}

async function summarize() {
  return json({error: '指定接口的总结能力尚未接入'}, 503);
}

export async function handleRequest(request, env = process.env, workbench) {
  const {pathname, origin} = new URL(request.url);
  if (pathname === '/health') return json({ok: true, transcriptionConfigured: Boolean(env.SILICONFLOW_TRANSCRIPTION_API_KEY)});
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
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, {status: 405});
  const entry = publicFiles.get(pathname);
  if (!entry) return new Response('Not found', {status: 404});
  const bytes = request.method === 'HEAD' ? null : await readFile(new URL(entry[0], publicDirectory));
  return new Response(bytes, {headers: {'Content-Type': entry[1], 'Cache-Control': entry[1] === 'image/png' ? 'public, max-age=86400' : 'no-cache', 'X-Content-Type-Options': 'nosniff'}});
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const workbench = new Workbench({
    directory: process.env.DATA_DIRECTORY || fileURLToPath(new URL('../data/', import.meta.url)),
    env: process.env, recognize: transcribe,
  });
  workbench.start();
  const server=createServer(async (incoming, outgoing) => {
    const incomingStarted=Date.now();
    const path=new URL(incoming.url,'http://localhost').pathname;
    const job=path.match(/^\/api\/jobs\/([0-9a-f-]{36})/)?.[1];
    outgoing.once('finish',()=>{if(incoming.method!=='GET'&&path.startsWith('/api/jobs'))console.info(JSON.stringify({event:'task_http',job,method:incoming.method,httpStatus:outgoing.statusCode,elapsedMs:Date.now()-incomingStarted}));});
    try {
      const receiveStarted=Date.now();
      const chunks = [];
      let size = 0;
      for await (const chunk of incoming) {
        size += chunk.length;
        if (size > maxBytes) {
          outgoing.writeHead(413, {'Content-Type': 'application/json'}).end(JSON.stringify({error: '请求超过服务限制'}));
          return;
        }
        chunks.push(chunk);
      }
      const protocol = incoming.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
      const request = new Request(protocol + '://' + incoming.headers.host + incoming.url, {
        method: incoming.method, headers: {...incoming.headers,'x-lp-receive-ms':String(Date.now()-receiveStarted)},
        ...(!['GET', 'HEAD'].includes(incoming.method) ? {body: Buffer.concat(chunks)} : {}),
      });
      const response = await handleRequest(request, process.env, workbench);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) Readable.fromWeb(response.body).pipe(outgoing);
      else outgoing.end();
    } catch (error) {
      console.error('Request failed', error.name);
      if (!outgoing.headersSent) outgoing.writeHead(502, {'Content-Type': 'application/json'});
      outgoing.end(JSON.stringify({error: error.name === 'TimeoutError' ? '识别超时，请重试' : '处理失败，请稍后重试'}));
    }
  });
  attachStreaming(server,workbench,process.env);
  server.listen(Number(process.env.PORT || 8080), process.env.HOST || '0.0.0.0', () => console.log('Lazy Peer is listening'));
}
