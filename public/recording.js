// Capture stays on this device until the user explicitly submits the finished file.
export class RecordingDraftStore {
  async database(){
    if(!globalThis.indexedDB)throw Error('本机录音备份不可用');
    if(this.db)return this.db;
    this.db=await new Promise((resolve,reject)=>{const request=indexedDB.open('lazypeer-recording-draft',1);request.onupgradeneeded=()=>{request.result.createObjectStore('chunks',{autoIncrement:true});request.result.createObjectStore('meta')};request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(Error('无法创建本机录音备份'))});return this.db;
  }
  async transaction(stores,work){const db=await this.database();return new Promise((resolve,reject)=>{const tx=db.transaction(stores,'readwrite');work(tx);tx.oncomplete=resolve;tx.onerror=tx.onabort=()=>reject(Error('本机录音备份写入失败'))})}
  async clear(){await this.transaction(['meta','chunks'],tx=>{tx.objectStore('meta').clear();tx.objectStore('chunks').clear()})}
  async append(chunk,meta){await this.transaction(['meta','chunks'],tx=>{tx.objectStore('chunks').add(chunk);tx.objectStore('meta').put(meta,'current')})}
  async save(meta){await this.transaction(['meta'],tx=>tx.objectStore('meta').put(meta,'current'))}
  async load(){const db=await this.database();return new Promise((resolve,reject)=>{const tx=db.transaction(['meta','chunks']);let meta,chunks;const m=tx.objectStore('meta').get('current'),c=tx.objectStore('chunks').getAll();m.onsuccess=()=>meta=m.result;c.onsuccess=()=>chunks=c.result;tx.oncomplete=()=>resolve(meta&&chunks?.length?{meta,chunks}:null);tx.onerror=()=>reject(Error('无法恢复本机录音'))})}
}
export class RecorderSession {
  constructor({store=new RecordingDraftStore(),media=globalThis.navigator?.mediaDevices,Recorder=globalThis.MediaRecorder,locks=globalThis.navigator?.locks,clock=()=>performance.now(),maxSeconds=3600,onChange=()=>{},onError=()=>{}}={}){
    Object.assign(this,{store,media,Recorder,locks,clock,maxSeconds,onChange,onError});this.phase='idle';this.elapsed=0;this.chunks=[];this.writeChain=Promise.resolve();this.generation=0;
  }
  get active(){return ['requesting','recording','paused','stopping'].includes(this.phase)}
  get dirty(){return this.active||this.phase==='review'||this.phase==='uploading'}
  seconds(){return Math.min(this.maxSeconds,(this.elapsed+(this.phase==='recording'?this.clock()-this.segmentStart:0))/1000)}
  metadata(){return {name:this.name,mime:this.mime,duration:this.seconds(),requestKey:this.requestKey||null,phase:this.phase,updatedAt:Date.now()}}
  change(){this.onChange(this)}
  queueWrite(work){this.writeChain=this.writeChain.then(work).catch(()=>{this.backupFailed=true;this.change()});return this.writeChain}
  async acquireLock(){
    if(!this.locks?.request)return;
    await new Promise((resolve,reject)=>{void this.locks.request('lazypeer-microphone-recording',{ifAvailable:true},lock=>{
      if(!lock){reject(Error('另一个页面正在录音，请先结束那里的录音后再试'));return}
      return new Promise(release=>{this.unlock=release;resolve()});
    }).catch(reject)});
  }
  async start(name){
    if(this.phase!=='idle'&&this.phase!=='submitted')throw Error('请先处理或清除当前录音');
    if(!this.media?.getUserMedia||!this.Recorder)throw Error('当前浏览器不支持录音，请使用新版 Chrome、Edge 或 Safari，并通过 HTTPS 打开网站');
    const generation=++this.generation;this.phase='requesting';this.name=name;this.warning='';this.backupFailed=false;this.requestKey=null;this.change();
    try{
      await this.acquireLock();if(generation!==this.generation){this.release();return}
      const stream=await this.media.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
      if(generation!==this.generation){stream.getTracks().forEach(track=>track.stop());return}
      this.stream=stream;this.chunks=[];this.elapsed=0;this.file=null;
      this.mime=['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus'].find(type=>this.Recorder.isTypeSupported?.(type));
      this.capture=this.mime?new this.Recorder(stream,{mimeType:this.mime}):new this.Recorder(stream);this.mime=this.capture.mimeType||this.mime||'audio/webm';
      await this.queueWrite(()=>this.store.clear());
      if(generation!==this.generation){this.release();return}
      this.capture.ondataavailable=event=>{if(event.data?.size){this.chunks.push(event.data);const meta=this.metadata();this.queueWrite(()=>this.store.append(event.data,meta))}};
      this.capture.onerror=()=>{this.warning='录音设备出现异常，已保留收到的声音，请结束后试听确认。';void this.stop()};
      this.capture.onstop=()=>void this.finalize();
      for(const track of stream.getAudioTracks())track.onended=()=>{if(this.phase==='recording'||this.phase==='paused'){this.warning='麦克风已断开，已保留收到的录音。';void this.stop()}};
      this.segmentStart=this.clock();this.phase='recording';this.capture.start(1000);this.timer=setInterval(()=>{if(this.phase==='recording'&&this.seconds()>=this.maxSeconds){this.warning='已达到 60 分钟上限，录音已自动结束，请试听后提交。';void this.stop()}else this.change()},250);this.change();
    }catch(error){this.release();this.phase='idle';this.change();const messages={NotAllowedError:'麦克风未获授权，请在浏览器地址栏允许麦克风后重试。',NotFoundError:'没有检测到麦克风，请连接设备后重试。',NotReadableError:'麦克风可能被其他应用占用，请关闭占用后重试。',SecurityError:'请通过 HTTPS 打开页面，再使用录音。'};throw Error(messages[error.name]||error.message||'无法启动录音')}
  }
  pause(){if(this.phase!=='recording')return;this.capture.pause();this.elapsed+=this.clock()-this.segmentStart;this.phase='paused';this.queueWrite(()=>this.store.save(this.metadata()));this.change()}
  resume(){if(this.phase!=='paused')return;this.capture.resume();this.segmentStart=this.clock();this.phase='recording';this.change()}
  async stop(){
    if(!['recording','paused','stopping'].includes(this.phase))return;
    if(this.phase==='stopping')return this.stopped;
    if(this.phase==='recording')this.elapsed+=this.clock()-this.segmentStart;
    this.phase='stopping';clearInterval(this.timer);this.stopped=new Promise(resolve=>this.resolveStopped=resolve);this.change();
    if(this.capture.state!=='inactive')this.capture.stop();else void this.finalize();
    return this.stopped;
  }
  async finalize(){
    if(this.finalizing)return;this.finalizing=true;
    try{await this.writeChain;this.release();this.elapsed=Math.min(this.maxSeconds*1000,this.elapsed);this.makeFile();this.phase=this.file?.size?'review':'idle';if(!this.file?.size)this.onError('没有录到有效声音，请检查麦克风后重试。');await this.queueWrite(()=>this.store.save(this.metadata()));this.change()}
    finally{this.finalizing=false;this.resolveStopped?.();this.resolveStopped=null}
  }
  makeFile(){const suffix=this.mime?.includes('mp4')?'m4a':this.mime?.includes('ogg')?'ogg':'webm';this.file=new File(this.chunks,(this.name?.trim()||'新录音')+'.'+suffix,{type:this.mime||'audio/webm'})}
  async rename(name){this.name=name.trim()||'新录音';if(!this.file&&!this.active){this.change();return}if(this.file)this.makeFile();await this.queueWrite(()=>this.store.save(this.metadata()));this.change()}
  async recover(){try{if(this.locks?.query&&(await this.locks.query()).held.some(lock=>lock.name==='lazypeer-microphone-recording'))return false;const draft=await this.store.load();if(!draft||this.phase!=='idle')return false;Object.assign(this,{name:draft.meta.name,mime:draft.meta.mime,elapsed:Math.min(this.maxSeconds,draft.meta.duration||0)*1000,requestKey:draft.meta.requestKey,chunks:draft.chunks});this.makeFile();this.phase='review';this.warning='已找回此浏览器上次未提交的录音，请先试听确认。';this.change();return true}catch{this.backupFailed=true;return false}}
  async setRequestKey(key){this.requestKey=key;await this.queueWrite(()=>this.store.save(this.metadata()))}
  async markSubmitted(expectedKey=this.requestKey){
    if(expectedKey&&this.requestKey!==expectedKey)return;
    this.release();this.phase='idle';this.file=null;this.chunks=[];this.elapsed=0;this.requestKey=null;this.name='';this.warning='';
    await this.queueWrite(()=>this.store.clear());this.change();
  }
  async discard(){if(this.phase==='requesting'){this.generation++;this.phase='idle'}if(this.active)await this.stop();this.release();await this.writeChain;await this.store.clear();this.phase='idle';this.file=null;this.chunks=[];this.elapsed=0;this.requestKey=null;this.name='';this.warning='';this.change()}
  release(){this.unlock?.();this.unlock=null;clearInterval(this.timer);if(this.stream){for(const track of this.stream.getTracks()){track.onended=null;track.stop()}this.stream=null}}
}

// Slow speech envelope, not individual oscillating PCM samples. Each column is a
// recent 80 ms window; asymmetric attack/release avoids chatter between words.
export class RecordingEnvelope {
  constructor(count=36){this.history=Array(count).fill(0);this.level=0}
  sample(rms,elapsedMs=80){
    const amplitude=Math.max(0,Math.min(1,Number.isFinite(rms)?rms:0)-.004);
    const target=Math.min(1,Math.log1p(amplitude*35)/Math.log(5));
    const dt=Math.max(1,Math.min(120,elapsedMs));
    const timeConstant=target>this.level?100:300;
    this.level+=(target-this.level)*(1-Math.exp(-dt/timeConstant));
    if(this.level<.002)this.level=0;
    this.history.shift();this.history.push(this.level);
    return this.history;
  }
}
