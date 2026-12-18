let pending=[],jobs=[],importMode=false,recorder;
let checkingImportFiles = false;
const pendingNames=new WeakMap();
function pendingFileName(file){return pendingNames.get(file)||file.name}
function showImport(){setImportMode(false);if(!importer.open)importer.showModal()}
function setImportMode(mode){importMode=mode;selectPane.hidden=mode;historyPane.hidden=!mode;paintImport()}

function paintImport(){paintProgress();queue.hidden=!pending.length;drop.classList.toggle('compact',!!pending.length);queueCount.textContent=importMode?'':'共（'+pending.length+'/20）个文件';historyToggle.textContent=importMode?'继续导入':'导入记录';submitImport.textContent=importMode?'收起':'提交';submitImport.disabled=checkingImportFiles||(!importMode&&!pending.length);queue.replaceChildren();importHistory.replaceChildren();pending.forEach((f,i)=>entry(queue,f,(f.size/1_000_000).toFixed(1)+' MB','移除',()=>{pending.splice(i,1);paintImport()}));const previous=data.filter(x=>x.upload&&!x.deleted&&!jobs.some(j=>j.item===x));for(const j of jobs)if(!j.item?.deleted)entry(importHistory,j.item||j.file,j.state==='上传中'?(Number.isFinite(j.progress)?j.progress+'% · 上传中':'上传中'):j.item?.failure||j.item?.duration||j.state,j.item?'打开文件':'',()=>{importer.close();openDoc(j.item.id)},j.state==='上传中'?j.progress:0);for(const x of previous)entry(importHistory,x,x.duration,'打开文件',()=>{importer.close();openDoc(x.id)});if(!importHistory.children.length)importHistory.textContent='暂无导入记录'}
function entry(parent,file,meta,action,click,progress=0){
 const row=document.createElement('div');row.className='queueitem';
 const icon=document.createElement('i');icon.className='queueMediaIcon';icon.setAttribute('aria-hidden','true');icon.innerHTML='<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 10v4m4-7v10m4-13v16m4-13v10m4-7v4"/></svg>';
 const body=document.createElement('div');const isPending=parent===queue;
 const name=document.createElement(isPending?'button':'strong');name.textContent=isPending?pendingFileName(file):file.name;
 if(isPending){name.type='button';name.className='queueFileName';name.title='点击重命名';name.setAttribute('aria-label','重命名上传文件：'+pendingFileName(file));name.onclick=()=>openRename({name:pendingFileName(file)},file);const edit=document.createElement('span');edit.className='queueRenameHint';edit.setAttribute('aria-hidden','true');edit.innerHTML='<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m13.5 6.5 4 4M4 20l1-5L15.5 4.5a2.8 2.8 0 0 1 4 4L9 19l-5 1Z"/></svg>';name.append(edit)}
 const sub=document.createElement('small');sub.textContent=meta;body.append(name,sub);row.append(icon,body);
 if(action){const button=document.createElement('button');button.className='secondary';button.textContent=action;button.onclick=click;row.append(button)}parent.append(row);
}

const mediaExtensions = 'avi mp4 mpg mlv mpe mov asf wmv rm rmvb mts flv mpeg webm mkv 3gp ts m4v m4a mp3 wma aac flac wav ogg opus aiff alac oga amr'.split(' ');
const maxDurationSeconds = 3600;
const mediaAccept = ['audio/*', 'video/*', ...mediaExtensions.map(ext => '.' + ext)].join(',');
heroFile.accept = file.accept = mediaAccept;
const formatListEl = document.getElementById('supportedFormats');
if (formatListEl) {
  formatListEl.replaceChildren(...mediaExtensions.map(ext => {
    const chip = document.createElement('span');
    chip.className = 'formatChip';
    chip.textContent = ext.toUpperCase();
    return chip;
  }));
}

function mediaFileError(input) {
  if (!input.size) return '文件为空';
  const extension = input.name.split('.').pop().toLowerCase();
  if (!mediaExtensions.includes(extension) && !/^(audio|video)\//i.test(input.type)) {
    return '请选择支持的音视频格式';
  }
  return '';
}

function validMediaFiles(files) {
  return Array.from(files).filter(input => {
    const error = mediaFileError(input);
    if (error) notify(input.name + '：' + error);
    return !error;
  });
}

function audioConversionWorker() {
  self.onmessage = async ({data: {input, maxDuration}}) => {
    const coreURL = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.js';
    let core;
    try {
      importScripts(coreURL);
      core = await self.createFFmpegCore({
        mainScriptUrlOrBlob: coreURL + '#' + btoa(JSON.stringify({wasmURL: coreURL.replace(/\.js$/, '.wasm')}))
      });
    } catch {
      self.postMessage({error: '音频转换组件加载失败，请检查网络后重试'});
      return;
    }

    function probe(path) {
      const lines = [];
      core.setLogger(({type, message}) => { if (type === 'stdout') lines.push(message); });
      core.ffprobe('-v', 'error', '-show_entries', 'format=duration:stream=codec_type,duration', '-of', 'json', path);
      core.reset();
      // The WASM ffprobe wrapper reports -1 even when it emits valid JSON.
      return lines.length ? JSON.parse(lines.join('\n')) : null;
    }

    try {
      core.FS.writeFile('source', new Uint8Array(await input.arrayBuffer()));
      const media = probe('source');
      if (!media?.streams?.length) throw Error('无法读取此音视频文件，请检查文件是否损坏');
      if (!media.streams.some(stream => stream.codec_type === 'audio')) throw Error('文件没有音轨');
      const durations = [media.format?.duration, ...media.streams.map(stream => stream.duration)].map(Number).filter(Number.isFinite);
      if (durations.some(duration => duration > maxDuration)) throw Error('单文件时长不能超过 1 小时');
      const sourceDuration = durations.length ? Math.max(...durations) : 0;

      let lastProgressAt = 0;
      core.setLogger(({message}) => {
        if (!sourceDuration || typeof message !== 'string') return;
        const match = message.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (!match) return;
        const now = Date.now();
        if (now - lastProgressAt < 250) return;
        lastProgressAt = now;
        const processed = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
        const ratio = Math.min(0.99, Math.max(0, processed / sourceDuration));
        self.postMessage({type: 'progress', ratio, processed, total: sourceDuration});
      });
      const status = core.exec(
        '-i', 'source', '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000',
        '-c:a', 'libmp3lame', '-b:a', '48k', '-t', String(maxDuration + 1), 'audio.mp3'
      );
      core.reset();
      if (status !== 0) throw Error('无法解码此文件的音轨，请检查文件是否损坏');
      core.FS.unlink('source');
      // The MP3 duration can include a small amount of encoder padding.
      const duration = Number(probe('audio.mp3')?.format?.duration);
      if (!duration) throw Error('文件没有可转写的音频');
      if (duration > maxDuration + 0.15) throw Error('单文件时长不能超过 1 小时');
      const audio = core.FS.readFile('audio.mp3');
      const parts = [];
      self.postMessage({audio, parts, duration}, [audio.buffer, ...parts.map(part => part.audio.buffer)]);
    } catch (error) {
      self.postMessage({error: error.message || '音频转换失败'});
    }
  };
}

async function prepareAudio(input, onProgress) {
  const workerURL = URL.createObjectURL(new Blob(['(' + audioConversionWorker.toString() + ')()'], {type: 'text/javascript'}));
  let worker;
  let timeout;
  try {
    worker = new Worker(workerURL);
    const {audio, parts, duration} = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(Error('音频转换超时，请重试')), 360_000);
      worker.onmessage = ({data}) => {
        if (data?.type === 'progress') { onProgress?.(data); return; }
        data.error ? reject(Error(data.error)) : resolve(data);
      };
      worker.onerror = () => reject(Error('音频转换失败，请重试'));
      worker.postMessage({input, maxDuration: maxDurationSeconds});
    });
    const filename = input.name.replace(/\.[^.]+$/, '') + '.mp3';
    return {
      audio: new File([audio], filename, {type: 'audio/mpeg'}),
      parts: parts.map(part => ({file: new File([part.audio], filename, {type: 'audio/mpeg'}), offset: part.offset})),
      duration,
    };
  } finally {
    clearTimeout(timeout);
    worker?.terminate();
    URL.revokeObjectURL(workerURL);
  }
}

let consentAction, activeBatch=[];
function setPageNavigation(page){for(const button of document.querySelectorAll('.top nav [data-page]')){if(button.dataset.page===page)button.setAttribute('aria-current','page');else button.removeAttribute('aria-current')}}
let heroDemoTimer;
function playHeroDemo(){
 const stage=document.getElementById('heroDemo'),output=document.getElementById('heroDemoText'),button=document.getElementById('heroReplay');
 if(!stage||!output||button?.disabled)return;
 const phrase='把来不及记下的话，变成随时找得到的文字。';
 if(window.matchMedia('(prefers-reduced-motion: reduce)').matches){output.textContent=phrase;return}
 clearInterval(heroDemoTimer);if(button)button.disabled=true;output.textContent='';stage.classList.remove('is-playing');void stage.offsetWidth;stage.classList.add('is-playing');let n=0;
 heroDemoTimer=setInterval(()=>{output.textContent=phrase.slice(0,++n);if(n>=phrase.length){clearInterval(heroDemoTimer);stage.classList.remove('is-playing');if(button)button.disabled=false}},60);
}
function applyTheme(theme, persistChoice = false) {
 const next = theme === 'dark' ? 'dark' : 'light';
 document.documentElement.dataset.theme = next;
 document.documentElement.style.colorScheme = next;
 if (persistChoice) localStorage.setItem('lp-theme', next);
 for (const btn of document.querySelectorAll('[data-theme-toggle]')) {
  const label = next === 'dark' ? '切换到浅色模式' : '切换到深色模式';
  btn.setAttribute('aria-label', label);
  btn.title = label;
 }
}
function toggleTheme() {
 applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark', true);
}
if (typeof window !== 'undefined' && window.matchMedia) {
 const mediaTheme = window.matchMedia('(prefers-color-scheme: dark)');
 mediaTheme.addEventListener?.('change', e => {
  if (!localStorage.getItem('lp-theme')) applyTheme(e.matches ? 'dark' : 'light', false);
 });
 applyTheme(document.documentElement.dataset.theme || (mediaTheme.matches ? 'dark' : 'light'), false);
}
function returnHomeFromDoc(){
 if(editing)endEdit(true);
 editor.close();home();
 document.querySelector('.top nav [data-page="home"]')?.focus({preventScroll:true});
}
function returnRecordsFromDoc(){
 if(editing)endEdit(true);
 editor.close();
 setPageNavigation('records');landing.hidden=true;document.getElementById('records').hidden=false;
 render();document.querySelector('.top nav [data-page="records"]')?.focus({preventScroll:true});
}
editor.addEventListener('cancel',event=>{event.preventDefault();returnRecordsFromDoc()});
function home(){setPageNavigation('home');landing.hidden=false;document.getElementById('records').hidden=true;window.scrollTo(0,0)}
function records(){if(typeof recordingBusy==='function'&&recordingBusy()&&liveRecording?.phase!=='uploading'){notify('录音尚未结束，请先结束录音再离开');return}setPageNavigation('records');landing.hidden=true;document.getElementById('records').hidden=false;scope='all';render();void syncCloudJobs();window.scrollTo(0,0)}
function mode(){home()}
function consent(action){localStorage.setItem('lazypeer-guest-consent-v2','1');action?.()}
function acceptConsent(){localStorage.setItem('lazypeer-guest-consent-v2','1');consentBox.close();consentAction?.();consentAction=null}

function openUploadSelection(files) {
  void quickUpload(files).catch(() => notify('无法打开提交窗口，请刷新页面后重试'));
}

heroFile.onchange = () => {
  const selected = Array.from(heroFile.files);
  heroFile.value = '';
  openUploadSelection(selected);
};
heroDrop.tabIndex=0;heroDrop.setAttribute('aria-label','点击或拖入音视频文件');
heroDrop.onclick=event=>{if(event.target.closest('button,details,a,input,label,.formats'))return;consent(()=>heroFile.click())};heroDrop.onkeydown=event=>{if(event.target===heroDrop&&(event.key==='Enter'||event.key===' ')){event.preventDefault();consent(()=>heroFile.click())}};

file.onchange = () => {
  const selected = Array.from(file.files);
  file.value = '';
  openUploadSelection(selected);
};

for (const target of [heroDrop, drop]) {
  target.ondragover = event => {
    event.preventDefault();
    target.classList.add('drag');
  };
  target.ondragleave = event => {
    if (!target.contains(event.relatedTarget)) target.classList.remove('drag');
  };
  target.ondrop = event => {
    event.preventDefault();
    target.classList.remove('drag');
    const selected = Array.from(event.dataTransfer.files);
    if (selected.length) consent(() => openUploadSelection(selected));
  };
}
