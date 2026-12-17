import {request as httpsRequest} from 'node:https';
import {json} from './http-response.js';
import {normalizeHotwords} from './vocabulary.js';
import {recognizeTeleaiFile, teleaiBatchConfigured} from './teleai.js';

const transcriptionURL = 'https://fnn9wyp3ab.fn.6scloud.com/v1/audio/transcriptions';
export const maxRequestBytes = 26 * 1024 * 1024;

export function transcriptionConfigured(env) {
  return teleaiBatchConfigured(env) || Boolean(env.SILICONFLOW_TRANSCRIPTION_API_KEY);
}

// Background recognition can take longer than fetch's default header timeout.
async function postRecognition(form, key, signal, timeoutMs, taskId, level) {
  const started = Date.now();
  const encoded = new Request(transcriptionURL, {method: 'POST', body: form});
  const bytes = Buffer.from(await encoded.arrayBuffer());
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      transcriptionURL,
      {
        method: 'POST',
        signal,
        headers: {
          Authorization: 'Bearer ' + key,
          'Content-Type': encoded.headers.get('content-type'),
          'Content-Length': bytes.length
        }
      },
      (response) => {
        const headerMs = Date.now() - started;
        console.info(
          JSON.stringify({
            event: 'asr_headers',
            job: taskId,
            level,
            httpStatus: response.statusCode,
            headerMs
          })
        );
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > 20 * 1024 * 1024) request.destroy(Error('识别结果超过服务限制'));
          else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () =>
          resolve(
            new Response(Buffer.concat(chunks), {
              status: response.statusCode,
              headers: {
                'x-asr-upstream-status': String(response.statusCode),
                'x-asr-header-ms': String(headerMs),
                'x-asr-total-ms': String(Date.now() - started)
              }
            })
          )
        );
      }
    );
    request.setTimeout(timeoutMs, () => request.destroy(Error('识别服务长时间未响应')));
    request.on('error', (error) => reject(signal.aborted ? signal.reason : error));
    request.end(bytes);
  });
}

function normalizeSegments(result) {
  const native = Array.isArray(result.result?.sentences);
  const source = native ? result.result.sentences : Array.isArray(result.segments) ? result.segments : [];
  return source
    .flatMap((segment) => {
      const {text} = segment ?? {};
      const numericTime = (value) =>
        typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : NaN;
      const start = numericTime(native ? segment?.begin_time : segment?.start) / (native ? 1000 : 1);
      const end = numericTime(native ? segment?.end_time : segment?.end) / (native ? 1000 : 1);
      if (
        typeof text !== 'string' ||
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        end <= start
      )
        return [];
      const speaker = segment.speaker ?? segment.speaker_id ?? segment.speaker_label;
      return [
        {start, end, text, ...(typeof speaker === 'string' || Number.isInteger(speaker) ? {speaker} : {})}
      ];
    })
    .sort((a, b) => a.start - b.start);
}

export async function transcribe(request, env) {
  if (!transcriptionConfigured(env)) return json({error: '转写服务尚未配置'}, 503);
  if (Number(request.headers.get('content-length')) > maxRequestBytes)
    return json({error: '音频分段超过服务限制'}, 413);
  const input = await request.formData();
  const file = input.get('file');
  if (!file || typeof file === 'string' || !file.size || file.size > 25 * 1024 * 1024) {
    return json({error: '音频分段无效或超过服务限制'}, 400);
  }
  const configuredTimeout = Number(env.TRANSCRIPTION_TIMEOUT_SECONDS || 1800);
  const timeoutMs =
    Math.max(180, Math.min(3600, Number.isFinite(configuredTimeout) ? configuredTimeout : 1800)) * 1000;
  const signal = AbortSignal.timeout(timeoutMs);
  const startedAt = Date.now();
  let hotwords;
  try {
    hotwords = normalizeHotwords(JSON.parse(input.get('hotwords') || '[]'));
  } catch (error) {
    return json({error: error.message}, 400);
  }
  const smartLevel = Number(input.get('smart_level') || 0);
  if (![0, 1, 2].includes(smartLevel)) throw Error('润色等级无效');
  const option = {
    smart_level: smartLevel,
    enable_sd: input.get('diarize') === '1',
    enable_dialect_trans: input.get('dialect') === '1',
  };
  if (teleaiBatchConfigured(env)) {
    const {result, error, headerMs, totalMs} = await recognizeTeleaiFile(file, option, hotwords, env, signal);
    if (error) return json({error}, 502);
    const sentences = Array.isArray(result.result?.sentences) ? result.result.sentences : [];
    const alignedText = sentences.map(sentence => sentence?.text || '').join('\n');
    const polished = result.result?.smart_text ?? result.smart_text;
    const text = smartLevel > 0 && typeof polished === 'string' && polished.trim() ? polished : alignedText;
    if (!text.trim()) return json({error: '未识别到有效文字，录音已保留，可稍后重试。'}, 502);
    const segments = text === alignedText ? normalizeSegments(result) : [];
    const duration = result.meta_data?.business_duration;
    const response = json({
      text, segments, source: 'designated-asr',
      duration: Number.isFinite(duration) ? duration / 1000 : null,
      timestampStatus: segments.length ? 'available' : 'unavailable',
    });
    response.headers.set('x-asr-header-ms', String(headerMs));
    response.headers.set('x-asr-total-ms', String(totalMs));
    return response;
  }
  async function recognize(model) {
    const form = new FormData();
    form.set('file', file, file.name);
    form.set('model', model);
    form.set('response_format', 'verbose_json');
    form.set(
      'extra_body',
      JSON.stringify({
        ...option,
        ...(hotwords.length ? {hotwords} : {})
      })
    );
    form.append('timestamp_granularities[]', 'segment');
    return postRecognition(
      form,
      env.SILICONFLOW_TRANSCRIPTION_API_KEY,
      signal,
      timeoutMs,
      request.headers.get('x-task-id') || 'direct',
      smartLevel
    );
  }
  const model =
    input.get('diarize') === '1'
      ? 'XingChenAGI/XingChenASR-Diarize-V3.0'
      : 'XingChenAGI/XingChenASR-V3.2-Ultra';
  const response = await recognize(model);
  const timingHeaders = Object.fromEntries(
    ['x-asr-upstream-status', 'x-asr-header-ms', 'x-asr-total-ms'].map((key) => [
      key,
      response.headers.get(key) || '0'
    ])
  );
  const resultJSON = (value, status = 200) => {
    const out = json(value, status);
    for (const [key, value] of Object.entries(timingHeaders)) out.headers.set(key, value);
    return out;
  };
  if (!response.ok) {
    const errors = {
      401: '转写密钥无效',
      403: '转写服务访问被拒绝',
      429: '请求过于频繁，请稍后重试',
      413: '音频分段超过服务限制'
    };
    return resultJSON({error: errors[response.status] || '转写服务暂时不可用，请重试'}, 502);
  }
  let result = await response.json();
  if ((typeof result.text !== 'string' || !result.text.trim()) && Array.isArray(result.result?.sentences))
    result.text = result.result.sentences.map((s) => s.text || '').join('\n');
  if (typeof result.text !== 'string')
    result.text = normalizeSegments(result)
      .map((s) => s.text)
      .join('\n');
  let segments = normalizeSegments(result);
  if (!result.text.trim() && segments.length) result.text = segments.map((s) => s.text).join('\n');
  if (!segments.length && result.text.trim() && Date.now() - startedAt < 120000) {
    console.warn('Transcription returned no usable timestamps', {
      model,
      rawSegmentCount: Array.isArray(result.segments) ? result.segments.length : 0
    });
    try {
      const retried = await recognize('XingChenAGI/XingChenASR-Diarize-V3.0');
      if (retried.ok) {
        const candidate = await retried.json();
        const candidateSegments = normalizeSegments(candidate);
        if (typeof candidate.text === 'string' && candidateSegments.length) {
          result = candidate;
          segments = candidateSegments;
        }
      }
    } catch (error) {
      console.warn('Timestamp retry failed', error.name);
    }
  }
  if (
    Number(input.get('smart_level')) > 0 &&
    typeof result.smart_text === 'string' &&
    result.smart_text !== segments.map((s) => s.text).join('\n')
  )
    segments = [];
  const outputText =
    Number(input.get('smart_level')) > 0 && typeof result.smart_text === 'string' && result.smart_text.trim()
      ? result.smart_text
      : result.text;
  if (!outputText.trim()) {
    const describe = (value) =>
      Array.isArray(value)
        ? {type: 'array', count: value.length}
        : value && typeof value === 'object'
          ? {type: 'object', keys: Object.keys(value)}
          : typeof value === 'string'
            ? {type: 'string', chars: value.length}
            : {type: typeof value};
    console.warn(
      JSON.stringify({
        event: 'asr_empty_payload',
        job: request.headers.get('x-task-id') || 'direct',
        level: Number(input.get('smart_level') || 0),
        fields: Object.fromEntries(Object.entries(result).map(([name, value]) => [name, describe(value)])),
        resultFields:
          result.result && typeof result.result === 'object'
            ? Object.fromEntries(
                Object.entries(result.result).map(([name, value]) => [name, describe(value)])
              )
            : undefined
      })
    );
    return resultJSON({error: '未识别到有效文字，录音已保留，可稍后重试。'}, 502);
  }
  return resultJSON({
    text: outputText,
    segments,
    source: 'designated-asr',
    duration: Number.isFinite(result.duration) ? result.duration : null,
    timestampStatus: segments.length ? 'available' : 'unavailable'
  });
}
