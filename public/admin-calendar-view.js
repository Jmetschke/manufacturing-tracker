// Calendar loading and rendering. Shared projection helpers remain in admin.js.
function setDefaultCalendarRange() {
  adminCalendarStartDate = startOfWeek(new Date());
}

function updateCalendarRangeLabel(gridStart, gridEnd) {
  document.getElementById("calendar_range_label").textContent =
    `${formatDisplayDate(toIsoDate(gridStart))} - ${formatDisplayDate(toIsoDate(gridEnd))}`;
}

function changeAdminCalendarWeeks(offset) {
  if (!adminCalendarStartDate) {
    setDefaultCalendarRange();
  }

  adminCalendarStartDate = addDays(adminCalendarStartDate, offset * 14);
  loadAdminCalendar();
}

function printAdminCalendarView() {
  closeAdminCalendarDayFocus();
  clearAdminPrintModes();
  document.body.classList.add("printing-admin-calendar");
  window.print();
}

async function loadAdminCalendar() {
  const loadSequence = ++adminCalendarLoadSequence;
  adminCalendarCardsByDate=new Map();adminCalendarCardsSequence=-1;
  if (!adminCalendarStartDate) {
    setDefaultCalendarRange();
  }

  const gridStart = dateOnly(adminCalendarStartDate);
  const gridEnd = addDays(gridStart, 41);
  const from = toIsoDate(addDays(gridStart, -3650));
  const to = toIsoDate(gridEnd);

  updateCalendarRangeLabel(gridStart, gridEnd);
  renderAdminCalendar(gridStart, { status: "Loading calendar..." });
  const publicationStatus = document.getElementById("sharedScheduleStatus");
  if (publicationStatus) {
    publicationStatus.hidden = true;
    adminFetch("/admin/shared-schedule", { cache: "no-store" }).then(async response => {
      if (!response.ok) throw new Error("Publication status unavailable.");
      const publication = await response.json();
      if (loadSequence !== adminCalendarLoadSequence || !publication.stale) return;
      const dates = publication.pendingDates;
      publicationStatus.textContent = `Shared planning schedule is awaiting publication for ${dates.length} calendar date${dates.length === 1 ? "" : "s"}.`;
      publicationStatus.hidden = false;
    }).catch(() => {
      if (loadSequence !== adminCalendarLoadSequence) return;
      publicationStatus.textContent = "Shared schedule publication status is unavailable.";
      publicationStatus.hidden = false;
    });
  }

  try {
    // Delivery information must not delay or fail the editable calendar.
    const deliveriesPromise = adminFetch("/ordered-items", {cache:"no-store"})
      .then(async response => response.ok ? await response.json() : []).catch(() => []);
    const scheduleRes = await adminFetch(`/schedule?from=${from}&to=${to}`, {cache:"no-store"});


    if (!scheduleRes.ok) {
      throw new Error(await scheduleRes.text() || "Could not load calendar.");
    }

    const rows = await scheduleRes.json();
    if (loadSequence !== adminCalendarLoadSequence) return;
    adminScheduleRevisions = new Map(rows.map(row => [row.schedule_date, row.revision]));
    adminScheduleRows = new Map(rows.map(row => [row.schedule_date, row.tasks || ""]));
    adminExpectedDeliveriesByDate = new Map();
    adminActiveScheduleByDate = buildAdminActiveScheduleByDate(rows, gridStart, gridEnd);
    renderAdminCalendar(gridStart);
    deliveriesPromise.then(deliveries => {
      if (loadSequence !== adminCalendarLoadSequence) return;
      adminExpectedDeliveriesByDate = buildAdminExpectedDeliveriesByDate(deliveries, gridStart, gridEnd);
      renderAdminCalendar(gridStart);
    }).catch(err => console.error("Calendar delivery display failed", err));
  } catch (err) {
    if (loadSequence !== adminCalendarLoadSequence) return;
    showMessage("Could not load calendar.", "error");
    renderAdminCalendar(gridStart, { status: "Calendar could not load. Try Refresh or open the tab again." });
    console.error("Admin calendar load failed", err);
  }
}


function renderAdminCalendar(gridStart, options = {}) {
  // Delayed delivery and manufacturing responses must not replace the native
  // drag source (or its drop targets) while a pointer gesture is in progress.
  if (calendarGestureActive()) {
    deferredCalendarRender = {gridStart,options,sequence:adminCalendarLoadSequence};
    return;
  }
  const calendar = document.getElementById("adminCalendar");
  calendar.innerHTML = "";

  dayNames.forEach(dayName => {
    const header = document.createElement("div");
    header.className = "admin-day-name";
    header.textContent = dayName;
    calendar.appendChild(header);
  });

  if (options.status) {
    const status = document.createElement("div");
    status.className = "calendar-focus-empty admin-calendar-status";
    status.textContent = options.status;
    calendar.appendChild(status);
    return;
  }

  for (let index = 0; index < 42; index += 1) {
    const date = addDays(gridStart, index);
    const isoDate = toIsoDate(date);
    const cell = document.createElement("div");
    cell.className = "admin-calendar-day";
    cell.dataset.scheduleDate = isoDate;
    if (date.getDay() === 0 || date.getDay() === 6) {
      cell.classList.add("weekend");
    }
    cell.tabIndex = 0;
    cell.setAttribute("role", "button");
    cell.setAttribute("aria-label", `View details for ${formatDisplayDate(isoDate)}`);

    const dateLabel = document.createElement("div");
    dateLabel.className = "admin-calendar-date";
    dateLabel.dataset.weekday=dayNames[date.getDay()];
    dateLabel.textContent = `${date.getMonth() + 1}/${date.getDate()}`;
    cell.appendChild(dateLabel);

    const scheduleDay = adminActiveScheduleByDate.get(isoDate) || { batchHijnx: [], batchSb: [], events: [], tasks: [], testPickups: [], processingTasks: [] };
    const activeEvents = scheduleDay.events || [];
    const activeDeliveries = adminExpectedDeliveriesByDate.get(isoDate) || [];

    setupCalendarDropTarget(cell, isoDate);
    appendEventList(cell, activeEvents, true);

    appendBatchList(cell, scheduleDay, isoDate);
    appendCalendarTaskSummary(cell,scheduleDay.tasks.filter(task=>!task.sourceBatchKey&&!task.batch_id),"calendar-ordinary-tasks");
    appendCalendarTaskSummary(cell,scheduleDay.processingTasks.filter(task=>!task.sourceBatchKey&&!task.batch_id),"calendar-ordinary-tasks","Processing");
    appendTestPickupList(cell, scheduleDay);
    cell.addEventListener("click", event => {
      if (event.target.closest("[draggable=true], button")) return;
      if(!scheduleDay.batchHijnx.length&&!scheduleDay.batchSb.length&&!activeEvents.length&&!activeDeliveries.length&&
        !scheduleDay.tasks.length&&!scheduleDay.testPickups.length&&!scheduleDay.processingTasks.length&&!(adminCalendarCardsSequence===adminCalendarLoadSequence&&(adminCalendarCardsByDate.get(isoDate)||[]).length)) addCalendarBatch(isoDate);
      else renderAdminFocusedScheduleDay(isoDate, scheduleDay, activeDeliveries);
    });
    cell.addEventListener("keydown", event => {
      if (event.target !== cell) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        renderAdminFocusedScheduleDay(isoDate, scheduleDay, activeDeliveries);
      }
    });

    if (document.getElementById("calendarCapacityToggle").checked && globalThis.ProductionCapacity) {
      const capacity = document.createElement("div");
      capacity.className = "calendar-capacity-summary";
      capacity.dataset.capacityCalendar = "";
      capacity.textContent = "Loading scheduled capacity…";
      cell.appendChild(capacity);
    }
    const editButton = document.createElement("button");
    editButton.type = "button";
    editButton.textContent = "Edit Day";
    editButton.className="calendar-edit-day";
    editButton.addEventListener("click", event => {
      event.stopPropagation();
      editScheduleDay(isoDate);
    });
    cell.appendChild(editButton);

    calendar.appendChild(cell);
  }
  if (calendar.querySelector("[data-capacity-calendar]")) globalThis.ProductionCapacity?.calendar(calendar,toIsoDate(gridStart),adminCalendarLoadSequence);
  globalThis.OutstandingProduction?.calendar(calendar,toIsoDate(gridStart),adminCalendarLoadSequence);
}

let calendarDraggedEvent = null;
let calendarPointerCard = null;
let deferredCalendarRender = null;
let calendarEventMovePending = false;

function calendarGestureActive(){
  return Boolean(calendarDraggedEvent||calendarPointerCard);
}
function flushDeferredCalendarRender(){
  if(calendarGestureActive()||!deferredCalendarRender)return;
  const pending=deferredCalendarRender;
  deferredCalendarRender=null;
  if(pending.sequence===adminCalendarLoadSequence)renderAdminCalendar(pending.gridStart,pending.options);
}
function endCalendarPointer(){
  if(!calendarPointerCard)return;
  calendarPointerCard=null;
  requestAnimationFrame(flushDeferredCalendarRender);
}
document.addEventListener("pointerup",endCalendarPointer,true);
document.addEventListener("pointercancel",endCalendarPointer,true);
window.addEventListener("blur",endCalendarPointer);

function setupCalendarEventDrag(item, event) {
  item.draggable = true;
  if(!event.grouped){item.setAttribute("role", "button");item.setAttribute("aria-pressed", "false");}
  const select = () => {
    document.querySelectorAll(".calendar-card-selected").forEach(card => {
      card.classList.remove("calendar-card-selected");
      if(card.getAttribute("role")==="button")card.setAttribute("aria-pressed", "false");
    });
    item.classList.add("calendar-card-selected");
    if(!event.grouped)item.setAttribute("aria-pressed", "true");
  };
  let lastDragEnded=0;
  item.addEventListener("pointerdown", pointer=>{
    if(pointer.button===0&&pointer.target instanceof Element&&!pointer.target.closest("button,a,input,select"))calendarPointerCard=item;
  });
  item.addEventListener("click", click => {
    click.stopPropagation();
    if(Date.now()-lastDragEnded<300)return;
    select();event.open?.();
  });
  if(!event.grouped)item.addEventListener("keydown", key => {
    key.stopPropagation();
    if (key.key === "Enter" || key.key === " ") { key.preventDefault(); select(); event.open?.(); }
  });
  if(!event.grouped)item.tabIndex = 0;
  item.title = event.kind === "production-card" ? "Open batch details or drag unfinished work to another date." : event.kind === "batch" ? "Open batch details or drag to move the cook." :
    event.kind === "allocation" ? (event.grouped?"Open batch details or drag to propose a new task date.":"Open the allocation or drag to propose a new work date.") :
      "Select and drag this event to another day. The drop date becomes the new start date.";
  item.addEventListener("dragstart", drag => {
    if(drag.target instanceof Element&&drag.target.closest('[draggable="true"]')!==item)return;
    drag.stopPropagation();
    if (calendarEventMovePending || scheduleDaySavePending||!drag.dataTransfer) { drag.preventDefault();endCalendarPointer();return; }
    select();
    calendarPointerCard=null;
    calendarDraggedEvent = { ...event };
    drag.dataTransfer.effectAllowed = "move";
    drag.dataTransfer.setData("text/plain", event.batch_id||event.id || `${event.batchType}:${event.batchIndex}`);
    item.classList.add("calendar-event-dragging");
  });
  item.addEventListener("dragend", event => {
    if(event.target instanceof Element&&event.target.closest('[draggable="true"]')!==item)return;
    event.stopPropagation();
    lastDragEnded=Date.now();
    calendarDraggedEvent = null;calendarPointerCard=null;
    item.classList.remove("calendar-event-dragging");
    document.querySelectorAll(".calendar-drop-target").forEach(cell => cell.classList.remove("calendar-drop-target"));
    requestAnimationFrame(flushDeferredCalendarRender);
  });
}

function setupCalendarDropTarget(cell, date) {
  cell.addEventListener("dragover", event => {
    if (!calendarDraggedEvent || calendarEventMovePending) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    cell.classList.add("calendar-drop-target");
  });
  cell.addEventListener("dragleave", event => {
    if (!(event.relatedTarget instanceof Node)||!cell.contains(event.relatedTarget)) cell.classList.remove("calendar-drop-target");
  });
  cell.addEventListener("drop", event => {
    if (!calendarDraggedEvent || calendarEventMovePending) return;
    event.preventDefault();
    event.stopPropagation();
    cell.classList.remove("calendar-drop-target");
    const moved = calendarDraggedEvent;
    calendarDraggedEvent = null;calendarPointerCard=null;
    moveAdminCalendarEvent(moved, date);
    requestAnimationFrame(flushDeferredCalendarRender);
  });
}

async function moveAdminCalendarEvent(event, targetDate) {
  if (calendarEventMovePending || event.date === targetDate) return;
  // Keep unsaved day edits from being silently discarded by a move.
  const editor = document.getElementById("scheduleEditor");
  if (scheduleDaySavePending || editor.classList.contains("active")) {
    showMessage("Save or cancel the open day editor before moving an event.", "error");
    return;
  }
  if(event.kind==="production-card"){
    calendarEventMovePending=true;
    try{
      const input={kind:event.kind,batch_id:event.batch_id,sourceDate:event.sourceDate,workDate:event.date,targetDate,
        sourceRevision:adminScheduleRevisions.get(event.sourceDate)||"missing",targetRevision:adminScheduleRevisions.get(targetDate)||"missing"};
      // The parent cook may be outside the visible calendar window.
      if(!adminScheduleRevisions.has(event.sourceDate)){
        const response=await adminFetch("/schedule?from="+event.sourceDate+"&to="+event.sourceDate);
        if(!response.ok)throw new Error("Could not load the original cook date.");
        const rows=await response.json();input.sourceRevision=rows[0]?.revision||"missing";
      }
      const plan=await calendarMoveRequest("preview",input);
      if(!confirm("Move unfinished work to "+formatDisplayDate(targetDate)+"? Completed work stays on its recorded dates. Review the destination labor capacity after moving."))return;
      await submitCalendarCardMove({...input,token:plan.token,confirmed:true,requestId:crypto.randomUUID()});
    }catch(error){calendarMoveFeedback(error.message+" Refresh the calendar before trying again.","error",null);}
    finally{calendarEventMovePending=false;}
    return;
  }
  if(event.kind==="allocation") {
    try { await globalThis.OutstandingProduction.moveAllocation(event,targetDate); }
    catch(error){showMessage(error.message,"error");}
    return;
  }
  if (event.kind === "batch" && event.batch_id && globalThis.ProductionRescheduling) {
    calendarEventMovePending = true;
    try { await globalThis.ProductionRescheduling.drop(event,targetDate); }
    catch (error) { showMessage(error.message,"error"); }
    finally { calendarEventMovePending = false; }
    return;
  }
  calendarEventMovePending = true;
  ++adminCalendarLoadSequence;
  const label = event.kind === "batch" ? "Production batch" : "Event";
  showMessage(`Moving ${label.toLowerCase()}…`);
  try {
    const res = await adminFetch("/admin/calendar/move-event", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceDate: event.sourceDate, targetDate, eventId: event.id,
        kind: event.kind, batch_id: event.batch_id, batchType: event.batchType, batchIndex: event.batchIndex, item: event.item,
        sourceRevision: adminScheduleRevisions.get(event.sourceDate) || "missing",
        targetRevision: adminScheduleRevisions.get(targetDate) || "missing" })
    });
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    ++adminCalendarLoadSequence;
    data.rows.forEach(row => {
      adminScheduleRows.set(row.schedule_date, row.tasks);
      adminScheduleRevisions.set(row.schedule_date, row.revision);
    });
    const start = dateOnly(adminCalendarStartDate);
    adminActiveScheduleByDate = buildAdminActiveScheduleByDate(
      [...adminScheduleRows].map(([schedule_date, tasks]) => ({ schedule_date, tasks })), start, addDays(start, 41));
    closeAdminCalendarDayFocus();
    renderAdminCalendar(start);
    showMessage(`${label} moved to ${formatDisplayDate(targetDate)}.`, "success");
  } catch (err) {
    showMessage(`Could not confirm the move: ${err.message} Refresh the calendar before retrying.`, "error");
  } finally { calendarEventMovePending = false; }
}

async function calendarMoveRequest(path,body){
  const response=await adminFetch("/admin/production-rescheduling/"+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  const data=await response.json().catch(()=>null);
  if(!response.ok||!data)throw Object.assign(new Error(data?.message||"Unable to confirm the calendar move."),{status:response.status});
  return data;
}
function calendarMoveFeedback(message,type,retry){
  showMessage(message,type);
  const host=document.getElementById("calendarForecastRetry");
  if(!host)return;
  host.replaceChildren();
  if(type!=="error")return;
  const notice=document.createElement("p");notice.textContent=message;notice.className="message error";host.append(notice);
  const button=document.createElement("button");button.type="button";button.textContent=retry?"Retry same move":"Refresh calendar";
  button.onclick=async()=>{
    if(calendarEventMovePending)return;
    if(!retry){host.replaceChildren();await loadAdminCalendar();return;}
    calendarEventMovePending=true;button.disabled=true;
    try{await submitCalendarCardMove(retry);}finally{calendarEventMovePending=false;button.disabled=false;}
  };
  host.append(button);
  host.scrollIntoView({block:"nearest"});
}
async function submitCalendarCardMove(payload){
  try{
    const result=await calendarMoveRequest("apply",payload);
    if(result.status!=="done"){
      calendarMoveFeedback(result.message||"Could not confirm the move. Retry the same request.","error",payload);
      return;
    }
    await loadAdminCalendar();
    calendarMoveFeedback(result.mirrorPending?"Work moved. The calendar mirror is awaiting reconciliation.":"Production work moved to "+formatDisplayDate(payload.targetDate)+".",result.mirrorPending?"error":"success",null);
  }catch(error){
    const confirmedRejection=error.status===400||error.status===409||error.status===428;
    calendarMoveFeedback(error.message+(confirmedRejection?" Refresh the calendar before trying again.":" Retry the same move to confirm whether it was saved."),"error",confirmedRejection?null:payload);
  }
}


async function addCalendarBatch(date) {
  if(!adminScheduleRevisions.has(date)) {
    const response=await adminFetch('/schedule?from='+date+'&to='+date);
    if(!response.ok){showMessage('Could not open the selected date.','error');return;}
    const [row]=await response.json();
    if(row){adminScheduleRevisions.set(date,row.revision);adminScheduleRows.set(date,row.tasks);}
  }
  editScheduleDay(date);
  if(document.getElementById('scheduleEditor').classList.contains('active')&&getBatchRows('hijnx').querySelector('.batch-input')?.value) addBatchEntry('hijnx');
}

let reviewedLegacyArchive=null;
async function previewLegacyTaskArchive(){
  const status=document.getElementById('legacyArchiveStatus'),button=document.getElementById('legacyArchiveConfirm');
  button.hidden=true;reviewedLegacyArchive=null;status.textContent='Preparing read-only preview…';
  try{
    const response=await adminFetch('/admin/production-bulk-standardization/preview',{cache:'no-store'}),data=await response.json();
    if(!response.ok)throw Error(data.message);
    reviewedLegacyArchive=data;
    status.textContent=data.counts.activeBatches+' active/future batches to standardize ('+data.counts.provisionalBatches+' provisional); '+data.counts.historicalBatches+' historical batches retained; '+data.counts.legacyTasks+' legacy tasks retained as historical evidence. '+data.counts.schedulingConflicts+' scheduling conflicts; '+data.counts.unlinkedTasks+' unlinked historical tasks; '+data.counts.newIdentities+' new permanent IDs for previously unidentified active batches.';
    const conflicts=document.getElementById('legacyStandardizationConflicts');conflicts.replaceChildren();
    for(const row of data.conflicts){const item=document.createElement('li');item.textContent=row.product+' · Batch '+row.number+' · Original work dates '+(row.originalDates.join(', ')||'unspecified')+' · Standard work initially scheduled '+row.plannedDate;conflicts.append(item);}
    button.hidden=!(data.counts.activeBatches||data.counts.historicalBatches||data.counts.legacyTasks);
  }catch(error){status.textContent=error.message;}
}
async function confirmLegacyTaskArchive(){
  const preview=reviewedLegacyArchive,button=document.getElementById('legacyArchiveConfirm'),status=document.getElementById('legacyArchiveStatus');
  if(!preview||!confirm('Standardize '+preview.counts.activeBatches+' active/future batches and retain '+preview.counts.historicalBatches+' historical batches? No legacy completion or labor will be carried into the new processes.'))return;
  button.disabled=true;
  try{
    const response=await adminFetch('/admin/production-bulk-standardization/apply',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({confirmed:true,operationId:crypto.randomUUID(),token:preview.token})}),data=await response.json();
    if(!response.ok)throw Error(data.message);
    reviewedLegacyArchive=null;button.hidden=true;status.textContent='Standardized '+data.counts.activeBatches+' batches. Retained '+data.counts.legacyTasks+' legacy tasks. Audit receipt '+data.operationId+'.';await loadAdminCalendar();
  }catch(error){status.textContent=error.message;button.hidden=true;reviewedLegacyArchive=null;}
  finally{button.disabled=false;}
}
