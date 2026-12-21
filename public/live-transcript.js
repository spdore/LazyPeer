// Application-side transcript events. Provider protocol translation belongs on the server.
export function joinCaptionText(parts){
 let result='';
 for(const part of parts){let value=String(part).trim();if(!value)continue;
  // Preserve provided punctuation; avoid duplicating punctuation at segment boundaries.
  if(result&&/[，。！？；：、,.!?;:]$/.test(result)&&value[0]===result.at(-1))value=value.slice(1);
  if(/[\p{Script=Latin}\p{N}]$/u.test(result)&&/^[\p{Script=Latin}\p{N}]/u.test(value))result+=' ';
  result+=value;
 }
 return result;
}
export class LiveTranscriptState {
  constructor(){this.reset()}
  reset(){this.final=new Map();this.drafts=new Map();this.status='connecting';this.error='';this.groups=[];this.segmentGroups=new Map();this.finalBatches=new Map()}
  update(event){
    if(event.type==='partial'){const id=String(event.id??0);if(!this.final.has(id)){this.groupFor(id);this.drafts.set(id,String(event.text||''))}return}
    if(event.type==='final'){if(event.id==null)throw Error('最终片段缺少编号');const id=String(event.id);this.groupFor(id);if(Array.isArray(event.paragraphIds)){const ids=event.paragraphIds.map(String);for(const key of ids)this.finalBatches.set(key,ids)}this.final.set(id,String(event.text||''));this.drafts.delete(id);if(Array.isArray(event.paragraphIds))this.mergeFinalParagraph(event.paragraphIds);return}
    if(event.type==='status'){this.status=event.status;return}
    if(event.type==='error'){this.status='error';this.error=String(event.message||'实时识别暂时中断，录音仍会保留。')}
  }
  mergeFinalParagraph(values){
    const ids=[...new Set(values.map(String))].sort((a,b)=>Number(a)-Number(b));
    if(!ids.length||!ids.every(id=>this.final.has(id)))return;
    const selected=new Set(ids),group={id:ids[0],ids};
    // Preserve any segments outside this provider paragraph, including unfinished speech.
    for(const previous of this.groups)previous.ids=previous.ids.filter(id=>!selected.has(id));
    this.groups=this.groups.filter(previous=>previous.ids.length);this.groups.push(group);
    this.groups.sort((a,b)=>Number(a.ids[0])-Number(b.ids[0]));
    for(const id of ids)this.segmentGroups.set(id,group);
  }
  groupFor(id){
    if(this.segmentGroups.has(id))return this.segmentGroups.get(id);
    // Establish the paragraph on the first partial, never on polish completion.
    const group={id,ids:[id]};this.groups.push(group);this.groups.sort((a,b)=>Number(a.id)-Number(b.id));this.segmentGroups.set(id,group);return group;
  }
  get paragraphs(){
    const paragraphs=[];
    for(const group of this.groups){
      const pending=group.ids.some(id=>!this.final.has(id)||this.finalBatches.get(id)?.some(key=>!this.final.has(key)));
      const text=joinCaptionText(group.ids.map(id=>this.final.get(id)??this.drafts.get(id)??''));
      const previous=paragraphs.at(-1);
      // Consecutive provisional sentences flow inline until the provider confirms a paragraph.
      if(pending&&previous?.pending)previous.text=joinCaptionText([previous.text,text]);
      else paragraphs.push({id:group.id,pending,text});
    }
    return paragraphs;
  }
  get entries(){return [...this.final.entries()].map(([id,text])=>({id,text,pending:false})).concat([...this.drafts.entries()].map(([id,text])=>({id,text,pending:true}))).sort((a,b)=>Number(a.id)-Number(b.id))}
  get text(){return this.entries.map(x=>x.text).filter(Boolean).join('\n')}
}
export class LiveTranscriptWindow {
  constructor({document=globalThis.document,onPause=()=>{},onStop=()=>{}}={}){
    this.document=document;this.onPause=onPause;this.onStop=onStop;this.state=new LiveTranscriptState();this.active=false;
    const style=document.createElement('style');style.textContent=`
.liveTranscriptLayer{position:fixed;inset:0;z-index:80;display:grid;place-items:center;padding:24px;background:#0004;backdrop-filter:blur(4px)}
.liveTranscriptLayer[hidden]{display:none!important}.liveTranscriptCard{width:min(1040px,100%);height:min(740px,85dvh);display:flex;flex-direction:column;min-height:0;background:rgba(17,21,18,.88);backdrop-filter:blur(20px);color:#f4f7ef;border:1px solid #d7efba33;border-radius:24px;box-shadow:0 24px 90px #0006;padding:28px}
.liveTranscriptHeader{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-shrink:0}.liveTranscriptHeader h2{font-size:23px;margin:0;color:#e4f7cb}.liveTranscriptClose{border:0;background:#ffffff0b;border-radius:10px;color:#e2e9da;font-size:28px;padding:3px 12px;cursor:pointer}.liveTranscriptClose:hover{background:#ffffff20}.liveTranscriptStatus{font-size:14px;color:#b9d49e;margin:14px 0;flex-shrink:0}.liveTranscriptBody{position:relative;overflow:auto;flex:1;min-height:0;white-space:pre-wrap;line-height:1.9;font-size:20px;padding:22px;background:#0003;border:1px solid #ffffff0d;border-radius:14px;overflow-wrap:anywhere}.liveTranscriptBody p{margin:0 0 16px;color:inherit}.liveTranscriptBody p:last-child{margin-bottom:0}.liveTranscriptPending{color:#d9e5ce!important;font-style:italic;text-decoration-line:underline;text-decoration-style:dashed;text-decoration-color:#c6ef8480;text-decoration-thickness:1px;text-underline-offset:7px;text-decoration-skip-ink:auto}.liveTranscriptFinal{color:#fff!important;font-style:normal;text-decoration:none}.liveTranscriptEmpty{color:#aab5a0!important;font-size:16px}.liveTranscriptFooter{display:flex;gap:12px;align-items:center;margin-top:18px;flex-wrap:wrap;flex-shrink:0}.liveTranscriptFooter small{width:100%;color:#acb7a2;line-height:1.6;font-size:12px}.liveTranscriptFooter button{border:1px solid #aec59155;border-radius:10px;padding:11px 20px;background:#ffffff0d;color:#e4edda;cursor:pointer}.liveTranscriptFooter button:last-of-type{background:#c6ef84;color:#23351a;border-color:#c6ef84;font-weight:650}.liveTranscriptFooter button:hover{filter:brightness(1.08)}@media(max-width:600px){.liveTranscriptLayer{padding:12px}.liveTranscriptCard{height:88dvh;padding:18px;border-radius:18px}.liveTranscriptHeader h2{font-size:20px}.liveTranscriptBody{font-size:17px;padding:16px}.liveTranscriptFooter{margin-top:12px}.liveTranscriptFooter small{font-size:11px}}

.liveTranscriptLoading{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;text-align:center;padding:24px;color:#dcebcf}
.liveTranscriptLoading[hidden]{display:none!important}.liveTranscriptLoading strong{font-size:18px;font-weight:600}.liveTranscriptLoading small{font-size:13px;color:#aebaA5}
.liveTranscriptSpinner{width:38px;height:38px;border:2px solid #c6ef8425;border-top-color:#c6ef84;border-radius:50%;animation:liveCaptionSpin 1.1s linear infinite}
@keyframes liveCaptionSpin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.liveTranscriptSpinner{animation:none;border-color:#c6ef84}}
`;document.head.append(style);
    const element=(tag,cls,text)=>{const n=document.createElement(tag);n.className=cls;if(text)n.textContent=text;return n};
    this.layer=element('div','liveTranscriptLayer');this.layer.hidden=true;
    const card=element('section','liveTranscriptCard');card.setAttribute('role','dialog');card.setAttribute('aria-modal','true');card.setAttribute('aria-label','实时字幕');
    const header=element('div','liveTranscriptHeader');header.append(element('h2','','搭子边听边记'));
    this.closeButton=element('button','liveTranscriptClose','×');this.closeButton.type='button';this.closeButton.setAttribute('aria-label','隐藏实时转写，继续录音');this.closeButton.onclick=()=>this.hide();header.append(this.closeButton);
    this.status=element('p','liveTranscriptStatus');this.status.setAttribute('role','status');this.body=element('div','liveTranscriptBody');this.body.setAttribute('aria-live','polite');this.body.setAttribute('aria-relevant','text additions');
    this.finalNodes=new Map();this.emptyNode=element('p','liveTranscriptEmpty','说点什么，搭子会边听边记。');this.body.append(this.emptyNode);
    this.loading=element('div','liveTranscriptLoading');this.loading.setAttribute('role','status');const spinner=element('span','liveTranscriptSpinner');spinner.setAttribute('aria-hidden','true');this.loading.append(spinner,element('strong','','搭子正在连线…'),element('small','','实时字幕准备中，马上就好'));this.body.append(this.loading);
    const footer=element('div','liveTranscriptFooter');footer.append(element('small','','关掉这个窗口也会继续录音和转写，可从录音区重新打开。带虚线的文字还在识别或润色，定稿后虚线自动消失。'));
    this.pauseButton=element('button','','暂停录音');this.pauseButton.onclick=()=>this.onPause();this.stopButton=element('button','','结束录音');this.stopButton.onclick=()=>this.onStop();footer.append(this.pauseButton,this.stopButton);
    card.append(header,this.status,this.body,footer);this.layer.append(card);document.body.append(this.layer);
    this.layer.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();this.hide()}if(event.key==='Tab'){const buttons=[this.closeButton,...(this.active?[this.pauseButton,this.stopButton]:[])];const i=buttons.indexOf(document.activeElement);if(event.shiftKey&&i<=0){event.preventDefault();buttons.at(-1).focus()}else if(!event.shiftKey&&i===buttons.length-1){event.preventDefault();buttons[0].focus()}}});
  }
  start(){for(const node of this.finalNodes.values())node.remove();this.finalNodes.clear();this.state.reset();this.active=true;this.render();this.show()}
  show(){this.previousFocus=this.document.activeElement;this.layer.hidden=false;this.closeButton.focus()}
  hide(){this.layer.hidden=true;this.previousFocus?.focus?.()}
  update(event){this.state.update(event);this.render()}
  finish(){this.active=false;this.state.status='finished';this.render()}
  render(){
    const labels={connecting:'正在连接实时识别…',listening:'正在听，文字会实时出现。',paused:'录音已暂停，搭子等你继续。',finishing:'正在收好最后一句…',finished:'录音已结束，实时字幕已保留。',error:this.state.error};
    const statusText=labels[this.state.status]||'正在处理…';
    if(this.status.textContent!==statusText)this.status.textContent=statusText;
    const nearBottom=this.body.scrollHeight-this.body.scrollTop-this.body.clientHeight<60;
    // The provider's Level 1 paragraph boundary joins finalized recognition segments.
    const paragraphs=this.state.paragraphs,visible=new Set(paragraphs.map(p=>p.id));
    let changed=false;
    for(const [id,node] of this.finalNodes)if(!visible.has(id)){node.remove();this.finalNodes.delete(id);changed=true}
    for(const {id,text,pending} of paragraphs){
      let paragraph=this.finalNodes.get(id);
      if(!paragraph){
        paragraph=this.document.createElement('p');
        this.finalNodes.set(id,paragraph);
        const numericId=Number(id);
        let next=this.emptyNode;
        for(const node of this.body.children){
          const sid=node.dataset?.segmentId;
          if(sid!=null&&Number(sid)>numericId){next=node;break}
        }
        this.body.insertBefore(paragraph,next);
        paragraph.dataset.segmentId=id;
        changed=true;
      }
      if(paragraph.textContent!==text){paragraph.textContent=text;changed=true}
      const cls=pending?'liveTranscriptPending':'liveTranscriptFinal';
      if(paragraph.className!==cls)paragraph.className=cls;
    }
    const connecting=this.state.status==='connecting';
    if(this.loading.hidden!==!connecting)this.loading.hidden=!connecting;
    const busy=String(connecting);
    if(this.lastBusy!==busy){this.lastBusy=busy;this.body.setAttribute('aria-busy',busy)}
    const hideEmpty=connecting||!!this.state.text;
    if(this.emptyNode.hidden!==hideEmpty)this.emptyNode.hidden=hideEmpty;
    const hideControls=!this.active;
    if(this.pauseButton.hidden!==hideControls)this.pauseButton.hidden=hideControls;
    if(this.stopButton.hidden!==hideControls)this.stopButton.hidden=hideControls;
    const pauseText=this.state.status==='paused'?'继续录音':'暂停录音';
    if(this.pauseButton.textContent!==pauseText)this.pauseButton.textContent=pauseText;
    if(changed&&nearBottom)this.body.scrollTop=this.body.scrollHeight;
  }
}
