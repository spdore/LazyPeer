import {readFile, stat} from 'node:fs/promises';
import {brotliCompress, constants as zlibConstants, gzip} from 'node:zlib';
import {promisify} from 'node:util';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const publicDirectory = new URL('../public/', import.meta.url);
const htmlType = 'text/html; charset=utf-8';
const scriptType = 'text/javascript; charset=utf-8';
const stylesheetType = 'text/css; charset=utf-8';
const publicFiles = new Map([
  ['/', ['index.html', htmlType]],
  ['/index.html', ['index.html', htmlType]],
  ['/admin', ['admin.html', htmlType]],
  ['/logo.png', ['logo.png', 'image/png']],
  ...['workbench.css', 'admin.css'].map((file) => ['/' + file, [file, stylesheetType]]),
  ...[
    'admin.js',
    'recording.js',
    'live-client.js',
    'live-transcript.js',
    'live-audio-worklet.js',
    'vocabulary.js',
    'workbench/records.js',
    'workbench/editor.js',
    'workbench/media.js',
    'workbench/cloud.js',
    'workbench/submission.js',
    'workbench/recording-page.js'
  ].map((file) => ['/' + file, [file, scriptType]])
]);

const compressibleTypes = new Set([htmlType, scriptType, stylesheetType]);
const staticCache = new Map();
const statTtlMs = 2000;

async function loadEntry(filename, contentType) {
  const now = Date.now();
  const cached = staticCache.get(filename);
  if (cached && now < cached.checkAfter) return cached;

  const fileUrl = new URL(filename, publicDirectory);
  const info = await stat(fileUrl);
  const baseEtag = `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  if (cached && cached.baseEtag === baseEtag) {
    cached.checkAfter = now + statTtlMs;
    return cached;
  }

  const raw = await readFile(fileUrl);
  const entry = {
    baseEtag,
    raw,
    br: null,
    gz: null,
    compressible: compressibleTypes.has(contentType),
    checkAfter: now + statTtlMs,
  };
  if (entry.compressible) {
    const [br, gz] = await Promise.all([
      brotliAsync(raw, {params: {[zlibConstants.BROTLI_PARAM_QUALITY]: 7}}),
      gzipAsync(raw, {level: 9}),
    ]);
    if (br.length < raw.length) entry.br = br;
    if (gz.length < raw.length) entry.gz = gz;
  }
  staticCache.set(filename, entry);
  return entry;
}

export async function serveStatic(request, pathname) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, {status: 405});
  const meta = publicFiles.get(pathname);
  if (!meta) return new Response('Not found', {status: 404});
  const [filename, contentType] = meta;
  const entry = await loadEntry(filename, contentType);

  const accept = entry.compressible ? (request.headers.get('accept-encoding') || '') : '';
  let encoding = null;
  let body = entry.raw;
  if (entry.br && /\bbr\b/.test(accept)) {
    encoding = 'br';
    body = entry.br;
  } else if (entry.gz && /\bgzip\b/.test(accept)) {
    encoding = 'gzip';
    body = entry.gz;
  }

  const etag = `W/${encoding ? entry.baseEtag.slice(0, -1) + '-' + encoding + '"' : entry.baseEtag}`;
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': contentType === 'image/png' ? 'public, max-age=86400' : 'no-cache',
    'ETag': etag,
    'Content-Length': String(body.length),
    'X-Content-Type-Options': 'nosniff',
    ...(entry.compressible ? {'Vary': 'Accept-Encoding'} : {}),
    ...(encoding ? {'Content-Encoding': encoding} : {}),
  };
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, {status: 304, headers});
  }
  return new Response(request.method === 'HEAD' ? null : body, {headers});
}
