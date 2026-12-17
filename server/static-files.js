import {readFile} from 'node:fs/promises';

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

export async function serveStatic(request, pathname) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, {status: 405});
  const entry = publicFiles.get(pathname);
  if (!entry) return new Response('Not found', {status: 404});
  const bytes = request.method === 'HEAD' ? null : await readFile(new URL(entry[0], publicDirectory));
  return new Response(bytes, {
    headers: {
      'Content-Type': entry[1],
      'Cache-Control': entry[1] === 'image/png' ? 'public, max-age=86400' : 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}
