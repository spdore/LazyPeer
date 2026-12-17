import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {Workbench} from '../server/workbench.js';

const directory = await mkdtemp(join(tmpdir(), 'lp-long-polish-'));
const env = {TELEAI_API_KEY:'fixture', TELEAI_PUBLIC_BASE_URL:'https://fixture.test', MIN_FREE_BYTES:'1'};
const input = join(directory,'one-hour.mp3');
let bench;
try {
  await promisify(execFile)('ffmpeg', [
    '-loglevel','error','-f','lavfi','-i','sine=frequency=440:duration=3557','-ar','16000','-ac','1',
    '-c:a','libmp3lame','-b:a','48k',input,
  ]);
  const longAudio = await readFile(input);
  assert.ok(longAudio.length > 21_000_000);
  const calls=[];
  const reencoded=join(directory,'polish-input.mp3');
  const limit=17_000_000;
  bench=new Workbench({directory,env,probe:async()=>3557,recognize:async request=>{
    const form=await request.formData();
    const size=form.get('file').size;
    const level=Number(form.get('smart_level'));
    calls.push({level,size});
    if(level && size>limit) return Response.json({error:'download incomplete'},{status:502});
    if(level===1) await writeFile(reencoded,Buffer.from(await form.get('file').arrayBuffer()));
    return Response.json({text:'Synthetic result '+level,segments:[]});
  }});
  const session=await bench.route(new Request('https://test/api/session'));
  const cookie=session.headers.get('set-cookie').split(';')[0];
  const form=new FormData();
  form.set('file',new File([longAudio],'long.mp3',{type:'audio/mpeg'}));
  const response=await bench.route(new Request('https://test/api/jobs',{
    method:'POST',body:form,headers:{cookie,'Idempotency-Key':'long-transfer-test-01'},
  }));
  assert.equal(response.status,202);
  const {job}=await response.json();
  await bench.runNext();
  const saved=await bench.route(new Request('https://test/api/jobs/'+job.id,{headers:{cookie}})).then(res=>res.json());
  assert.deepEqual(calls.map(call=>call.level),[0,1,2]);
  assert.equal(calls[0].size,longAudio.length);
  assert.ok(calls[1].size<limit);
  assert.equal(calls[1].size,calls[2].size);
  const {stdout}=await promisify(execFile)('ffprobe',[
    '-v','error','-show_entries','format=duration','-of','csv=p=0',reencoded,
  ]);
  assert.ok(Math.abs(Number(stdout)-3557)<0.15);
  assert.deepEqual(Object.values(saved.job.versions).map(version=>version.status),['completed','completed','completed']);
  console.log('PASS: long polish sends ' + calls[1].size + ' instead of ' + calls[0].size + ' bytes, preserving all versions.');
} finally {
  bench?.close();
  await rm(directory,{recursive:true,force:true});
}
