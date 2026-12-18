const cloudStates = {queued: '排队中', transcribing: '转写中', polishing: '润色中', completed: '已完成', failed: '转写失败'};
let guestQuota = null;
let cloudSyncing = false;
let cloudRevision = 0;
let cloudLastSynced = 0;
let cloudSyncError=false;
const detailRequests=new Set();
let submittingFile = false;
const dirtyCloudItems = new Set();
let loadedAppVersion = null;
let pendingAppUpdate = false;

function isUserBusyForReload() {
  if (submittingFile) return true;
  if (typeof editing !== 'undefined' && editing) return true;
  if (typeof recordingBusy === 'function' && recordingBusy()) return true;
  if (typeof progressBox !== 'undefined' && progressBox?.open) return true;
  return false;
}

function maybeShowUpdateBanner() {
  if (!pendingAppUpdate || isUserBusyForReload()) return;
  const banner = document.getElementById('updateBanner');
  if (banner) banner.hidden = false;
}

function checkAppVersion(version) {
  if (!version) return;
  if (!loadedAppVersion) { loadedAppVersion = version; return; }
  if (loadedAppVersion !== version) {
    pendingAppUpdate = true;
    maybeShowUpdateBanner();
  }
}

async function apiJSON(path, options = {}) {
  const response = await fetch(apiOrigin + path, {...options, signal: options.signal || AbortSignal.timeout(20000), credentials: 'same-origin'});
  checkAppVersion(response.headers.get('x-app-version'));
  let body;
  try { body = await response.json(); } catch { throw Error('服务响应异常，请稍后重试'); }
  if (body.quota) updateQuota(body.quota);
  if (!response.ok) throw Error(body.error || '操作失败，请重试');
  return body;
}

function updateQuota(quota) {
  guestQuota = quota;
  guestAllowance.textContent = '今日剩 ' + quota.remainingFiles + ' 次';
  retentionHint.textContent = '保存 ' + quota.retentionDays + ' 天';
}

function mergeCloudJob(job) {
  const id = 'cloud-' + job.id;
  const existing=data.find(item=>item.id===id||item.cloudId===job.id);
  const pendingId=job.requestKey?'pending-'+job.requestKey:null;
  const placeholder=job.requestKey?data.find(item=>item.pendingSubmission&&(item.requestKey===job.requestKey||item.id===pendingId)):null;
  let item=(existing&&(current===existing||dirtyCloudItems.has(existing.id)))?existing:placeholder||existing;
  if(!item){
    const remembered=Number(localStorage.getItem('lp-version-'+job.id)||0);
    item={id,cloudId:job.id,upload:true,kind:'audio',alignment:'verbose',selectedVersion:[0,1,2].includes(remembered)?remembered:0};
    data.unshift(item);
  }
  if(placeholder){
    if(item.selectedVersion==null)item.selectedVersion=existing?.selectedVersion||0;
    if(current===placeholder||current===existing)current=item;
    if(typeof exportTarget!=='undefined'&&(exportTarget===placeholder||exportTarget===existing))exportTarget=item;
    for(const queued of jobs)if(queued.item===placeholder||queued.item===existing||queued.requestKey===job.requestKey)queued.item=item;
    if(urls[placeholder.id]){urls[id]=urls[placeholder.id];delete urls[placeholder.id]}
  }
  if(!job.compact)item.detailLoaded=true;
  item.id=id;item.cloudId=job.id;item.requestKey=job.requestKey||item.requestKey;
  delete item.pendingSubmission;delete item.submissionStatus;delete item.submissionUncertain;
  data=data.filter(row=>row===item||(row.id!==id&&(!pendingId||row.id!==pendingId)));
  if(job.compact){
    const keepSegments=(variant,previous)=>({...variant,segments:variant?.text===previous?.text?previous?.segments||[]:[]});
    job={...job,versions:job.versions?Object.fromEntries(Object.entries(job.versions).map(([level,variant])=>[level,keepSegments(variant,item.versions?.[level])])):job.versions,
      original:job.original?keepSegments(job.original,item.original):job.original,
      segments:job.text===item.text?item.segments||[]:[]};
  }
  const previousText = item.text;
  const previousSegments = JSON.stringify(item.segments || []);
  const previousProcessing = item.processing;
  const previousFailure = item.failure;
  const preserveEdits = dirtyCloudItems.has(id) || (editing && current === item);
  const draft = {
    alignment: 'verbose', name: job.name, duration: clock(job.duration), text: job.text || '', segments: job.segments || [],
    processing: ['queued', 'transcribing', 'polishing'].includes(job.state),
    attempts:job.attempts, error: job.state === 'failed', failure: job.failure, cloudState: job.state, processingInfo:job.processingInfo, eta:job.eta||null, etaSyncedAt:Date.now(),
    expiresAt: job.expiresAt, createdAt: job.createdAt, transcribedAt: job.createdAt, original: job.original,
    taskSummary: job.taskSummary, summaries: job.summaries, dialect: job.dialect, versions: job.versions, polishProgress: job.polishProgress, polish: job.polish, diarize: job.diarize, polishStatus: job.polishStatus, polishError: job.polishError,
  };
  if (preserveEdits) { delete draft.name; delete draft.text; delete draft.segments; }
  Object.assign(item, draft);
  if (!preserveEdits) projectVersion(item);
  if (current === item && editor.open && !editing) {
    text.value = item.text;
    document.getElementById('filename').textContent = item.name;
    if (previousText !== item.text || previousSegments !== JSON.stringify(item.segments || []) || (!item.text || !item.segments?.length) && (previousProcessing !== item.processing || previousFailure !== item.failure)) renderSegments();
    else updateVersionControl();
    renderSummary();
  }
  if (exportDialog.open && exportTarget === item) refreshExport();
  if(typeof liveRecording!=='undefined'&&liveRecording?.requestKey&&liveRecording.requestKey===job.requestKey&&liveRecording.phase!=='submitted'){
    recordImportJob=jobs.find(queued=>queued.requestKey===job.requestKey)||{item};void liveRecording.markSubmitted(job.requestKey);
  }
  return item;
}

async function refreshJobDetail(item){
 if(!item.cloudId||detailRequests.has(item.cloudId))return;
 detailRequests.add(item.cloudId);
 try{const response=await apiJSON('/api/jobs/'+item.cloudId);mergeCloudJob(response.job);render()}
 catch(error){console.warn('Task detail sync failed',error.name);if(current===item&&editor.open){const message=document.querySelector('#segments .taskWaitStatus');if(message)message.textContent='状态同步暂时中断，任务仍在后台处理，正在重连。'}}
 finally{detailRequests.delete(item.cloudId)}
}

async function syncCloudJobs() {
  if (cloudSyncing) return;
  cloudSyncing = true;
  try {
    const revision = cloudRevision;
    if(editor.open&&current?.cloudId)await refreshJobDetail(current);
    const response = await apiJSON('/api/jobs?compact=1',{signal:AbortSignal.timeout(60000)});
    if (revision !== cloudRevision) return;
    const live = new Set(response.jobs.map(job => 'cloud-' + job.id));
    data = data.filter(item => !item.cloudId || live.has(item.id) || dirtyCloudItems.has(item.id));
    for (const job of response.jobs) mergeCloudJob(job);
    cloudLastSynced = Date.now();cloudSyncError=false;
    persist();
    render();
    for (const job of jobs) {
      if (!job.item?.cloudId) continue;
      job.state = cloudStates[job.item.cloudState] || job.state;
    }
    paintImport();
    cloudConnection.textContent = '';
    maybeShowUpdateBanner();
  } catch(error) {
    cloudSyncError=true;render();
    console.warn('Task list sync failed',error.name);
    cloudConnection.textContent = '正在重连服务，已提交任务不受影响';
  } finally { cloudSyncing = false; }
}

async function saveCloudItem(item) {
  if (!item.cloudId) return;
  const variant = getVersion(item);
  if (item.versions && variant?.status === 'completed') Object.assign(variant, {text: item.text, segments: item.segments, edited: true});
  dirtyCloudItems.add(item.id);
  try {
    await apiJSON('/api/jobs/' + item.cloudId, {
      method: 'PATCH', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({name: item.name, ...(getVersion(item)?.status === 'completed' ? {text: item.text, segments: item.segments || [], version: item.selectedVersion || 0} : {})}),
    });
    cloudRevision++;
    dirtyCloudItems.delete(item.id);
  } catch (error) { notify('同步失败，修改仍保留在当前页面，请重新保存后再关闭'); }
}

async function deleteRecord(item) {
  if (item.processing) return;
  if (typeof confirm === 'function' && !confirm('删除「' + item.name + '」？删除后无法恢复。')) return;
  try {
    if (item.cloudId) {
      await apiJSON('/api/jobs/' + item.cloudId, {method: 'DELETE'});
      data = data.filter(row => row !== item);
    } else item.deleted = true;
    persist();
    render();
    notify('记录已删除');
  } catch (error) { notify(error.message); }
}

async function retryCurrentTranscription() {
  const item = current;
  if (item.processing) return;
  if (!item.cloudId) {
    notify('这是本机旧记录，请通过上传入口重新提交原文件');
    return;
  }
  try {
    const response = await apiJSON('/api/jobs/' + item.cloudId + '/retry', {method: 'POST'});
    mergeCloudJob(response.job);
    renderSegments();
    render();
  } catch (error) { notify(error.message); }
}

async function restoreAudio(id) {
  if (urls[id]) return;
  const item = data.find(item => item.id === id);
  if (item?.cloudId) {
    urls[id] = '/api/jobs/' + item.cloudId + '/audio';
    if (current === item) {
      player.src = urls[id];
      player.style.display = 'block';
      renderSegments();
    }
    return;
  }
  try {
    const audio = await audioStore('get', id);
    if (audio && current?.id === id) {
      urls[id] = URL.createObjectURL(audio);
      player.src = urls[id];
      player.style.display = 'block';
      renderSegments();
    }
  } catch {}
}
