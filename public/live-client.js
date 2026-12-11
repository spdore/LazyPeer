import {LiveTranscriptWindow} from './live-transcript.js';
export class LiveRecordingClient{
 constructor(options){this.window=new LiveTranscriptWindow(options);this.running=false;this.generation=0}
 async start(stream){
  this.abort();const generation=++this.generation;this.running=true;this.window.start();
  const socket=this.socket=new WebSocket((location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+'/api/live-transcription');let ready=false;
  socket.onmessage=async event=>{
   let value;try{value=JSON.parse(event.data)}catch{return}if(generation!==this.generation)return;
   if(value.type==='status'&&value.status==='listening'&&!ready){ready=true;try{
    const context=this.context=new AudioContext();await context.audioWorklet.addModule('/live-audio-worklet.js');if(generation!==this.generation){void context.close();return}
    const source=this.source=context.createMediaStreamSource(stream),node=this.node=new AudioWorkletNode(context,'live-pcm',{channelCount:1,channelCountMode:'explicit'}),gain=this.gain=context.createGain();gain.gain.value=0;
    node.port.onmessage=e=>{if(socket.readyState===WebSocket.OPEN&&socket.bufferedAmount<64000)socket.send(e.data);else if(socket.bufferedAmount>=64000)this.error('网络发送较慢，实时识别已停止，录音仍在继续。')};source.connect(node);node.connect(gain);gain.connect(context.destination);await context.resume();this.pause(this.paused||false);
   }catch{this.error('当前浏览器无法开启实时识别，录音仍在继续，可结束后提交转写。');return}}
   this.window.update(value);
  };
  socket.onerror=()=>{if(generation!==this.generation)return;this.error('实时识别连接失败，录音仍在继续，可结束后提交转写。')};socket.onclose=()=>{if(generation!==this.generation)return;if(this.running&&this.window.state.status!=='finished'&&this.window.state.status!=='error')this.error('实时识别已断开，录音仍在继续。');this.releaseAudio()};
 }
 pause(value){this.paused=value;this.node?.port.postMessage({type:'pause',value});if(this.running&&this.window.state.status!=='connecting'&&this.window.state.status!=='error'&&this.window.state.status!==(value?'paused':'listening'))this.window.update({type:'status',status:value?'paused':'listening'})}
 finish(){if(!this.running)return;this.running=false;this.window.active=false;this.window.update({type:'status',status:'finishing'});this.node?.port.postMessage({type:'flush'});const generation=this.generation;setTimeout(()=>{if(generation!==this.generation)return;if(this.socket?.readyState===WebSocket.OPEN)this.socket.send(JSON.stringify({type:'end'}));else this.window.finish();this.releaseAudio()},100)}
 releaseAudio(){this.source?.disconnect();this.node?.disconnect();this.gain?.disconnect();void this.context?.close().catch(()=>{});this.source=this.node=this.gain=this.context=null}
 error(message){this.running=false;this.window.update({type:'error',message});this.releaseAudio();this.socket?.close()}
 abort(){this.running=false;this.generation++;this.socket?.close();this.releaseAudio();this.paused=false}
 show(){this.window.show()}
}
