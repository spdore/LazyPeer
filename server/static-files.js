import {readFile, stat} from 'node:fs/promises';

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

const staticCache = new Map();

export async function serveStatic(request, pathname) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, {status: 405});
  const entry = publicFiles.get(pathname);
  if (!entry) return new Response('Not found', {status: 404});
  const [filename, contentType] = entry;
  const fileUrl = new URL(filename, publicDirectory);
  const info = await stat(fileUrl);
  const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': contentType === 'image/png' ? 'public, max-age=86400' : 'no-cache',
    'ETag': etag,
    'X-Content-Type-Options': 'nosniff'
  };
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, {status: 304, headers});
  }
  if (request.method === 'HEAD') return new Response(null, {headers});
  let cached = staticCache.get(filename);
  if (!cached || cached.etag !== etag) {
    const bytes = await readFile(fileUrl);
    cached = {etag, bytes};
    staticCache.set(filename, cached);
  }
  return new Response(cached.bytes, {headers});
}
