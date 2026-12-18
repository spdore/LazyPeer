import {execFile} from 'node:child_process';
import {readFile, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {failureReason} from './diagnostics.js';
import {polishTranscript} from './polish.js';
import {transcriptVersions} from './versions.js';
import {teleaiBatchConfigured} from './teleai.js';

const execute = promisify(execFile);
const now = () => Date.now();
const largePolishAudio = 15 * 1024 * 1024;

async function preparePolishAudio(path) {
  if ((await stat(path)).size <= largePolishAudio) return;
  const {stdout} = await execute(
    'ffmpeg',
    ['-v', 'error', '-i', path, '-map', '0:a:0', '-ac', '1', '-ar', '16000',
      '-c:a', 'libmp3lame', '-b:a', '32k', '-f', 'mp3', 'pipe:1'],
    {encoding: 'buffer', timeout: 120000, maxBuffer: largePolishAudio}
  );
  return stdout;
}

async function encodePcm(path) {
  const {stdout} = await execute(
    'ffmpeg',
    ['-v', 'error', '-i', path, '-f', 'wav', '-acodec', 'pcm_s16le', '-ar', '16000', '-ac', '1', 'pipe:1'],
    {encoding: 'buffer', timeout: 30000, maxBuffer: 25 * 1024 * 1024}
  );
  return stdout;
}

export class TaskQueue {
  constructor({db, diagnostics, analytics, env, directory, recognize, polish, encodeWav}) {
    this.db = db;
    this.diagnostics = diagnostics;
    this.analytics = analytics;
    this.env = env;
    this.directory = directory;
    this.recognize = recognize;
    this.polish = polish;
    this.encodeWav = encodeWav || encodePcm;
    this.draining = false;
    this.activePromise = null;
  }

  stopAccepting() {
    this.draining = true;
    this.wake?.();
  }

  async waitForIdle(timeoutMs = 120000) {
    this.stopAccepting();
    if (!this.activePromise) return;
    await Promise.race([
      this.activePromise.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, timeoutMs))
    ]);
  }

  async audioForm(row, level, preparedAudio) {
    const bytes = preparedAudio ?? await readFile(join(this.directory, row.id + '.mp3'));
    const form = new FormData();
    form.set('file', new Blob([bytes], {type: 'audio/mpeg'}), 'audio.mp3');
    form.set('diarize', row.diarize ? '1' : '0');
    form.set('dialect', row.dialect ? '1' : '0');
    form.set('smart_level', String(level));
    return form;
  }

  async recognizeStage(row, form, level) {
    form.set('hotwords', row.hotwords || '[]');
    let format = 'mp3';
    const useWav = async () => {
      const bytes = await this.encodeWav(join(this.directory, row.id + '.mp3'));
      if (!bytes.length || bytes.length > 25 * 1024 * 1024) throw Error('标准音频超过服务限制');
      form.set('file', new Blob([bytes], {type: 'audio/wav'}), 'audio.wav');
      format = 'wav';
    };
    const request = async () => {
      const started = now();
      this.diagnostics.record(row.id, 'asr', 'started', {
        level,
        audioFormat: format,
        attempt: level === 0 ? row.attempts + 1 : row.attempts,
        diarize: Boolean(row.diarize),
        dialect: Boolean(row.dialect)
      });
      try {
        const response = await this.recognize(
          new Request('http://localhost/api/transcribe', {
            method: 'POST',
            body: form,
            headers: {'x-task-id': row.id}
          }),
          this.env
        );
        this.diagnostics.record(row.id, 'asr', response.ok ? 'response_received' : 'failed', {
          level,
          audioFormat: format,
          httpStatus: Number(response.headers.get('x-asr-upstream-status')) || response.status,
          headerMs: Number(response.headers.get('x-asr-header-ms')) || 0,
          upstreamMs: Number(response.headers.get('x-asr-total-ms')) || 0,
          elapsedMs: now() - started
        });
        return response;
      } catch (error) {
        this.diagnostics.record(row.id, 'asr', 'failed', {
          level,
          audioFormat: format,
          elapsedMs: now() - started,
          reason: failureReason(error)
        });
        throw error;
      }
    };
    if (row.result && JSON.parse(row.result).asrAudioFormat === 'wav') await useWav();
    let response = await request();
    const payload = await response
      .clone()
      .json()
      .catch(() => null);
    const empty =
      payload &&
      ((response.ok && !payload.text?.trim() && !payload.segments?.some((s) => s.text?.trim())) ||
        /未识别到有效文字/.test(payload.error || ''));
    // One format fallback, using the same provider, model and recognition settings.
    // 750s of 16 kHz mono PCM stays under the provider's 25 MiB upload limit.
    if (empty && format === 'mp3' && row.duration <= 750) {
      this.diagnostics.record(row.id, 'audio_compatibility', 'retrying', {
        level,
        audioFormat: 'wav',
        reason: 'invalid_response'
      });
      try {
        await useWav();
        const retried = await request();
        const body = await retried
          .clone()
          .json()
          .catch(() => null);
        if (retried.ok && body?.text?.trim()) {
          const latest = JSON.parse(
            this.db.prepare('SELECT result FROM tasks WHERE id=?').get(row.id)?.result || '{}'
          );
          row.result = JSON.stringify({...latest, asrAudioFormat: 'wav'});
          this.db.prepare('UPDATE tasks SET result=? WHERE id=?').run(row.result, row.id);
          response = retried;
        }
      } catch (error) {
        this.diagnostics.record(row.id, 'audio_compatibility', 'failed', {
          level,
          audioFormat: 'wav',
          reason: failureReason(error)
        });
      }
    }
    return response;
  }

  async runOriginal(row) {
    const queued =
      this.db
        .prepare("SELECT at FROM task_events WHERE job=? AND state='queued' ORDER BY id DESC LIMIT 1")
        .get(row.id)?.at || row.created;
    this.diagnostics.record(row.id, 'original', 'started', {
      queueMs: now() - queued,
      attempt: row.attempts + 1
    });
    this.db.prepare("UPDATE tasks SET state='transcribing',attempts=attempts+1 WHERE id=?").run(row.id);
    this.analytics.state(row.id, 'transcribing', true);
    try {
      let rerecognized = false;
      let original = row.result ? JSON.parse(row.result).original : null;
      if (!original || typeof original.text !== 'string' || !original.text.trim()) {
        const form = await this.audioForm(row, 0);
        const response = await this.recognizeStage(row, form, 0);
        const result = await response.json();
        this.diagnostics.record(row.id, 'asr_result', 'checked', {
          level: 0,
          textChars: result.text?.length || 0,
          segmentCount: result.segments?.length || 0
        });
        if (!response.ok) throw Error(result.error || '转写服务暂不可用');
        if (typeof result.text !== 'string' || !result.text.trim())
          throw Error('未识别到有效文字，录音已保留，可稍后重试。');
        if (!row.diarize) {
          result.segments = result.segments.map(({speaker, ...segment}) => segment);
          if (result.segments.length) result.text = result.segments.map((segment) => segment.text).join('\n');
        }
        original = result;
        rerecognized = true;
      }
      const saved = row.result ? JSON.parse(row.result) : {};
      const versions = rerecognized
        ? transcriptVersions({original})
        : saved.versions || transcriptVersions({...saved, original}, row.polish);
      if (versions[0].status !== 'completed') versions[0] = {...original, status: 'completed'};
      for (const level of [1, 2])
        if (
          versions[level]?.status !== 'completed' ||
          (this.polish === polishTranscript && versions[level]?.source !== 'designated-asr')
        )
          versions[level] = {status: 'pending'};
      const baseline = {
        ...saved,
        ...original,
        text: versions[0].text,
        segments: versions[0].segments,
        original,
        versions,
        polishStatus: 'pending'
      };
      this.db
        .prepare("UPDATE tasks SET result=?,state='polishing' WHERE id=?")
        .run(JSON.stringify(baseline), row.id);
      this.analytics.state(row.id, 'polishing');

      this.diagnostics.record(row.id, 'original', 'completed');
    } catch (error) {
      this.analytics.state(row.id, 'failed');
      const reason = failureReason(error);
      const failure =
        reason === 'timeout'
          ? '识别服务等待超时，音频已保留，本次额度已退还，可直接重试，无需重新上传。'
          : error.message.slice(0, 200);
      this.db.prepare("UPDATE tasks SET state='failed',charged=0,error=? WHERE id=?").run(failure, row.id);
      this.diagnostics.record(row.id, 'original', 'failed', {reason});
    }
  }

  async runPolish(row, polishMany) {
    this.diagnostics.record(row.id, 'polish', 'started');
    try {
      const saved = JSON.parse(row.result),
        original = saved.original,
        versions = saved.versions;
      const missing = [1, 2].filter((level) => versions[level].status !== 'completed');
      let preparedAudio;
      let combined;
      if (polishMany && missing.length) {
        try {
          const startedAt = now();
          combined = await polishMany(original, missing, this.env, {
            onProgress: (progress) => {
              const saved = JSON.parse(
                this.db.prepare('SELECT result FROM tasks WHERE id=?').get(row.id).result
              );
              saved.polishProgress = {...progress, startedAt, updatedAt: now()};
              this.db.prepare('UPDATE tasks SET result=? WHERE id=?').run(JSON.stringify(saved), row.id);
            }
          });
        } catch (error) {
          combined = Object.fromEntries(missing.map((level) => [level, {error: error.message}]));
        }
      }
      // Save each completed version independently so a ready document is usable immediately.
      for (const level of [1, 2]) {
        if (versions[level].status === 'completed') continue;
        let variant;
        try {
          let generated;
          if (this.polish !== polishTranscript) generated = await this.polish(original, level, this.env);
          else {
            if (teleaiBatchConfigured(this.env)) {
              preparedAudio ??= preparePolishAudio(join(this.directory, row.id + '.mp3'));
            }
            const form = await this.audioForm(row, level, await preparedAudio);
            const response = await this.recognizeStage(row, form, level);
            generated = await response.json();
            if (!response.ok) throw Error(generated.error || '原生润色未返回');
          }
          if (generated.error) {
            const error = Error(generated.error);
            error.unavailable = generated.unavailable;
            throw error;
          }
          this.diagnostics.record(row.id, 'asr_result', 'checked', {
            level,
            textChars: generated.text?.length || 0,
            segmentCount: generated.segments?.length || 0
          });
          if (typeof generated.text !== 'string' || !generated.text.trim()) throw Error('润色未返回有效文字');
          variant = {
            text: generated.text,
            segments: generated.segments,
            status: 'completed',
            source: 'designated-asr'
          };
        } catch (error) {
          variant = error.unavailable
            ? {status: 'unavailable', error: error.message}
            : {status: 'failed', error: '这个版本暂未生成，可重试；其他版本不受影响。'};
          console.warn('Polish version failed', row.id, level, error.name);
        }
        const latest = JSON.parse(this.db.prepare('SELECT result FROM tasks WHERE id=?').get(row.id).result);
        this.diagnostics.record(row.id, 'version', variant.status, {level});
        latest.versions[level] = variant;
        this.db.prepare('UPDATE tasks SET result=? WHERE id=?').run(JSON.stringify(latest), row.id);
      }
      const latest = JSON.parse(this.db.prepare('SELECT result FROM tasks WHERE id=?').get(row.id).result);
      const incomplete = [1, 2].some((level) => latest.versions[level].status !== 'completed');
      latest.polishStatus = incomplete ? 'failed' : 'completed';
      if (incomplete) latest.polishError = '部分润色版本暂未生成，已有版本可正常查看和导出。';
      else delete latest.polishError;
      this.db
        .prepare("UPDATE tasks SET state='completed',result=?,error=NULL WHERE id=?")
        .run(JSON.stringify(latest), row.id);
      this.analytics.state(row.id, 'completed');
      this.diagnostics.record(row.id, 'task', 'completed', {elapsedMs: now() - row.created});
    } catch (error) {
      // Infrastructure failures in the optional lane never discard/refund a ready original.
      const latest = JSON.parse(
        this.db.prepare('SELECT result FROM tasks WHERE id=?').get(row.id).result || '{}'
      );
      latest.polishStatus = 'failed';
      latest.polishError = '部分润色暂未完成，原文可继续使用，可稍后重试。';
      this.db
        .prepare("UPDATE tasks SET state='completed',result=? WHERE id=?")
        .run(JSON.stringify(latest), row.id);
      this.analytics.state(row.id, 'completed');
      this.diagnostics.record(row.id, 'polish', 'failed', {reason: failureReason(error)});
    }
  }

  async drain(polishMany) {
    if (this.draining) return;
    if (this.busy) {
      this.wake?.();
      return;
    }
    this.busy = true;
    let releaseIdle;
    this.activePromise = new Promise((resolve) => {
      releaseIdle = resolve;
    });
    const active = new Map();
    const launch = (lane, row, work) => {
      const promise = work.call(this, row).finally(() => active.delete(lane));
      active.set(lane, promise);
    };
    try {
      while (true) {
        // One reserved lane for original ASR and one bounded lane for native versions 1/2.
        // A long optional version cannot block the next user's original.
        if (!this.draining && !active.has('original')) {
          const row = this.db
            .prepare(
              "SELECT * FROM tasks WHERE state='queued' AND deleted=0 AND expires>? ORDER BY created LIMIT 1"
            )
            .get(now());
          if (row) launch('original', row, this.runOriginal);
        }
        if (!this.draining && !active.has('polish')) {
          const row = this.db
            .prepare(
              "SELECT * FROM tasks WHERE state='polishing' AND deleted=0 AND expires>? ORDER BY created LIMIT 1"
            )
            .get(now());
          if (row) launch('polish', row, (task) => this.runPolish(task, polishMany));
        }
        if (!active.size) break;
        await Promise.race([
          ...active.values(),
          new Promise((resolve) => {
            this.wake = resolve;
          })
        ]);
        this.wake = null;
      }
      await Promise.all(active.values());
    } finally {
      this.busy = false;
      this.wake = null;
      this.activePromise = null;
      releaseIdle();
    }
  }
}
