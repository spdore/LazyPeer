import assert from 'node:assert/strict';import {LiveTranscriptWindow} from '../public/live-transcript.js';
let document;class Element{constructor(tag){this.tag=tag;this.children=[];this.dataset={};this.textContent='';this.scrollHeight=0;this.scrollTop=0;this.clientHeight=500}append(...items){for(const item of items){item.parent=this;this.children.push(item)}}insertBefore(item,before){item.parent=this;this.children.splice(this.children.indexOf(before),0,item)}remove(){this.parent.children.splice(this.parent.children.indexOf(this),1)}setAttribute(){}addEventListener(){}focus(){document.activeElement=this}}
document={createElement:tag=>new Element(tag),head:new Element('head'),body:new Element('body')};let stopped=0;
const window=new LiveTranscriptWindow({document,onStop:()=>stopped++});window.start();
window.update({type:'partial',id:0,text:'第一句，'});const stable=window.finalNodes.get('0');
window.update({type:'partial',id:1,text:'第二句'});
assert.equal(window.finalNodes.size,1);assert.equal(window.finalNodes.get('0'),stable);assert.equal(stable.textContent,'第一句，第二句');assert.equal(stable.className,'liveTranscriptPending');
window.update({type:'final',id:0,text:'第一句，',paragraphIds:[0,1]});assert.equal(window.finalNodes.size,1);assert.equal(stable.className,'liveTranscriptPending');
window.update({type:'final',id:1,text:'第二句。',paragraphIds:[0,1]});assert.equal(window.finalNodes.size,1);assert.equal(window.finalNodes.get('0'),stable);assert.equal(stable.textContent,'第一句，第二句。');assert.equal(stable.className,'liveTranscriptFinal');
window.update({type:'partial',id:2,text:'下一段'});window.update({type:'partial',id:3,text:'继续'});assert.equal(window.finalNodes.size,2);assert.equal(window.finalNodes.get('2').textContent,'下一段继续');
window.closeButton.onclick();assert.equal(window.layer.hidden,true);assert.equal(stopped,0);window.update({type:'partial',id:3,text:'隐藏时更新'});window.show();assert.equal(window.finalNodes.get('2').textContent,'下一段隐藏时更新');assert.equal(stable.className,'liveTranscriptFinal');window.start();assert.equal(window.finalNodes.size,0);
console.log('PASS: second provisional sentence stays in the same DOM paragraph, batch completion only changes text/style in place, next pending sentences flow together, hide/reopen preserves transcript.');

window.start();assert.equal(window.loading.hidden,false);assert.equal(window.emptyNode.hidden,true);window.update({type:'status',status:'listening'});assert.equal(window.loading.hidden,true);window.update({type:'error',message:'连接失败'});assert.equal(window.loading.hidden,true);assert.match(document.head.children[0].textContent,/font-style:italic/);assert.match(document.head.children[0].textContent,/color:#fff!important;font-style:normal;text-decoration:none/);console.log('PASS: centered loading only during connection, error clears spinner, pending italic underline becomes white upright final text.');

