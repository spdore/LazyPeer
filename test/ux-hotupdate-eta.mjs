import assert from 'node:assert/strict';
import {readFile, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import vm from 'node:vm';
import {loadWorkbench} from './helpers/workbench.mjs';
import {handleRequest} from '../server/index.js';
import {Workbench} from '../server/workbench.js';

const {html, scripts} = await loadWorkbench();

// 1. No emojis anywhere in frontend assets.
const emojiPattern = /[\u{1F300}-\u{1FAFF}\u2615]/u;
for (const file of ['index.html', 'workbench.css', 'vocabulary.js', 'live-transcript.js', 'workbench/editor.js', 'workbench/media.js', 'workbench/records.js', 'workbench/submission.js', 'workbench/cloud.js', 'workbench/recording-page.js']) {
  const content = await readFile(new URL('../public/' + file, import.meta.url), 'utf8');
  assert.ok(!emojiPattern.test(content), 'Emoji found in public/' + file);
}

// 2. Theme toggle and non-blocking policy link exist in markup.
assert.ok(html.includes('data-theme-toggle'), 'Missing theme toggle button');
assert.ok(html.includes('id="updateBanner"'), 'Missing non-disruptive update banner');
assert.ok(html.includes('class="policyLink"'), 'Missing non-blocking privacy info link');

// 3. consent() runs immediately without forcing modal on every visit.
const storage = new Map();
let modalOpened = 0, ran = 0;
const consentCtx = {
  localStorage: {setItem(k, v) { storage.set(k, v); }, getItem(k) { return storage.get(k) || null; }},
  consentBox: {showModal() { modalOpened++; }, close() {}},
  consentAction: null,
};
vm.createContext(consentCtx);
const cStart = scripts.indexOf('function consent(');
const cEnd = scripts.indexOf('function openUploadSelection(');
vm.runInContext(scripts.slice(cStart, cEnd), consentCtx);
consentCtx.consent(() => { ran++; });
assert.equal(ran, 1);
assert.equal(modalOpened, 0);

// 4. Upload progress displays ETA.
const el = () => ({hidden: false, textContent: '', removeAttribute() { delete this.value; }});
const progCtx = {
  activeBatch: [],
  progressNumber: el(),
  progressMessage: el(),
  progressSteps: el(),
  uploadProgress: el(),
  current: null,
  editor: {open: false},
  render() {},
  renderSegments() {},
};
vm.createContext(progCtx);
vm.runInContext(scripts.slice(scripts.indexOf('function paintProgress('), scripts.indexOf('let liveRecording=')), progCtx);
progCtx.paintProgress({file: {name: 'meeting.mp3'}, state: '检查并准备音频', prepProgress: 60, etaSeconds: 8});
assert.match(progCtx.progressNumber.textContent, /准备音频 60%/);
assert.equal(progCtx.uploadProgress.value, 60);
assert.match(progCtx.progressSteps.textContent, /预计还需约 8 秒/);
progCtx.paintProgress({file: {name: 'meeting.mp3'}, state: '上传中', progress: 42, etaSeconds: 18});
assert.match(progCtx.progressNumber.textContent, /42%/);
assert.match(progCtx.progressSteps.textContent, /预计还需约 18 秒/);
progCtx.paintProgress({file: {name: 'meeting.mp3'}, state: '上传中', progress: 98, etaSeconds: 2});
assert.match(progCtx.progressSteps.textContent, /即将完成/);

// 5. Backend /api/version, X-App-Version header, /health version, and job ETA.
const dir = await mkdtemp(join(tmpdir(), 'lp-eta-'));
const wb = new Workbench({
  directory: dir,
  env: {SILICONFLOW_TRANSCRIPTION_API_KEY: 'test', MIN_FREE_BYTES: '1', LAZYPEER_BUILD_ID: 'build-abc123'},
  probe: async () => 600,
  recognize: async () => Response.json({text: '你好', segments: [{start: 0, end: 1, text: '你好'}]}),
});
try {
  const health = await handleRequest(new Request('https://test/health'), wb.env, wb);
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.version, 'build-abc123');

  const verRes = await handleRequest(new Request('https://test/api/version'), wb.env, wb);
  assert.equal(verRes.status, 200);
  assert.equal(verRes.headers.get('x-app-version'), 'build-abc123');
  assert.equal((await verRes.json()).version, 'build-abc123');

  const sess = await handleRequest(new Request('https://test/api/session'), wb.env, wb);
  assert.equal(sess.headers.get('x-app-version'), 'build-abc123');
  const cookie = sess.headers.get('set-cookie').split(';')[0];

  const form = new FormData();
  form.set('file', new Blob(['audio']), 'sample.mp3');
  const created = await handleRequest(
    new Request('https://test/api/jobs', {
      method: 'POST',
      headers: {cookie, 'Idempotency-Key': randomUUID()},
      body: form,
    }),
    wb.env,
    wb
  );
  assert.equal(created.status, 202);
  const body = await created.json();
  assert.ok(body.job.eta, 'Queued job should include ETA');
  assert.equal(body.job.eta.stage, 'queued');
  assert.ok(body.job.eta.remainingSeconds >= 4);

  // Calibrate from real historical SQLite task_events (3 samples at 0.10x ratio for level 0).
  for (let i = 0; i < 3; i++) {
    wb.diagnostics.record(body.job.id, 'asr', 'response_received', {level: 0, elapsedMs: 60000});
  }
  wb._rateCache = null;
  const calibratedRates = wb.historicalRates();
  assert.equal(calibratedRates.calibrated, true);
  assert.ok(Math.abs(calibratedRates.rates[0] - 0.10) < 0.005);

  await wb.runNext();
  const doneRes = await handleRequest(new Request('https://test/api/jobs/' + body.job.id, {headers: {cookie}}), wb.env, wb);
  const doneBody = await doneRes.json();
  assert.equal(doneBody.job.state, 'completed');
  assert.equal(doneBody.job.eta, null);
} finally {
  wb.close();
  await rm(dir, {recursive: true, force: true});
}

console.log('PASS: zero emojis, non-blocking policy, theme toggle, upload/server ETA, and hot-update version headers verified.');
