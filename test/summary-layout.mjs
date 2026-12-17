import {loadWorkbench} from './helpers/workbench.mjs';
import assert from 'node:assert/strict';import vm from'node:vm';
const {scripts}=await loadWorkbench();
class Element{constructor(tag){this.tag=tag;this.children=[];this.value=''}append(...items){this.children.push(...items)}replaceChildren(){this.children=[];this.value=''}setAttribute(){}set textContent(v){this.value=v;this.children=[]}get textContent(){return this.value+this.children.map(n=>n.textContent).join('')}}
const text='## 关键要点\n- **热词表需求：**\n  - 需要持续更新模型名称。\n  - 保留金融术语。\n- **识别准确率：**\n  - 尚需对齐。';
const ctx={current:{id:'test',selectedVersion:0,summaries:{0:{state:'completed',text}}},summaryBody:new Element('body'),summaryPending:new Set(),summaryErrors:new Map(),lastSummaryRender:'',generateSummary(){},document:{createElement:tag=>new Element(tag),createTextNode:value=>{const x=new Element('text');x.textContent=value;return x}}};vm.createContext(ctx);
vm.runInContext(scripts.slice(scripts.indexOf('function createWorkingMask('),scripts.indexOf('function renderSegments()')),ctx);
vm.runInContext(scripts.slice(scripts.indexOf('function sharedSummary('),scripts.indexOf('function sharedSummary(')+scripts.slice(scripts.indexOf('function sharedSummary(')).indexOf('\n}\n')+3),ctx);
vm.runInContext(scripts.slice(scripts.indexOf('function renderSummary(){'),scripts.indexOf('async function generateSummary(')),ctx);
vm.runInContext('renderSummary()',ctx);const collect=(node,tag)=>[...(node.tag===tag?[node]:[]),...node.children.flatMap(child=>collect(child,tag))];
assert.equal(collect(ctx.summaryBody,'ul').length,0);assert.equal(collect(ctx.summaryBody,'li').length,0);assert.equal(collect(ctx.summaryBody,'h3').length,1);assert.equal(collect(ctx.summaryBody,'h4').length,2);assert.match(ctx.summaryBody.textContent,/保留金融术语/);const paper=ctx.summaryBody.children[0];ctx.current.selectedVersion=2;vm.runInContext('renderSummary()',ctx);assert.equal(ctx.summaryBody.children[0],paper);
ctx.current.summaries[0]={state:'processing',startedAt:Date.now()-50000};vm.runInContext('renderSummary()',ctx);assert.equal(ctx.summaryBody.children[0].className,'workingMask');assert.match(ctx.summaryBody.textContent,/总结中/);assert.match(ctx.summaryBody.textContent,/已等待 50 秒/);
ctx.current.summaries[0]={state:'completed',text};vm.runInContext('renderSummary()',ctx);assert.equal(ctx.summaryBody.children[0].className,'summaryPaper');
ctx.current.summaries[0]={state:'failed',error:'The operation was aborted due to timeout'};vm.runInContext('renderSummary()',ctx);assert.equal(collect(ctx.summaryBody,'article').length,0);assert.match(ctx.summaryBody.textContent,/响应超时/);assert.match(ctx.summaryBody.textContent,/重试/);assert.equal(ctx.summaryBody.children[0].className,'summaryEmpty');
console.log('PASS: legacy nested bullets become structured headings/cards without dots; unchanged content is not rebuilt; summary mask appears while processing and disappears when complete.');
