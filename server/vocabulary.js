import {Worker} from 'node:worker_threads';
let importsInFlight=0;
async function readExcel(buffer){
 if(importsInFlight>=2)throw Error('词表正在读取中，请稍后重试');importsInFlight++;
 try{return await new Promise((resolve,reject)=>{const worker=new Worker(new URL('./vocabulary-worker.js',import.meta.url),{workerData:buffer,resourceLimits:{maxOldGenerationSizeMb:64}});const timer=setTimeout(()=>{void worker.terminate();reject(Error('Excel 读取超时，请精简词表后再试'))},10000);worker.once('message',value=>{clearTimeout(timer);void worker.terminate();value.error?reject(Error(value.error)):resolve(value.rows)});worker.once('error',()=>{clearTimeout(timer);reject(Error('Excel 文件过于复杂，请另存为 CSV 后导入'))});worker.once('exit',code=>{clearTimeout(timer);if(code)reject(Error('Excel 读取失败，请精简词表后再试'))})})}finally{importsInFlight--}
}
export function normalizeHotwords(value){
 if(!Array.isArray(value)||value.some(x=>typeof x!=='string'))throw Error('专业词汇需要是文字列表');
 const terms=[...new Set(value.map(x=>x.trim()).filter(Boolean))];
 if(terms.length>500)throw Error('每份词表最多 500 个词，请精简后保存');
 if(terms.some(x=>x.length>80||/[\x00-\x1f]/.test(x)))throw Error('每个词最多 80 个字符，不能含换行或控制字符');
 return terms;
}
export function parseDelimited(text){
 const rows=[];let row=[],cell='',quoted=false;
 for(let i=0;i<text.length;i++){const c=text[i];if(c==='"'){if(quoted&&text[i+1]==='"'){cell+='"';i++}else quoted=!quoted}else if(!quoted&&(c===','||c==='\t')){row.push(cell);cell=''}else if(!quoted&&(c==='\n'||c==='\r')){if(c==='\r'&&text[i+1]==='\n')i++;row.push(cell);rows.push(row);row=[];cell=''}else cell+=c}
 if(quoted)throw Error('CSV 引号不完整，请检查文件');if(cell||row.length){row.push(cell);rows.push(row)}return rows;
}
export async function importVocabulary(file){
 if(!file||typeof file==='string'||!file.size||file.size>1024*1024)throw Error('请选择 1 MB 以内的词表文件');
 const ext=file.name.split('.').pop().toLowerCase();let rows;
 if(ext==='xlsx')rows=await readExcel(Buffer.from(await file.arrayBuffer()));
 else if(ext==='csv')rows=parseDelimited((await file.text()).replace(/^\uFEFF/,''));
 else if(ext==='txt')rows=(await file.text()).replace(/^\uFEFF/,'').split(/\r?\n/).map(x=>[x]);
 else throw Error('支持 Excel（.xlsx）、TXT 和 CSV 文件');
 if(rows.length>5000)throw Error('文件超过 5000 行，请仅保留需要的词条');
 const cells=rows.filter(row=>row.some(x=>x!=null&&String(x).trim())).map(row=>row.map(x=>typeof x==='string'||typeof x==='number'?String(x).trim():''));
 const width=Math.min(30,Math.max(1,...cells.map(row=>row.length)));return {rows:cells.map(row=>row.slice(0,width)),columns:width};
}
