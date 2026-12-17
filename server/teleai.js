import {randomBytes, randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

const gateway = 'https://api-maas.teleai.com.cn';
const batchUrl = gateway + '/aipaas/voice/v1/xingAsrNostreaming/llm-filetrans';
const queryUrl = gateway + '/aipaas/lm/v1/asyncResult/query';
export const liveUrl = 'wss://api-maas.teleai.com.cn/aipaas/voice/v1/xingAsrStreaming/llm-asr';
export const transferPath = '/api/teleai/transfer/';
const pending = new Map();

export function teleaiHeaders(env) {
  return {
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + env.TELEAI_API_KEY,
    ...(env.TELEAI_APP_ID ? {'X-APP-ID': env.TELEAI_APP_ID} : {}),
  };
}

export function teleaiBatchConfigured(env) {
  return Boolean(env.TELEAI_API_KEY && env.TELEAI_PUBLIC_BASE_URL);
}

function recognitionError(code, status) {
  if (status === 401 || status === 403 || code === 10101) return '天翼 AI API Key 无效或未开通该识别服务';
  if (status === 429 || code === 10102) return '天翼 AI 并发请求过多，请稍后重试';
  if ([10201, 10603].includes(code)) return '天翼 AI 无法下载音频，请检查公网地址';
  if ([10202, 10604, 10605].includes(code)) return '天翼 AI 无法解码音频，请检查音频格式';
  if ([10203, 10204, 10607, 10608].includes(code)) return '音频大小或时长超过天翼 AI 限制';
  return '天翼 AI 识别暂不可用，请重试';
}

function reportOfflineFailure(level, phase, response, code) {
  console.warn(JSON.stringify({
    event: 'teleai_batch_failure',
    level, phase, httpStatus: response.status,
    code: Number.isFinite(code) ? code : undefined,
  }));
  return {error: recognitionError(code, response.status)};
}

export async function recognizeTeleaiFile(file, option, hotwords, env, signal) {
  const token = randomBytes(24).toString('base64url');
  const reqId = randomUUID().replaceAll('-', '');
  const publicBase = URL.parse(env.TELEAI_PUBLIC_BASE_URL);
  if (publicBase?.protocol !== 'https:') return {error: '天翼 AI 离线识别需要公网 HTTPS 地址'};

  const audioUrl = new URL(transferPath + token + '/audio', publicBase);
  pending.set(token, file);
  try {
    const started = Date.now();
    const headers = teleaiHeaders(env);
    const submit = () => fetch(batchUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        req_id: reqId,
        return_mode: 1,
        audio: {file_link: audioUrl.href},
        option,
        ...(hotwords.length ? {context: {hotwords}} : {}),
      }),
      signal,
    });
    let response = await submit();
    if (response.status === 429) {
      await response.body?.cancel();
      await delay(2500, undefined, {signal});
      response = await submit();
    }
    const headerMs = Date.now() - started;
    const acknowledgement = await response.json().catch(() => null);
    const taskId = acknowledgement?.output?.task_id;
    if (!response.ok || typeof taskId !== 'string' || !taskId) {
      signal.throwIfAborted();
      return reportOfflineFailure(option.smart_level, 'submit', response, Number(acknowledgement?.code));
    }

    const lookup = queryUrl + '?' + new URLSearchParams({requestId: taskId});
    while (true) {
      await delay(2500, undefined, {signal});
      const returned = await fetch(lookup, {headers, signal});
      const payload = await returned.json().catch(() => null);
      signal.throwIfAborted();
      const result = payload?.output;
      const code = Number(result?.code ?? payload?.code);
      if (returned.status === 429 || [990003, 10801].includes(code) ||
          ['PENDING', 'RUNNING'].includes(result?.task_status)) continue;
      if (!returned.ok || code !== 10000) return reportOfflineFailure(option.smart_level, 'query', returned, code);
      return {result, headerMs, totalMs: Date.now() - started};
    }
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    pending.delete(token);
  }
}

export function serveTeleaiTransfer(request, pathname) {
  const token = pathname.slice(transferPath.length).match(/^([A-Za-z0-9_-]{32})\/audio$/)?.[1];
  const file = pending.get(token);
  if (!file) return new Response(null, {status: 404});
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, {status: 405});
  return new Response(request.method === 'HEAD' ? null : file, {
    headers: {'Content-Type': file.type, 'Content-Length': String(file.size), 'Cache-Control': 'no-store'},
  });
}
