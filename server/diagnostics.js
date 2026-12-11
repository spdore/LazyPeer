// Operational metadata only: never persist audio, transcript, credentials or raw provider errors.
export class TaskDiagnostics {
  constructor(db) {
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS task_events(id INTEGER PRIMARY KEY,job TEXT NOT NULL,stage TEXT NOT NULL,state TEXT NOT NULL,at INTEGER NOT NULL,details TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS task_event_job ON task_events(job,at);
      CREATE INDEX IF NOT EXISTS task_event_time ON task_events(at);`);
  }
  record(job,stage,state,metadata={}) {
    const details={};
    for(const field of ['elapsedMs','queueMs','durationSeconds','bytes','level','attempt','httpStatus','prepareMs','receiveMs','headerMs','upstreamMs','textChars','segmentCount'])
      if(Number.isFinite(metadata[field]))details[field]=Math.max(0,Math.round(metadata[field]));
    for(const field of ['diarize','dialect'])if(typeof metadata[field]==='boolean')details[field]=metadata[field];
    if(['mp3','wav'].includes(metadata.audioFormat))details.audioFormat=metadata.audioFormat;
    if(['timeout','rate_limit','access_denied','upstream','network','invalid_response','internal','restart'].includes(metadata.reason))details.reason=metadata.reason;
    this.db.prepare('INSERT INTO task_events(job,stage,state,at,details) VALUES(?,?,?,?,?)').run(job,stage,state,Date.now(),JSON.stringify(details));
    console.info(JSON.stringify({event:'task_stage',job,stage,state,...details}));
  }
  info(row) {
    const last=this.db.prepare('SELECT stage,state,at,details FROM task_events WHERE job=? ORDER BY id DESC LIMIT 1').get(row.id);
    const start=this.db.prepare("SELECT at FROM task_events WHERE job=? AND state=? ORDER BY id DESC LIMIT 1").get(row.id,row.state==='queued'?'queued':'started');
    return {stage:last?.stage||row.state,state:last?.state||row.state,startedAt:start?.at||null,updatedAt:last?.at||null};
  }
  cleanup(){this.db.prepare('DELETE FROM task_events WHERE at<?').run(Date.now()-90*86400000);}
}
export function failureReason(error){
  if(/未识别到有效文字|未返回有效文字/.test(error.message))return 'invalid_response';
  if(error.name==='TimeoutError'||/timeout|timed out|aborted|长时间未响应/i.test(error.message))return 'timeout';
  if(error.httpStatus===429)return 'rate_limit';
  if([401,403].includes(error.httpStatus))return 'access_denied';
  if(error.httpStatus>=500)return 'upstream';
  if(error instanceof TypeError||error.code?.startsWith('E'))return 'network';
  return 'internal';
}
