// Only the user-designated transcription service may generate polish variants.
// Keep originals available while its native polishing contract is verified.
export async function polishVariants(result, levels) {
  return Object.fromEntries(levels.map(level => [level, {unavailable: true, error: '原生 ASR 润色接口尚未接通，待确认服务地址后开放。'}]));
}
export async function polishTranscript(result, level) {
  if (level === 0) return {...result, polishStatus: 'original'};
  throw Error('指定接口的原生润色尚未就绪，原文已保留。');
}
