let liveRecording=null,recordImportJob=null,recordPreviewURL=null,recordPreviewFile=null,recordMeter=null,recordMeterContext=null,recordMeterFrame=null,recordQuietSince=0,recordMicQuiet=false,recordEnvelopeFactory=null;
function recElement(id){return document.getElementById(id)}
function recordingBusy(){return !!liveRecording?.active||liveRecording?.phase==='uploading'}
function setEntryMode(mode){
 if(mode==='upload'&&recordingBusy()){notify('录音尚未结束，请先结束录音再切换');return}
 const recording=mode==='record';recElement('uploadEntryPanel').hidden=recording;recElement('recordEntryPanel').hidden=!recording;
 recElement('uploadEntryTab').setAttribute('aria-selected',String(!recording));recElement('recordEntryTab').setAttribute('aria-selected',String(recording));recElement('recordEntryPanel').closest('.glass').classList.toggle('recordMode',recording);
 if(recording&&typeof liveClientReady!=='undefined')void liveClientReady.then(client=>client?.prewarm());
}
function defaultRecordingName(){const d=new Date(),pad=n=>String(n).padStart(2,'0');return '录音 '+pad(d.getMonth()+1)+'-'+pad(d.getDate())+' '+pad(d.getHours())+pad(d.getMinutes())}
function showRecordingError(message){recElement('recordError').hidden=!message;recElement('recordError').textContent=message||''}
let liveClient=null,liveSessionStarted=false;
const liveClientReady=import('/live-client.js').then(({LiveRecordingClient})=>{liveClient=new LiveRecordingClient({onPause:()=>pauseLocalRecording(),onStop:()=>finishLocalRecording()});return liveClient}).catch(()=>null);
function paintRecording(){
 if(!liveRecording)return;const phase=liveRecording.phase;
 recElement('recordName').closest('.recordDraftHead').hidden=phase==='idle';
 recElement('recordLiveText').hidden=!liveSessionStarted||!['recording','paused','review','stopping'].includes(phase);
 if(phase==='recording'&&!liveSessionStarted){liveSessionStarted=true;void liveClientReady.then(client=>{if(client&&['recording','paused'].includes(liveRecording.phase)){void client.start(liveRecording.stream);client.pause(liveRecording.phase==='paused')}})}
 if(phase==='paused')liveClient?.pause(true);
 if(phase==='recording'&&liveClient?.paused)liveClient.pause(false);
 if(['stopping','review'].includes(phase)&&liveClient?.running)liveClient.finish();
 if(phase==='idle'&&liveSessionStarted){liveSessionStarted=false;liveClient?.abort();liveClient?.window.hide()}
 if(phase==='idle'&&!liveRecording.file){recElement('recordPreview').pause();recElement('recordPreview').removeAttribute('src');recordPreviewFile=null;if(recordPreviewURL){URL.revokeObjectURL(recordPreviewURL);recordPreviewURL=null}recElement('recordName').value=''}
 const review=phase==='review',submitted=phase==='submitted',busy=phase==='uploading';
 const names={idle:'准备就绪',requesting:'等待麦克风授权',recording:'录音中',paused:'已暂停',stopping:'正在保存录音',review:'录音已结束',uploading:'正在上传录音',submitted:'已提交转写'};
 recElement('recordState').textContent=names[phase]||phase;recElement('recordEntryPanel').dataset.state=phase;recElement('recordClock').textContent=clock(Math.floor(liveRecording.seconds()));
 recElement('recordCaption').textContent=review?'先听一听，再交给搭子':submitted?'录音交给搭子了':phase==='paused'?'歇一会儿，搭子等你':'留住这一次对话';
 const messages={idle:'点击下方按钮开始录音',requesting:'请在浏览器弹窗中允许麦克风权限',recording:'录音中 · 结束后点击提交转写',paused:'已暂停',stopping:'正在保存录音…',review:'试听无误后点击提交转写',uploading:'正在上传录音…',submitted:'已提交后台转写'};
 recElement('recordMessage').textContent=liveRecording.warning||(phase==='recording'&&recordMicQuiet?'未检测到明显声音，请检查麦克风':messages[phase]);
 recElement('recordStart').hidden=phase!=='idle'&&phase!=='requesting';recElement('recordStart').disabled=phase==='requesting';const startLabel=recElement('recordStart').querySelector('span');if(startLabel)startLabel.textContent=phase==='requesting'?'等待授权…':'开始录音';else recElement('recordStart').textContent=phase==='requesting'?'等待授权…':'开始录音';
 recElement('recordCancelPermission').hidden=phase!=='requesting';recElement('recordPause').hidden=!['recording','paused'].includes(phase);recElement('recordPause').textContent=phase==='paused'?'继续录音':'暂停';recElement('recordStop').hidden=!['recording','paused'].includes(phase);
 recElement('recordSubmit').hidden=!review&&!busy;recElement('recordSubmit').disabled=busy;recElement('recordSubmit').textContent=busy?'正在提交…':'提交转写';recElement('recordViewTask').hidden=!submitted;
 recElement('recordName').disabled=['requesting','stopping','uploading','submitted'].includes(phase);recElement('recordDownload').hidden=!liveRecording.file;recElement('recordDiscard').hidden=!review&&!submitted;recElement('recordDiscard').textContent=submitted?'再录一份':'重新录制';recElement('recordDownload').parentElement.hidden=!review&&!submitted;
 recElement('recordStorageHint').textContent=liveRecording.backupFailed?'请结束后下载备份':review?'已本地备份':'本地自动备份';
 recElement('recordPreviewRow').hidden=!review&&!submitted;recElement('recordAbandon').hidden=!review;recElement('recordPreview').hidden=!review&&!submitted;
 if(liveRecording.file&&recordPreviewFile!==liveRecording.file){recordPreviewFile=liveRecording.file;if(recordPreviewURL)URL.revokeObjectURL(recordPreviewURL);recordPreviewURL=URL.createObjectURL(liveRecording.file);recElement('recordPreview').src=recordPreviewURL}
 if(phase==='recording'&&liveRecording.stream&&!recordMeter)startRecordingMeter();
 if(!['recording','paused'].includes(phase))stopRecordingMeter();
}
async function startLocalRecording(){
 showRecordingError('');if(!liveRecording){showRecordingError('录音组件尚未就绪，请刷新后重试。');return}
 recordImportJob=null;recordPreviewFile=null;recElement('recordPreview').removeAttribute('src');if(recordPreviewURL){URL.revokeObjectURL(recordPreviewURL);recordPreviewURL=null}
 try{await liveRecording.start(recElement('recordName').value.trim()||defaultRecordingName())}catch(error){showRecordingError(error.message)}
}
function pauseLocalRecording(){if(!liveRecording)return;try{liveRecording.phase==='paused'?liveRecording.resume():liveRecording.pause()}catch{showRecordingError('无法暂停或继续录音，请先结束录音并保存备份。')}}
async function finishLocalRecording(){showRecordingError('');try{await liveRecording?.stop()}catch(error){showRecordingError(error.message)}}
async function renameLocalRecording(){if(!liveRecording)return;const name=recElement('recordName').value.trim()||defaultRecordingName();recElement('recordName').value=name;await liveRecording.rename(name)}
async function discardLocalRecording(intent='restart'){
 if(!liveRecording||!['requesting','review','submitted'].includes(liveRecording.phase))return;
 const abandon=intent==='abandon';
 if(liveRecording.phase!=='requesting'&&liveRecording.dirty&&!confirm(abandon?'放弃这份录音？录音和实时字幕将被清除，无法恢复。':'重新录制会清除当前录音。确认重新录制？'))return;
 const button=recElement('recordAbandon');if(button.disabled)return;button.disabled=true;
 try{
  liveClient?.abort();liveClient?.window.hide();
  await liveRecording.discard();recordImportJob=null;recordPreviewFile=null;recElement('recordPreview').pause();recElement('recordPreview').removeAttribute('src');if(recordPreviewURL){URL.revokeObjectURL(recordPreviewURL);recordPreviewURL=null}recElement('recordName').value='';
  if(liveClient){liveClient.window.state.reset();liveClient.window.active=false;liveClient.window.render()}
  showRecordingError('');paintRecording();if(abandon)recElement('recordStart').focus();
 }catch{showRecordingError('暂时无法清除这份录音，请重试。')}finally{button.disabled=false}
}
function downloadLocalRecording(){if(!liveRecording?.file)return;const url=URL.createObjectURL(liveRecording.file),link=document.createElement('a');link.href=url;link.download=liveRecording.file.name;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000)}
function openRecordingTask(){if(recordImportJob?.item?.cloudId){records();openDoc(recordImportJob.item.id)}else{records();notify('请在我的记录查看这份录音的转写状态')}}
async function submitLocalRecording(){
 if(!liveRecording?.file||liveRecording.phase!=='review')return;if(submittingFile){notify('有文件正在上传，请稍后再提交录音');return}
 showRecordingError('');
 try{
  if(!guestQuota)updateQuota(await apiJSON('/api/session'));if(!guestQuota.remainingFiles&&!liveRecording.requestKey)throw Error('今日转写次数已用完，录音仍可下载保存');
  const existing=liveRecording.requestKey&&data.find(item=>item.cloudId&&item.requestKey===liveRecording.requestKey);
  if(existing){recordImportJob={item:existing};await liveRecording.markSubmitted(existing.requestKey);openRecordingTask();return}
  await renameLocalRecording();
  if(!recordImportJob){const key=liveRecording.requestKey||crypto.randomUUID();await liveRecording.setRequestKey(key);recordImportJob=jobs.find(job=>job.requestKey===key)||createSubmissionJob(liveRecording.file,true,key)}
  recordImportJob.file=liveRecording.file;recordImportJob.item.name=liveRecording.file.name;
  Object.assign(recordImportJob.item,{processing:true,error:false,failure:'',pendingSubmission:true,submissionStatus:'准备提交录音'});
  liveRecording.phase='uploading';paintRecording();submittingFile=true;activeBatch=[recordImportJob];records();openDoc(recordImportJob.item.id);
  const submittedJob=recordImportJob,submittedKey=liveRecording.requestKey;
  await upload(liveRecording.file,submittedJob);
  if(submittedJob.item.cloudId)await liveRecording.markSubmitted(submittedKey);
  else{liveRecording.phase='review';paintRecording();if(recordImportJob.item.submissionUncertain)showRecordingError('正在确认后台是否已接受任务；录音已保留，请先查看我的记录，勿重复上传。');else showRecordingError(recordImportJob.item.failure||'提交未成功，录音已保留，可以重试或下载备份。')}
 }catch(error){if(liveRecording.phase==='uploading')liveRecording.phase='review';paintRecording();showRecordingError(error.message)}finally{submittingFile=false;paintImport()}
}
function startRecordingMeter(){
 try{
  const AudioContext=window.AudioContext||window.webkitAudioContext;if(!AudioContext||!recordEnvelopeFactory)return;
  recordMeterContext=new AudioContext();recordMeter=recordMeterContext.createAnalyser();recordMeter.fftSize=2048;
  recordMeterContext.createMediaStreamSource(liveRecording.stream).connect(recordMeter);
  const samples=new Float32Array(recordMeter.fftSize),bars=Array.from(recElement('recordWave').children),envelope=recordEnvelopeFactory(bars.length);
  const reducedMotion=window.matchMedia('(prefers-reduced-motion: reduce)');
  recordQuietSince=performance.now();recordMicQuiet=false;let last=0;
  const draw=now=>{
   if(!recordMeter)return;
   // Limit visual updates to 12.5 Hz; the audio recorder itself remains continuous.
   if(now-last>=80){
    const elapsed=last?now-last:80;last=now;
    if(liveRecording.phase==='recording'){
     recordMeter.getFloatTimeDomainData(samples);let sum=0;for(const value of samples)sum+=value*value;const rms=Math.sqrt(sum/samples.length);
     if(rms>.006)recordQuietSince=now;
     const quiet=now-recordQuietSince>12000;
     if(quiet!==recordMicQuiet){recordMicQuiet=quiet;paintRecording()}
     if(!reducedMotion.matches){const levels=envelope.sample(rms,elapsed);for(let i=0;i<bars.length;i++)bars[i].style.setProperty('--record-level',String(.13+levels[i]*.79))}
    }
   }
   recordMeterFrame=requestAnimationFrame(draw);
  };
  void recordMeterContext.resume();recordMeterFrame=requestAnimationFrame(draw);
 }catch{stopRecordingMeter()}
}
function stopRecordingMeter(){
 if(recordMeterFrame)cancelAnimationFrame(recordMeterFrame);recordMeterFrame=null;recordMeter=null;recordMicQuiet=false;
 void recordMeterContext?.close().catch(()=>{});recordMeterContext=null;
 for(const bar of recElement('recordWave').children)bar.style.setProperty('--record-level','.13');
}
window.addEventListener('beforeunload',event=>{if(liveRecording?.dirty){event.preventDefault();event.returnValue=''}});
for(const tab of document.querySelectorAll('[data-source]'))tab.addEventListener('keydown',event=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(event.key)){event.preventDefault();const mode=event.key==='ArrowLeft'||event.key==='Home'?'upload':'record';setEntryMode(mode);recElement(mode==='upload'?'uploadEntryTab':'recordEntryTab').focus()}});
recElement('recordName').value='';for(let i=0;i<36;i++){const bar=document.createElement('i');bar.style.height='5px';recElement('recordWave').append(bar)}
void import('/recording.js').then(async({RecorderSession,RecordingEnvelope})=>{recordEnvelopeFactory=count=>new RecordingEnvelope(count);liveRecording=new RecorderSession({onChange:paintRecording,onError:showRecordingError});paintRecording();await liveRecording.recover();paintRecording();if(liveRecording.file){recElement('recordName').value=liveRecording.name;const existing=liveRecording.requestKey&&data.find(item=>item.cloudId&&item.requestKey===liveRecording.requestKey);if(existing){recordImportJob={item:existing};await liveRecording.markSubmitted(existing.requestKey)}else{setEntryMode('record');notify('已找回上次未提交的录音，请试听后提交')}}}).catch(()=>{recElement('recordStart').disabled=true;showRecordingError('录音组件加载失败，请刷新后重试；文件上传仍可正常使用。')});

let vocabularyController=null;
const vocabularyReady=import('/vocabulary.js').then(({VocabularyController})=>{vocabularyController=new VocabularyController({row:document.getElementById('vocabularyRow'),api:apiJSON,notify});return vocabularyController}).catch(()=>{document.getElementById('vocabularyRow').querySelector('p').textContent='词表组件加载失败，请刷新后重试。';return null});
async function initializeGuest() {
  try {
    updateQuota(await apiJSON('/api/session'));
    void vocabularyReady.then(controller=>controller?.load());
    void apiJSON('/api/visit', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({event: crypto.randomUUID()})}).catch(() => {});
    await syncCloudJobs();
  } catch { cloudConnection.textContent = '暂时无法连接任务服务，请稍后重试。'; }
  setInterval(() => {
    if(editor.open&&current&&!document.hidden){renderSummary();updateTaskWait();if(current.cloudId&&(!current.detailLoaded||current.processing||sharedSummary(current)?.state==='processing'))void refreshJobDetail(current);}
    if (!document.hidden && (data.some(item => item.submissionUncertain||item.cloudId && (item.processing||sharedSummary(item)?.state==='processing')) || Date.now() - cloudLastSynced > 15000)) void syncCloudJobs();
  }, 3000);
  window.addEventListener('focus', () => { void syncCloudJobs(); });
}
void initializeGuest();

render();
