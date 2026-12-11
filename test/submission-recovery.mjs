import assert from'node:assert/strict';import vm from'node:vm';import{readFile}from'node:fs/promises';
const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
const key='request-unique',id='server-unique';
const placeholder={id:'pending-'+key,pendingSubmission:true,error:true,submissionUncertain:true,submissionStatus:'提交失败',name:'同名.wav'};
const local={id:'local-other',name:'同名.wav',text:'独立的本机记录'};
const upload={requestKey:key,item:placeholder};
const context={data:[placeholder,local],jobs:[upload],current:placeholder,urls:{},dirtyCloudItems:new Set(),editing:false,editor:{open:false},exportDialog:{open:false},localStorage:{getItem:()=>null},clock:()=> '10:00',projectVersion(){},renderSummary(){}};
vm.createContext(context);vm.runInContext(html.slice(html.indexOf('function mergeCloudJob(job) {'),html.indexOf('async function syncCloudJobs()')),context);
const response={id,requestKey:key,name:'同名.wav',state:'completed',duration:600,text:'原文',versions:{0:{status:'completed',text:'原文'}}};context.response=response;
vm.runInContext('mergeCloudJob(response)',context);
assert.equal(context.data.length,2);assert.equal(context.current,placeholder);assert.equal(upload.item,placeholder);assert.equal(placeholder.cloudId,id);assert.equal(placeholder.pendingSubmission,undefined);assert.equal(placeholder.error,false);assert.equal(placeholder.submissionUncertain,undefined);
vm.runInContext('mergeCloudJob(response)',context);assert.equal(context.data.length,2);
// Same filename with a distinct submission remains a distinct task.
context.response={...response,id:'another',requestKey:'another-request'};vm.runInContext('mergeCloudJob(response)',context);assert.equal(context.data.length,3);
// A poll-created server card and a failed placeholder converge onto the open placeholder.
context.data.push({id:'pending-race',pendingSubmission:true,name:'同名.wav'});const pending=context.data.at(-1);context.current=pending;context.data.push({id:'cloud-race',cloudId:'race',name:'同名.wav'});context.response={...response,id:'race',requestKey:'race'};vm.runInContext('mergeCloudJob(response)',context);assert.equal(context.current,pending);assert.equal(context.data.filter(x=>x.id==='cloud-race').length,1);assert.equal(context.data.some(x=>x.id==='pending-race'),false);
console.log('PASS: lost upload acknowledgement reconciles by submission key; pending and cloud cards converge without closing detail; repeated polling is idempotent; same-name independent tasks remain separate.');
