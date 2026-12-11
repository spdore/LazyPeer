import {parentPort,workerData} from 'node:worker_threads';import readXlsxFile from 'read-excel-file/node';
try{const rows=await readXlsxFile(Buffer.from(workerData));if(rows.length>5000)throw Error('文件超过 5000 行，请仅保留需要的词条');parentPort.postMessage({rows:rows.map(row=>row.slice(0,30))})}catch{parentPort.postMessage({error:'无法读取 Excel，请使用标准 .xlsx 文件，并仅保留需要的词条。'})}
