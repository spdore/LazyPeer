const $=id=>document.getElementById(id);
async function api(path,options={}){const response=await fetch(path,{...options,signal:AbortSignal.timeout(15000),credentials:'same-origin'});const data=await response.json();if(!response.ok){const error=Error(data.error||'请求失败');error.status=response.status;throw error}return data}
const format=value=>new Intl.NumberFormat('zh-CN',{maximumFractionDigits:1}).format(value||0);
const rate=row=>row.completed+row.failed?format(100*row.completed/(row.completed+row.failed))+'%':'—';
async function load(){
 $('refresh').disabled=true;$('statsError').textContent='';
 try{
 const data=await api('/api/admin/stats?days='+$('range').value);$('loginPanel').hidden=true;$('dashboard').hidden=false;$('logout').hidden=false;
 void loadDiagnostics();
 const today=data.rows[0];const definitions=[['今日访客 UV',today.uv,'按匿名浏览器去重'],['今日浏览 PV',today.pv,'页面加载及刷新'],['今日提交文件',today.submitted,'重试不重复计数'],['今日转写用户',today.transcribingUV,'提交过文件的访客'],['今日转写成功',today.completed,'识别原文已可用'],['今日转写失败',today.failed,'失败额度会退还'],['今日处理中',today.pending,'排队、识别及润色'],['今日成功分钟',format(today.completedSeconds/60),'按音频时长累计']];
 $('cards').replaceChildren();for(const [label,value,hint]of definitions){const box=document.createElement('article');box.className='card';const title=document.createElement('small');title.textContent=label;const count=document.createElement('strong');count.textContent=value;const p=document.createElement('p');p.textContent=hint;box.append(title,count,p);$('cards').append(box)}
 $('rows').replaceChildren();for(const row of data.rows){const tr=document.createElement('tr');for(const value of [row.day,row.uv,row.pv,row.transcribingUV,row.submitted,row.completed,row.failed,row.pending,rate(row),format(row.submittedSeconds/60),format(row.completedSeconds/60),row.attempts]){const td=document.createElement('td');td.textContent=value;tr.append(td)}$('rows').append(tr)}
 const chronological=[...data.rows].reverse();const max=Math.max(1,...chronological.map(row=>row.pv));$('chart').replaceChildren();for(const row of chronological){const bar=document.createElement('div');bar.className='bar';bar.title=row.day+'：PV '+row.pv+'，UV '+row.uv;for(const number of [row.pv,row.uv]){const i=document.createElement('i');i.style.height=(number/max*100)+'%';bar.append(i)}$('chart').append(bar)}$('chartStart').textContent=chronological[0].day;$('chartEnd').textContent=today.day;
 const sum=key=>data.rows.reduce((total,row)=>total+row[key],0);$('summary').textContent='所选期间：提交 '+sum('submitted')+' 个文件，成功 '+sum('completed')+' 个，成功转写 '+format(sum('completedSeconds')/60)+' 分钟。';
 $('updated').textContent='更新于 '+new Date().toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})+' · 北京时间';$('started').textContent='访问统计启用于 '+new Date(data.startedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})+'，启用前的 UV/PV 无法追溯。已保留的历史转写任务已补入。';
 }catch(error){if(error.status===401){$('loginPanel').hidden=false;$('dashboard').hidden=true;$('logout').hidden=true}else $('statsError').textContent='读取失败：'+error.message}finally{$('refresh').disabled=false}
}
const stageNames={received:'接收文件',probe:'校验音频',queue:'等待原文',original:'识别原文',asr:'识别接口',polish:'后台润色',version:'润色版本',task:'任务',retry:'手动重试',summary:'智能总结',recovery:'重启恢复'};
const stateNames={queued:'排队',transcribing:'识别原文',polishing:'后台润色',completed:'完成',failed:'失败',started:'开始',response_received:'收到接口响应',unavailable:'暂不可用'};
const reasonNames={timeout:'接口超时',rate_limit:'接口限流',access_denied:'访问被拒绝',upstream:'上游异常',network:'连接异常',invalid_response:'响应无效',internal:'处理异常',restart:'服务重启'};
const elapsed=value=>value==null?'—':value<1000?Math.round(value)+' 毫秒':value<60000?(value/1000).toFixed(1)+' 秒':(value/60000).toFixed(1)+' 分钟';
let diagnosticTasks=[],selectedDiagnostic='',diagnosticLoading=false;
function paintDiagnostics(){
 const query=$('diagnosticFilter').value.trim().toLowerCase();$('diagnosticRows').replaceChildren();
 for(const task of diagnosticTasks.filter(t=>!query||t.id.startsWith(query))){
  const tr=document.createElement('tr');const id=document.createElement('td');const button=document.createElement('button');button.type='button';button.textContent=task.id.slice(0,8);button.setAttribute('aria-label','查看任务 '+task.id);button.onclick=()=>showDiagnostic(task.id);id.append(button);tr.append(id);
  for(const value of [new Date(task.created).toLocaleString('zh-CN'),elapsed(task.duration*1000),(stateNames[task.state]||task.state)+(task.slow?' · 需关注':''),task.originalReady?'可查看':'未就绪',elapsed(task.queueMs),elapsed(task.originalMs),elapsed(task.elapsedMs),task.lastStatus||'—']){const td=document.createElement('td');td.textContent=value;tr.append(td)}
  $('diagnosticRows').append(tr);
 }
}
async function showDiagnostic(id){
 selectedDiagnostic=id;$('diagnosticError').textContent='';
 try{const data=await api('/api/admin/tasks?id='+encodeURIComponent(id));if(selectedDiagnostic!==id)return;$('diagnosticDetail').hidden=false;$('diagnosticTitle').textContent='任务 '+id;$('diagnosticTitle').style.overflowWrap='anywhere';$('diagnosticEvents').replaceChildren();
 for(const event of data.events){const details=event.details;const labels=[];if(details.level!=null)labels.push('版本 '+details.level);if(details.diarize!=null)labels.push('话者分离'+(details.diarize?'开':'关'));if(details.dialect!=null)labels.push('方言翻译'+(details.dialect?'开':'关'));if(details.elapsedMs!=null)labels.push('耗时 '+elapsed(details.elapsedMs));if(details.queueMs!=null)labels.push('排队 '+elapsed(details.queueMs));if(details.headerMs)labels.push('接口首响应 '+elapsed(details.headerMs));if(details.httpStatus)labels.push('HTTP '+details.httpStatus);if(details.prepareMs)labels.push('浏览器准备（自报） '+elapsed(details.prepareMs));if(details.receiveMs)labels.push('服务接收 '+elapsed(details.receiveMs));if(details.attempt)labels.push('第 '+details.attempt+' 次');if(details.reason)labels.push(reasonNames[details.reason]||'处理异常');const tr=document.createElement('tr');for(const value of [new Date(event.at).toLocaleString('zh-CN'),stageNames[event.stage]||event.stage,stateNames[event.state]||event.state,labels.join(' · ')||'—']){const td=document.createElement('td');td.textContent=value;tr.append(td)}$('diagnosticEvents').append(tr)}
 }catch(error){$('diagnosticError').textContent='诊断读取失败：'+error.message}
}
async function loadDiagnostics(){
 if(diagnosticLoading)return;diagnosticLoading=true;
 try{const data=await api('/api/admin/tasks');diagnosticTasks=data.tasks;const h=data.health;$('serviceHealth').textContent='等待原文 '+h.queue+' 个 · 正在识别 '+h.original+' 个 · 润色阶段 '+h.polish+' 个 · 服务运行 '+elapsed(h.uptimeSeconds*1000)+' · 内存 '+h.memoryMB+' MB';$('diagnosticError').textContent='';paintDiagnostics();if(selectedDiagnostic)await showDiagnostic(selectedDiagnostic)}catch(error){$('diagnosticError').textContent='诊断读取失败：'+error.message}finally{diagnosticLoading=false}
}
$('diagnosticFilter').oninput=paintDiagnostics;setInterval(()=>{if($('diagnosticAuto').checked&&!$('dashboard').hidden&&!document.hidden)void loadDiagnostics()},15000);
$('loginForm').onsubmit=async event=>{event.preventDefault();$('loginButton').disabled=true;$('loginError').textContent='';try{await api('/api/admin/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:$('password').value})});$('password').value='';await load()}catch(error){$('loginError').textContent=error.message}finally{$('loginButton').disabled=false}};
$('refresh').onclick=load;$('range').onchange=load;$('logout').onclick=async()=>{await api('/api/admin/logout',{method:'POST'});$('dashboard').hidden=true;$('loginPanel').hidden=false;$('logout').hidden=true};
const adminTheme=$('adminTheme');if(adminTheme){const sync=()=>{const dark=document.documentElement.dataset.theme==='dark';const label=dark?'切换到浅色模式':'切换到深色模式';adminTheme.textContent=dark?'浅色模式':'深色模式';adminTheme.setAttribute('aria-label',label);adminTheme.title=label};sync();adminTheme.onclick=()=>{const next=document.documentElement.dataset.theme==='dark'?'light':'dark';document.documentElement.dataset.theme=next;document.documentElement.style.colorScheme=next;localStorage.setItem('lp-theme',next);sync()}}
void load();
