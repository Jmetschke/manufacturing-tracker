const { createClient } = require('@libsql/client');
const { review, prepare } = require('../server/production-identity-migration');

const select = 'SELECT schedule_date, tasks, updated_at FROM schedule_days ORDER BY schedule_date';
const update = "UPDATE schedule_days SET tasks = ?, updated_at = datetime('now') WHERE schedule_date = ? AND tasks IS ?";

async function main() {
  const [mode, checksum] = process.argv.slice(2);
  if (!['preview', 'backup', 'backup-primary', 'apply'].includes(mode) ||
      (mode === 'apply' && !/^[0-9a-f]{64}$/.test(checksum || ''))) {
    throw new Error('Usage: node scripts/production-identity.js preview|backup|backup-primary|apply <reviewed checksum>');
  }
  const primaryUrl = process.env.TURSO_DATABASE_URL;
  const primaryToken = process.env.TURSO_DATABASE_TOKEN;
  const calendarUrl = process.env.TURSO_CALENDAR_URL;
  const calendarToken = process.env.TURSO_CALENDAR_TOKEN;
  if (!primaryUrl || !primaryToken || Boolean(calendarUrl) !== Boolean(calendarToken)) {
    throw new Error('Configure the primary connection and both calendar variables when using a separate calendar.');
  }
  const primary = createClient({ url: primaryUrl, authToken: primaryToken });
  let calendar = primary;
  try {
    const markerTable=await primary.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='shared_schedule_authority'");
    const primaryAuthority=markerTable.rows.length && (await primary.execute('SELECT id FROM shared_schedule_authority WHERE id=1')).rows.length;
    if(primaryAuthority && mode==='apply')throw new Error('After calendar authority cutover, legacy identity apply is disabled. Use a reviewed primary operation that records shared publication.');
    if(!primaryAuthority&&calendarUrl&&calendarUrl!==primaryUrl)calendar=createClient({url:calendarUrl,authToken:calendarToken});
    if (mode !== 'apply') {
      const rows = (await (mode === 'backup-primary' ? primary : calendar).execute(select)).rows;
      console.log(JSON.stringify(mode === 'preview' ? review(rows) : rows, null, 2));
      return;
    }
    const tx = await calendar.transaction('write');
    let updates;
    try {
      updates = prepare((await tx.execute(select)).rows, checksum);
      for (const row of updates) {
        const result = await tx.execute({ sql: update, args: [row.nextTasks, row.schedule_date, row.tasks] });
        if (result.rowsAffected !== 1) throw new Error('A calendar row changed during migration.');
      }
      await tx.commit();
    } finally {
      tx.close();
    }
    const mirrorPending = [];
    if (calendar !== primary) {
      for (const row of updates) {
        try {
          const mirror = await primary.execute({ sql: `INSERT INTO schedule_days (schedule_date, tasks, updated_at)
            VALUES (?, ?, datetime('now')) ON CONFLICT(schedule_date) DO UPDATE SET
            tasks = excluded.tasks, updated_at = excluded.updated_at WHERE schedule_days.tasks IS ?`,
            args: [row.schedule_date, row.nextTasks, row.tasks] });
          if (!mirror.rowsAffected) mirrorPending.push(row.schedule_date);
        } catch {
          mirrorPending.push(row.schedule_date);
        }
      }
    }
    console.log(JSON.stringify({ updatedDays: updates.length, mirrorPending }, null, 2));
  } finally {
    if (calendar !== primary) calendar.close();
    primary.close();
  }
}

main().catch(error => {
  // Provider errors can include connection information. Report only local validation messages.
  console.error(error.code ? 'Calendar database operation failed.' : error.message);
  process.exitCode = 1;
});
