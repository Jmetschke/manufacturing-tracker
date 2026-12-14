const {createClient}=require('@libsql/client');
const {createHash,randomUUID}=require('node:crypto');
const {readFileSync}=require('node:fs');
const {preview,plan}=require('../server/calendar-authority-migration');
const {projection,targetKey}=require('../server/shared-calendar');

const select='SELECT schedule_date,tasks,updated_at FROM schedule_days ORDER BY schedule_date';
async function readBoth(primary,shared) {
  const [left,right]=await Promise.all([primary.execute(select),shared.execute(select)]);
  return preview(left.rows,right.rows);
}
async function main() {
  const [mode,reviewPath]=process.argv.slice(2);
  const {TURSO_DATABASE_URL:primaryUrl,TURSO_DATABASE_TOKEN:primaryToken,
    TURSO_CALENDAR_URL:sharedUrl,TURSO_CALENDAR_TOKEN:sharedToken}=process.env;
  if(!['preview','apply'].includes(mode)||mode==='apply'&&!reviewPath)throw new Error('Use preview or apply <review JSON>.');
  if(!primaryUrl||!primaryToken||!sharedUrl||!sharedToken||primaryUrl===sharedUrl)throw new Error('Configure distinct primary and shared database connections.');
  const primary=createClient({url:primaryUrl,authToken:primaryToken});
  const shared=createClient({url:sharedUrl,authToken:sharedToken});
  try {
    if(mode==='preview'){console.log(JSON.stringify(await readBoth(primary,shared),null,2));return;}
    const review=JSON.parse(readFileSync(reviewPath,'utf8'));
    if(review.writersPaused!==true||review.backupsVerified!==true||review.compatibilityReviewed!==true||
        typeof review.publishFrom!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(review.publishFrom)||
        !Number.isFinite(Date.parse(review.publishFrom))||new Date(review.publishFrom).toISOString().slice(0,10)!==review.publishFrom) {
      throw new Error('Explicitly confirm paused writers, verified backups, and reviewed consumer compatibility. Set publishFrom to a real ISO date.');
    }
    const decisionDigest=createHash('sha256').update(JSON.stringify([review.publishFrom,
      Object.entries(review.decisions||{}).sort()])).digest('hex');
    const tx=await primary.transaction('write');
    try {
      const hasTable=name=>tx.execute({sql:"SELECT name FROM sqlite_master WHERE type='table' AND name=?",args:[name]});
      if((await hasTable('shared_schedule_authority')).rows.length) {
        const saved=(await tx.execute('SELECT * FROM shared_schedule_authority WHERE id=1')).rows[0];
        if(saved) {
          if(saved.preview_checksum!==review.checksum||saved.target_key!==targetKey(sharedUrl)||saved.review_digest!==decisionDigest)throw new Error('A different authority migration is already recorded.');
          console.log(JSON.stringify({applied:true,replayed:true}));return;
        }
      }
      if((await hasTable('production_reschedules')).rows.length &&
        (await tx.execute("SELECT id FROM production_reschedules WHERE status='pending' LIMIT 1")).rows.length)
        throw new Error('Recover or reconcile pending cook reschedules before changing authority.');
      if((await shared.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='shared_schedule_publication'")).rows.length)
        throw new Error('Shared publication history exists. Reconcile its authority before attempting a new cutover.');
      const left=(await tx.execute(select)).rows;
      const right=(await shared.execute(select)).rows;
      const report=preview(left,right);
      const rows=plan(report,review.checksum,review.decisions);
      await tx.execute(`CREATE TABLE shared_schedule_authority(id INTEGER PRIMARY KEY CHECK(id=1),target_key TEXT NOT NULL,
        authority_id TEXT NOT NULL,preview_checksum TEXT NOT NULL,review_digest TEXT NOT NULL,applied_at TEXT NOT NULL)`);
      await tx.execute(`CREATE TABLE shared_schedule_authority_archive(schedule_date TEXT PRIMARY KEY,original_primary TEXT,
        original_shared TEXT,selected TEXT NOT NULL)`);
      await tx.execute(`CREATE TABLE shared_schedule_outbox(schedule_date TEXT PRIMARY KEY,generation INTEGER NOT NULL,
        published INTEGER NOT NULL DEFAULT 0,payload TEXT NOT NULL)`);
      for(const row of rows) {
        if(row.status==='conflict'||row.status==='shared_only')await tx.execute({
          sql:'INSERT INTO shared_schedule_authority_archive VALUES (?,?,?,?)',
          args:[row.date,JSON.stringify(row.primary),JSON.stringify(row.shared),JSON.stringify(row.selected)]});
        if(!row.primary||row.primary.tasks!==row.selected.tasks)await tx.execute({
          sql:`INSERT INTO schedule_days(schedule_date,tasks,updated_at) VALUES (?,?,?) ON CONFLICT(schedule_date) DO UPDATE SET tasks=excluded.tasks,updated_at=excluded.updated_at`,
          args:[row.date,row.selected.tasks,row.selected.updated_at]});
        if(row.date>=review.publishFrom&&(!row.shared||projection(row.shared.tasks)!==projection(row.selected.tasks)))await tx.execute({
          sql:'INSERT INTO shared_schedule_outbox(schedule_date,generation,payload) VALUES (?,1,?)',
          args:[row.date,projection(row.selected.tasks)]});
      }
      const latest=(await shared.execute(select)).rows;
      if(preview(left,latest).checksum!==report.checksum)throw new Error('Shared data changed during cutover. Pause all writers and review again.');
      await tx.execute({sql:'INSERT INTO shared_schedule_authority VALUES (1,?,?,?,?,?)',
        args:[targetKey(sharedUrl),randomUUID(),report.checksum,decisionDigest,new Date().toISOString()]});
      await tx.commit();
      console.log(JSON.stringify({applied:true,reviewedDates:rows.length,conflicts:rows.filter(row=>row.status==='conflict').length}));
    } finally {tx.close();}
  } finally {primary.close();shared.close();}
}
main().catch(error=>{
  console.error(error.code?'Calendar authority database operation failed.':error.message);
  process.exitCode=1;
});
