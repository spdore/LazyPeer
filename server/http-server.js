import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import {maxRequestBytes} from './transcription.js';

function fastPath(url) {
  const raw = url || '/';
  const q = raw.indexOf('?');
  return q === -1 ? raw : raw.slice(0, q);
}

const STREAM_CONTENT_THRESHOLD = 2 * 1024 * 1024;

export function createHttpServer(handleRequest, fastHandler) {
  return createServer(async (incoming, outgoing) => {
    const incomingStarted = Date.now();
    const method = incoming.method;
    const path = fastPath(incoming.url);
    const isBodyless = method === 'GET' || method === 'HEAD';
    if (isBodyless && fastHandler) {
      try {
        if (await fastHandler(incoming, outgoing, path)) return;
      } catch (error) {
        console.error('Fast request failed', error.name);
        if (!outgoing.headersSent) outgoing.writeHead(500, {'Content-Type': 'application/json'});
        outgoing.end('{"error":"处理失败，请稍后重试"}');
        return;
      }
    }
    const isJobMutation = !isBodyless && path.startsWith('/api/jobs');
    const job = isJobMutation ? path.match(/^\/api\/jobs\/([0-9a-f-]{36})/)?.[1] : undefined;
    if (isJobMutation) {
      outgoing.once('finish', () => {
        console.info(
          JSON.stringify({
            event: 'task_http',
            job,
            method,
            httpStatus: outgoing.statusCode,
            elapsedMs: Date.now() - incomingStarted
          })
        );
      });
    }
    try {
      const receiveStarted = Date.now();
      let body;
      if (!isBodyless) {
        const chunks = [];
        let size = 0;
        for await (const chunk of incoming) {
          size += chunk.length;
          if (size > maxRequestBytes) {
            outgoing
              .writeHead(413, {'Content-Type': 'application/json'})
              .end(JSON.stringify({error: '请求超过服务限制'}));
            return;
          }
          chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
      }
      const protocol = incoming.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
      const request = new Request(protocol + '://' + incoming.headers.host + incoming.url, {
        method,
        headers: isBodyless ? incoming.headers : {...incoming.headers, 'x-lp-receive-ms': String(Date.now() - receiveStarted)},
        ...(body !== undefined ? {body} : {})
      });
      const response = await handleRequest(request);
      const headers = Object.fromEntries(response.headers);
      const contentType = response.headers.get('content-type') || '';
      const contentLength = Number(response.headers.get('content-length') || 0);
      if (!response.body || method === 'HEAD') {
        outgoing.writeHead(response.status, headers);
        outgoing.end();
        return;
      }
      // Stream large or media responses; write small static/JSON bodies directly to skip Web Streams overhead.
      const shouldStream =
        contentLength > STREAM_CONTENT_THRESHOLD ||
        contentType.startsWith('audio/') ||
        contentType.startsWith('video/') ||
        contentType === 'application/octet-stream';
      if (shouldStream) {
        outgoing.writeHead(response.status, headers);
        Readable.fromWeb(response.body).pipe(outgoing);
      } else {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (!headers['content-length']) headers['content-length'] = String(bytes.length);
        outgoing.writeHead(response.status, headers);
        outgoing.end(bytes);
      }
    } catch (error) {
      console.error('Request failed', error.name);
      if (!outgoing.headersSent) outgoing.writeHead(502, {'Content-Type': 'application/json'});
      outgoing.end(
        JSON.stringify({error: error.name === 'TimeoutError' ? '识别超时，请重试' : '处理失败，请稍后重试'})
      );
    }
  });
}
