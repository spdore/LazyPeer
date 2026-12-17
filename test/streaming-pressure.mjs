import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {WebSocketServer,WebSocket} from 'ws';
import {attachStreaming} from '../server/streaming.js';

const mock=new WebSocketServer({port:0});
await once(mock,'listening');
const url='ws://127.0.0.1:'+mock.address().port;
const frames=[];
mock.on('connection', socket=>{
  const audio=[];
  frames.push(audio);
  socket.on('message', data=>{
    const type=data[1]>>4;
    if(type===1) socket.send(JSON.stringify({code:10000,res_status:'ready'}));
    if(type===2) audio.push(data[12]);
    if(type===8) socket.send(JSON.stringify({code:10000,res_status:'eos'}));
  });
});

const prototype=WebSocket.prototype;
const buffered=Object.getOwnPropertyDescriptor(prototype,'bufferedAmount');
const send=prototype.send;
let blocked, release;
const backpressure=Promise.withResolvers();
Object.defineProperty(prototype,'bufferedAmount',{...buffered,get(){
  return this===blocked && release ? 65000 : buffered.get.call(this);
}});
prototype.send=function(data,...args){
  if(this.url===url+'/' && Buffer.isBuffer(data) && data[1]>>4===2 && data[12]===1){
    blocked=this;
    const callback=args.at(-1);
    release=()=>{
      release=null;
      if(typeof callback==='function') callback();
    };
    backpressure.resolve();
    return send.call(this,data);
  }
  return send.call(this,data,...args);
};

const server=createServer();
const bridge=attachStreaming(server,{db:{prepare:()=>({get:()=>true})}},{
  SILICONFLOW_TRANSCRIPTION_API_KEY:'fixture',STREAMING_ASR_URL:url
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const host='127.0.0.1:'+server.address().port;
const clients=[];
function start(token,bytes){
  const socket=new WebSocket('ws://'+host+'/api/live-transcription',{
    headers:{origin:'http://'+host,cookie:'lp_guest='+token.repeat(43)}
  });
  clients.push(socket);
  const messages=[];
  socket.on('message', data=>{
    const msg=JSON.parse(data);
    messages.push(msg);
    if(msg.status==='listening'){
      for(const id of bytes) socket.send(Buffer.alloc(3200,id));
      socket.send(JSON.stringify({type:'end'}));
    }
  });
  return once(socket,'close').then(()=>messages);
}

const deadline=setTimeout(()=>{for(const socket of clients) socket.terminate()},5000);
try{
  const first=start('a',[1,2,3]);
  await Promise.race([backpressure.promise,first.then(()=>{throw Error('First relay closed before pressure test')})]);
  assert.ok([...bridge.clients].some(socket=>socket.isPaused));
  const second=await start('b',[4]);
  assert.deepEqual(second.map(msg=>msg.status),['listening','finished']);
  release();
  assert.deepEqual((await first).map(msg=>msg.status),['listening','finished']);
  assert.deepEqual(frames,[[1,2,3],[4]]);
  console.log('PASS: paused upstream relay drains in order, with another session completing independently.');
} finally {
  clearTimeout(deadline);
  prototype.send=send;
  Object.defineProperty(prototype,'bufferedAmount',buffered);
  for(const socket of clients) socket.terminate();
  for(const socket of mock.clients) socket.terminate();
  bridge.close();
  server.close();
  mock.close();
}
