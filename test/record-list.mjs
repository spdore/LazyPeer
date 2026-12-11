import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
class Element{constructor(tag){this.tag=tag;this.children=[];this.value=''}append(...nodes){this.children.push(...nodes)}replaceChildren(){this.children=[]}setAttribute(){}set textContent(value){this.value=value;this.children=[]}get textContent(){return this.value+this.children.map(n=>n.textContent||'').join('')}}
const rows=new Element('rows'),count=new Element('count');
const ctx={data:[],scope:'all',type:'all',rows,sample:'',getVersion:(item,level)=>item.versions?.[level],recordAction:()=>new Element('button'),document:{querySelector:()=>({value:''}),getElementById:()=>count,createElement:tag=>new Element(tag)}};
vm.createContext(ctx);vm.runInContext(html.slice(html.indexOf('function submittedAt('),html.indexOf('let renameTarget;')),ctx);
ctx.data=[{name:'旧录音',id:'old',createdAt:1000,duration:'01:00',cloudState:'completed'},{name:'新录音',id:'new',createdAt:3000,duration:'03:00',cloudState:'transcribing'},{name:'中间',id:'middle',createdAt:2000,duration:'02:00',cloudState:'failed'}];
vm.runInContext('render()',ctx);assert.deepEqual(rows.children.map(card=>card.children[0].children[0].textContent),['新录音','中间','旧录音']);assert.match(rows.children[0].textContent,/时长 03:00/);assert.match(rows.children[0].textContent,/提交于/);assert.match(rows.children[1].textContent,/转写失败.*重试/);
for(const [state,label] of [['queued','排队中'],['transcribing','转写中'],['polishing','润色中 · 原文可看'],['completed','已完成']]){ctx.item={cloudState:state};assert.equal(vm.runInContext('recordStatus(item).label',ctx),label)}
ctx.item={pendingSubmission:true,error:true};assert.equal(vm.runInContext('recordStatus(item).label',ctx),'提交失败');
ctx.item={pendingSubmission:true,submissionUncertain:true};assert.equal(vm.runInContext('recordStatus(item).label',ctx),'提交待确认');assert.equal(vm.runInContext('!!recordStatus(item).retry',ctx),false);
ctx.item={cloudState:'completed',versions:{0:{status:'completed'},1:{status:'failed'}}};assert.equal(vm.runInContext('recordStatus(item).retry',ctx),true);assert.match(vm.runInContext('recordStatus(item).label',ctx),/部分润色失败/);
assert.ok(!html.includes('时间戳'));assert.ok(!html.includes('stampToggle'));assert.ok(!html.includes('data-export="timed"'));assert.match(html,/closest\('\.recordDraftHead'\)\.hidden=phase==='idle'/);
console.log('PASS: newest submissions first, prominent duration/date, task statuses and retry, clean idle recorder and no timestamp UI/export.');
