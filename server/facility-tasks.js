const {randomUUID}=require('node:crypto');
const {uuid}=require('./production-identity');
const model=require('../public/facility-task-model');
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const cleanName=value=>typeof value==='string'?value.trim():'';
const validHours=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=100000;

function reconcileDay(incoming,previous){
  const seen=new Set();
  const historical=Array.isArray(previous.facilityArchivedTasks)?previous.facilityArchivedTasks:[];
  for(const task of incoming.tasks){
    if(!task||!task.facilityTask&&!task.facilityTaskId)continue;
    if(!model.isFacility(task)||!uuid(task.facilityTaskId)||seen.has(task.facilityTaskId))throw fail('Facility tasks require unique independent task identities.');
    seen.add(task.facilityTaskId);
    const prior=previous.tasks.find(row=>row?.facilityTaskId===task.facilityTaskId);
    if(!task.facilityTask&&!prior||prior?.facilityTask&&!task.facilityTask)throw fail("Facility task identity could not be verified.",409);
    if(task.facilityTask&&(!cleanName(task.text)||task.text.length>240||!model.validDate(task.scheduleDate)||
      !Number.isInteger(task.days)||task.days<1||task.days>366||!validHours(task.totalHours)||task.totalHours===0||
      (task.facilityCatalogId!=null&&!uuid(task.facilityCatalogId))||
      (task.facilityEmployeeId!=null&&(!Number.isSafeInteger(task.facilityEmployeeId)||task.facilityEmployeeId<1))||
      typeof (task.facilityNotes??'')!=='string'||(task.facilityNotes?.length||0)>2000))throw fail('Enter a facility task, valid date, person-hours and number of days.');
    if(task.facilityTask&&(task.item||Number(task.units)>0))throw fail('Facility tasks cannot be linked to production items.');
    if(!Array.isArray(task.assignments)||task.assignments.some(row=>!Number.isInteger(row.dayIndex)||row.dayIndex<0||row.dayIndex>=task.days||!validHours(row.hours)||!cleanName(row.employee))||
      task.assignments.reduce((sum,row)=>sum+row.hours,0)>task.totalHours+1e-8)throw fail('Assigned facility hours cannot exceed estimated person-hours.');
    // Only the dedicated completion endpoint can change actual labor and completion evidence.
    task.completedDates=prior?.completedDates||[];
    task.facilityActuals=prior?.facilityActuals||{};
    task.facilityHistory=prior?.facilityHistory||[];
  }
  const removed=previous.tasks.filter(task=>task&&model.isFacility(task)&&(task.facilityHistory?.length||task.completedDates?.length)&&
    (task.facilityTaskId?!seen.has(task.facilityTaskId):!incoming.tasks.some(row=>row?.text===task.text&&(row?.item||"")===(task.item||""))));
  if(historical.length||removed.length)incoming.facilityArchivedTasks=[...historical,...removed];
}
function updateTask(payload,body,actor,now){
  const {sourceDate,activeDate,taskIndex,taskId,taskName,requestId}=body;
  if(!uuid(requestId)||(taskId&&!uuid(taskId))||!model.validDate(sourceDate)||!model.validDate(activeDate)||!Number.isInteger(taskIndex)||taskIndex<0||
    (body.completed!==undefined&&typeof body.completed!=='boolean')||
    (body.actualHours!==undefined&&body.actualHours!==null&&!validHours(body.actualHours))||
    (body.completed===undefined&&body.actualHours===undefined))throw fail('Choose a scheduled facility task and a valid action.');
  const matches=taskId?payload.tasks.filter(row=>row?.facilityTaskId===taskId):[payload.tasks[taskIndex]];
  const task=matches[0];
  if(matches.length!==1||!task||!model.isFacility(task)||task.text!==taskName||
    !model.dates(task,sourceDate).includes(activeDate))throw fail('The facility task changed. Reload the calendar.',409);
  if(!task.facilityTaskId)task.facilityTaskId=randomUUID();
  const completedDates=new Set(task.completedDates||[]);
  task.facilityActuals??={};
  task.facilityHistory??=[];
  const existing=task.facilityHistory.find(row=>row.requestId===requestId);
  if(existing){if(existing.date!==activeDate||existing.completed!==body.completed||existing.actualHours!==body.actualHours)throw fail("Request ID already used.",409);return task;}
  const event={date:activeDate,actor,recordedAt:now,requestId};
  if(body.completed!==undefined){
    event.completed=body.completed;event.previousCompleted=completedDates.has(activeDate);
    if(body.completed)completedDates.add(activeDate);else completedDates.delete(activeDate);
  }
  if(body.actualHours!==undefined){
    event.actualHours=body.actualHours;event.previousActualHours=task.facilityActuals[activeDate]?.hours??null;
    if(body.actualHours===null)delete task.facilityActuals[activeDate];
    else task.facilityActuals[activeDate]={hours:body.actualHours,actor,recordedAt:now};
  }
  task.completedDates=[...completedDates].sort();
  task.facilityHistory.push(event);
  return task;
}
function create({allSql,runSql,getSql,withTransaction,requireAdmin,calendarStore,parseCalendar,hasAdminAccess,clock=()=>new Date()}){
  async function initialize(){
    await runSql(`CREATE TABLE IF NOT EXISTS facility_task_catalog (
      id TEXT PRIMARY KEY,name TEXT NOT NULL,archived INTEGER NOT NULL DEFAULT 0,revision INTEGER NOT NULL DEFAULT 1)`);
    await runSql('CREATE UNIQUE INDEX IF NOT EXISTS facility_task_catalog_active_name ON facility_task_catalog(name COLLATE NOCASE) WHERE archived=0');
  }
  const list=()=>allSql('SELECT * FROM facility_task_catalog ORDER BY archived,name COLLATE NOCASE');
  async function change(id,body,archive=false){
    const name=cleanName(body.name);
    if(!archive&&(!name||name.length>240))throw fail('Enter a facility task name (up to 240 characters).');
    await withTransaction(async tx=>{
      const prior=id?await getSql('SELECT * FROM facility_task_catalog WHERE id=?',[id],tx):null;
      if(id&&(!prior||prior.archived||prior.revision!==body.revision))throw fail('The task list changed. Refresh and try again.',409);
      if(!archive&&await getSql('SELECT id FROM facility_task_catalog WHERE archived=0 AND name=? COLLATE NOCASE AND id<>?',[name,id||''],tx))throw fail('This facility task already exists.',409);
      if(prior)await runSql('UPDATE facility_task_catalog SET name=?,archived=?,revision=revision+1 WHERE id=?',[archive?prior.name:name,Number(archive),id],tx);
      else await runSql('INSERT INTO facility_task_catalog(id,name) VALUES (?,?)',[randomUUID(),name],tx);
    });
    return list();
  }
  function register(app){
    const admin=handler=>async(req,res)=>{if(!requireAdmin(req,res))return;try{res.set('Cache-Control','no-store').json(await handler(req));}catch(error){res.status(error.status||500).json({message:error.status?error.message:'Facility task catalog could not be saved or loaded.'});}};
    app.get('/admin/facility-tasks',admin(list));
    app.post('/admin/facility-tasks',admin(req=>change(null,req.body||{})));
    app.put('/admin/facility-tasks/:id',admin(req=>change(req.params.id,req.body||{})));
    app.delete('/admin/facility-tasks/:id',admin(req=>change(req.params.id,req.body||{},true)));
    app.put('/schedule/facility-task-activity',async(req,res)=>{
      const body=req.body||{};
      if(!model.validDate(body.sourceDate))return res.status(400).json({message:'Choose a valid calendar date.'});
      try{
        let task;
        // Revision checking protects legacy index-based records as well as stable identities.
        const transform=previous=>{
          if(!previous)throw fail('Calendar day not found.',404);
          const payload=parseCalendar(previous.tasks);
          task=updateTask(payload,body,hasAdminAccess(req)?'Administrator':'Employee',clock().toISOString());
          return JSON.stringify(payload);
        };
        const saved=body.taskId?await calendarStore.update(body.sourceDate,transform):await calendarStore.save(body.sourceDate,body.baseRevision,transform);
        res.json({task,revision:saved.revision});
      }catch(error){res.status(error.status||500).json({message:error.status?error.message:'Facility activity could not be saved.'});}
    });
  }
  return {initialize,register};
}
module.exports={create,reconcileDay,updateTask};
