import assert from 'node:assert/strict';
import {buildNativeRequest,submitNativeRequest,parseNativeResult} from '../server/native-asr.js';
for(const smartLevel of [0,1,2]){
 const options={requestId:'test-id',audioUrl:'https://example.test/audio',callbackUrl:'https://example.test/callback',smartLevel,diarize:true};
 const body=buildNativeRequest(options);assert.equal(body.option.smart_level,smartLevel);assert.equal(body.option.enable_sd,true);assert.equal(body.audio.file_link,options.audioUrl);assert.ok(!('model' in body));
 let calls=0;const result=await submitNativeRequest({endpoint:'https://example.test/asr/v1/llm-filetrans',key:'test',...options},async(url,request)=>{calls++;assert.equal(JSON.parse(request.body).option.smart_level,smartLevel);assert.match(url,/llm-filetrans$/);return Response.json({code:10000,task_id:'remote-id'})});assert.equal(calls,1);assert.equal(result.taskId,'remote-id');
 const parsed=parseNativeResult({code:10000,meta_data:{business_duration:3000},result:{sentences:[{begin_time:0,end_time:2500,text:'测试',speaker_id:0}]}},smartLevel);assert.equal(parsed.segments[0].speaker,0);assert.equal(parsed.segments[0].end,2.5);assert.equal(parsed.source,'native-asr');
}
const result=parseNativeResult({code:10000,result:{sentences:[{begin_time:0,end_time:2500,text:'原句'}],smart_text:'结构化改写全文'}},2);assert.equal(result.text,'结构化改写全文');assert.equal(result.segments.length,0);
await assert.rejects(()=>submitNativeRequest({endpoint:'https://example.test/asr/v1/llm-filetrans',requestId:'id',audioUrl:'https://example.test/audio',callbackUrl:'https://example.test/callback',smartLevel:1},async()=>new Response('not found',{status:404})),/接口路径不存在/);
console.log('PASS: native smart_level 0/1/2, audio-link submission, callback-result parsing, speaker zero, milliseconds and no fabricated structured-text timestamps.');
