const terminal=new Set(['completed','closed','cancelled','not_applicable']);

function started(batch,progress) {
  return Boolean(batch.requirements.some(row=>row.completion||row.progress>0||row.status==='in_progress')||
    progress?.expected.actualSeconds>0||progress?.expected.provisionalSeconds>0||
    progress?.evidence.open>0||progress?.evidence.pending>0||progress?.evidence.output.some(row=>
      row.accepted>0||row.rejected>0));
}

function outstanding(row) {
  return !terminal.has(row.status)||row.review?.reworkSeconds>0;
}

module.exports={started,outstanding};
