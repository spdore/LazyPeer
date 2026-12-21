import {randomBytes} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Analytics} from './analytics.js';
import {TaskDiagnostics} from './diagnostics.js';
import {transcriptVersions} from './versions.js';

export function openTaskDatabase(directory, env) {
  mkdirSync(directory, {recursive: true, mode: 0o700});
  const db = new DatabaseSync(join(directory, 'tasks.sqlite'));
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    PRAGMA busy_timeout=5000;
    PRAGMA cache_size=-16000;
    PRAGMA temp_store=MEMORY;
    PRAGMA mmap_size=67108864;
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
    CREATE INDEX IF NOT EXISTS task_owner_quota ON tasks(owner,quota_day,charged);
    CREATE INDEX IF NOT EXISTS task_queue ON tasks(state,created);
  `);
  if (
    !db
      .prepare('PRAGMA table_info(tasks)')
      .all()
      .some((column) => column.name === 'deleted')
  ) {
    db.exec('ALTER TABLE tasks ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');
  }
  if (
    !db
      .prepare('PRAGMA table_info(tasks)')
      .all()
      .some((column) => column.name === 'dialect')
  )
    db.exec('ALTER TABLE tasks ADD COLUMN dialect INTEGER NOT NULL DEFAULT 0');
  if (
    !db
      .prepare('PRAGMA table_info(tasks)')
      .all()
      .some((c) => c.name === 'hotwords')
  )
    db.exec("ALTER TABLE tasks ADD COLUMN hotwords TEXT NOT NULL DEFAULT '[]'");
  db.exec(
    'CREATE TABLE IF NOT EXISTS vocabularies(owner TEXT PRIMARY KEY REFERENCES visitors(id) ON DELETE CASCADE,words TEXT NOT NULL,updated INTEGER NOT NULL)'
  );
  db.exec('CREATE TABLE IF NOT EXISTS result_history(job TEXT,created INTEGER,result TEXT)');
  db.exec('CREATE TABLE IF NOT EXISTS visitor_networks(owner TEXT PRIMARY KEY, network TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').run(
    'network_salt',
    randomBytes(32).toString('hex')
  );
  const networkSalt = db.prepare('SELECT value FROM settings WHERE key=?').get('network_salt').value;
  for (const row of db.prepare('SELECT id,result FROM tasks WHERE result IS NOT NULL').all()) {
    let value = JSON.parse(row.result),
      changed = false;
    for (const item of [value.taskSummary, ...Object.values(value.summaries || {})].filter(Boolean))
      if (item.state === 'processing') {
        item.state = 'failed';
        item.error = '服务重启中断了总结，可点击重试';
        changed = true;
      }
    if (changed) db.prepare('UPDATE tasks SET result=? WHERE id=?').run(JSON.stringify(value), row.id);
  }
  const diagnostics = new TaskDiagnostics(db);
  for (const row of db.prepare("SELECT id FROM tasks WHERE state IN ('transcribing','polishing')").all())
    diagnostics.record(row.id, 'recovery', 'queued', {reason: 'restart'});
  for (const row of db
    .prepare("SELECT id,result FROM tasks WHERE state='completed' AND edited=0 AND result IS NOT NULL")
    .all()) {
    const result = JSON.parse(row.result),
      original = transcriptVersions(result, 0)[0];
    if (original?.status === 'completed' && !original.text?.trim()) {
      const error = '未识别到有效文字，录音已保留，可稍后重试。';
      for (const variant of Object.values(result.versions || {}))
        if (!variant.text?.trim()) {
          variant.status = 'failed';
          variant.error = error;
        }
      db.prepare("UPDATE tasks SET state='failed',charged=0,error=?,result=? WHERE id=?").run(
        error,
        JSON.stringify(result),
        row.id
      );
      diagnostics.record(row.id, 'recovery', 'failed', {reason: 'invalid_response', textChars: 0});
    }
  }
  const analytics = new Analytics(db, env, networkSalt);
  db.prepare("UPDATE tasks SET state='queued' WHERE state IN ('transcribing','polishing')").run();
  return {db, networkSalt, diagnostics, analytics};
}
