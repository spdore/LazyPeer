import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {Workbench} from '../server/workbench.js';
const directory=await mkdtemp(join(tmpdir(),'lp-versions-'));
let calls=0, polishes=[],failTwo=true,releaseOne,releaseTwo;
const config={directory,env:{SILICONFLOW_TRANSCRIPTION_API_KEY:'test',MIN_FREE_BYTES:'1'},probe:async()=>10,
 recognize:async()=>{calls++;return Response.json({text:'原文3人',segments:[{start:0,end:9,text:'原文3人',speaker:'1'}]})},
 polish:async(original,level)=>{polishes.push(level);if(level===1)await new Promise(resolve=>releaseOne=resolve);if(level===2&&failTwo)await new Promise(resolve=>releaseTwo=resolve);if(level===2&&failTwo)throw Error('模拟失败');return {...original,text:'润色'+level+'：3人',segments:original.segments.map(s=>({...s,text:'润色'+level+'：3人'}))}}};
let bench=new Workbench(config);const first=await bench.route(new Request('https://test/api/session'));const cookie=first.headers.get('set-cookie').split(';')[0];
const call=(path,options={})=>bench.route(new Request('https://test'+path,{...options,headers:{cookie,...options.headers}}));
const form=new FormData();form.set('file',new Blob(['test']),'test.mp3');form.set('diarize','1');
const created=await(await call('/api/jobs',{method:'POST',headers:{'Idempotency-Key':randomUUID()},body:form})).json();const path='/api/jobs/'+created.job.id;
const running=bench.runNext();while(!releaseOne)await new Promise(resolve=>setTimeout(resolve,1));
let job=(await(await call(path)).json()).job;assert.equal(job.state,'polishing');assert.equal(job.versions[0].text,'原文3人');assert.equal(job.versions[1].status,'pending');
releaseOne();while(!releaseTwo)await new Promise(resolve=>setTimeout(resolve,1));job=(await(await call(path)).json()).job;assert.equal(job.versions[1].status,'completed');
const response=await call(path,{method:'PATCH',body:JSON.stringify({version:1,text:'编辑1',segments:[{start:0,end:9,text:'编辑1',speaker:'1'}]})});assert.equal(response.status,200);
releaseTwo();await running;job=(await(await call(path)).json()).job;assert.equal(job.state,'completed');assert.equal(job.versions[1].text,'编辑1');assert.equal(job.versions[2].status,'failed');assert.equal(job.original.text,'原文3人');assert.equal(job.versions[0].text,'原文3人');
failTwo=false;assert.equal((await call(path+'/retry',{method:'POST'})).status,202);await bench.runNext();job=(await(await call(path)).json()).job;
assert.equal(calls,1);assert.deepEqual(polishes,[1,2,2]);assert.equal(job.versions[1].text,'编辑1');assert.equal(job.versions[2].text,'润色2：3人');assert.equal(job.versions[2].segments[0].end,9);assert.equal(job.versions[2].segments[0].speaker,'1');assert.equal((await call(path+'/retry',{method:'POST'})).status,409);
bench.close();bench=new Workbench(config);job=(await(await call(path)).json()).job;assert.equal(job.versions[1].text,'编辑1');assert.equal(job.versions[2].text,'润色2：3人');
bench.close();await rm(directory,{recursive:true,force:true});console.log('PASS: all versions, immediate original, partial readiness, editing during generation, version isolation, failed-version-only retry, single ASR charge, timestamps/speakers and persistence.');
