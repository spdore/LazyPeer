import assert from 'node:assert/strict';
import {polishVariants} from '../server/polish.js';
const source={text:'原文',segments:Array.from({length:80},(_,i)=>({text:'原句'+i+'人',start:i,end:i+.8,speaker:i%2}))};
const oldFetch=globalThis.fetch;let calls=0;const progress=[];
globalThis.fetch=async(url,options)=>{
 calls++;
 const body=JSON.parse(options.body);
 assert.equal(url,'https://api.siliconflow.cn/v1/chat/completions');
 assert.equal(body.response_format.type,'json_object');
 const input=JSON.parse(body.messages[1].content).items;
 assert.ok(input.every(row=>typeof row.text==='string'&&!('audio' in row)));
 const items=input.map(row=>({id:row.id,versions:{1:'轻度：'+row.text,2:'书面：'+row.text}}));
 return Response.json({choices:[{message:{content:JSON.stringify({items})}}]});
};
try{const versions=await polishVariants(source,[1,2],{SILICONFLOW_TRANSCRIPTION_API_KEY:'test'},{onProgress:value=>progress.push(value)});assert.equal(calls,2);assert.equal(progress[0].completed,0);assert.equal(progress.at(-1).completed,2);assert.equal(progress.at(-1).total,2);assert.equal(versions[1].segments.length,80);assert.equal(versions[2].segments[1].speaker,1);assert.equal(versions[2].segments[0].start,0);assert.match(versions[1].segments[0].text,/轻度/);assert.match(versions[2].segments[0].text,/书面/);assert.equal(source.segments[0].text,'原句0人');}finally{globalThis.fetch=oldFetch}
console.log('PASS: eighty ASR text segments produce both variants in two text-only requests; source, timestamps and speakers are preserved.');
