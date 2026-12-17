import assert from 'node:assert/strict';import{readFile}from'node:fs/promises';import{polishVariants}from'../server/polish.js';import{handleRequest}from'../server/index.js';
let calls=0;const previous=globalThis.fetch;globalThis.fetch=async()=>{calls++;throw Error('Unexpected external model call')};
try{const v=await polishVariants({text:'原文',segments:[]},[1,2]);assert.ok(v[1].error&&v[2].error);assert.equal((await handleRequest(new Request('https://test/api/summary',{method:'POST',body:'{}'}))).status,503);assert.equal(calls,0);}finally{globalThis.fetch=previous}
for(const file of ['index.js','polish.js','transcription.js','task-queue.js','workbench.js']){const source=await readFile(new URL('../server/'+file,import.meta.url),'utf8');assert.ok(!source.includes('api.siliconflow.cn/v1/chat/completions'));assert.ok(!/Qwen\//.test(source));}
console.log('PASS: no independent text-model calls; summaries disabled; native ASR awaits its valid endpoint.');
