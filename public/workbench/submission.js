const versionLabels = ['原文', '轻度润色', '书面润色'];
const versionDescriptions = ['保留识别原句，适合核对内容。', '整理标点与口头重复，保留原有表达。', '整理口语句式，让文稿更连贯、易读。'];
function getVersion(item, level = item?.selectedVersion || 0) {
  if (item?.versions) return item.versions[level];
  if (level === 0) return {text: item?.text || '', segments: item?.segments || [], status: item?.text ? 'completed' : 'pending'};
  return {status: 'missing'};
}
function projectVersion(item) {
  if (!item.versions) return;
  const variant = getVersion(item);
  item.text = variant?.text || '';
  item.segments = variant?.segments || [];
}
function versionMessage(item) {
  const variant = getVersion(item);
  return variant?.status === 'unavailable' ? variant.error : variant?.status === 'failed' ? Object.values(item.versions||{}).some(v=>v.status==='completed'&&v.text?.trim())?'这个版本暂未生成，已有版本可正常阅读和导出。':'本次转写未得到有效文字，录音已保留。'
    : variant?.status === 'missing' ? '这是之前的记录，可以补齐润色版本，无需重新上传。'
    : item.cloudState === 'transcribing' || !item.versions ? '正在转写音频，原文就绪后会自动显示。'
    : item.polishProgress?.phase === 'retrying' ? '模型响应较慢，正在重试。原文可正常阅读和导出。'
    : versionLabels[item.selectedVersion || 0] + '正在生成' + (item.polishProgress?.total ? '（已处理 ' + item.polishProgress.completed + '/' + item.polishProgress.total + ' 批）' : '') + '，你可以先查看原文。';
}
function updateVersionControl() {
  if (!current) return;
  for (const button of document.querySelectorAll('[data-version]')) {
    const level = Number(button.dataset.version);
    const status = getVersion(current, level)?.status;
    button.setAttribute('aria-pressed', String(level === (current.selectedVersion || 0)));
    button.disabled = editing;
    button.textContent = level + ' · ' + versionLabels[level] + (status === 'pending' ? ' …' : status === 'failed' ? ' !' : '');
    button.title = versionDescriptions[level] + (status === 'completed' ? '已就绪。' : status === 'unavailable' ? '原生接口待接通。' : status === 'failed' ? '暂未生成。' : '等待生成。');
  }
  const variant = getVersion(current);
  retryVersions.hidden = !current.cloudId || current.processing || (current.selectedVersion||0)===0 || !['failed', 'missing'].includes(variant?.status) && variant?.source !== 'legacy-text-model';
  retryVersions.textContent = variant?.source === 'legacy-text-model' ? '生成原生版本' : variant?.status === 'missing' ? '生成润色版本' : '重试未生成版本';
  const emptyCompleted=variant?.status==='completed'&&!variant.text?.trim();
  editToggle.disabled = variant?.status !== 'completed'||emptyCompleted;
  polishNotice.textContent = emptyCompleted?'未识别到有效文字，录音已保留，可重试。':variant?.status === 'completed'
    ? (variant.source === 'legacy-text-model' ? '历史文本模型版本，并非原生 ASR 润色。' : versionDescriptions[current.selectedVersion || 0]) + (variant.edited ? ' 已编辑。' : '') + (current.cloudState === 'polishing' ? ' 其他版本正在生成。' : '')
    : current.failure ? '转写未完成：' + (/未识别到有效文字/.test(current.failure)?'未识别到有效文字，录音已保留。':current.failure) : current.pendingSubmission ? current.submissionStatus + '，上传完成前请保持页面打开。' : versionMessage(current);
  if (current.expiresAt) {
    const d = new Date(current.expiresAt);
    const pad = n => String(n).padStart(2, '0');
    const dateStr = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    polishNotice.textContent = polishNotice.textContent.replace(/[。.]\s*$/, '') + ' · 保存至 ' + dateStr;
  }
}
function changeTranscriptVersion(level) {
  if (editing) { notify('请先保存或取消当前编辑'); return; }
  current.selectedVersion = level;
  if (current.cloudId) localStorage.setItem('lp-version-' + current.cloudId, String(level));
  projectVersion(current);
  renderSummary();
  text.value = current.text;
  noteSearch.value = '';
  renderSegments();
  document.getElementById('segments').scrollTop = 0;
  persist();
}

async function validateMediaFiles(files, reportError) {
  const accepted = [];
  for (const input of Array.from(files).slice(0, 20)) {
    const error = mediaFileError(input);
    if (error) { reportError(input.name + '：' + error); continue; }
    const duration = await new Promise(resolve => {
      const element = document.createElement('audio');
      const url = URL.createObjectURL(input);
      const done = value => {
        clearTimeout(timeout);
        element.onloadedmetadata = element.onerror = null;
        element.removeAttribute('src');
        element.load();
        URL.revokeObjectURL(url);
        resolve(value);
      };
      const timeout = setTimeout(() => done(null), 4000);
      element.preload = 'metadata';
      element.onloadedmetadata = () => done(Number.isFinite(element.duration) ? element.duration : null);
      element.onerror = () => done(null);
      element.src = url;
    });
    if (duration > 3600.15) { reportError(input.name + '：超过 1 小时，暂不支持上传'); continue; }
    accepted.push(input);
  }
  return accepted;
}

async function addFiles(files) {
  if (checkingImportFiles) {
    importFileStatus.textContent = '正在检查上一批文件，检查完成后请重新添加。';
    return;
  }
  const slots = Math.max(0, 20 - pending.length);
  const selected = Array.from(files);
  if (!selected.length) return;
  if (!slots) { importFileStatus.textContent = '一次最多添加 20 个文件'; return; }
  const candidates = selected.slice(0, slots);
  const errors = [];
  checkingImportFiles = true;
  importCheckProgress.hidden = false;
  importFileStatus.textContent = candidates.length === 1
    ? '正在检查 ' + candidates[0].name
    : '正在检查 ' + candidates.length + ' 个文件';
  paintImport();
  try {
    const accepted = await validateMediaFiles(candidates, error => errors.push(error));
    pending.push(...accepted.slice(0, Math.max(0, 20 - pending.length)));
    importFileStatus.textContent = errors.length
      ? errors[0] + (errors.length > 1 ? '，另有 ' + (errors.length - 1) + ' 个文件未加入' : '')
      : selected.length > slots ? '一次最多添加 20 个文件，已保留前 ' + slots + ' 个' : '';
  } catch {
    importFileStatus.textContent = '无法读取所选文件，请重新选择。';
  } finally {
    checkingImportFiles = false;
    importCheckProgress.hidden = true;
    paintImport();
  }
}

async function quickUpload(files) {
  if (!files.length) return;
  showImport();
  await addFiles(files);
}

function createSubmissionJob(selected, diarize, requestKey = crypto.randomUUID()) {
  const job = {
    file: selected, state: '等待上传', progress: 0,
    diarize, polish: 0,
    requestKey,
  };
  job.item = {
    id: 'pending-' + job.requestKey, requestKey:job.requestKey, name: pendingFileName(selected), upload: true, kind: 'audio',
    pendingSubmission: true, processing: true, submissionStatus: '等待上传',
    duration: '待检测', text: '', segments: [], diarize: job.diarize, polish: job.polish,
    transcribedAt: Date.now(),
  };
  data.unshift(job.item);
  jobs.unshift(job);
  return job;
}
async function submitQueue() {
  if (checkingImportFiles) return;
  if (submittingFile) { importFileStatus.textContent = '还有文件正在上传，请稍候再提交。'; return; }
  const files = pending.slice(0, 20);
  if (!files.length) return;
  if (guestQuota && files.length > guestQuota.remainingFiles) {
    importFileStatus.textContent = '今日还剩 ' + guestQuota.remainingFiles + ' 次，请减少文件数量后提交。';
    return;
  }
  pending.splice(0, files.length);
  importFileStatus.textContent = '';
  const batch = files.map(file => createSubmissionJob(file, importSpeakers.checked));
  activeBatch = batch;
  submittingFile = true;
  setImportMode(true);
  importer.close();
  records();
  openDoc(batch[0].item.id);
  progressBox.showModal();
  try {
    for (const job of batch) {
      activeBatch = [job];
      await upload(job.file, job);
    }
  } finally {
    submittingFile = false;
    activeBatch = batch;
    paintImport();
    if (progressBox.open) {
      const unconfirmed = batch.find(job => !job.item.cloudId);
      if (unconfirmed) paintProgress(unconfirmed);
      else progressBox.close();
    }
  }
}

async function upload(file, job) {
  const error = mediaFileError(file);
  if (error) { notify(error); return; }
  try {
    job.state = '检查并准备音频';
    job.prepProgress = null;
    job.etaSeconds = null;
    const prepareStarted = Date.now();
    paintProgress(job);
    const {audio, duration} = await prepareAudio(file, ({ratio}) => {
      if (job.state !== '检查并准备音频') return;
      job.prepProgress = Math.round(ratio * 100);
      const elapsedSec = (Date.now() - prepareStarted) / 1000;
      if (elapsedSec >= 0.8 && ratio >= 0.03) {
        job.etaSeconds = Math.max(1, Math.round((elapsedSec / ratio) * (1 - ratio)));
      }
      paintProgress(job);
    });
    const prepareMs=Date.now()-prepareStarted;
    if (duration > 3600.15) throw Error('超过 1 小时，暂不支持上传');
    if (!guestQuota) updateQuota(await apiJSON('/api/session'));
    if (!guestQuota.remainingFiles || duration > guestQuota.remainingSeconds + 0.15) throw Error('今日剩余次数或时长不足，未上传文件');
    const form = new FormData();
    form.set('file', audio);
    form.set('name', job.item.name);
    form.set('prepare_ms',String(prepareMs));
    form.set('diarize', job.diarize ? '1' : '0');
    form.set('polish', String(job.polish));
    const uploadStarted = Date.now();
    let smoothSpeed = 0;
    job.etaSeconds = null;
    const response = await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/jobs');
      xhr.setRequestHeader('Idempotency-Key', job.requestKey);
      xhr.timeout = 120000;
      xhr.upload.onprogress = event => {
        job.state = '上传中';
        job.progress = event.lengthComputable ? Math.round(100 * event.loaded / event.total) : null;
        if (event.lengthComputable && event.loaded > 0) {
          const elapsedSec = (Date.now() - uploadStarted) / 1000;
          if (elapsedSec >= 0.8) {
            const instant = event.loaded / elapsedSec;
            smoothSpeed = smoothSpeed ? smoothSpeed * 0.6 + instant * 0.4 : instant;
            job.etaSeconds = smoothSpeed > 0 ? Math.max(1, Math.round((event.total - event.loaded) / smoothSpeed)) : null;
          }
        }
        paintProgress(job);
      };
      xhr.upload.onload = () => { job.state = '检查文件'; job.etaSeconds = null; paintProgress(job); };
      xhr.onload = () => {
        try {
          const value = JSON.parse(xhr.responseText);
          if (value.quota) updateQuota(value.quota);
          if (xhr.status < 200 || xhr.status >= 300) reject(Error(value.error || '上传失败'));
          else resolve(value);
        } catch { const error=Error('服务响应异常，正在确认后台是否已接受任务');error.submissionUncertain=xhr.status===0||(xhr.status>=200&&xhr.status<300);reject(error); }
      };
      xhr.onerror=xhr.ontimeout=()=>{const error=Error('连接中断，正在确认提交，已接受的任务会继续处理');error.submissionUncertain=true;reject(error)};
      xhr.send(form);
    });
    updateQuota(response.quota);
    cloudRevision++;
    // Polling may have recovered this task before its upload acknowledgement arrives.
    // Keep that newer state and reuse the same card rather than adding another one.
    if(job.item.cloudId!==response.job.id)job.item=mergeCloudJob(response.job);
    job.state = cloudStates[job.item.cloudState]||cloudStates[response.job.state];
    job.etaSeconds = job.item.eta?.remainingSeconds ?? null;
    persist(); render(); paintProgress(job);
    if (current === job.item && editor.open) void restoreAudio(job.item.id);
    notify('已开始转写，可关闭页面稍后查看');
  } catch (error) {
    if(job.item.cloudId){
      job.state=cloudStates[job.item.cloudState];persist();render();paintProgress(job);
      notify('已从后台找回任务，无需重复上传');return;
    }
    job.state=error.submissionUncertain?'正在确认提交':'失败';
    job.etaSeconds=null;
    Object.assign(job.item,{processing:!!error.submissionUncertain,error:!error.submissionUncertain,failure:error.submissionUncertain?'':error.message,submissionUncertain:!!error.submissionUncertain,submissionStatus:error.submissionUncertain?'正在确认提交':'提交失败'});
    render();
    if(current===job.item&&editor.open)renderSegments();
    paintProgress(job);notify(error.message);void syncCloudJobs();
  }
}

function paintProgress(job = activeBatch[0]) {
  if (!job) return;
  const formatEta = seconds => {
    if (!Number.isFinite(seconds)) return '';
    if (seconds <= 3) return '即将完成';
    if (seconds < 60) return '预计还需约 ' + Math.round(seconds) + ' 秒';
    return '预计还需约 ' + Math.ceil(seconds / 60) + ' 分钟';
  };
  const measuredUpload = job.state === '上传中' && Number.isFinite(job.progress);
  const measuredPrep = job.state === '检查并准备音频' && Number.isFinite(job.prepProgress);
  const label = measuredUpload ? '正在上传 ' + job.progress + '%'
    : measuredPrep ? '准备音频 ' + job.prepProgress + '%'
    : job.state;
  const etaText = formatEta(job.etaSeconds);
  if (job.item?.pendingSubmission && job.item.processing) {
    job.item.submissionStatus = label + (etaText ? ' · ' + etaText : '');
    if (current === job.item && editor.open) renderSegments();
    render();
  }
  progressNumber.textContent = label;
  progressMessage.textContent = job.item?.failure || job.file.name;
  uploadProgress.hidden = Boolean(job.item?.cloudId || job.item?.error || job.item?.submissionUncertain);
  if (measuredUpload) uploadProgress.value = job.progress;
  else if (measuredPrep) uploadProgress.value = job.prepProgress;
  else uploadProgress.removeAttribute('value');
  progressSteps.textContent = job.item?.cloudId ? (etaText ? '已提交后台 · ' + etaText : '任务已保存，后台会继续处理。')
    : job.item?.error ? '可在我的记录中重试。'
    : job.item?.submissionUncertain ? '正在确认文件是否已收到，请查看我的记录。'
    : (etaText ? etaText + ' · ' : '') + '上传完成前请保持页面打开';
}
