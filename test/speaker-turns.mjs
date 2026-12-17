import {loadWorkbench} from './helpers/workbench.mjs';
import assert from'node:assert/strict';import vm from'node:vm';
const {scripts}=await loadWorkbench();
class Element{constructor(tag){this.tag=tag;this.children=[];this.attrs={};this.hidden=false;this.value='';this.classList={toggle:(name,active)=>this[name]=active}}append(...nodes){this.children.push(...nodes)}replaceChildren(){this.children=[]}setAttribute(k,v){this.attrs[k]=v}getAttribute(k){return this.attrs[k]}set textContent(v){this.value=v;this.children=[]}get textContent(){return this.value+this.children.map(n=>n.textContent||'').join('')}click(){this.onclick?.()}}
const box=new Element('box'),hint=new Element('hint');const collect=(element,predicate)=>[...(predicate(element)?[element]:[]),...element.children.flatMap(child=>collect(child,predicate))];
const context={editing:false,current:{id:'task',segments:[]},text:{value:''},stampToggle:{checked:true},noteSearch:{value:''},retryRecognition:{},urls:{task:'audio'},getVersion:()=>({status:'completed',text:context.current.segments.map(s=>s.text).join('')}),updateVersionControl(){},clock:n=>'00:'+String(n).padStart(2,'0'),markedText:value=>{const node=new Element('text');node.textContent=value;return node},notify:()=>assert.fail('Unexpected relink warning'),player:{currentTime:0,play:async()=>{},pause(){}},editor:{addEventListener(){}},document:{getElementById:id=>id==='segments'?box:hint,createElement:tag=>new Element(tag),createTextNode:value=>{const node=new Element('text');node.textContent=value;return node},querySelectorAll:()=>collect(box,n=>n.className==='segment')}};
vm.createContext(context);vm.runInContext(scripts.slice(scripts.indexOf('function speakerLabel('),scripts.indexOf('function createWorkingMask(')),context);vm.runInContext(scripts.slice(scripts.indexOf('function speakerTurns('),scripts.indexOf('function closeFindPanel(')),context);
const segment=(speaker,start,text)=>({speaker,start,end:start+2,text});context.current.segments=[segment('1',0,'第一句'),segment('speaker_1',3,'第二句'),segment('2',6,'第二人'),segment('2',9,'继续'),segment('1',12,'第一人又说话')];const original=JSON.stringify(context.current.segments);vm.runInContext('renderSegments()',context);assert.equal(box.children.length,3);assert.equal(collect(box,n=>n.className==='segmentSpeaker').length,3);assert.equal(collect(box,n=>n.tag==='time').length,0);assert.equal(JSON.stringify(context.current.segments),original);
context.current.segments=[segment(1,0,'你好'),segment(1,3,'继续'),segment(1,9,'关键词')];vm.runInContext('renderSegments()',context);assert.equal(box.children.length,1);assert.equal(collect(box,n=>n.className==='segmentSpeaker').length,0);const sentences=collect(box,n=>n.className==='segment');sentences[2].click();assert.equal(context.player.currentTime,9);context.player.ontimeupdate();assert.equal(sentences[2].active,true);assert.equal(sentences[0].active,false);
context.stampToggle.checked=false;vm.runInContext('renderSegments()',context);assert.equal(collect(box,n=>n.tag==='time').length,0);assert.equal(collect(box,n=>n.className==='segment').length,3);
context.noteSearch.value='关键词';vm.runInContext('renderSegments()',context);const filtered=collect(box,n=>n.className==='segment');assert.equal(filtered[0].hidden,true);assert.equal(filtered[2].hidden,false);filtered[2].click();assert.equal(context.player.currentTime,9);
context.noteSearch.value='';context.current.segments=[segment(undefined,0,'无话者标记'),segment(undefined,3,'继续')];vm.runInContext('renderSegments()',context);assert.equal(box.children.length,1);assert.equal(collect(box,n=>n.className==='segmentSpeaker').length,0);
console.log('PASS: consecutive speaker turns group chronologically; one speaker hides labels; different speakers remain distinct; original timing/data unchanged; search, per-sentence seek and highlight retained.');

context.stampToggle.checked=true;
context.current.segments=Array.from({length:12},(_,i)=>({speaker:'1',start:i*6,end:i*6+6,text:'这是一句完整的发言。'}));
const before=JSON.stringify(context.current.segments);vm.runInContext('renderSegments()',context);
assert.equal(box.children.length,3);assert.equal(collect(box,n=>n.className==='segmentSpeaker').length,0);
assert.equal(collect(box,n=>n.tag==='time').length,0);collect(box,n=>n.className==='segment')[5].click();assert.equal(context.player.currentTime,30);
assert.equal(JSON.stringify(context.current.segments),before);assert.equal(collect(box,n=>n.className==='segment').length,12);
context.current.segments=[{speaker:'1',start:3,end:18,text:'第一段。'},{speaker:'1',start:22,end:26,text:'停顿后继续。'}];vm.runInContext('renderSegments()',context);assert.equal(box.children.length,2);assert.equal(collect(box,n=>n.tag==='time').length,0);
console.log('PASS: natural paragraph boundaries, long single-speaker speech, pauses, sentence seek, no displayed time labels and data preservation.');

context.current.segments=[segment('1',0,' 所以就 '),segment('1',3,' 吸奶，'),segment('1',6,'效果如何？'),segment('1',9,'这版效果')];
vm.runInContext('renderSegments()',context);assert.equal(collect(box,n=>n.className==='turnText')[0].textContent,'所以就吸奶，效果如何？这版效果');
context.current.segments=[segment('1',0,'这是 '),segment('1',3,'New'),segment('1',6,' Edition '),segment('1',9,'版本。')];
vm.runInContext('renderSegments()',context);assert.equal(collect(box,n=>n.className==='turnText')[0].textContent,'这是New Edition版本。');
console.log('PASS: Chinese segment boundaries have no injected spaces; English word boundaries retain a separator.');
context.current={id:'task',cloudId:'cloud',segments:[]};context.text.value='';vm.runInContext('renderSegments()',context);assert.match(box.textContent,/没有识别到有效文字/);assert.equal(context.retryRecognition.hidden,false);assert.equal(hint.hidden,true);
context.getVersion=()=>({status:'completed',text:'没有分句信息的完整正文'});vm.runInContext('renderSegments()',context);assert.match(box.textContent,/没有分句信息的完整正文/);
console.log('PASS: completed empty result shows a retryable warning; plain text renders from its version even without segments or textarea contents.');
