const apiOrigin = '';
let data=(JSON.parse(localStorage.getItem('tingshu')||'null')||[]).filter(item=>!item.cloudId&&!item.pendingSubmission);let current,scope='all',type='all',urls={};const sample='说话人 1\n大家好，欢迎来到今天的讨论。我们想聊聊，怎样让记录变得更加轻松，让大家能够把注意力放回到交流本身。\n\n说话人 2\n是的。比起记录每一个字，更重要的是保留有价值的观点。在整理完文稿之后，我们还可以重新回顾这些想法。\n\n说话人 1\n接下来，我们会从使用场景出发，梳理具体需求，再一起确定下一步的行动。';function persist(){localStorage.setItem('tingshu',JSON.stringify(data.filter(item=>!item.pendingSubmission&&!item.cloudId)))}
const recordIcons = {
  rename: '<path d="m13.5 6.5 4 4M4 20l1-5L15.5 4.5a2.8 2.8 0 0 1 4 4L9 19l-5 1Zm0 0h16"/>',
  export: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>',
  delete: '<path d="M4 7h16M9 7V4h6v3m3 0-1 12a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1L6 7m4 4v5m4-5v5"/>'
};

function recordAction(icon, label, action) {
  const button = document.createElement('button');
  button.className = 'iconbutton';
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + recordIcons[icon] + '</svg>';
  button.onclick = action;
  return button;
}

function submittedAt(item){return Number(item.createdAt)||Number(item.transcribedAt)||(typeof item.id==='number'&&item.id>=1e12?item.id:0)}
function recordStatus(item){
 if(item.pendingSubmission&&item.error&&!item.submissionUncertain)return {kind:'failed',label:'提交失败',hint:'文件尚未提交成功，可重新提交。',retry:true};
 if(item.pendingSubmission)return {kind:item.submissionUncertain?'uncertain':'uploading',label:item.submissionUncertain?'提交待确认':item.submissionStatus||'上传中',hint:item.submissionUncertain?'正在确认任务是否收到，请勿重复提交。':'文件正在上传，请稍候。'};
 const state=item.cloudState||(item.processing?'transcribing':item.error?'failed':'completed');
 const originalReady=getVersion(item,0)?.status==='completed';
 if(state==='failed')return {kind:'failed',label:originalReady?'润色失败 · 原文可用':'转写失败',hint:originalReady?'原文已保留，可重试润色。':'音频已保留，可重试转写。',retry:true};
 if(state==='completed'&&[1,2].some(level=>getVersion(item,level)?.status==='failed'))return {kind:'partial',label:'已完成 · 部分润色失败',hint:'原文可查看，可重试未完成的润色。',retry:true};
 let etaHint='';
 if(item.eta&&Number.isFinite(item.eta.remainingSeconds)){
  const rem=item.eta.remainingSeconds;
  etaHint=rem<=3?'即将完成':rem<60?'预计还需约 '+rem+' 秒':'预计还需约 '+Math.ceil(rem/60)+' 分钟';
 }
 return {kind:state,label:({queued:'排队中',transcribing:'转写中',polishing:'润色中 · 原文可看',completed:'已完成'})[state]||'已保存',hint:etaHint||({queued:'已接单，无需重复提交',transcribing:'正在识别，完成后自动显示',polishing:'原文已就绪，润色生成中'})[state]||''};
}
async function retryRecord(item,button){
 if(!item.cloudId){
  const job=jobs.find(job=>job.item===item);
  if(!job?.file){showImport();notify('请重新选择原文件');return}
  if(submittingFile){notify('有文件正在上传，请稍后再试');return}
  if(job===recordImportJob){await submitLocalRecording();return}
  if(button)button.disabled=true;
  submittingFile=true;activeBatch=[job];Object.assign(item,{processing:true,error:false,failure:'',submissionStatus:'等待上传'});render();
  try{await upload(job.file,job)}finally{submittingFile=false;render()}
  return;
 }
 if(item.attempts>=4){showImport();notify('重试次数已用完，请重新上传文件');return}
 if(button)button.disabled=true;
 try{const response=await apiJSON('/api/jobs/'+item.cloudId+'/retry',{method:'POST'});mergeCloudJob(response.job);render();notify('已加入重试队列')}catch(error){notify(error.message);if(button)button.disabled=false}
}
function recordDate(item) {
  const value = submittedAt(item)||null;
  const date = new Date(value);
  if (value === null || Number.isNaN(date.getTime())) {
    const label = document.createElement('span');
    label.textContent = item.date || '日期未知';
    return label;
  }
  const stamp = document.createElement('time');
  const pad = number => String(number).padStart(2, '0');
  stamp.dateTime = date.toISOString();
  stamp.textContent = pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  stamp.title = '提交时间';
  stamp.className='submissionTime';
  stamp.textContent='提交于 '+stamp.textContent;
  return stamp;
}

function searchableText(item){return [item.name,item.duration,item.text,item.original?.text,item.taskSummary?.text,item.summary,...Object.values(item.versions||{}).map(v=>v.text),...Object.values(item.summaries||{}).map(v=>v.text)].filter(Boolean).join('\n').toLowerCase()}
function render(q = document.querySelector('.search').value) {
  const matches = data.filter(item =>
    (scope === 'trash' ? item.deleted : !item.deleted) &&
    (scope !== 'star' || item.star) &&
    (!['meeting', 'interview'].includes(scope) || item.group === scope) &&
    (type === 'all' || type === item.kind) &&
    searchableText(item).includes(q.toLowerCase())
  );
  matches.sort((a,b)=>submittedAt(b)-submittedAt(a));
  document.getElementById('count').textContent = matches.length + ' 个文件';
  rows.replaceChildren();
  for (const item of matches) {
    const card = document.createElement('article');
    card.className = 'filecard';

    const heading = document.createElement('header');
    const name = document.createElement('button');
    name.type = 'button';
    name.className = 'fileTitle';
    name.textContent = item.name;
    name.title = item.name;
    name.onclick = () => openDoc(item.id);

    const actions = document.createElement('div');
    actions.className = 'fileActions hoverActions';
    const removeButton = recordAction('delete', '删除记录', () => deleteRecord(item));
    removeButton.disabled = !!item.processing;
    actions.append(
      recordAction('rename', '重命名', () => openRename(item)),
      recordAction('export', '导出文稿', () => openExport(item)),
      removeButton
    );
    heading.append(name, actions);

    const excerpt = document.createElement('p');
    const rawExcerpt = item.text || (!item.upload ? sample : item.failure || '等待转写');
    excerpt.textContent = rawExcerpt.length > 260 ? rawExcerpt.slice(0, 260) + '…' : rawExcerpt;
    const footer = document.createElement('footer');
    const detail = document.createElement('span');
    const status=recordStatus(item);
    const badge=document.createElement('span');badge.className='recordStatus '+status.kind;badge.textContent=status.label;badge.setAttribute('role','status');
    const duration=document.createElement('span');duration.className='recordDuration';duration.textContent='时长 '+(item.duration||'待检测');
    detail.className='recordMetrics';detail.append(duration,badge);
    footer.append(detail,recordDate(item));
    card.append(heading,excerpt,footer);
    if(status.hint||status.retry){const line=document.createElement('div');line.className='recordStateHint';const hint=document.createElement('span');hint.textContent=status.hint;line.append(hint);if(status.retry){const retry=document.createElement('button');retry.type='button';retry.className='recordRetry';retry.textContent=item.pendingSubmission?'重新提交':item.attempts>=4?'重新上传':'重试';retry.onclick=()=>retryRecord(item,retry);line.append(retry)}card.append(line)}
    if (item.expiresAt) {
      const expiry = document.createElement('small');
      const d = new Date(item.expiresAt);
      const pad = n => String(n).padStart(2, '0');
      expiry.textContent = '保存至 ' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
      card.append(expiry);
    }
    rows.append(card);
  }
  if (!matches.length) {
    const empty=document.createElement('div');empty.className='recordEmpty';empty.setAttribute('role','status');
    empty.textContent=q?'没有找到匹配的记录':cloudSyncError?'记录暂时加载失败，已提交的任务仍在后台处理':!cloudLastSynced?'正在加载记录…':'还没有记录';
    if(cloudSyncError){const retry=document.createElement('button');retry.className='recordRetry';retry.textContent='重新加载';retry.onclick=()=>{void syncCloudJobs()};empty.append(retry)}
    else if(!q&&cloudLastSynced){const startBtn=document.createElement('button');startBtn.type='button';startBtn.className='mint emptyAction';startBtn.textContent='去上传或录音';startBtn.onclick=()=>home();empty.append(startBtn)}
    rows.append(empty);
  }
}

let renameTarget;
let renamePendingTarget=null;
function openRename(item,pendingFile=null) {
  renamePendingTarget=pendingFile;
  renameTarget = item;
  renameInput.setCustomValidity('');
  renameInput.value = splitMediaName(item.name).base;
  renameSuffixHint.textContent=splitMediaName(item.name).suffix?'文件格式 '+splitMediaName(item.name).suffix+' 将保留':'';
  renameDialog.showModal();
  renameInput.select();
}

function saveRecordName(event) {
  event.preventDefault();
  const name = renameInput.value.trim();
  if (!name) {
    renameInput.setCustomValidity('请输入文件名称');
    renameInput.reportValidity();
    return;
  }
  const suffix=splitMediaName(renameTarget.name).suffix;
  renameTarget.name = (suffix&&name.toLowerCase().endsWith(suffix.toLowerCase())?name.slice(0,-suffix.length):name)+suffix;
  if(renamePendingTarget){pendingNames.set(renamePendingTarget,renameTarget.name);renamePendingTarget=null;renameDialog.close();paintImport();notify('上传名称已修改');return;}
  persist();
  void saveCloudItem(renameTarget);
  if (current === renameTarget) document.getElementById('filename').textContent = renameTarget.name;
  renameDialog.close();
  render();
}


function splitMediaName(name){const match=name.match(/^(.*)(\.[^.]+)$/);return match&&mediaExtensions.includes(match[2].slice(1).toLowerCase())?{base:match[1],suffix:match[2]}:{base:name,suffix:''}}
let exportTarget;
function sharedSummary(item){
 if(item.taskSummary)return item.taskSummary;
 const entries=Object.values(item.summaries||{});
 return entries.filter(s=>s.state==='completed').sort((a,b)=>(b.createdAt||0)-(a.createdAt||0))[0]||entries.find(s=>s.state==='processing')||entries[0];
}

let exportContents;
function openExport(item) {
  exportTarget = item;
  exportVersion.value = String(item.selectedVersion || 0);
  refreshExport();
  exportDialog.showModal();
}
function refreshExport() {
  const item = exportTarget;
  const selected = Number(exportVersion.value);
  const version = getVersion(item, selected);
  const hasDraft = editor.open && editing && current === item;
  const transcript = (version?.text ?? (item.upload ? '' : sample.replace(/^\[\d{2}:\d{2}\]\s*/gm, ''))).trim();
  exportContents = {
    plain: hasDraft ? '' : transcript,
    summary: sharedSummary(item)?.text?.trim() || item.summary?.trim() || ''
  };
  document.getElementById('exportName').textContent = item.name;
  exportVersionHint.textContent = version?.status === 'completed' ? '将导出「' + versionLabels[selected] + '」' + (version.edited ? '的已编辑内容。' : '。') : '这个版本尚未就绪，请先选择其他版本。';
  for (const option of exportVersion.options) option.textContent = option.value + ' · ' + versionLabels[Number(option.value)] + (getVersion(item, Number(option.value))?.status === 'completed' ? '' : '（未就绪）');
  for (const button of exportDialog.querySelectorAll('[data-export]')) {
    const kind = button.dataset.export;
    button.disabled = !exportContents[kind];
    const hint = button.querySelector('small');
    if (!button.disabled) hint.textContent = kind === 'summary' ? 'Markdown' : 'TXT';
    else if (kind === 'summary') hint.textContent = '请先生成智能总结';
    else if (hasDraft) hint.textContent = '请先保存或取消文稿编辑';
    else hint.textContent = '此记录没有可导出的文稿';
  }
}

function exportRecord(kind) {
  const contents = exportContents[kind];
  if (!contents) return;
  const ext = kind === 'summary' ? 'md' : 'txt';
  const labels = {plain: '逐字稿', summary: '智能总结'};
  const name = exportTarget.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
  const suffix = name.split('.').pop().toLowerCase();
  const basename = name.includes('.') && mediaExtensions.includes(suffix) ? name.slice(0, -(suffix.length + 1)) : name;
  const url = URL.createObjectURL(new Blob([contents], {type: kind === 'summary' ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = (basename || 'LazyPeer') + '-' + (versionLabels[Number(exportVersion.value)] + '-') + labels[kind] + '.' + ext;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  exportDialog.close();
}

let toastTimer;function view(s,b){scope=s;document.querySelectorAll('.nav button').forEach(x=>x.classList.remove('active'));b.classList.add('active');sectiontitle.firstChild.textContent=b.textContent.trim().slice(1).trim()+' ';render()}function filter(t,b){type=t;document.querySelectorAll('.tabs button').forEach(x=>x.classList.remove('active'));b.classList.add('active');render()}function openDoc(id){if(editing)endEdit(false);replacePanel.hidden=true;current=data.find(x=>x.id===id);if(!current){notify('记录不存在或已删除');return}projectVersion(current);noteSearch.hidden=true;noteSearch.value="";document.getElementById("filename").textContent=current.name;text.value=current.text??(current.upload?'暂无转写内容':sample);player.style.display=urls[id]?'block':'none';player.src=urls[id]||'';renderSegments();renderSummary();restoreAudio(id);editor.showModal();if(current.cloudId)void refreshJobDetail(current)}function save(){current.text=text.value;persist();void saveCloudItem(current);notify('文稿已保存')}text.oninput=()=>{current.text=text.value;persist()};function star(){current.star=!current.star;persist();render();notify(current.star?'已加入星标':'已取消星标')}function notify(s){toast.textContent=s;toast.style.display='block';clearTimeout(toastTimer);toastTimer=setTimeout(()=>toast.style.display='none',2600)}
