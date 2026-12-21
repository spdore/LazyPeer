import assert from 'node:assert/strict';
import {handleRequest} from '../server/index.js';

for (const page of ['/', '/admin']) {
  const response = await handleRequest(new Request('https://test' + page));
  assert.equal(response.status, 200);
  const markup = await response.text();
  for (const [pattern, mime] of [
    [/<link rel="stylesheet" href="([^"]+)">/g, 'text/css; charset=utf-8'],
    [/<script src="([^"]+)"><\/script>/g, 'text/javascript; charset=utf-8'],
  ]) {
    const assets = Array.from(markup.matchAll(pattern), match => match[1]);
    assert.ok(assets.length, page + ' needs ' + mime);
    for (const asset of assets) {
      const url = 'https://test' + asset;
      const get = await handleRequest(new Request(url));
      assert.equal(get.status, 200, asset);
      assert.equal(get.headers.get('content-type'), mime, asset);
      assert.equal(get.headers.get('cache-control'), 'no-cache', asset);
      assert.ok((await get.text()).trim(), asset);
      const etag = get.headers.get('etag');
      assert.ok(etag, asset + ' needs etag');
      const notModified = await handleRequest(new Request(url, {headers: {'If-None-Match': etag}}));
      assert.equal(notModified.status, 304, asset);
      const br = await handleRequest(new Request(url, {headers: {'Accept-Encoding': 'br, gzip'}}));
      assert.equal(br.status, 200, asset);
      assert.equal(br.headers.get('content-encoding'), 'br', asset + ' should serve pre-compressed brotli');
      assert.equal(br.headers.get('vary'), 'Accept-Encoding', asset + ' needs Vary header');
      const br304 = await handleRequest(new Request(url, {headers: {'Accept-Encoding': 'br', 'If-None-Match': br.headers.get('etag')}}));
      assert.equal(br304.status, 304, asset + ' br 304');
      const head = await handleRequest(new Request(url, {method: 'HEAD'}));
      assert.equal(head.status, 200, asset);
      assert.equal(await head.text(), '', asset);
    }
  }
}
console.log('PASS: both browser entry points serve their styles and scripts on GET and HEAD.');
