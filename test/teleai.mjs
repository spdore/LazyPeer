import assert from 'node:assert/strict';
import {handleRequest} from '../server/index.js';
import {streamingUpstream} from '../server/streaming.js';
import {recognizeTeleaiFile} from '../server/teleai.js';

const env = {
  TELEAI_API_KEY: 'local-test-key',
  TELEAI_PUBLIC_BASE_URL: 'https://lazypeer.example',
};
assert.deepEqual(streamingUpstream({...env, STREAMING_ASR_URL: 'wss://legacy.example'}), {
  url: 'wss://api-maas.teleai.com.cn/aipaas/voice/v1/xingAsrStreaming/llm-asr',
  headers: {'Content-Type': 'application/json', Authorization: 'Bearer local-test-key'},
});
assert.equal(streamingUpstream({}), null);
const health = async config => (await (await handleRequest(new Request('https://test/health'), config)).json()).transcriptionConfigured;
assert.equal(await health({TELEAI_API_KEY: env.TELEAI_API_KEY}), false);
assert.equal(await health(env), true);

const originalFetch = globalThis.fetch;
let submitted, outcome, polls;
const audio = new File(['example audio'], 'test.mp3', {type: 'audio/mpeg'});
const localRoute = (url, init) => handleRequest(new Request(url, init), env);
globalThis.fetch = async (url, options) => {
  assert.equal(options.headers.Authorization, 'Bearer local-test-key');
  assert.equal(options.headers['Content-Type'], 'application/json');
  const address = new URL(url);
  if (address.pathname === '/aipaas/lm/v1/asyncResult/query') {
    assert.equal(address.origin, 'https://api-maas.teleai.com.cn');
    assert.equal(address.searchParams.get('requestId'), 'gateway-task-id');
    polls++;
    assert.equal((await localRoute(submitted.audio.file_link)).status, 200);
    if (!outcome && polls === 1) return Response.json({output: {task_status: 'RUNNING'}});
    return Response.json({output: {
      task_id: 'gateway-task-id',
      task_status: outcome === 'download-error' ? 'FAILED' : 'SUCCEEDED',
      code: outcome === 'download-error' ? 10201 : 10000,
      meta_data: {business_duration: 3101},
      result: {
        sentences: [{begin_time: 0, end_time: 3101, speaker_id: 2, text: '原始语句。'}],
        ...(outcome === 'polished' ? {smart_text: '调整过的段落。'} : {}),
      },
    }});
  }
  assert.equal(url, 'https://api-maas.teleai.com.cn/aipaas/voice/v1/xingAsrNostreaming/llm-filetrans');
  submitted = JSON.parse(options.body);
  polls = 0;
  assert.equal(submitted.return_mode, 1);
  assert.equal(submitted.callback_url, undefined);
  assert.match(submitted.req_id, /^[a-f0-9]{32}$/);
  assert.equal(new URL(submitted.audio.file_link).origin, env.TELEAI_PUBLIC_BASE_URL);

  const get = await localRoute(submitted.audio.file_link);
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('content-type'), 'audio/mpeg');
  assert.equal(await get.text(), 'example audio');
  const head = await localRoute(submitted.audio.file_link, {method: 'HEAD'});
  assert.equal(head.headers.get('content-length'), String(audio.size));
  assert.equal(await head.text(), '');

  if (outcome === 'denied') return new Response(null, {status: 403});
  return Response.json({request_id: 'gateway-request-id', output: {task_id: 'gateway-task-id', task_status: 'PENDING'}});
};

async function transcribe(level) {
  const form = new FormData();
  form.set('file', audio);
  form.set('diarize', '1');
  form.set('dialect', '1');
  form.set('smart_level', String(level));
  form.set('hotwords', JSON.stringify(['懒人搭子']));
  return localRoute('https://test/api/transcribe', {method: 'POST', body: form});
}

try {
  const baseline = await transcribe(0);
  assert.equal(baseline.status, 200);
  assert.deepEqual(await baseline.json(), {
    text: '原始语句。',
    segments: [{start: 0, end: 3.101, speaker: 2, text: '原始语句。'}],
    duration: 3.101,
    source: 'designated-asr',
    timestampStatus: 'available',
  });
  assert.deepEqual(submitted.option, {smart_level: 0, enable_sd: true, enable_dialect_trans: true});
  assert.deepEqual(submitted.context, {hotwords: ['懒人搭子']});
  const initialId = submitted.req_id;
  assert.equal((await localRoute(submitted.audio.file_link)).status, 404);
  assert.equal(polls, 2);

  outcome = 'polished';
  const polished = await transcribe(2);
  assert.equal(polished.status, 200);
  const groomed = await polished.json();
  assert.equal(groomed.text, '调整过的段落。');
  assert.deepEqual(groomed.segments, []);
  assert.notEqual(submitted.req_id, initialId);
  assert.equal(submitted.option.smart_level, 2);

  outcome = 'download-error';
  assert.match((await (await transcribe(1)).json()).error, /无法下载音频/);
  outcome = 'denied';
  assert.match((await (await transcribe(1)).json()).error, /API Key/);
  assert.equal((await localRoute(submitted.audio.file_link)).status, 404);

  outcome = 'timeout';
  const controller = new AbortController();
  const task = recognizeTeleaiFile(audio, {}, [], env, controller.signal);
  const timeout = new DOMException('Timed out', 'TimeoutError');
  setTimeout(() => controller.abort(timeout), 5);
  await assert.rejects(task, {name: 'TimeoutError'});
  assert.equal((await localRoute(submitted.audio.file_link)).status, 404);
} finally {
  globalThis.fetch = originalFetch;
}
console.log('PASS: TeleAI routes, credentials, pull acknowledgement and task lookup, timestamp conversion, task-local audio and cleanup.');
