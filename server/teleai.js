import {randomBytes, randomUUID} from 'node:crypto';
import {addAbortListener} from 'node:events';
import {json} from './http-response.js';

const gateway = 'https://api-maas.teleai.com.cn';
const batchUrl = gateway + '/aipaas/voice/v1/xingAsrNostreaming/llm-filetrans';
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

export async function recognizeTeleaiFile(file, option, hotwords, env, signal) {
  const token = randomBytes(24).toString('base64url');
  const reqId = randomUUID().replaceAll('-', '');
  const publicBase = URL.parse(env.TELEAI_PUBLIC_BASE_URL);
  if (publicBase?.protocol !== 'https:') return {error: '天翼 AI 离线识别需要公网 HTTPS 地址'};

  const url = new URL(transferPath + token + '/', publicBase);
  const {promise, resolve} = Promise.withResolvers();
  pending.set(token, {file, reqId, resolve});
  const abort = addAbortListener(signal, () => resolve(null));
  try {
    const started = Date.now();
    const response = await fetch(batchUrl, {
      method: 'POST',
      headers: teleaiHeaders(env),
      body: JSON.stringify({
        req_id: reqId,
        enable_callback: true,
        callback_url: new URL('result', url).href,
        return_mode: 0,
        audio: {file_link: new URL('audio', url).href},
        option,
        ...(hotwords.length ? {context: {hotwords}} : {}),
      }),
      signal,
    });
    const headerMs = Date.now() - started;
    const acknowledgement = await response.json().catch(() => null);
    if (!response.ok || Number(acknowledgement?.code) !== 10000) {
      signal.throwIfAborted();
      return {error: recognitionError(Number(acknowledgement?.code), response.status)};
    }

    const result = await promise;
    signal.throwIfAborted();
    const code = Number(result.code ?? result.status);
    if (code !== 10000) return {error: recognitionError(code)};
    return {result, headerMs, totalMs: Date.now() - started};
  } finally {
    abort[Symbol.dispose]();
    pending.delete(token);
  }
}

export async function serveTeleaiTransfer(request, pathname) {
  const parts = pathname.slice(transferPath.length).match(/^([A-Za-z0-9_-]{32})\/(audio|result)$/);
  if (!parts) return new Response(null, {status: 404});
  const [, token, resource] = parts;
  const transfer = pending.get(token);
  if (resource === 'audio') {
    if (!transfer) return new Response(null, {status: 404});
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, {status: 405});
    const {file} = transfer;
    return new Response(request.method === 'HEAD' ? null : file, {
      headers: {'Content-Type': file.type, 'Content-Length': String(file.size), 'Cache-Control': 'no-store'},
    });
  }
  if (request.method !== 'POST') return new Response(null, {status: 405});
  if (transfer) {
    const result = await request.json().catch(() => null);
    if (!result || (result.req_id && result.req_id !== transfer.reqId) || !result.task_id) {
      return json({ok: false}, 400);
    }
    if (![10801, 990003].includes(Number(result.code ?? result.status))) transfer.resolve(result);
  }
  return json({ok: true});
}
