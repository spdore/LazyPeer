// Adapter for the supplied LLM_File_Transcription_HTTP_API contract.
// No chat/completions endpoint or external text model is used.
export function buildNativeRequest({requestId, audioUrl, callbackUrl, smartLevel, diarize = false}) {
  if (![0, 1, 2].includes(smartLevel)) throw Error('原生润色等级必须为 0、1 或 2');
  for (const value of [audioUrl, callbackUrl]) {
    if (!['http:', 'https:'].includes(new URL(value).protocol)) throw Error('音频与回调地址必须是 HTTP 或 HTTPS');
  }
  if (typeof requestId !== 'string' || !requestId) throw Error('缺少任务编号');
  return {
    req_id: requestId,
    audio: {file_link: audioUrl},
    option: {callback_url: callbackUrl, enable_sd: Boolean(diarize), smart_level: smartLevel},
  };
}

export async function submitNativeRequest({endpoint, key, ...options}, transport = fetch) {
  const body = buildNativeRequest(options);
  const response = await transport(endpoint, {
    method: 'POST', redirect: 'manual',
    headers: {'Content-Type': 'application/json', ...(key ? {Authorization: 'Bearer ' + key} : {})},
    body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
  });
  if (response.status === 404) throw Error('原生 ASR 接口路径不存在，请配置文档对应的服务地址');
  if (!response.ok) throw Error('原生 ASR 提交失败：HTTP ' + response.status);
  const value = await response.json();
  if (value.code !== 10000 || typeof value.task_id !== 'string' || !value.task_id) throw Error('原生 ASR 未接受任务');
  return {taskId: value.task_id};
}

export function parseNativeResult(payload, smartLevel) {
  if (![0, 1, 2].includes(smartLevel)) throw Error('原生润色等级无效');
  if (payload.code !== 10000 || !payload.result) throw Error('原生 ASR 任务未成功');
  const sentences = Array.isArray(payload.result.sentences) ? payload.result.sentences : [];
  const segments = sentences.flatMap(sentence => {
    const start = Number(sentence.begin_time) / 1000, end = Number(sentence.end_time) / 1000;
    if (sentence.begin_time == null || sentence.end_time == null || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || typeof sentence.text !== 'string') return [];
    return [{start, end, text: sentence.text, ...(sentence.speaker_id != null ? {speaker: sentence.speaker_id} : {})}];
  });
  const sentenceText = sentences.map(sentence => sentence.text).filter(text => typeof text === 'string').join('\n');
  // Whole-document smart text can be restructured. Never fabricate its sentence timings.
  const smartText = smartLevel > 0 && typeof payload.result.smart_text === 'string' ? payload.result.smart_text.trim() : '';
  const text = smartText || sentenceText;
  if (!text.trim()) throw Error('原生 ASR 未返回可用文稿');
  const duration = Number(payload.meta_data?.business_duration) / 1000;
  return {
    text, segments: smartText && smartText !== sentenceText ? [] : segments,
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    smartLevel, source: 'native-asr',
    timestampStatus: smartText && smartText !== sentenceText || !segments.length ? 'unavailable' : 'available',
  };
}
