class LivePCM extends AudioWorkletProcessor{
 constructor(){super();this.ratio=sampleRate/16000;this.phase=0;this.sum=0;this.weight=0;this.samples=[];this.paused=false;this.port.onmessage=e=>{if(e.data.type==='pause')this.paused=e.data.value;if(e.data.type==='flush')this.flush()}}
 flush(){if(!this.samples.length)return;const bytes=new ArrayBuffer(this.samples.length*2),view=new DataView(bytes);this.samples.forEach((x,i)=>view.setInt16(i*2,Math.round(Math.max(-1,Math.min(1,x))*32767),true));this.samples=[];this.port.postMessage(bytes,[bytes])}
 process(inputs){const input=inputs[0]?.[0];if(!input)return true;for(const x of input){let remaining=1;while(remaining>0){const take=Math.min(remaining,this.ratio-this.phase);this.sum+=(this.paused?0:x)*take;this.phase+=take;remaining-=take;if(this.phase>=this.ratio-1e-8){this.samples.push(this.sum/this.ratio);this.phase=0;this.sum=0;if(this.samples.length>=1600)this.flush()}}}return true}
}
registerProcessor('live-pcm',LivePCM);
