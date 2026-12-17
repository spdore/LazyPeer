import {loadWorkbench} from './helpers/workbench.mjs';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const {html, scripts}=await loadWorkbench();
const elements=new Map();const buttons=['plain','summary'].map(kind=>({dataset:{export:kind},querySelector:()=>({textContent:''})}));
let captured;
const ctx={Blob,URL:{createObjectURL:blob=>{captured={blob};return 'blob:test'},revokeObjectURL(){}},setTimeout(){},editor:{open:false},editing:false,mediaExtensions:['mp3'],sample:'',speakerLabel:s=>s.speaker?'说话人 '+s.speaker:'',clock:n=>String(Math.floor(n/60)).padStart(2,'0')+':'+String(Math.floor(n%60)).padStart(2,'0'),exportVersion:{value:'0',options:[0,1,2].map(n=>({value:String(n)}))},exportVersionHint:{},exportDialog:{querySelectorAll:()=>buttons,showModal(){},close(){}},document:{getElementById:id=>{if(!elements.has(id))elements.set(id,{});return elements.get(id)},createElement:()=>({click(){captured.filename=this.download},remove(){}}),body:{append(){}}}};
vm.createContext(ctx);
vm.runInContext(scripts.slice(scripts.indexOf('const versionLabels ='),scripts.indexOf('async function validateMediaFiles')),ctx);
vm.runInContext(scripts.slice(scripts.indexOf('let exportTarget;'),scripts.indexOf('function view(')),ctx);
ctx.item={name:'会议.mp3',upload:true,selectedVersion:2,versions:Object.fromEntries([0,1,2].map(n=>[n,{status:'completed',text:'版本'+n,segments:[{start:0,end:6,text:'版本'+n,speaker:'1'}]}]))};
for(const n of [0,1,2]){ctx.item.selectedVersion=n;vm.runInContext('openExport(item);exportRecord("plain")',ctx);assert.equal(await captured.blob.text(),'版本'+n);assert.match(captured.filename,new RegExp(['原文','轻度润色','书面润色'][n]));assert.equal(buttons[0].disabled,false)}
assert.ok(!html.includes('data-export="timed"'));assert.ok(!html.includes('时间戳'));
ctx.item.versions[2]={status:'pending'};vm.runInContext('refreshExport()',ctx);assert.equal(buttons[0].disabled,true);assert.equal(buttons[0].disabled,true);
console.log('PASS: exports follow selected version, filenames identify version, plain text only, timestamp export removed, pending versions cannot export.');
ctx.resultDialect={};ctx.resultSpeakers={};ctx.applyRecognition={};ctx.recognitionSettingsDirty=false;ctx.current=ctx.item;ctx.current.cloudId='test-cloud';ctx.current.processing=false;ctx.current.selectedVersion=0;ctx.current.versions[2]={status:'failed'};
ctx.polishNotice={};ctx.retryVersions={};ctx.editToggle={};const versionButtons=[0,1,2].map(level=>({dataset:{version:String(level)},setAttribute(){}}));ctx.document.querySelectorAll=()=>versionButtons;
vm.runInContext('updateVersionControl()',ctx);assert.equal(ctx.retryVersions.hidden,true);assert.equal(ctx.editToggle.disabled,false);
ctx.current.selectedVersion=2;vm.runInContext('updateVersionControl()',ctx);assert.equal(ctx.retryVersions.hidden,false);assert.equal(ctx.editToggle.disabled,true);
ctx.current.processing=true;vm.runInContext('updateVersionControl()',ctx);assert.equal(ctx.retryVersions.hidden,true);
console.log('PASS: a failed polish version never shows a retry banner while reading the successful original.');
ctx.current.selectedVersion=1;ctx.current.versions[1]={status:'pending'};ctx.current.cloudState='polishing';ctx.current.failure='';ctx.current.original={segments:[{start:0,end:6,text:'原文'}]};ctx.current.segments=[];
ctx.retryRecognition={};ctx.urls={};ctx.noteSearch={value:''};ctx.stampToggle={checked:true};ctx.text={value:''};
const makeElement=()=>({children:[],textContent:'',setAttribute(){},append(...children){this.children.push(...children)},replaceChildren(){this.children=[];this.textContent=''}});
ctx.document.createElement=makeElement;elements.set('segments',makeElement());elements.set('alignmentHint',makeElement());
vm.runInContext(scripts.slice(scripts.indexOf('function createWorkingMask('),scripts.indexOf('player.ontimeupdate=')),ctx);
vm.runInContext('renderSegments()',ctx);
assert.match(ctx.polishNotice.textContent,/轻度润色正在生成/);assert.equal(elements.get('alignmentHint').textContent,'');assert.equal(elements.get('alignmentHint').hidden,true);assert.equal(elements.get('segments').textContent,'');assert.equal(elements.get('segments').children[0].children.length,3);assert.equal(elements.get('segments').children[1].className,'workingMask');
console.log('PASS: pending-version message appears once, playback hint is hidden, and the body uses a silent placeholder.');

ctx.current.selectedVersion=0;ctx.current.versions=Object.fromEntries([0,1,2].map(n=>[n,{status:'failed',text:''}]));assert.doesNotMatch(vm.runInContext('versionMessage(current)',ctx),/其他版本可正常|已有版本可正常/);vm.runInContext('updateVersionControl()',ctx);assert.equal(ctx.retryVersions.hidden,true);
ctx.current.selectedVersion=1;ctx.current.versions[0]={status:'completed',text:'可读原文'};assert.match(vm.runInContext('versionMessage(current)',ctx),/已有版本可正常/);
console.log('PASS: total recognition failure never claims other versions are readable and shows a single original retry entry.');
