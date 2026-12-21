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

function minifyCssSafe(raw) {
  const source = raw.toString('utf8');
  let out = '';
  let inString = '';
  let inComment = false;
  let lastSpace = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (inComment) {
      if (ch === '*' && next === '/') { inComment = false; i++; }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) { out += next; i++; continue; }
      if (ch === inString) inString = '';
      continue;
    }
    if (ch === '/' && next === '*') { inComment = true; i++; continue; }
    if (ch === '"' || ch === "'") { inString = ch; out += ch; lastSpace = false; continue; }
    if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') {
      if (!lastSpace && out.length) {
        const prev = out[out.length - 1];
        if (prev !== '{' && prev !== '}' && prev !== ';' && prev !== ',') {
          out += ' ';
          lastSpace = true;
        }
      }
      continue;
    }
    if (lastSpace && (ch === '{' || ch === '}' || ch === ';' || ch === ',')) {
      out = out.slice(0, -1);
    }
    out += ch;
    lastSpace = false;
  }
  return Buffer.from(out.trim(), 'utf8');
}

function buildVariant(body, baseEtag, contentType, cacheControl, compressible, encoding) {
  const etag = `W/${encoding ? baseEtag.slice(0, -1) + '-' + encoding + '"' : baseEtag}`;
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'ETag': etag,
    'Content-Length': String(body.length),
    'X-Content-Type-Options': 'nosniff',
    ...(compressible ? {'Vary': 'Accept-Encoding'} : {}),
    ...(encoding ? {'Content-Encoding': encoding} : {}),
  };
  return {body, etag, headers};
}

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

  let raw = await readFile(fileUrl);
  const compressible = compressibleTypes.has(contentType);
  if (contentType === stylesheetType) {
    raw = minifyCssSafe(raw);
  }
  const cacheControl = contentType === 'image/png' ? 'public, max-age=604800' : 'no-cache';
  const entry = {
    baseEtag,
    compressible,
    raw: buildVariant(raw, baseEtag, contentType, cacheControl, compressible, null),
    br: null,
    gz: null,
    checkAfter: now + statTtlMs,
  };
  if (compressible) {
    const [br, gz] = await Promise.all([
      brotliAsync(raw, {params: {[zlibConstants.BROTLI_PARAM_QUALITY]: 11}}),
      gzipAsync(raw, {level: 9}),
    ]);
    if (br.length < raw.length) entry.br = buildVariant(br, baseEtag, contentType, cacheControl, compressible, 'br');
    if (gz.length < raw.length) entry.gz = buildVariant(gz, baseEtag, contentType, cacheControl, compressible, 'gzip');
  }
  staticCache.set(filename, entry);
  return entry;
}

function selectVariant(entry, acceptEncoding) {
  if (entry.compressible && acceptEncoding) {
    if (entry.br && /\bbr\b/.test(acceptEncoding)) return entry.br;
    if (entry.gz && /\bgzip\b/.test(acceptEncoding)) return entry.gz;
  }
  return entry.raw;
}

export async function prewarmStaticAssets() {
  const seen = new Set();
  const tasks = [];
  for (const [filename, contentType] of publicFiles.values()) {
    if (seen.has(filename)) continue;
    seen.add(filename);
    tasks.push(loadEntry(filename, contentType).catch(() => {}));
  }
  await Promise.all(tasks);
}

export async function tryServeStaticFast(incoming, outgoing, pathname) {
  const meta = publicFiles.get(pathname);
  if (!meta) return false;
  const method = incoming.method;
  if (method !== 'GET' && method !== 'HEAD') {
    outgoing.writeHead(405).end();
    return true;
  }
  const entry = await loadEntry(meta[0], meta[1]);
  const variant = selectVariant(entry, incoming.headers['accept-encoding']);
  if (incoming.headers['if-none-match'] === variant.etag) {
    outgoing.writeHead(304, variant.headers).end();
    return true;
  }
  outgoing.writeHead(200, variant.headers);
  outgoing.end(method === 'HEAD' ? undefined : variant.body);
  return true;
}

export async function serveStatic(request, pathname) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, {status: 405});
  const meta = publicFiles.get(pathname);
  if (!meta) return new Response('Not found', {status: 404});
  const entry = await loadEntry(meta[0], meta[1]);
  const variant = selectVariant(entry, request.headers.get('accept-encoding'));
  if (request.headers.get('if-none-match') === variant.etag) {
    return new Response(null, {status: 304, headers: variant.headers});
  }
  return new Response(request.method === 'HEAD' ? null : variant.body, {headers: variant.headers});
}
