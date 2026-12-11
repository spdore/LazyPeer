import {DatabaseSync} from 'node:sqlite';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {readFile, writeFile, unlink, stat, statfs, readdir} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {Readable} from 'node:stream';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {transcriptVersions} from './versions.js';
import {summarizeText,sharedSummary} from './summary.js';
import {normalizeHotwords,importVocabulary} from './vocabulary.js';
import {TaskDiagnostics, failureReason} from './diagnostics.js';
import {Analytics} from './analytics.js';
import {polishTranscript, polishVariants} from './polish.js';

const execute = promisify(execFile);
const json = (value, status = 200) => Response.json(value, {status, headers: {'Cache-Control': 'no-store'}});
const hash = value => createHash('sha256').update(value).digest('hex');
const now = () => Date.now();
const day = () => new Date(now() + 8 * 3600000).toISOString().slice(0, 10);
const activeStates = ['queued', 'transcribing', 'polishing'];

export class Workbench {
  constructor({directory, env, recognize, probe, polish = polishTranscript, encodeWav}) {
    this.directory = directory;
    this.env = env;
    this.recognize = recognize;
    this.polish = polish;
    this.encodeWav=encodeWav|| (async path=>{const {stdout}=await execute('ffmpeg',['-v','error','-i',path,'-f','wav','-acodec','pcm_s16le','-ar','16000','-ac','1','pipe:1'],{encoding:'buffer',timeout:30000,maxBuffer:25*1024*1024});return stdout;});
    this.polishMany = null;
    this.probe = probe || (async path => {
      const {stdout} = await execute('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', path], {timeout: 15000, maxBuffer: 100000});
      return Number(JSON.parse(stdout).format?.duration);
    });
    this.dailyCount = Number(env.ANON_DAILY_FILES || 20);
    this.dailySeconds = Number(env.ANON_DAILY_SECONDS || this.dailyCount * 3600);
    this.retentionDays = Number(env.RESULT_RETENTION_DAYS || 15);
    this.globalDailySeconds = Number(env.GLOBAL_DAILY_SECONDS || 36000);
    this.minFreeBytes = Number(env.MIN_FREE_BYTES || 512 * 1024 * 1024);
    mkdirSync(directory, {recursive: true, mode: 0o700});
    this.db = new DatabaseSync(join(directory, 'tasks.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS visitors (id TEXT PRIMARY KEY, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES visitors(id),
        request_key TEXT NOT NULL, filename TEXT NOT NULL, duration REAL NOT NULL,
        diarize INTEGER NOT NULL, polish INTEGER NOT NULL,
        state TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
        quota_day TEXT NOT NULL, charged INTEGER NOT NULL DEFAULT 1,
        attempts INTEGER NOT NULL DEFAULT 0, result TEXT, error TEXT,
        edited INTEGER NOT NULL DEFAULT 0,
        UNIQUE(owner,request_key)
      );
      CREATE INDEX IF NOT EXISTS task_owner ON tasks(owner,created);
      CREATE INDEX IF NOT EXISTS task_queue ON tasks(state,created);
    `);
    if (!this.db.prepare('PRAGMA table_info(tasks)').all().some(column => column.name === 'deleted')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');
    }
    if (!this.db.prepare('PRAGMA table_info(tasks)').all().some(column => column.name === 'dialect')) this.db.exec('ALTER TABLE tasks ADD COLUMN dialect INTEGER NOT NULL DEFAULT 0');
    if(!this.db.prepare('PRAGMA table_info(tasks)').all().some(c=>c.name==='hotwords'))this.db.exec("ALTER TABLE tasks ADD COLUMN hotwords TEXT NOT NULL DEFAULT '[]'");
    this.db.exec('CREATE TABLE IF NOT EXISTS vocabularies(owner TEXT PRIMARY KEY REFERENCES visitors(id) ON DELETE CASCADE,words TEXT NOT NULL,updated INTEGER NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS result_history(job TEXT,created INTEGER,result TEXT)');
    this.db.exec('CREATE TABLE IF NOT EXISTS visitor_networks(owner TEXT PRIMARY KEY, network TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
    this.db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').run('network_salt', randomBytes(32).toString('hex'));
    this.networkSalt = this.db.prepare('SELECT value FROM settings WHERE key=?').get('network_salt').value;
    for(const row of this.db.prepare('SELECT id,result FROM tasks WHERE result IS NOT NULL').all()){let value=JSON.parse(row.result),changed=false;for(const item of [value.taskSummary,...Object.values(value.summaries||{})].filter(Boolean))if(item.state==='processing'){item.state='failed';item.error='服务重启中断了总结，可点击重试';changed=true}if(changed)this.db.prepare('UPDATE tasks SET result=? WHERE id=?').run(JSON.stringify(value),row.id);}
    this.diagnostics = new TaskDiagnostics(this.db);
    for(const row of this.db.prepare("SELECT id FROM tasks WHERE state IN ('transcribing','polishing')").all())this.diagnostics.record(row.id,'recovery','queued',{reason:'restart'});
    for(const row of this.db.prepare("SELECT id,result FROM tasks WHERE state='completed' AND edited=0 AND result IS NOT NULL").all()){
      const result=JSON.parse(row.result),original=transcriptVersions(result,0)[0];
      if(original?.status==='completed'&&!original.text?.trim()){
        const error='未识别到有效文字，录音已保留，可稍后重试。';
        for(const variant of Object.values(result.versions||{}))if(!variant.text?.trim()){variant.status='failed';variant.error=error}
        this.db.prepare("UPDATE tasks SET state='failed',charged=0,error=?,result=? WHERE id=?").run(error,JSON.stringify(result),row.id);
        this.diagnostics.record(row.id,'recovery','failed',{reason:'invalid_response',textChars:0});
      }
    }
    this.analytics = new Analytics(this.db, env, this.networkSalt);
    this.db.prepare("UPDATE tasks SET state='queued' WHERE state IN ('transcribing','polishing')").run();
  }

  identity(request) {
    const match = request.headers.get('cookie')?.match(/(?:^|;\s*)lp_guest=([A-Za-z0-9_-]{43})(?:;|$)/);
    const owner = match ? hash(match[1]) : '';
    const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
    const cookieFor = token => 'lp_guest=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000' + secure;
    if (owner && this.db.prepare('SELECT id FROM visitors WHERE id=?').get(owner)) return {owner, cookie: cookieFor(match[1])};
    const token = randomBytes(32).toString('base64url');
    const id = hash(token);
    this.db.prepare('INSERT INTO visitors(id,created) VALUES(?,?)').run(id, now());
    return {owner: id, cookie: cookieFor(token)};
  }

  quota(owner) {
    const usage = this.db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(duration),0) AS seconds FROM tasks WHERE owner=? AND quota_day=? AND charged=1').get(owner, day());
    return {
      dailyFiles: this.dailyCount, dailySeconds: this.dailySeconds,
      usedFiles: usage.count, usedSeconds: usage.seconds,
      remainingFiles: Math.max(0, this.dailyCount - usage.count),
      remainingSeconds: Math.max(0, this.dailySeconds - usage.seconds),
      retentionDays: this.retentionDays, maxDuration: 3600,
      polishLevels: [0, 1, 2],
    };
  }

  quotaError(owner, duration) {
    const quota = this.quota(owner);
    if (!quota.remainingFiles) return '今日转写次数已用完，明天再来';
    if (duration > quota.remainingSeconds + 0.15) return '今日剩余转写时长不足，未创建任务';
    const network = this.db.prepare('SELECT network FROM visitor_networks WHERE owner=?').get(owner);
    if (network) {
      const networkUsage = this.db.prepare('SELECT COUNT(*) AS count FROM tasks JOIN visitor_networks ON tasks.owner=visitor_networks.owner WHERE network=? AND quota_day=? AND charged=1').get(network.network, day());
      if (networkUsage.count >= Number(this.env.NETWORK_DAILY_FILES || 24)) return '当前网络今日请求较多，请稍后或明天再试';
    }
    const global = this.db.prepare('SELECT COALESCE(SUM(duration),0) AS seconds FROM tasks WHERE quota_day=? AND charged=1').get(day());
    if (global.seconds + duration > this.globalDailySeconds) return '今天的服务额度已满，请明天再试';
    return '';
  }

  owns(owner, id) {
    return this.db.prepare('SELECT * FROM tasks WHERE id=? AND owner=? AND expires>? AND deleted=0').get(id, owner, now());
  }

  view(row) {
    const result = row.result ? JSON.parse(row.result) : {};
    const versions = row.result ? transcriptVersions(result, row.polish) : null;
    if (versions) for (const level of [1, 2]) if (versions[level]?.status === 'completed' && !versions[level].source) versions[level] = {...versions[level], source: 'legacy-text-model'};
    return {
      processingInfo:this.diagnostics.info(row),
      ...result, hotwordCount:JSON.parse(row.hotwords||'[]').length, taskSummary:sharedSummary(result), versions, requestKey:row.request_key, id: row.id, name: row.filename, state: row.state,
      duration: row.duration, diarize: Boolean(row.diarize), dialect: Boolean(row.dialect), polish: row.polish,
      createdAt: row.created, expiresAt: row.expires, failure: row.error || '',
      attempts: row.attempts, edited: Boolean(row.edited),
    };
  }

  listView(row) {
    const job=this.view(row);
    const {segments,original,...brief}=job;
    return {...brief,compact:true,original:original?{text:original.text}:undefined,
      versions:job.versions?Object.fromEntries(Object.entries(job.versions).map(([level,{segments,...variant}])=>[level,variant])):null};
  }

  vocabulary(owner){return JSON.parse(this.db.prepare('SELECT words FROM vocabularies WHERE owner=?').get(owner)?.words||'[]')}

  async route(request) {
    const identity = this.identity(request);
    const ip = request.headers.get('x-real-ip');
    if (ip) this.db.prepare('INSERT OR REPLACE INTO visitor_networks(owner,network) VALUES(?,?)').run(identity.owner, hash(this.networkSalt + ip));
    let response;
    try { response = await this.dispatch(request, identity.owner); }
    catch (error) {
      console.warn('Anonymous request failed', error.name);
      response = json({error: '任务处理失败，请稍后重试'}, 500);
    }
    if (identity.cookie) response.headers.set('Set-Cookie', identity.cookie);
    return response;
  }

  async dispatch(request, owner) {
    const {pathname} = new URL(request.url);
    if (pathname === '/api/visit' && request.method === 'POST') {
      const body = await request.json();
      if (typeof body.event !== 'string' || !/^[0-9a-f-]{36}$/.test(body.event)) return json({error: '访问编号无效'}, 400);
      this.analytics.visit(owner, body.event);
      return json({ok: true});
    }
    if(pathname==='/api/vocabulary'){
      if(request.method==='GET')return json({words:this.vocabulary(owner)});
      if(request.method==='PUT'){try{const body=await request.json();const words=normalizeHotwords(body.words);this.db.prepare('INSERT OR REPLACE INTO vocabularies(owner,words,updated) VALUES(?,?,?)').run(owner,JSON.stringify(words),now());return json({words})}catch(error){return json({error:error.message},400)}}
      return json({error:'请求方式不支持'},405);
    }
    if(pathname==='/api/vocabulary/import'&&request.method==='POST'){try{return json(await importVocabulary((await request.formData()).get('file')))}catch(error){return json({error:error.message},400)}}
    if (pathname === '/api/session' && request.method === 'GET') return json(this.quota(owner));
    if (pathname === '/api/jobs' && request.method === 'GET') {
      return json({jobs: this.db.prepare('SELECT * FROM tasks WHERE owner=? AND expires>? AND deleted=0 ORDER BY created DESC').all(owner, now()).map(row => new URL(request.url).searchParams.get('compact')==='1'?this.listView(row):this.view(row)), quota: this.quota(owner)});
    }
    if (pathname === '/api/jobs' && request.method === 'POST') return this.create(request, owner);
    const match = pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})(?:\/(audio|retry|summary))?$/);
    if (!match) return json({error: '接口不存在'}, 404);
    const row = this.owns(owner, match[1]);
    if (!row) return json({error: '任务不存在、已到期或不属于当前访客'}, 404);
    if (match[2] === 'summary' && request.method === 'POST') return this.summarize(request,row);
    if (match[2] === 'audio' && request.method === 'GET') return this.audio(request, row);
    if (match[2] === 'retry' && request.method === 'POST') return this.retry(row);
    if (!match[2] && request.method === 'GET') return json({job: this.view(row), quota: this.quota(owner)});
    if (!match[2] && request.method === 'DELETE') {
      if (activeStates.includes(row.state)) return json({error: '任务正在处理中，请完成后再删除'}, 409);
      this.db.prepare("UPDATE tasks SET deleted=1,result=NULL,filename='',error=NULL WHERE id=? AND owner=?").run(row.id, owner);
      this.db.prepare('DELETE FROM result_history WHERE job=?').run(row.id);
      await unlink(join(this.directory, row.id + '.mp3')).catch(() => {});
      return json({ok: true});
    }
    if (!match[2] && request.method === 'PATCH') return this.edit(request, row);
    return json({error: '请求方式不支持'}, 405);
  }

  async create(request, owner) {
    const receivedAt=now();
    const requestKey = request.headers.get('Idempotency-Key');
    if (!requestKey || !/^[A-Za-z0-9_-]{16,80}$/.test(requestKey)) return json({error: '缺少有效的任务提交编号'}, 400);
    const previous = this.db.prepare('SELECT * FROM tasks WHERE owner=? AND request_key=?').get(owner, requestKey);
    if (previous?.deleted) return json({error: '此任务已删除，请重新选择文件创建新任务'}, 410);
    if (previous) return json({job: this.view(previous), quota: this.quota(owner)}, 200);
    const form = await request.formData();
    const file = form.get('file');
    const level = form.get('polish') ?? '0';
    if (!['0', '1', '2'].includes(level) || !['0', '1', null].includes(form.get('diarize'))) return json({error: '转写设置无效'}, 400);
    if (!file || typeof file === 'string' || !file.size || file.size > 25 * 1024 * 1024) return json({error: '上传音频无效或过大'}, 400);
    if (!this.env.SILICONFLOW_TRANSCRIPTION_API_KEY) return json({error: '识别服务未配置'}, 503);
    const disk = await statfs(this.directory);
    if (disk.bavail * disk.bsize < this.minFreeBytes + file.size) return json({error: '服务存储空间暂时不足，未创建任务'}, 503);
    const id = randomUUID();
    const path = join(this.directory, id + '.mp3');
    await writeFile(path, Buffer.from(await file.arrayBuffer()), {mode: 0o600});
    let committed = false;
    try {
      let measured;const probeStarted=now();let probeMs=0;
      try { measured = await this.probe(path);probeMs=now()-probeStarted; }
      catch { return json({error: '无法解码此音频，未创建任务'}, 400); }
      if (!Number.isFinite(measured) || measured <= 0) return json({error: '无法读取音频时长，请检查文件'}, 400);
      if (measured > 3600.15) return json({error: '音频超过 1 小时，暂不支持上传'}, 400);
      const duration = Math.min(measured, 3600);
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const duplicate = this.db.prepare('SELECT * FROM tasks WHERE owner=? AND request_key=?').get(owner, requestKey);
        if (duplicate) {
          this.db.exec('COMMIT');
          if (duplicate.deleted) return json({error: '此任务已删除，请创建新任务'}, 410);
          return json({job: this.view(duplicate), quota: this.quota(owner)});
        }
        const active = this.db.prepare("SELECT MIN(id) AS id FROM tasks WHERE owner=? AND state IN ('queued','transcribing','polishing') HAVING COUNT(*)>=20").get(owner);
        const error = this.quotaError(owner, duration);
        if (active || error) {
          this.db.exec('ROLLBACK');
          return json({error: active ? '已有 20 个待处理文件，请完成后再提交' : error, existingJobId: active?.id, quota: this.quota(owner)}, active ? 409 : 429);
        }
        const name = String(form.get('name') || file.name).slice(0, 240);
        const created = now();
        this.db.prepare('INSERT INTO tasks(id,owner,request_key,filename,duration,diarize,polish,state,created,expires,quota_day) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
          .run(id, owner, requestKey, name, duration, form.get('diarize') === '0' ? 0 : 1, Number(level), 'queued', created, created + this.retentionDays * 86400000, day());
        this.db.prepare('UPDATE tasks SET dialect=? WHERE id=?').run(form.get('dialect') === '0' ? 0 : 1,id);
        this.analytics.submitted(this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id));
        this.db.prepare('UPDATE tasks SET hotwords=? WHERE id=?').run(JSON.stringify(this.vocabulary(owner)),id);
        this.db.exec('COMMIT');
        committed = true;
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
      this.diagnostics.record(id,'received','completed',{bytes:file.size,elapsedMs:now()-receivedAt,receiveMs:Number(request.headers.get('x-lp-receive-ms')||0),prepareMs:Math.min(3600000,Math.max(0,Number(form.get('prepare_ms')||0)))});
      this.diagnostics.record(id,'probe','completed',{elapsedMs:probeMs,durationSeconds:duration});
      this.diagnostics.record(id,'queue','queued');
      return json({job: this.view(this.owns(owner, id)), quota: this.quota(owner)}, 202);
    } finally {
      if (!committed) await unlink(path).catch(() => {});
    }
  }

  retry(row) {
    if (activeStates.includes(row.state)) return json({job: this.view(row)});
    if (row.attempts >= 4) return json({error: '此任务重试次数已用完，请重新上传'}, 429);
    if (row.state === 'completed' && row.result) {
      const saved = JSON.parse(row.result);
      if (saved.segments?.length && [0, 1, 2].every(level => transcriptVersions(saved, row.polish)[level]?.status === 'completed' && (level === 0 || transcriptVersions(saved,row.polish)[level]?.source === 'designated-asr'))) return json({error: '此任务已完成'}, 409);
    }
    const active = this.db.prepare("SELECT id FROM tasks WHERE owner=? AND state IN ('queued','transcribing','polishing')").get(row.owner);
    if (active) return json({error: '已有任务正在处理'}, 409);
    if (!row.charged) {
      const error = this.quotaError(row.owner, row.duration);
      if (error) return json({error}, 429);
    }
    this.db.prepare("UPDATE tasks SET state='queued',error=NULL,charged=1,quota_day=? WHERE id=?").run(row.charged ? row.quota_day : day(), row.id);
    this.analytics.state(row.id, 'queued');
    this.diagnostics.record(row.id,'retry','queued',{attempt:row.attempts+1});
    return json({job: this.view(this.owns(row.owner, row.id)), quota: this.quota(row.owner)}, 202);
  }

  async summarize(request,row) {
    const body=await request.json(),level=0;
    row=this.owns(row.owner,row.id);
    if(!row)return json({error:'任务不存在'},404);
    const saved=JSON.parse(row.result||'{}');const variant=transcriptVersions(saved,row.polish)[level];
    if(![0,1,2].includes(level)||variant?.status!=='completed'||!variant.text?.trim())return json({error:'请先等待当前版本生成'},409);
    const existing=sharedSummary(saved);
    if(existing?.state==='processing')return json({job:this.view(row)},202);
    if(existing?.state==='completed'&&body.regenerate!==true)return json({job:this.view(row)});
    const summaryStarted=now();this.diagnostics.record(row.id,'summary','started',{level});
    saved.taskSummary={state:'processing',startedAt:summaryStarted};
    this.db.prepare('UPDATE tasks SET result=? WHERE id=?').run(JSON.stringify(saved),row.id);
    const input=variant.text;
    void (async()=>{
      let summary;try{summary={state:'completed',text:await summarizeText(input,{...this.env,SUMMARY_TASK_ID:row.id,SUMMARY_VERSION:level}),createdAt:now()}}catch(error){summary={state:'failed',error:error.message}}
      const current=this.owns(row.owner,row.id);if(!current?.result)return;
      const value=JSON.parse(current.result);if(transcriptVersions(value,current.polish)[level]?.text!==input)summary={state:'failed',error:'文稿已修改，请重新生成总结'};value.taskSummary=summary;
      this.db.prepare('UPDATE tasks SET result=? WHERE id=?').run(JSON.stringify(value),row.id);
      this.diagnostics.record(row.id,'summary',summary.state,{level,elapsedMs:now()-summaryStarted});
    })();
    return json({job:this.view(this.owns(row.owner,row.id))},202);
  }

  async edit(request, row) {
    const body = await request.json();
    const version = Number(body.version ?? 0);
    if (![0, 1, 2].includes(version)) return json({error: '文稿版本无效'}, 400);
    if ('diarize' in body || 'dialect' in body) {
      if (typeof body.diarize !== 'boolean' || typeof body.dialect !== 'boolean') return json({error:'识别开关必须为布尔值'},400);
      if (activeStates.includes(row.state)) return json({error:'当前任务处理中，完成后可更改识别设置'},409);
      if (row.diarize === Number(body.diarize) && row.dialect === Number(body.dialect)) return json({job:this.view(row)});
      if (!row.charged) { const error = this.quotaError(row.owner,row.duration); if (error) return json({error},429); }
      if (row.result) this.db.prepare('INSERT INTO result_history(job,created,result) VALUES(?,?,?)').run(row.id,now(),row.result);
      this.db.prepare("UPDATE tasks SET diarize=?,dialect=?,result=NULL,state='queued',error=NULL,charged=1,quota_day=? WHERE id=?").run(Number(body.diarize),Number(body.dialect),row.charged ? row.quota_day : day(),row.id);
      this.analytics.state(row.id,'queued');
      return json({job:this.view(this.owns(row.owner,row.id))},202);
    }
    if (typeof body.name === 'string' && body.name.trim()) this.db.prepare('UPDATE tasks SET filename=? WHERE id=?').run(body.name.trim().slice(0, 240), row.id);
    if (typeof body.text === 'string') {
      if (body.text.length > 300000) return json({error: '文稿过长'}, 400);
      const result = row.result ? JSON.parse(row.result) : {};
      const versions = transcriptVersions(result, row.polish);
      if (versions[version]?.status !== 'completed') return json({error: '这个版本尚未生成，请稍后再编辑'}, 409);
      const segments = Array.isArray(body.segments) ? body.segments : versions[version].segments || [];
      if (segments.length > 20000 || segments.some(s => typeof s.text !== 'string' || !Number.isFinite(s.start) || !Number.isFinite(s.end) || s.start < 0 || s.end <= s.start || s.end > row.duration + 5)) return json({error: '文稿段落格式无效'}, 400);
      versions[version] = {...versions[version], text: body.text, segments, edited: true};
      this.db.prepare('UPDATE tasks SET result=?,edited=1 WHERE id=?').run(JSON.stringify({...result, versions, ...(version === 0 ? {text: body.text, segments} : {})}), row.id);
    }
    return json({job: this.view(this.owns(row.owner, row.id))});
  }

  async audio(request, row) {
    const path = join(this.directory, row.id + '.mp3');
    const size = (await stat(path)).size;
    const headers = {'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store'};
    const range = request.headers.get('range');
    if (!range) return new Response(Readable.toWeb(createReadStream(path)), {headers: {...headers, 'Content-Length': String(size)}});
    const match = range.match(/^bytes=(\d*)-(\d*)$/);
    if (!match || (!match[1] && !match[2])) return new Response(null, {status: 416, headers: {'Content-Range': 'bytes */' + size}});
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (start >= size || start > end) return new Response(null, {status: 416, headers: {'Content-Range': 'bytes */' + size}});
    return new Response(Readable.toWeb(createReadStream(path, {start, end})), {status: 206, headers: {...headers, 'Content-Length': String(end - start + 1), 'Content-Range': 'bytes ' + start + '-' + end + '/' + size}});
  }

  async recognizeStage(row,form,level) {
    form.set('hotwords',row.hotwords||'[]');
    let format='mp3';
    const useWav=async()=>{
      const bytes=await this.encodeWav(join(this.directory,row.id+'.mp3'));
      if(!bytes.length||bytes.length>25*1024*1024)throw Error('标准音频超过服务限制');
      form.set('file',new Blob([bytes],{type:'audio/wav'}),'audio.wav');format='wav';
    };
    const request=async()=>{
      const started=now();
      this.diagnostics.record(row.id,'asr','started',{level,audioFormat:format,attempt:level===0?row.attempts+1:row.attempts,diarize:Boolean(row.diarize),dialect:Boolean(row.dialect)});
      try{
        const response=await this.recognize(new Request('http://localhost/api/transcribe',{method:'POST',body:form,headers:{'x-task-id':row.id}}),this.env);
        this.diagnostics.record(row.id,'asr',response.ok?'response_received':'failed',{level,audioFormat:format,httpStatus:Number(response.headers.get('x-asr-upstream-status'))||response.status,headerMs:Number(response.headers.get('x-asr-header-ms'))||0,upstreamMs:Number(response.headers.get('x-asr-total-ms'))||0,elapsedMs:now()-started});
        return response;
      }catch(error){this.diagnostics.record(row.id,'asr','failed',{level,audioFormat:format,elapsedMs:now()-started,reason:failureReason(error)});throw error;}
    };
    if(row.result&&JSON.parse(row.result).asrAudioFormat==='wav')await useWav();
    let response=await request();
    const payload=await response.clone().json().catch(()=>null);
    const empty=payload&&(response.ok&&!payload.text?.trim()&&!payload.segments?.some(s=>s.text?.trim())||/未识别到有效文字/.test(payload.error||''));
    // One format fallback, using the same provider, model and recognition settings.
    // 750s of 16 kHz mono PCM stays under the provider's 25 MiB upload limit.
    if(empty&&format==='mp3'&&row.duration<=750){
      this.diagnostics.record(row.id,'audio_compatibility','retrying',{level,audioFormat:'wav',reason:'invalid_response'});
      try{
        await useWav();const retried=await request();const body=await retried.clone().json().catch(()=>null);
        if(retried.ok&&body?.text?.trim()){
          const latest=JSON.parse(this.db.prepare('SELECT result FROM tasks WHERE id=?').get(row.id)?.result||'{}');
          row.result=JSON.stringify({...latest,asrAudioFormat:'wav'});
          this.db.prepare('UPDATE tasks SET result=? WHERE id=?').run(row.result,row.id);
          response=retried;
        }
      }catch(error){this.diagnostics.record(row.id,'audio_compatibility','failed',{level,audioFormat:'wav',reason:failureReason(error)});}
    }
    return response;
  }

  async runOriginal(row) {
    const queued=this.db.prepare("SELECT at FROM task_events WHERE job=? AND state='queued' ORDER BY id DESC LIMIT 1").get(row.id)?.at||row.created;
    this.diagnostics.record(row.id,'original','started',{queueMs:now()-queued,attempt:row.attempts+1});
    this.db.prepare("UPDATE tasks SET state='transcribing',attempts=attempts+1 WHERE id=?").run(row.id);
    this.analytics.state(row.id,'transcribing',true);
    try{
      let rerecognized = false;
      let original = row.result ? JSON.parse(row.result).original : null;
      if (!original || typeof original.text !== 'string'||!original.text.trim()) {
        const bytes = await readFile(join(this.directory, row.id + '.mp3'));
        const form = new FormData();
        form.set('file', new Blob([bytes], {type: 'audio/mpeg'}), 'audio.mp3');
        form.set('diarize', row.diarize ? '1' : '0');
        form.set('dialect', row.dialect ? '1' : '0');
        form.set('smart_level', '0');
        const response = await this.recognizeStage(row,form,0);
        const result = await response.json();
        this.diagnostics.record(row.id,'asr_result','checked',{level:0,textChars:result.text?.length||0,segmentCount:result.segments?.length||0});
        if (!response.ok) throw Error(result.error || '转写服务暂不可用');
        if(typeof result.text!=='string'||!result.text.trim())throw Error('未识别到有效文字，录音已保留，可稍后重试。');
        if (!row.diarize) {
          result.segments = result.segments.map(({speaker, ...segment}) => segment);
          if (result.segments.length) result.text = result.segments.map(segment => segment.text).join('\n');
        }
        original = result;
        rerecognized = true;
      }
      const saved = row.result ? JSON.parse(row.result) : {};
      const versions = rerecognized ? transcriptVersions({original}) : saved.versions || transcriptVersions({...saved, original}, row.polish);
      if (versions[0].status !== 'completed') versions[0] = {...original, status: 'completed'};
      for (const level of [1, 2]) if (versions[level]?.status !== 'completed' || (this.polish === polishTranscript && versions[level]?.source !== 'designated-asr')) versions[level] = {status: 'pending'};
      const baseline = {...saved, ...original, text: versions[0].text, segments: versions[0].segments, original, versions, polishStatus: 'pending'};
      this.db.prepare("UPDATE tasks SET result=?,state='polishing' WHERE id=?").run(JSON.stringify(baseline), row.id);
      this.analytics.state(row.id, 'polishing');

      this.diagnostics.record(row.id,'original','completed');
    }catch(error){
      this.analytics.state(row.id,'failed');
      const reason=failureReason(error);
      const failure=reason==='timeout'?'识别服务等待超时，音频已保留，本次额度已退还，可直接重试，无需重新上传。':error.message.slice(0,200);
      this.db.prepare("UPDATE tasks SET state='failed',charged=0,error=? WHERE id=?").run(failure,row.id);
      this.diagnostics.record(row.id,'original','failed',{reason});
    }
  }

  async runPolish(row) {
    this.diagnostics.record(row.id,'polish','started');
    try{
      const saved=JSON.parse(row.result),original=saved.original,versions=saved.versions;
      const missing = [1, 2].filter(level => versions[level].status !== 'completed');
      let combined;
      if (this.polishMany && missing.length) {
        try {
          const startedAt = now();
          combined = await this.polishMany(original, missing, this.env, {onProgress: progress => {
            const saved = JSON.parse(this.db.prepare('SELECT result FROM tasks WHERE id=?').get(row.id).result);
            saved.polishProgress = {...progress, startedAt, updatedAt: now()};
            this.db.prepare('UPDATE tasks SET result=? WHERE id=?').run(JSON.stringify(saved), row.id);
          }});
        }
        catch (error) { combined = Object.fromEntries(missing.map(level => [level, {error: error.message}])); }
      }
      // Save each completed version independently so a ready document is usable immediately.
      for (const level of [1, 2]) {
        if (versions[level].status === 'completed') continue;
        let variant;
        try {
          let generated;
          if (this.polish !== polishTranscript) generated = await this.polish(original, level, this.env);
          else {
            const bytes = await readFile(join(this.directory, row.id + '.mp3'));
            const form = new FormData();form.set('file', new Blob([bytes], {type:'audio/mpeg'}), 'audio.mp3');
            form.set('diarize', row.diarize ? '1' : '0');form.set('dialect', row.dialect ? '1' : '0');form.set('smart_level', String(level));
            const response = await this.recognizeStage(row,form,level);
            generated = await response.json();if (!response.ok) throw Error(generated.error || '原生润色未返回');
          }
          if (generated.error) { const error = Error(generated.error); error.unavailable = generated.unavailable; throw error; }
          this.diagnostics.record(row.id,'asr_result','checked',{level,textChars:generated.text?.length||0,segmentCount:generated.segments?.length||0});
          if(typeof generated.text!=='string'||!generated.text.trim())throw Error('润色未返回有效文字');
          variant = {text: generated.text, segments: generated.segments, status: 'completed', source: 'designated-asr'};
        } catch (error) {
          variant = error.unavailable ? {status: 'unavailable', error: error.message} : {status: 'failed', error: '这个版本暂未生成，可重试；其他版本不受影响。'};
          console.warn('Polish version failed', row.id, level, error.name);
        }
        const latest = JSON.parse(this.db.prepare('SELECT result FROM tasks WHERE id=?').get(row.id).result);
        this.diagnostics.record(row.id,'version',variant.status,{level});
        latest.versions[level] = variant;
        this.db.prepare('UPDATE tasks SET result=? WHERE id=?').run(JSON.stringify(latest), row.id);
      }
      const latest = JSON.parse(this.db.prepare('SELECT result FROM tasks WHERE id=?').get(row.id).result);
      const incomplete = [1, 2].some(level => latest.versions[level].status !== 'completed');
      latest.polishStatus = incomplete ? 'failed' : 'completed';
      if (incomplete) latest.polishError = '部分润色版本暂未生成，已有版本可正常查看和导出。';
      else delete latest.polishError;
      this.db.prepare("UPDATE tasks SET state='completed',result=?,error=NULL WHERE id=?").run(JSON.stringify(latest), row.id);
      this.analytics.state(row.id, 'completed');
      this.diagnostics.record(row.id,'task','completed',{elapsedMs:now()-row.created});

    }catch(error){
      // Infrastructure failures in the optional lane never discard/refund a ready original.
      const latest=JSON.parse(this.db.prepare('SELECT result FROM tasks WHERE id=?').get(row.id).result||'{}');
      latest.polishStatus='failed';latest.polishError='部分润色暂未完成，原文可继续使用，可稍后重试。';
      this.db.prepare("UPDATE tasks SET state='completed',result=? WHERE id=?").run(JSON.stringify(latest),row.id);
      this.analytics.state(row.id,'completed');
      this.diagnostics.record(row.id,'polish','failed',{reason:failureReason(error)});
    }
  }

  async runNext() {
    if(this.busy){this.wake?.();return;}
    this.busy=true;
    const active=new Map();
    const launch=(lane,row,work)=>{
      const promise=work.call(this,row).finally(()=>active.delete(lane));
      active.set(lane,promise);
    };
    try{
      while(!this.closing){
        // One reserved lane for original ASR and one bounded lane for native versions 1/2.
        // A long optional version cannot block the next user's original.
        if(!active.has('original')){
          const row=this.db.prepare("SELECT * FROM tasks WHERE state='queued' AND deleted=0 AND expires>? ORDER BY created LIMIT 1").get(now());
          if(row)launch('original',row,this.runOriginal);
        }
        if(!active.has('polish')){
          const row=this.db.prepare("SELECT * FROM tasks WHERE state='polishing' AND deleted=0 AND expires>? ORDER BY created LIMIT 1").get(now());
          if(row)launch('polish',row,this.runPolish);
        }
        if(!active.size)break;
        await Promise.race([...active.values(),new Promise(resolve=>{this.wake=resolve})]);
        this.wake=null;
      }
      await Promise.all(active.values());
    }finally{this.busy=false;this.wake=null;}
  }

  async cleanup() {
    this.analytics.cleanup();
    this.diagnostics.cleanup();
    const rows = this.db.prepare("SELECT id FROM tasks WHERE expires<=? AND state NOT IN ('transcribing','polishing')").all(now());
    for (const row of rows) {
      await unlink(join(this.directory, row.id + '.mp3')).catch(() => {});
      this.db.prepare('DELETE FROM result_history WHERE job=?').run(row.id);
      this.db.prepare('DELETE FROM tasks WHERE id=?').run(row.id);
    }
    const files = await readdir(this.directory);
    for (const name of files.filter(name => /^[0-9a-f-]{36}\.mp3$/.test(name))) {
      const id = name.slice(0, -4);
      if (!this.db.prepare('SELECT id FROM tasks WHERE id=?').get(id)) {
        const info = await stat(join(this.directory, name)).catch(() => null);
        if (info && info.mtimeMs < now() - 3600000) await unlink(join(this.directory, name)).catch(() => {});
      }
    }
    this.db.prepare('DELETE FROM visitor_networks WHERE owner NOT IN (SELECT id FROM visitors)').run();
    this.db.prepare('DELETE FROM visitors WHERE created<? AND id NOT IN (SELECT owner FROM tasks) AND id NOT IN (SELECT owner FROM vocabularies)').run(now() - 30 * 86400000);
  }

  start() {
    this.timer = setInterval(() => this.runNext().catch(error => console.error('Queue failed', error.name)), 1000);
    this.cleanupTimer = setInterval(() => this.cleanup().catch(error => console.error('Cleanup failed', error.name)), 3600000);
    void this.cleanup();
  }

  close() {
    clearInterval(this.timer);
    clearInterval(this.cleanupTimer);
    this.db.close();
  }
}
