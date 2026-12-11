import assert from 'node:assert/strict';import {LiveTranscriptState,joinCaptionText} from '../public/live-transcript.js';
const state=new LiveTranscriptState();state.update({type:'partial',text:'现在'});state.update({type:'partial',text:'现在开始'});assert.equal(state.text,'现在开始');state.update({type:'final',id:0,text:'现在开始。'});assert.equal(state.text,'现在开始。');state.update({type:'final',id:0,text:'现在开始。'});assert.equal(state.final.size,1);state.update({type:'partial',id:1,text:'第二句'});state.update({type:'status',status:'paused'});assert.equal(state.text,'现在开始。\n第二句');state.update({type:'error',message:'网络暂时中断'});assert.equal(state.text,'现在开始。\n第二句');assert.equal(state.status,'error');state.reset();assert.equal(state.text,'');assert.equal(state.status,'connecting');console.log('PASS: partial revisions replace, stable segments deduplicate, pause/error preserve transcript, new session clears old content.');

state.update({type:'partial',id:0,text:'第一句未定稿'});state.update({type:'partial',id:1,text:'第二句未定稿'});state.update({type:'final',id:0,text:'第一句定稿。'});assert.equal(state.entries[0].pending,false);assert.equal(state.entries[1].pending,true);assert.equal(state.drafts.size,1);state.update({type:'partial',id:0,text:'迟到的中间结果'});assert.equal(state.final.get('0'),'第一句定稿。');

assert.equal(state.paragraphs.length,2);assert.equal(state.paragraphs[0].pending,false);assert.equal(state.paragraphs[1].pending,true);state.update({type:'final',id:1,text:'第二句定稿。'});assert.equal(state.paragraphs[0].pending,false);state.update({type:'partial',id:2,text:'新一段'});assert.equal(state.paragraphs.length,3);assert.equal(joinCaptionText(['你好，','，世界。']),'你好，世界。');assert.equal(joinCaptionText(['New','Edition','版本']),'New Edition版本');assert.equal(joinCaptionText(['中','文']),'中文');


state.reset();for(const id of [0,1,2,3])state.update({type:'partial',id,text:['你好，','世界。','这是','下一段'][id]});
assert.deepEqual(state.paragraphs.map(p=>[p.id,p.text,p.pending]),[['0','你好，世界。这是下一段',true]]);
state.update({type:'final',id:0,text:'你好，',paragraphIds:[0,1]});
assert.equal(state.paragraphs.length,1);assert.equal(state.paragraphs[0].pending,true);
state.update({type:'final',id:1,text:'世界。',paragraphIds:[0,1]});
assert.deepEqual(state.paragraphs.map(p=>[p.id,p.text,p.pending]),[['0','你好，世界。',false],['2','这是下一段',true]]);
state.update({type:'final',id:3,text:'下一段。',paragraphIds:[2,3]});assert.equal(state.paragraphs[1].pending,true);
state.update({type:'final',id:2,text:'这是',paragraphIds:[2,3]});assert.deepEqual(state.paragraphs.map(p=>p.text),['你好，世界。','这是下一段。']);
state.update({type:'final',id:1,text:'世界！',paragraphIds:[0,1]});assert.equal(state.paragraphs.length,2);assert.equal(state.paragraphs[0].text,'你好，世界！');
state.update({type:'partial',id:4,text:'继续'});state.update({type:'partial',id:5,text:'说话'});assert.deepEqual(state.paragraphs.map(p=>[p.text,p.pending]),[['你好，世界！',false],['这是下一段。',false],['继续说话',true]]);
console.log('PASS: interim sentences flow inline, full Level 1 batches turn white together in place, confirmed batches stay separate, out-of-order and repeated finals preserve grouping.');
