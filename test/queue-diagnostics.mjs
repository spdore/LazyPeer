import assert from 'node:assert/strict';import{mkdtemp,rm}from'node:fs/promises';import{tmpdir}from'node:os';import{join}from'node:path';import{randomUUID}from'node:crypto';import{Workbench}from'../server/workbench.js';import{handleRequest}from'../server/index.js';
const directory=await mkdtemp(join(tmpdir(),'lp-queue-'));const env={SILICONFLOW_TRANSCRIPTION_API_KEY:'test',ANALYTICS_ADMIN_SECRET:'test-admin',MIN_FREE_BYTES:'1'};
let active=0,maxActive=0,release,blocked=false,firstId;const seen=[];
const bench=new Workbench({directory,env,probe:async()=>600,recognize:async request=>{
 const form=await request.formData();const id=request.headers.get('x-task-id'),level=Number(form.get('smart_level'));seen.push([id,level]);active++;maxActive=Math.max(maxActive,active);
 try{if(id===firstId&&level===1){blocked=true;await new Promise(resolve=>release=resolve)}return Response.json({text:'私密正文不应出现在诊断里'+level,segments:[{start:0,end:599,text:'私密正文',speaker:'1'}]})}finally{active--}
}});
const api=(path,options={},cookie='')=>handleRequest(new Request('https://test'+path,{...options,headers:{cookie,...options.headers}}),env,bench);
const guest=(await api('/api/session')).headers.get('set-cookie').split(';')[0];
async function create(){const form=new FormData();form.set('file',new Blob(['audio']),'private-filename.wav');form.set('prepare_ms','123');return(await(await api('/api/jobs',{method:'POST',headers:{'Idempotency-Key':randomUUID()},body:form},guest)).json()).job;}
const until=async condition=>{for(let i=0;i<200;i++){if(condition())return;await new Promise(r=>setTimeout(r,2))}throw Error('condition timed out')};
try{
 const first=await create();assert.ok(first.requestKey);firstId=first.id;const drain=bench.runNext();await until(()=>blocked);
 const second=await create();await bench.runNext();await until(()=>bench.db.prepare('SELECT state FROM tasks WHERE id=?').get(second.id).state==='polishing');
 assert.equal(blocked,true);assert.equal(seen.some(([id,l])=>id===second.id&&l===0),true);assert.equal(seen.some(([id,l])=>id===first.id&&l===2),false);assert.equal(maxActive,2);
 release();await drain;assert.equal(bench.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE state='completed'").get().n,2);
 assert.equal((await api('/api/admin/tasks')).status,401);
 const login=await api('/api/admin/login',{method:'POST',body:JSON.stringify({password:'test-admin'})});const admin=login.headers.get('set-cookie').split(';')[0];
 const response=await api('/api/admin/tasks',{},admin);assert.equal(response.status,200);const data=await response.json();assert.equal(data.tasks.length,2);assert.ok(data.tasks.every(t=>t.originalReady&&t.queueMs>=0&&t.originalMs>=0));
 const detail=await(await api('/api/admin/tasks?id='+second.id,{},admin)).json();assert.ok(detail.events.some(e=>e.stage==='asr'&&e.details.level===0&&e.details.httpStatus===200));assert.ok(detail.events.some(e=>e.stage==='received'&&e.details.prepareMs===123));
 assert.doesNotMatch(JSON.stringify([data,detail]),/私密正文|private-filename|test-admin|SILICONFLOW/);
 bench.diagnostics.record(second.id,'asr','failed',{reason:'timeout',elapsedMs:42,secret:'never-record',text:'never-record'});assert.doesNotMatch(bench.db.prepare('SELECT details FROM task_events ORDER BY id DESC LIMIT 1').get().details,/never-record/);
 assert.equal((await api('/api/admin/tasks?id=invalid',{},admin)).status,400);
 console.log('PASS: new original completes while older native polish is blocked; maximum two calls; protected diagnostic timeline and redacted metadata.');
}finally{release?.();bench.close();await rm(directory,{recursive:true,force:true})}
