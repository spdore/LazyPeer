import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import {maxRequestBytes} from './transcription.js';

export function createHttpServer(handleRequest) {
  return createServer(async (incoming, outgoing) => {
    const incomingStarted = Date.now();
    const path = new URL(incoming.url, 'http://localhost').pathname;
    const job = path.match(/^\/api\/jobs\/([0-9a-f-]{36})/)?.[1];
    outgoing.once('finish', () => {
      if (incoming.method !== 'GET' && path.startsWith('/api/jobs'))
        console.info(
          JSON.stringify({
            event: 'task_http',
            job,
            method: incoming.method,
            httpStatus: outgoing.statusCode,
            elapsedMs: Date.now() - incomingStarted
          })
        );
    });
    try {
      const receiveStarted = Date.now();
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
      const protocol = incoming.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
      const request = new Request(protocol + '://' + incoming.headers.host + incoming.url, {
        method: incoming.method,
        headers: {...incoming.headers, 'x-lp-receive-ms': String(Date.now() - receiveStarted)},
        ...(!['GET', 'HEAD'].includes(incoming.method) ? {body: Buffer.concat(chunks)} : {})
      });
      const response = await handleRequest(request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) Readable.fromWeb(response.body).pipe(outgoing);
      else outgoing.end();
    } catch (error) {
      console.error('Request failed', error.name);
      if (!outgoing.headersSent) outgoing.writeHead(502, {'Content-Type': 'application/json'});
      outgoing.end(
        JSON.stringify({error: error.name === 'TimeoutError' ? '识别超时，请重试' : '处理失败，请稍后重试'})
      );
    }
  });
}
