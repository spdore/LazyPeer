import {WebSocketServer,WebSocket} from 'ws';
import {createHash,randomUUID} from 'node:crypto';
import {liveUrl, teleaiHeaders} from './teleai.js';

const liveBackpressureBytes = 64000;

export function streamingUpstream(env) {
  if (env.TELEAI_API_KEY) return {url: liveUrl, headers: teleaiHeaders(env)};
  if (!env.SILICONFLOW_TRANSCRIPTION_API_KEY) return null;
  return {
    url: env.STREAMING_ASR_URL || 'wss://fnt0ndwp9a.fn.6scloud.com/v1/llm-asr',
    headers: {Authorization: 'Bearer ' + env.SILICONFLOW_TRANSCRIPTION_API_KEY},
  };
}

export function packet(type,sequence,payload=Buffer.alloc(0)){
 const json=type===1||type===4;const body=json?Buffer.from(JSON.stringify(payload)):Buffer.from(payload);
 const frame=Buffer.alloc(12+body.length);frame[0]=0x11;frame[1]=(type<<4)|(json?1:0);frame.writeUInt32BE(sequence,4);frame.writeUInt32BE(body.length,8);body.copy(frame,12);return frame;
}
export function attachStreaming(server,workbench,env){
 const wss=new WebSocketServer({noServer:true,maxPayload:16384});const owners=new Set();
 let draining=false;const drainWaiters=new Set();
 const notifyDrain=()=>{if(!owners.size){for(const resolve of drainWaiters)resolve();drainWaiters.clear()}};
 wss.activeSessions=()=>owners.size;
 wss.beginDrain=()=>{draining=true};
 wss.waitForDrain=(timeoutMs=120000)=>{draining=true;if(!owners.size)return Promise.resolve();return Promise.race([new Promise(resolve=>drainWaiters.add(resolve)),new Promise(resolve=>setTimeout(resolve,timeoutMs))])};
 const configuration=streamingUpstream(env);
 server.on('upgrade',(req,socket,head)=>{
  if(new URL(req.url,'http://localhost').pathname!=='/api/live-transcription'){socket.destroy();return}
  if(draining){socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');return}
  const origin=req.headers.origin;const expected=(req.headers['x-forwarded-proto']==='https'?'https':'http')+'://'+req.headers.host;
  const token=req.headers.cookie?.match(/(?:^|;\s*)lp_guest=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];const owner=token&&createHash('sha256').update(token).digest('hex');
  const valid=owner&&workbench.db.prepare('SELECT id FROM visitors WHERE id=?').get(owner);
  if(origin!==expected||!valid||!configuration||owners.has(owner)||owners.size>=4){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return}
  owners.add(owner);
  wss.handleUpgrade(req,socket,head,client=>{
   let sequence=1,ready=false,ended=false,closed=false;const id=randomUUID(),pending=new Set(),hotwords=workbench.vocabulary?.(owner)||[];
   const upstream=new WebSocket(configuration.url,{headers:configuration.headers,handshakeTimeout:15000,maxPayload:1024*1024});
   const send=data=>{if(client.readyState===WebSocket.OPEN)client.send(JSON.stringify(data))};
   const cleanup=()=>{if(closed)return;closed=true;clearTimeout(timeout);clearTimeout(readyTimeout);clearTimeout(endTimeout);owners.delete(owner);upstream.terminate();if(client.isPaused)client.resume();if(client.readyState===WebSocket.OPEN)client.close(1000);notifyDrain()};
   const fail=message=>{send({type:'error',message});cleanup()};
   const sendAudio = data => {
     if (data.length % 2 || data.length > 6400) {
       console.warn(JSON.stringify({event:'streaming_frame_invalid',request:id,bytes:data.length}));
       fail('实时音频格式异常，录音仍会保留。');
       return;
     }
     upstream.send(packet(2,sequence++,data), error => {
       if (error || closed) return;
       if (client.isPaused && upstream.bufferedAmount < liveBackpressureBytes) client.resume();
     });
     if (!client.isPaused && upstream.bufferedAmount >= liveBackpressureBytes) {
       client.pause();
       console.info(JSON.stringify({event:'streaming_backpressure',request:id,bufferedBytes:upstream.bufferedAmount}));
     }
   };
   const timeout=setTimeout(()=>fail('已达到实时识别时长上限，录音仍会保留。'),3600*1000);
   const readyTimeout=setTimeout(()=>fail('实时识别连接超时，录音仍在继续，可结束后提交转写。'),20000);let endTimeout;
   upstream.on('open',()=>upstream.send(packet(1,sequence++,{req_id:id,audio:{format:'pcm',sample_rate:16000,num_channels:1,bit_depth:16},option:{smart_level:1,enable_dialect_trans:true},...(hotwords.length?{context:{hotwords}}:{})})));
   upstream.on('message',data=>{
    let value;try{value=JSON.parse(data.toString())}catch{fail('实时识别返回格式异常，录音仍会保留。');return}
    if(value.code!==10000){console.warn(JSON.stringify({event:'streaming_error',request:id,code:value.code}));fail('实时识别服务暂时不可用，录音仍在继续。');return}
    if(value.res_status==='ready'){ready=true;clearTimeout(readyTimeout);send({type:'status',status:'listening'})}
    const segments=value.result?.segments||[];
    const paragraphIds=value.res_status==='paragraph'?segments.filter(s=>Number.isInteger(s.sn)&&(s.smart_text?.trim()||s.refined_text?.trim()||s.raw_text?.trim())).map(s=>s.sn):undefined;
    for(const segment of segments){
      if(!Number.isInteger(segment.sn))continue;
      if(value.res_status==='paragraph'){
        const text=segment.smart_text?.trim()?segment.smart_text:segment.refined_text||segment.raw_text;
        if(text?.trim()){pending.delete(segment.sn);send({type:'final',id:segment.sn,text,paragraphIds})}
      }else if(['speech_begin','partial','speech_end'].includes(value.res_status)){
        const text=segment.refined_text||segment.raw_text;
        if(text?.trim()){pending.add(segment.sn);send({type:'partial',id:segment.sn,text})}
      }
    }
    if(value.res_status==='eos'){send(pending.size?{type:'error',message:'部分片段未返回润色结果，录音已保留，可提交完整转写。'}:{type:'status',status:'finished'});cleanup()}
   });
   upstream.on('error',()=>fail('实时识别连接中断，录音仍在继续，可结束后提交转写。'));
   upstream.on('close',()=>{if(!closed)fail(ended?'最后一句暂未确认，录音已保留。':'实时识别连接断开，录音仍在继续。')});
   client.on('message',(data,binary)=>{
    if(binary){if(ready&&!ended&&!closed)sendAudio(data);return}
    let command;try{command=JSON.parse(data.toString())}catch{return}
    if(command.type==='end'&&!ended){ended=true;if(!ready){cleanup();return}upstream.send(packet(8,sequence++));endTimeout=setTimeout(()=>fail('最后一句等待超时，录音已保留，可提交完整转写。'),30000)}
   });client.on('close',cleanup);client.on('error',cleanup);
  });
 });return wss;
}
