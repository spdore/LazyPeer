import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto';

export const chinaDay = (time = Date.now()) => new Date(time + 8 * 3600000).toISOString().slice(0, 10);
const digest = value => createHash('sha256').update(value).digest();
const equal = (a, b) => timingSafeEqual(digest(a), digest(b));
const json = (value, status = 200) => Response.json(value, {status, headers: {'Cache-Control': 'no-store'}});

export class Analytics {
  constructor(db, env, salt) {
    this.db = db;
    this.secret = env.ANALYTICS_ADMIN_SECRET || '';
    this.salt = salt;
    this.loginAttempts = new Map();
    db.exec(`
      CREATE TABLE IF NOT EXISTS analytics_daily(day TEXT PRIMARY KEY,pv INTEGER NOT NULL DEFAULT 0,uv INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS analytics_visitors(day TEXT NOT NULL,actor TEXT NOT NULL,PRIMARY KEY(day,actor));
      CREATE TABLE IF NOT EXISTS analytics_views(day TEXT NOT NULL,event TEXT NOT NULL,PRIMARY KEY(day,event));
      CREATE TABLE IF NOT EXISTS analytics_tasks(id TEXT PRIMARY KEY,day TEXT NOT NULL,actor TEXT NOT NULL,duration REAL NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS analytics_task_day ON analytics_tasks(day);
    `);
    const insert = db.prepare('INSERT OR IGNORE INTO analytics_tasks(id,day,actor,duration,state,attempts) VALUES(?,?,?,?,?,?)');
    // Seed retained historical tasks once; never store filenames, audio or transcript text.
    for (const row of db.prepare('SELECT id,owner,created,duration,state,attempts FROM tasks WHERE id NOT IN (SELECT id FROM analytics_tasks)').all()) {
      const date = chinaDay(row.created);
      insert.run(row.id, date, this.actor(date, row.owner), row.duration, row.state, row.attempts);
    }
    db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').run('analytics_started_at', String(Date.now()));
  }

  actor(date, owner) { return createHmac('sha256', this.salt).update(date + ':' + owner).digest('hex'); }

  visit(owner, event) {
    const date = chinaDay();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const fresh = this.db.prepare('INSERT OR IGNORE INTO analytics_views(day,event) VALUES(?,?)').run(date, event).changes;
      if (fresh) {
        const uv = this.db.prepare('INSERT OR IGNORE INTO analytics_visitors(day,actor) VALUES(?,?)').run(date, this.actor(date, owner)).changes;
        this.db.prepare('INSERT INTO analytics_daily(day,pv,uv) VALUES(?,1,?) ON CONFLICT(day) DO UPDATE SET pv=pv+1,uv=uv+excluded.uv').run(date, uv);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  submitted(row) {
    const date = chinaDay(row.created);
    this.db.prepare('INSERT OR IGNORE INTO analytics_tasks(id,day,actor,duration,state,attempts) VALUES(?,?,?,?,?,?)')
      .run(row.id, date, this.actor(date, row.owner), row.duration, row.state, row.attempts);
  }

  state(id, state, increment = false) {
    this.db.prepare('UPDATE analytics_tasks SET state=?,attempts=attempts+? WHERE id=?').run(state, increment ? 1 : 0, id);
  }

  authorized(request) {
    if (!this.secret) return false;
    const token = request.headers.get('cookie')?.match(/(?:^|;\s*)lp_admin=([A-Za-z0-9_.-]+)(?:;|$)/)?.[1];
    if (!token) return false;
    const [expires, nonce, signature, extra] = token.split('.');
    if (extra || !expires || !nonce || !signature || Number(expires) <= Date.now() || Number(expires) > Date.now() + 7200000) return false;
    return equal(signature, createHmac('sha256', this.secret).update(expires + '.' + nonce).digest('base64url'));
  }

  async route(request) {
    const {pathname} = new URL(request.url);
    const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
    if (pathname === '/api/admin/login' && request.method === 'POST') {
      if (!this.secret) return json({error: '统计管理尚未配置'}, 503);
      const ip = request.headers.get('x-real-ip') || 'local';
      const now = Date.now();
      const previous = this.loginAttempts.get(ip);
      const entry = previous && previous.until > now ? previous : {count: 0, until: now + 900000};
      if (entry.count >= 5) return json({error: '尝试过多，请 15 分钟后重试'}, 429);
      const body = await request.json().catch(() => ({}));
      if (typeof body.password !== 'string' || !equal(body.password, this.secret)) {
        entry.count++;
        this.loginAttempts.set(ip, entry);
        for (const [key, value] of this.loginAttempts) if (value.until <= now) this.loginAttempts.delete(key);
        return json({error: '管理口令不正确'}, 401);
      }
      this.loginAttempts.delete(ip);
      const payload = (now + 7200000) + '.' + randomBytes(16).toString('base64url');
      const token = payload + '.' + createHmac('sha256', this.secret).update(payload).digest('base64url');
      const response = json({ok: true});
      response.headers.set('Set-Cookie', 'lp_admin=' + token + '; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=7200' + secure);
      return response;
    }
    if (pathname === '/api/admin/logout' && request.method === 'POST') {
      const response = json({ok: true});
      response.headers.set('Set-Cookie', 'lp_admin=; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=0' + secure);
      return response;
    }
    if (!this.authorized(request)) return json({error: '请先输入管理口令'}, 401);
    if(pathname==='/api/admin/tasks'&&request.method==='GET'){
      const id=new URL(request.url).searchParams.get('id');
      if(id){
        if(!/^[0-9a-f-]{36}$/.test(id))return json({error:'任务编号无效'},400);
        const task=this.db.prepare('SELECT id,state,created,duration,attempts FROM tasks WHERE id=?').get(id);
        if(!task)return json({error:'任务不存在'},404);
        const events=this.db.prepare('SELECT stage,state,at,details FROM task_events WHERE job=? ORDER BY id DESC LIMIT 150').all(id).reverse().map(e=>({...e,details:JSON.parse(e.details)}));
        return json({task,events});
      }
      const tasks=this.db.prepare('SELECT id,state,created,duration,attempts,result FROM tasks WHERE deleted=0 ORDER BY created DESC LIMIT 100').all().map(row=>{
        const result=JSON.parse(row.result||'{}');
        const events=this.db.prepare('SELECT stage,state,at,details FROM task_events WHERE job=? ORDER BY id').all(row.id);
        const original=events.filter(e=>e.stage==='original'&&e.state==='started').at(-1);
        const ready=events.filter(e=>e.stage==='original'&&e.state==='completed').at(-1);
        const finished=events.filter(e=>e.stage==='task'&&e.state==='completed').at(-1);
        const latest=events.at(-1);
        const elapsedMs=(finished?.at||Date.now())-row.created;
        const current=events.filter(e=>e.state==='started').at(-1);
        return {id:row.id,state:row.state,created:row.created,duration:row.duration,attempts:row.attempts,originalReady:result.versions?.[0]?.status==='completed'||typeof result.original?.text==='string',
          queueMs:original?JSON.parse(original.details).queueMs:null,originalMs:ready&&original?ready.at-original.at:null,
          elapsedMs:finished?elapsedMs:['queued','transcribing','polishing'].includes(row.state)?Date.now()-row.created:null,stage:latest?.stage||row.state,stageStartedAt:current?.at||null,
          slow:['queued','transcribing','polishing'].includes(row.state)&&Date.now()-(current?.at||row.created)>300000,
          lastStatus:events.filter(e=>e.stage==='asr'&&e.state!=='started').at(-1)?.details?JSON.parse(events.filter(e=>e.stage==='asr'&&e.state!=='started').at(-1).details).httpStatus:null};
      });
      return json({tasks,health:{uptimeSeconds:Math.floor(process.uptime()),memoryMB:Math.round(process.memoryUsage().rss/1048576),queue:this.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE state='queued' AND deleted=0").get().n,original:this.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE state='transcribing' AND deleted=0").get().n,polish:this.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE state='polishing' AND deleted=0").get().n},now:Date.now()});
    }
    if (pathname !== '/api/admin/stats' || request.method !== 'GET') return json({error: '接口不存在'}, 404);
    const days = Math.min(90, Math.max(1, Math.trunc(Number(new URL(request.url).searchParams.get('days'))) || 30));
    const first = chinaDay(Date.now() - (days - 1) * 86400000);
    const visits = new Map(this.db.prepare('SELECT * FROM analytics_daily WHERE day>=?').all(first).map(row => [row.day, row]));
    const tasks = new Map(this.db.prepare(`SELECT day,COUNT(*) AS submitted,COUNT(DISTINCT actor) AS transcribingUV,
      SUM(state='completed') AS completed,SUM(state='failed') AS failed,
      SUM(state IN ('queued','transcribing','polishing')) AS pending,SUM(duration) AS submittedSeconds,
      SUM(CASE WHEN state='completed' THEN duration ELSE 0 END) AS completedSeconds,SUM(attempts) AS attempts
      FROM analytics_tasks WHERE day>=? GROUP BY day`).all(first).map(row => [row.day, row]));
    const rows = [];
    for (let i = days - 1; i >= 0; i--) {
      const date = chinaDay(Date.now() - i * 86400000);
      rows.push({day: date, pv: 0, uv: 0, submitted: 0, transcribingUV: 0, completed: 0, failed: 0, pending: 0, submittedSeconds: 0, completedSeconds: 0, attempts: 0, ...visits.get(date), ...tasks.get(date)});
    }
    return json({rows: rows.reverse(), timezone: 'Asia/Shanghai', startedAt: Number(this.db.prepare('SELECT value FROM settings WHERE key=?').get('analytics_started_at').value)});
  }

  cleanup() {
    const cutoff = chinaDay(Date.now() - 90 * 86400000);
    this.db.prepare('DELETE FROM analytics_views WHERE day<?').run(cutoff);
    this.db.prepare('DELETE FROM analytics_visitors WHERE day<?').run(cutoff);
  }
}
