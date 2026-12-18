function clock(t){return Math.floor(t/60).toString().padStart(2,'0')+':'+Math.floor(t%60).toString().padStart(2,'0')}
function wav(samples,rate){let buffer=new ArrayBuffer(44+samples.length*2),v=new DataView(buffer);function str(o,s){for(let i=0;i<s.length;i++)v.setUint8(o+i,s.charCodeAt(i))}str(0,'RIFF');v.setUint32(4,36+samples.length*2,true);str(8,'WAVE');str(12,'fmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,rate,true);v.setUint32(28,rate*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);str(36,'data');v.setUint32(40,samples.length*2,true);samples.forEach((s,i)=>v.setInt16(44+i*2,Math.max(-1,Math.min(1,s))*32767,true));return new Blob([buffer],{type:'audio/wav'})}
function audioStore(op,id,file){return new Promise((resolve,reject)=>{let r=indexedDB.open('tingshu-audio',1);r.onupgradeneeded=()=>r.result.createObjectStore('files');r.onerror=()=>reject(Error('无法保存音频'));r.onsuccess=()=>{let db=r.result;let tx=db.transaction('files',op==='put'?'readwrite':'readonly');let q=op==='put'?tx.objectStore('files').put(file,id):tx.objectStore('files').get(id);let result;q.onsuccess=()=>result=q.result;tx.oncomplete=()=>{db.close();resolve(result)};tx.onerror=()=>{db.close();reject(Error('音频本地存储失败'))}}})}

async function relink(f){if(!f)return;urls[current.id]=URL.createObjectURL(f);player.src=urls[current.id];player.style.display='block';await audioStore('put',current.id,f);renderSegments()}
function speakerLabel(segment) {
  if (segment.speaker == null || segment.speaker === '') return '';
  const value = String(segment.speaker).match(/^(?:speaker[_ -]*)?(\d+)$/i);
  return value ? '说话人 ' + Number(value[1]) : String(segment.speaker);
}
function createWorkingMask(kind){
 const mask=document.createElement('div');mask.className='workingMask';mask.setAttribute('role','status');mask.setAttribute('aria-live','polite');
 const card=document.createElement('div');card.className='workingCard';
 const icon=document.createElement('span');icon.className='workingIcon';icon.setAttribute('aria-hidden','true');
 icon.innerHTML='<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line class="bar1" x1="4" y1="10" x2="4" y2="14"/><line class="bar2" x1="8" y1="7" x2="8" y2="17"/><line class="bar3" x1="12" y1="4" x2="12" y2="20"/><line class="bar4" x1="16" y1="7" x2="16" y2="17"/><line class="bar5" x1="20" y1="10" x2="20" y2="14"/></svg>';
 const title=document.createElement('strong');title.textContent=kind==='summary'?'正在生成总结':kind==='polish'?'正在润色文稿':'正在语音转写';
 const message=document.createElement('p');message.textContent=kind==='summary'?'总结中，稍候片刻':kind==='polish'?'原文已就绪，润色生成中':'可离开页面，完成后自动保存';
 card.append(icon,title,message);
 if(kind!=='summary'&&typeof current!=='undefined'&&current?.cloudId){
  if(current.cloudState==='queued'){title.textContent='排队处理中';message.textContent=current.eta?.queueAhead?'前面还有 '+current.eta.queueAhead+' 个任务':'已接单，即将开始转写'}
  const status=document.createElement('p');status.className='taskWaitStatus';status.textContent=taskWaitText();card.append(status);
 }
 mask.append(card);return mask;
}
function taskWaitText(){
 const start=current.processingInfo?.startedAt||current.transcribedAt||Date.now();
 const seconds=Math.max(0,Math.floor((Date.now()-start)/1000));
 const eta=current.eta;
 let estimate='';
 if(eta&&Number.isFinite(eta.remainingSeconds)){
  const sinceSync=current.etaSyncedAt?Math.max(0,Math.floor((Date.now()-current.etaSyncedAt)/1000)):0;
  const remaining=Math.max(0,eta.remainingSeconds-sinceSync);
  if(remaining<=3)estimate='即将完成';
  else if(remaining<60)estimate='参考剩余约 '+remaining+' 秒';
  else estimate='参考剩余约 '+Math.ceil(remaining/60)+' 分钟';
 }
 const prefix=estimate?estimate+' · ':'';
 return prefix+(current.cloudState==='queued'?'已排队 ':'已等待 ')+seconds+' 秒'+(seconds>=300?' · 音频已保留，无需重传':'');
}
function updateTaskWait(){if(current?.cloudId){const status=document.querySelector('#segments .taskWaitStatus');if(status)status.textContent=taskWaitText();}}
function speakerTurns(segments){
 const turns=[],hasIdentifiedSpeaker=segments.some(segment=>speakerLabel(segment));
 segments.forEach((segment,index)=>{
  const label=speakerLabel(segment),previous=turns[turns.length-1];
  const sameSpeaker=previous&&((label&&previous.label===label)||(!label&&!hasIdentifiedSpeaker));
  const last=previous?.parts.at(-1)?.segment;
  const duration=previous?Math.max(0,last.end-previous.start):0;
  const length=previous?previous.parts.reduce((sum,part)=>sum+part.segment.text.length,0):0;
  const sentenceEnd=last&&/[。！？!?；;][”’\"']?$/.test(last.text.trim());
  // Only split at native ASR boundaries; never invent timestamps within a sentence.
  const paragraphBreak=sameSpeaker&&((segment.start-last.end>=2&&(duration>=12||length>=100))||(duration>=28&&sentenceEnd)||(length>=220&&sentenceEnd)||duration>=55||length>=360);
  if(sameSpeaker&&!paragraphBreak){previous.parts.push({segment,index});previous.start=Math.min(previous.start,segment.start);previous.end=Math.max(previous.end,segment.end)}
  else turns.push({label,start:segment.start,end:segment.end,parts:[{segment,index}]});
 });
 return turns;
}
function renderSegments() {
  if (editing) return;
  const box = document.getElementById('segments');
  box.replaceChildren();
  updateVersionControl();
  const segs = current.segments || [];
  const content=getVersion(current)?.text??current.text??'';
  const emptyResult=getVersion(current)?.status==='completed'&&!content.trim();
  const ready = getVersion(current)?.status === 'completed'&&!emptyResult;
  retryRecognition.hidden = !current.cloudId || !!current.processing || (!current.failure&&!emptyResult);
  const hint = document.getElementById('alignmentHint');
  hint.hidden = !ready;
  hint.textContent = !ready ? '' : segs.length
    ? '点击文稿中的任意句子，回听对应音频' + (!urls[current.id] ? ' · 请重新关联原音频' : '')
    : '文稿已就绪。';
  if(emptyResult){box.setAttribute('aria-busy','false');box.textContent='本次没有识别到有效文字，录音已保留。可稍后重试。';return}
  if (!ready) {
    // One status sentence above; a silent placeholder keeps this region calm.
    const placeholder = document.createElement('div');
    placeholder.className = 'transcriptPlaceholder';
    placeholder.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 3; i++) placeholder.append(document.createElement('i'));
    box.append(placeholder);
    const busy=!!current.processing||!!current.pendingSubmission;box.setAttribute('aria-busy',String(busy));
    if(busy)box.append(createWorkingMask(current.cloudState==='polishing'?'polish':'asr'));
    else box.textContent=versionMessage(current);
    return;
  }
  box.setAttribute('aria-busy','false');
  if(!segs.length){box.append(markedText(content,noteSearch.value));return}
  const showSpeakerLabels=new Set(segs.map(speakerLabel).filter(Boolean)).size>1;
  for(const turn of speakerTurns(segs)){
    const section=document.createElement('section');section.className='speakerTurn';
    section.hidden=!!noteSearch.value&&!turn.parts.some(({segment})=>segment.text.toLowerCase().includes(noteSearch.value.toLowerCase()));
    const meta=document.createElement('div');meta.className='turnMeta';
    if(showSpeakerLabels&&turn.label){const badge=document.createElement('strong');badge.className='segmentSpeaker';badge.textContent=turn.label;meta.append(badge)}
    meta.hidden=!showSpeakerLabels;section.append(meta);
    const paragraph=document.createElement('div');paragraph.className='turnText';
    for(const {segment,index} of turn.parts){
      const sentence=document.createElement('span');sentence.className='segment';sentence.tabIndex=0;
      sentence.setAttribute('role','button');sentence.setAttribute('data-segment-index',String(index));
      sentence.title='点击回听对应音频';
      const visibleText=segment.text.trim();
      const previousText=turn.parts[turn.parts.findIndex(part=>part.index===index)-1]?.segment.text.trim()||'';
      if(/[\p{Script=Latin}\p{N}]$/u.test(previousText)&&/^[\p{Script=Latin}\p{N}]/u.test(visibleText))paragraph.append(document.createTextNode(' '));
      sentence.append(markedText(visibleText,noteSearch.value));
      sentence.hidden=!!noteSearch.value&&!segment.text.toLowerCase().includes(noteSearch.value.toLowerCase());
      sentence.onkeydown=event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();sentence.click()}};
      sentence.onclick=()=>{if(!urls[current.id]){notify('请先重新关联原音频');return}player.currentTime=segment.start;player.play().catch(()=>notify('请点击播放器开始播放'))};
      paragraph.append(sentence);
    }
    section.append(paragraph);box.append(section);
  }
}
player.ontimeupdate=()=>{const segs=current?.segments||[];document.querySelectorAll('#segments .segment[data-segment-index]').forEach(element=>{const segment=segs[Number(element.getAttribute('data-segment-index'))];element.classList.toggle('active',!!segment&&player.currentTime>=segment.start&&player.currentTime<segment.end)})};editor.addEventListener('close',()=>player.pause());

function closeFindPanel(){replacePanel.hidden=true;noteSearch.value='';findTerm.value='';findCount.textContent='';renderSegments()}
function showNoteTool(tool){
  const panel=replacePanel;
  const wasHidden=panel.hidden;
  replacePanel.hidden=true;
  panel.hidden=!wasHidden;
  if(wasHidden)panel.querySelector('input,select').focus();else closeFindPanel();
}
async function copyNote(){
  if (!text.value) { notify('这个版本尚未就绪'); return; }
  try{await navigator.clipboard.writeText(text.value);notify('已复制文稿')}
  catch{notify('无法访问剪贴板，请使用导出')}
}
function literalPattern(term){return new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'gi')}
function markedText(value,term){const fragment=document.createDocumentFragment();if(!term){fragment.append(document.createTextNode(value));return fragment}let offset=0;for(const match of value.matchAll(literalPattern(term))){fragment.append(document.createTextNode(value.slice(offset,match.index)));const mark=document.createElement('mark');mark.textContent=match[0];fragment.append(mark);offset=match.index+match[0].length}fragment.append(document.createTextNode(value.slice(offset)));return fragment}
let findCursor=-1;
function nextFind(){const matches=[...document.querySelectorAll('#segments mark')];if(!matches.length)return;findCursor=(findCursor+1)%matches.length;matches[findCursor].scrollIntoView({block:'center'});findCount.textContent='第 '+(findCursor+1)+' / '+matches.length+' 处'}
function previewFind(){findCursor=-1;noteSearch.value=findTerm.value;renderSegments();const term=findTerm.value;const count=term?[...(current.segments?.length?current.segments.map(s=>s.text).join('\n'):current.text||'').matchAll(literalPattern(term))].length:0;findCount.textContent=term?'找到 '+count+' 处匹配':'';replaceAllButton.disabled=!count;return count}
function replaceNote(event){
  event.preventDefault();
  const term=findTerm.value;
  if(!term)return;
  if (getVersion(current)?.status !== 'completed') { notify('这个版本尚未就绪'); return; }
  const count=previewFind();if(!count)return;if(!confirm('将当前版本中的「'+term+'」共 '+count+' 处替换为「'+replaceTerm.value+'」，确认替换吗？'))return;
  const parts=current.segments?.length?current.segments:[{text:text.value}];
  let matches=0;
  for(const part of parts){
    part.text=part.text.replace(literalPattern(term),()=>{matches++;return replaceTerm.value});
  }
  if(!matches){notify('未找到匹配文字');return}
  text.value=parts.map(part=>part.text).join('\n');
  current.text=text.value;
  persist();
  renderSegments();
  render();
  void saveCloudItem(current);
  noteSearch.value='';findCount.textContent='已替换 '+matches+' 处';renderSegments();notify('已替换 '+matches+' 处');
}

let lastSummaryRender='';
const summaryPending=new Set();
const summaryErrors=new Map();
function renderSummary(){
  const entry=sharedSummary(current);current.summary=entry?.state==='completed'?entry.text:!entry?current.summary||'':'';
  const elapsed=entry?.state==='processing'&&entry.startedAt?Math.max(0,Math.floor((Date.now()-entry.startedAt)/1000)):0;
  const signature=JSON.stringify([current.id,entry,current.summary,Math.floor(elapsed/3),summaryPending.has(current.id)]);if(signature===lastSummaryRender)return;lastSummaryRender=signature;
  summaryBody.replaceChildren();summaryBody.setAttribute('aria-busy',String(entry?.state==='processing'||summaryPending.has(current.id)));
  if(entry?.state==='processing'||summaryPending.has(current.id)){const mask=createWorkingMask('summary');if(entry?.startedAt){const status=document.createElement('p');status.textContent='已等待 '+elapsed+' 秒'+(elapsed>=45?' · 服务响应较慢，搭子还在等结果。':'');status.setAttribute('role','status');mask.children[0].append(status)}summaryBody.append(mask);return}
  if(current.summary){
    const paper=document.createElement('article');
    paper.className='summaryPaper';
    let section=paper,group=paper;
    function inline(element,value){for(const part of value.split(/(\*\*.*?\*\*)/g)){if(part.startsWith('**')&&part.endsWith('**')){const strong=document.createElement('strong');strong.textContent=part.slice(2,-2);element.append(strong)}else element.append(document.createTextNode(part))}}
    for(const raw of current.summary.split('\n')){
      const line=raw.trim();if(!line||line.startsWith('```'))continue;
      const heading=line.match(/^#{1,4}\s+(.+)$/);
      if(heading){section=document.createElement('section');section.className='summarySection';const title=document.createElement('h3');inline(title,heading[1]);section.append(title);paper.append(section);group=section;continue}
      const content=line.replace(/^(?:[-*+]\s+|\d+[.)、]\s+)/,'');
      const topic=content.match(/^\*\*(.+?)\*\*[:：]?$/);
      if(topic){group=document.createElement('div');group.className='summaryGroup';const title=document.createElement('h4');title.textContent=topic[1].replace(/[:：]$/,'');group.append(title);section.append(group);continue}
      const paragraph=document.createElement('p');paragraph.className='summaryPoint';inline(paragraph,content);group.append(paragraph);
    }
    summaryBody.append(paper);
  }
  const rawError=entry?.error||summaryErrors.get(current.id);
  const error=rawError&&/timeout|timed out|aborted/i.test(rawError)?'总结服务响应超时，文稿已保存，请稍后重试总结。':rawError;
  if(error||!current.summary){
    const empty=document.createElement('div');
    empty.className='summaryEmpty';
    const description=document.createElement('p');
    description.textContent=error||'从逐字稿提炼内容概览、关键要点和待办事项。';
    const button=document.createElement('button');
    button.className='mint';
    button.textContent=error?'重试':'生成总结';
    button.onclick=generateSummary;
    empty.append(description,button);
    summaryBody.append(empty);
  }
}
async function generateSummary(regenerate=false){
 const item=current,key=item.id;
 if(!item.cloudId||getVersion(item,0)?.status!=='completed'){notify('请先等待原文生成');return}
 if(summaryPending.has(key))return;
 summaryPending.add(key);renderSummary();
 try{const response=await apiJSON('/api/jobs/'+item.cloudId+'/summary',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({regenerate:regenerate===true})});mergeCloudJob(response.job)}catch(error){notify(error.message)}
 finally{summaryPending.delete(key);if(current?.id===item.id)renderSummary()}
}
async function copySummary(){
  if(!current.summary){notify('请先生成总结');return}
  try{await navigator.clipboard.writeText(current.summary);notify('已复制总结')}
  catch{notify('无法访问剪贴板')}
}
function continuousText(value){return value.replace(/\s*\r?\n\s*/g,' ').trim()}
function redistributeEdit(segments,updated){
  const originals=segments.map(segment=>continuousText(segment.text));
  const original=originals.join(' ');
  if(original===updated)return;
  let prefix=0;
  while(prefix<original.length&&prefix<updated.length&&original[prefix]===updated[prefix])prefix++;
  let suffix=0;
  while(suffix<original.length-prefix&&suffix<updated.length-prefix&&original.at(-1-suffix)===updated.at(-1-suffix))suffix++;
  const oldEnd=original.length-suffix;
  const inserted=updated.slice(prefix,updated.length-suffix);
  let start=0;
  let placed=false;
  segments.forEach((segment,index)=>{
    const value=originals[index];
    const end=start+value.length;
    if(end>=prefix&&start<=oldEnd){
      const left=value.slice(0,Math.max(0,prefix-start));
      const right=value.slice(Math.max(0,oldEnd-start));
      segment.text=left+(!placed?inserted:'')+right;
      placed=true;
    }
    start=end+1;
  });
}
let editing=false;
function beginEdit(){
  if(getVersion(current)?.status!=='completed'||editing)return;
  editing=true;
  updateVersionControl();
  noteSearch.hidden=true;
  noteTools.hidden=true;replacePanel.hidden=true;
  editActions.hidden=false;
  const box=document.getElementById('segments');
  box.replaceChildren();
  const parts=[continuousText(text.value)];
  for(const part of parts){
    const field=document.createElement('textarea');
    field.className='editPart';
    field.value=part;
    field.setAttribute('aria-label','编辑文稿段落');
    box.append(field);
    const fit=()=>{field.style.height='auto';field.style.height=field.scrollHeight+2+'px'};
    field.oninput=fit;
    fit();
  }
  box.querySelector('textarea')?.focus();
}
function endEdit(commit){
  if(!editing)return;
  if(commit){
    const parts=Array.from(document.querySelectorAll('#segments .editPart'),field=>field.value);
    if(current.segments?.length)redistributeEdit(current.segments,parts[0]);
    text.value=parts.join('\n');
    save();
  }
  editing=false;
  noteTools.hidden=false;
  editActions.hidden=true;
  noteSearch.value='';
  renderSegments();
  editToggle.focus();
}
editor.addEventListener('close',()=>endEdit(false));
