let reportData = [];
let allEntries = [];
let flaggedReviewEntries = [];
let concernEntries = [];
let allItems = [];
let allTasks = [];
let itemTaskOptionsByItemId = {};
let itemTaskManagementAssignments = [];
let pendingItemMasterImportToken = "";
let taskAverageReferencesByName = {};
let planningRatesByItemTask = {};
let allOrderedItems = [];
let allOrderRequests = [];
let allAlertRecipients = [];
let adminScheduleRows = new Map();
let adminScheduleRevisions = new Map();
let adminExpectedDeliveriesByDate = new Map();
let adminActiveScheduleByDate = new Map();
let adminCalendarStartDate = null;
let productionNeedsRows = [];
const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const eventCompanyOptions = ["Snackbar", "Hijnx", "Snackbar & Hijnx"];
const alertRecipientGroups = [
  {
    label: "Ordered Items and Receiving",
    options: [
      { value: "delivery_added", label: "Delivery Added" },
      { value: "delivery_scheduled", label: "Delivery Scheduled" },
      { value: "delivery_completed", label: "Delivery Completed" }
    ]
  },
  {
    label: "Daily Report",
    options: [
      { value: "daily_batch_age", label: "Working batch changes age color", detail: "Daily at 7 AM Central when a working batch turns yellow, orange, or red." }
    ]
  },
  {
    label: "Calendar & Schedule",
    options: [
      { value: "schedule_tomorrow", label: "Tomorrow’s scheduled batches", detail: "Daily at 3 PM Central when batches are scheduled for the next day." }
    ]
  },
  {
    label: "Bulk Inventory Locations",
    options: [
      { value: "bulk_expiration", label: "Inventory expiring within 7 days", detail: "Daily at 7 AM Central when active inventory is due to expire." },
      { value: "bulk_audit_findings", label: "Audit saved with findings", detail: "Sent when a saved audit includes a finding." }
    ]
  },
  {
    label: "Delivery Assignments",
    options: [
      { value: "delivery_assignment_added", label: "New delivery card", detail: "When a new card is saved or imported, with the driver and dispensary stops." },
      { value: "delivery_assignments_tomorrow", label: "Tomorrow’s deliveries", detail: "Daily at 3 PM Central when deliveries are scheduled for the next day." }
    ]
  },
  {
    label: "Other existing alerts",
    options: [
      { value: "recipe_published", label: "Recipe Published" },
      { value: "low_inventory", label: "Low Inventory" },
      { value: "task_assigned", label: "Task Assigned" },
      { value: "system_error", label: "System Error" }
    ]
  }
];
const alertRecipientLabels = new Map(alertRecipientGroups.flatMap(group =>
  group.options.map(option => [option.value, option.label])));
alertRecipientLabels.set("all", "All existing alert types");
const { hijnxBatchOptions, sbBatchOptions, batchChecklistItems, batchTaskTemplatesByItem,
  productionBatchItemAliases, nonProductionBatchItemNames, sbVapeBatchTaskTemplate } = ProductionCalendarConfig;

function getItemProductionCompany(item) {
  return String(item && item.production_company ? item.production_company : "").trim().toLowerCase();
}

function getProductionBatchOptions(type) {
  const company = type === "hijnx" ? "hijnx" : "snackbar";
  const baseOptions = type === "hijnx" ? hijnxBatchOptions : sbBatchOptions;
  const itemOptions = allItems
    .filter(item => shouldIncludeItemInProductionBatchOptions(item, company))
    .map(item => item.name)
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));

  return [...new Set([...baseOptions, ...itemOptions])];
}

function getAllProductionBatchOptions() {
  return [...new Set([
    ...getProductionBatchOptions("hijnx"),
    ...getProductionBatchOptions("sb")
  ])];
}

function itemHasAssignedTasks(item) {
  return Boolean(item && (itemTaskOptionsByItemId[String(item.id)] || []).length);
}

function getTemplateProductionCompany(itemName) {
  const template = batchTaskTemplatesByItem[itemName];
  if (!template) return "";
  return template === sbVapeBatchTaskTemplate ? "snackbar" : "hijnx";
}

function shouldIncludeItemInProductionBatchOptions(item, company) {
  const savedCompany = getItemProductionCompany(item);
  if (savedCompany) return savedCompany === company;

  const itemName = String(item && item.name ? item.name : "").trim();
  if (!itemName || nonProductionBatchItemNames.has(itemName)) return false;

  const templateCompany = getTemplateProductionCompany(itemName);
  if (templateCompany) return templateCompany === company;

  return itemHasAssignedTasks(item);
}

function showMessage(text, type = "") {
  const message = document.getElementById("message");
  message.textContent = text;
  message.className = type ? `message ${type}` : "message";
}

function formatProductionNeedValue(value, fallback = "-") {
  if (value === null || value === undefined || value === "") return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value);
  return number.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

function getProductionNeedClassName(status) {
  const key = String(status || "").toLowerCase();
  if (key.includes("critical")) return "critical";
  if (key.includes("below")) return "below-par";
  return "";
}

function renderProductionNeeds(rows = productionNeedsRows, metaText = "") {
  productionNeedsRows = Array.isArray(rows) ? rows : [];
  const list = document.getElementById("productionNeedsList");
  const meta = document.getElementById("productionNeedsMeta");
  if (!list || !meta) return;

  list.innerHTML = "";
  meta.textContent = metaText || (productionNeedsRows.length
    ? `${productionNeedsRows.length} SKU${productionNeedsRows.length === 1 ? "" : "s"} loaded`
    : "Upload a report to review needs beside the calendar.");

  if (!productionNeedsRows.length) {
    const empty = document.createElement("div");
    empty.className = "calendar-focus-empty";
    empty.textContent = "No production needs loaded.";
    list.appendChild(empty);
    return;
  }

  productionNeedsRows.forEach(row => {
    const card = document.createElement("article");
    card.className = `production-need-card ${getProductionNeedClassName(row.status)}`.trim();

    const sku = document.createElement("div");
    sku.className = "production-need-sku";
    sku.textContent = row.sku || "Unnamed SKU";
    card.appendChild(sku);

    const metrics = document.createElement("div");
    metrics.className = "production-need-metrics";
    [
      ["Projected", formatProductionNeedValue(row.projected)],
      ["Stockout", row.days_to_stockout === null || row.days_to_stockout === undefined ? "-" : `${formatProductionNeedValue(row.days_to_stockout)}d`],
      ["Batches", formatProductionNeedValue(row.batches_needed)]
    ].forEach(([labelText, valueText]) => {
      const metric = document.createElement("div");
      metric.className = "production-need-metric";

      const label = document.createElement("div");
      label.className = "production-need-label";
      label.textContent = labelText;
      metric.appendChild(label);

      const value = document.createElement("div");
      value.className = "production-need-value";
      value.textContent = valueText;
      metric.appendChild(value);

      metrics.appendChild(metric);
    });
    card.appendChild(metrics);
    list.appendChild(card);
  });
}

function getProductionNeedsMetaText(report) {
  const items = Array.isArray(report && report.items) ? report.items : [];
  if (!items.length) return "";

  const parts = [`${items.length} SKU${items.length === 1 ? "" : "s"} loaded`];
  if (report.file_name) parts.push(report.file_name);
  if (report.generated_at) parts.push(report.generated_at);
  if (report.uploaded_at) parts.push(`uploaded ${report.uploaded_at}`);
  return parts.join(" - ");
}

async function loadProductionNeedsReport() {
  const res = await adminFetch("/admin/production-needs/latest");
  if (!res.ok) {
    const text = await res.text();
    showMessage("Production needs load failed: " + text, "error");
    return;
  }

  const report = await res.json();
  renderProductionNeeds(report.items || [], getProductionNeedsMetaText(report));
}

function getAdminAccessRedirectPath() {
  const nextPath = `${window.location.pathname || "/admin.html"}${window.location.search || ""}`;
  return `/access?next=${encodeURIComponent(nextPath)}`;
}

function redirectToAdminAccess() {
  window.location.href = getAdminAccessRedirectPath();
}

function handleAdminAccessResponse(res) {
  if (res.status === 401 || res.status === 403 || res.redirected && res.url.includes("/access")) {
    redirectToAdminAccess();
    return true;
  }

  return false;
}

async function adminFetch(url, options = {}) {
  const res = await fetch(url, options);
  if (handleAdminAccessResponse(res)) {
    return new Response("Admin access code required", { status: 403 });
  }
  return res;
}

async function ensureAdminAccess() {
  try {
    const res = await fetch("/admin/database-status", {
      headers: { Accept: "application/json" },
      cache: "no-store"
    });

    if (handleAdminAccessResponse(res)) return false;
    if (!res.ok) {
      showMessage("Could not verify admin access. Try Refresh Data again.", "error");
      return false;
    }
    return true;
  } catch (err) {
    showMessage("Could not verify admin access: " + err.message, "error");
    return false;
  }
}

async function readAdminJson(url, failureMessage) {
  const res = await adminFetch(url, {
    headers: { Accept: "application/json" },
    cache: "no-store"
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || failureMessage || "Request failed.");
  }

  return res.json();
}

function fillSelect(select, options, placeholder = "") {
  select.innerHTML = "";

  if (placeholder) {
    const placeholderOption = document.createElement("option");
    placeholderOption.value = "";
    placeholderOption.text = placeholder;
    select.appendChild(placeholderOption);
  }

  options.forEach(optionData => {
    const option = document.createElement("option");
    option.value = String(optionData.value);
    option.text = optionData.text;
    select.appendChild(option);
  });
}

function getItemIdByName(itemName) {
  const item = allItems.find(option => option.name === itemName);
  return item ? String(item.id) : "";
}

function getTaskNameById(taskId) {
  const task = allTasks.find(option => String(option.id) === String(taskId));
  return task ? task.name : "";
}

function getAllowedTaskNamesForItem(itemName) {
  const itemId = getItemIdByName(itemName);
  if (!itemId) return allTasks.map(task => task.name);

  return (itemTaskOptionsByItemId[itemId] || [])
    .map(getTaskNameById)
    .filter(Boolean);
}

function fillTaskFilterOptions(selectedTask = document.getElementById("task_filter").value) {
  const itemName = document.getElementById("item_filter").value;
  const taskNames = getAllowedTaskNamesForItem(itemName);
  const options = taskNames.map(task => ({ value: task, text: task }));

  fillSelect(document.getElementById("task_filter"), options, "All Tasks");

  if (selectedTask && taskNames.includes(selectedTask)) {
    document.getElementById("task_filter").value = selectedTask;
  }
}

function fillReviewTaskOptions(itemId, selectedTaskId = document.getElementById("review_edit_task").value) {
  const allowedTaskIds = new Set((itemTaskOptionsByItemId[String(itemId)] || []).map(String));
  const taskOptions = allTasks
    .filter(task => allowedTaskIds.size === 0 || allowedTaskIds.has(String(task.id)))
    .map(task => ({ value: task.id, text: task.name }));

  fillSelect(document.getElementById("review_edit_task"), taskOptions);

  if (selectedTaskId && taskOptions.some(task => String(task.value) === String(selectedTaskId))) {
    document.getElementById("review_edit_task").value = String(selectedTaskId);
  }
}

function buildItemTaskOptionsByItemId(assignments) {
  const optionsByItemId = {};

  assignments.forEach(assignment => {
    const itemId = String(assignment.item_id);
    if (!optionsByItemId[itemId]) {
      optionsByItemId[itemId] = [];
    }
    optionsByItemId[itemId].push(assignment.task_id);
  });

  return optionsByItemId;
}

function getTaskName(taskId) {
  const task = allTasks.find(option => String(option.id) === String(taskId));
  return task ? task.name : "";
}

function normalizeTaskAverageReferenceName(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function getSelectText(select) {
  if (!select || !select.value) return "";
  const option = select.options[select.selectedIndex];
  return option ? option.text : "";
}

function setupAdminDispensaryLocations() {
  const datalist = document.getElementById("adminDispensaryLocations");
  if (!datalist) return;

  datalist.innerHTML = "";
  (window.dispensaryLocations || []).forEach(location => {
    const option = document.createElement("option");
    option.value = location;
    datalist.appendChild(option);
  });
}

function updateAdminDispensaryField() {
  const input = document.getElementById("edit_dispensary_name");
  const itemSelect = document.getElementById("edit_item");
  if (!input || !itemSelect) return;

  const isDeliveryOrder = getSelectText(itemSelect).toLowerCase() === "delivery order";
  input.style.display = isDeliveryOrder ? "" : "none";
  input.disabled = !isDeliveryOrder;
  if (!isDeliveryOrder) input.value = "";
}

async function loadLookups() {
  const [items, tasks, taskOptions,profiles] = await Promise.all([
    readAdminJson("/items", "Could not load items."),
    readAdminJson("/tasks", "Could not load tasks."),
    readAdminJson("/item-task-options", "Could not load item task options."),
    readAdminJson("/admin/standard-process-profiles", "Could not load standardized profiles.").catch(()=>[])
  ]);
  standardProfiles=profiles;

  allItems = items;
  allTasks = tasks;
  itemTaskOptionsByItemId = taskOptions;
  itemTaskManagementAssignments = Object.entries(taskOptions).flatMap(([itemId, taskIds]) =>
    taskIds.map(taskId => ({ item_id: Number(itemId), task_id: Number(taskId) }))
  );

  fillSelect(
    document.getElementById("item_filter"),
    allItems.map(item => ({ value: item.name, text: item.name })),
    "All Items"
  );

  fillSelect(
    document.getElementById("edit_item"),
    allItems.map(item => ({ value: item.id, text: item.name }))
  );
  document.getElementById("edit_item").onchange = updateAdminDispensaryField;

  fillSelect(
    document.getElementById("review_edit_item"),
    allItems.map(item => ({ value: item.id, text: item.name }))
  );
  document.getElementById("review_edit_item").onchange = () => {
    fillReviewTaskOptions(document.getElementById("review_edit_item").value);
  };

  fillSelect(
    document.getElementById("edit_task"),
    allTasks.map(task => ({ value: task.id, text: task.name }))
  );

  fillReviewTaskOptions(document.getElementById("review_edit_item").value);

  fillTaskFilterOptions();
  document.getElementById("item_filter").onchange = fillTaskFilterOptions;

  setupAdminDispensaryLocations();
  updateAdminDispensaryField();
}

function loadEmployeeSelects() {
  const names = window.employeeNames || [];
  ["employee_filter", "edit_employee", "review_edit_employee"].forEach(id => {
    const select = document.getElementById(id);
    const previous = select.value;
    const choices = id === "employee_filter"
      ? [...new Set([...names, ...allEntries.map(entry => entry.employee).filter(Boolean)])]
      : [...names];
    if (previous && !choices.includes(previous)) choices.push(previous);
    choices.sort((a, b) => a.localeCompare(b));
    fillSelect(select, choices.map(name => ({ value: name, text: name })), id === "employee_filter" ? "All Employees" : "");
    if (previous) select.value = previous;
  });
}

function selectEntryEmployee(id, name) {
  const select = document.getElementById(id);
  fillSelect(select, (window.employeeNames || []).map(value => ({ value, text: value })));
  if (name && !Array.from(select.options).some(option => option.value === name)) {
    select.add(new Option(name, name));
  }
  select.value = name;
}

let employeeChoicesBusy = false;
function renderEmployeeChoices(rows) {
  window.employeeNames = rows.filter(row => row.active !== 0).map(row => row.name);
  loadEmployeeSelects();
  const list = document.getElementById("employeeChoiceList");
  list.replaceChildren();
  if (!rows.length) list.textContent = "No employee choices. Add a name above.";
  rows.forEach(row => {
    const line = document.createElement("div");
    line.className = "controls";
    const label = document.createElement("span");
    label.textContent = row.active === 0 ? `${row.name} (retired)` : row.name;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = row.active === 0 ? "Reactivate" : "Retire";
    button.setAttribute("aria-label", `${button.textContent} employee choice ${row.name}`);
    button.onclick = () => saveEmployeeChoice(row.id, undefined, row.active === 0);
    if (row.active === 0) {
      line.append(label, button);
      list.appendChild(line);
      return;
    }
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "Edit Name";
    edit.setAttribute("aria-label", `Edit employee name ${row.name}`);
    edit.onclick = () => {
      if (employeeChoicesBusy) return;
      const form = document.createElement("form");
      form.className = "controls";
      const name = document.createElement("input");
      name.type = "text";
      name.value = row.name;
      name.maxLength = 100;
      name.required = true;
      name.setAttribute("aria-label", `New name for ${row.name}`);
      const save = document.createElement("button");
      save.type = "submit";
      save.textContent = "Save Name";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = "Cancel";
      cancel.onclick = () => { line.replaceChildren(label, edit, button); };
      form.onsubmit = event => { event.preventDefault(); saveEmployeeChoice(row.id, name.value); };
      form.append(name, save, cancel);
      line.replaceChildren(form);
      name.focus();
      name.select();
    };
    line.append(label, edit, button);
    list.appendChild(line);
  });
}

async function loadEmployeeChoices() {
  if (employeeChoicesBusy) return;
  try {
    const res = await adminFetch("/admin/employees");
    if (!res.ok) throw new Error(await res.text());
    renderEmployeeChoices(await res.json());
    document.getElementById("employeeChoiceStatus").textContent = "";
  } catch (err) {
    document.getElementById("employeeChoiceStatus").textContent = `Could not load names: ${err.message}`;
  }
}

async function saveEmployeeChoice(id, renamedName, reactivate = false) {
  if (employeeChoicesBusy) return;
  employeeChoicesBusy = true;
  const status = document.getElementById("employeeChoiceStatus");
  const input = document.getElementById("newEmployeeName");
  const buttons = [document.getElementById("addEmployeeChoice"), ...document.querySelectorAll("#employeeChoiceList button")];
  buttons.forEach(button => { button.disabled = true; });
  status.textContent = "Saving…";
  try {
    const res = await adminFetch(id ? `/admin/employees/${id}${reactivate ? "/reactivate" : ""}` : "/admin/employees", renamedName !== undefined
      ? { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: renamedName }) }
      : id ? { method: reactivate ? "POST" : "DELETE" }
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: input.value }) });
    if (!res.ok) throw new Error(await res.text());
    renderEmployeeChoices(await res.json());
    if (!id) input.value = "";
    status.textContent = renamedName !== undefined ? "Employee name updated. Past entries are preserved." : reactivate ? "Employee reactivated." : id ? "Employee retired. Past entries are preserved." : "Employee choice saved.";
  } catch (err) {
    status.textContent = `Could not save: ${err.message}`;
  } finally {
    employeeChoicesBusy = false;
    buttons.forEach(button => { button.disabled = false; });
  }
}

function secondsToHMS(sec) {
  const totalSeconds = Number(sec) || 0;
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
}

function parseHMSToSeconds(value) {
  if (!value.trim()) return null;

  const parts = value.trim().split(":").map(part => part.trim());
  if (parts.some(part => !/^\d+$/.test(part))) return null;

  if (parts.length === 1) {
    const seconds = Number(parts[0]);
    return Number.isFinite(seconds) ? seconds : null;
  }

  if (parts.length !== 2 && parts.length !== 3) return null;

  const numbers = parts.map(part => Number(part));
  if (numbers.some(number => !Number.isInteger(number) || number < 0)) return null;

  const [hours, minutes, seconds] =
    parts.length === 2 ? [0, numbers[0], numbers[1]] : numbers;

  if (minutes >= 60 || seconds >= 60) return null;
  return Math.floor((hours * 3600) + (minutes * 60) + seconds);
}

function csvValue(value) {
  const text = String(value ?? "");
  if (!/[",\n]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

function toIsoDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getTodayIsoDate() {
  return toIsoDate(new Date());
}

function toMonthValue(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

function addDays(date, days) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function dateOnly(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function isWeekend(date) {
  return date.getDay() === 0 || date.getDay() === 6;
}

const MAX_SCHEDULE_PROJECTION_DAYS = 366;

function normalizeScheduleDays(value) {
  const parsedDays = Number.parseInt(value, 10);
  if (!Number.isFinite(parsedDays)) return 1;
  return Math.min(MAX_SCHEDULE_PROJECTION_DAYS, Math.max(1, parsedDays));
}

function getTaskWorkDates(task,startDate){
  if(Array.isArray(task.workDates)&&task.workDates.length===task.days)return task.workDates.map(day=>dateOnly(new Date(day+'T00:00:00')));
  if(task.processKey&&task.days===1)return [startDate];
  return getProjectedWorkDates(startDate,task.days);
}

function getProjectedWorkDates(startDate, days) {
  const dates = [];
  let current = dateOnly(startDate);
  const safeDays = normalizeScheduleDays(days);

  while (dates.length < safeDays) {
    if (!isWeekend(current)) {
      dates.push(current);
    }

    current = addDays(current, 1);
  }

  return dates;
}

function isWeekendIsoDate(value) {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return date.getDay() === 0 || date.getDay() === 6;
}

function monthStart(monthValue) {
  const [year, month] = monthValue.split("-").map(Number);
  return new Date(year, month - 1, 1);
}

function monthGridStart(date) {
  return addDays(date, -date.getDay());
}

function startOfWeek(date) {
  const start = dateOnly(date);
  return addDays(start, -start.getDay());
}

function formatDisplayDate(isoDate) {
  const [year, month, day] = isoDate.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return `${date.getMonth() + 1}/${date.getDate()}/${date.getFullYear()}`;
}

function isIsoDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ""));
}

function normalizeBatchList(value) {
  if (Array.isArray(value)) {
    return value
      .map((item, index) => {
        if (item && typeof item === "object") {
          const checklist = item.checklist && typeof item.checklist === "object" ? item.checklist : {};
          return {
            batch_id: item.batch_id,
            processPlan:item.processPlan||null,legacyProductionHistory:item.legacyProductionHistory||null,
            legacyIndex: index,
            notes: Array.isArray(item.notes) ? item.notes : [],
            priority: [1, 2, 3].includes(item.priority) ? item.priority : 2,
            metrc_number: String(item.metrc_number || "").trim(),
            item: String(item.item || "").trim(),
            units: String(item.units || "").trim(),
            checklist: Object.fromEntries(
              batchChecklistItems.map(check => [check.key, Boolean(checklist[check.key])])
            )
          };
        }

        return {
          legacyIndex: index,
          item: String(item || "").trim(),
          units: "",
          checklist: {}
        };
      })
      .filter(batch => batch.item);
  }

  const singleValue = String(value || "").trim();
  return singleValue ? [{ legacyIndex: 0, item: singleValue, units: "", checklist: {} }] : [];
}

function normalizeManagedBatchList(value,payload) {
  const normalized=normalizeBatchList(value);
  if(!Array.isArray(value))return normalized;
  const tasks=[...(Array.isArray(payload.tasks)?payload.tasks:[]),...(Array.isArray(payload.processingTasks)?payload.processingTasks:[])];
  for(const batch of normalized){
    if(batch.processPlan||!batch.batch_id||!value[batch.legacyIndex]?.progressChecklistRequests?.sequence)continue;
    const linked=tasks.filter(task=>task?.batch_id===batch.batch_id&&task.batch_task_id);
    batch.adminTaskProgress={total:linked.length,completed:linked.filter(task=>task.completedDates?.length).length};
  }
  return normalized;
}

function isHHMM(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function hasValidOptionalEventTimes(event) {
  return event.times.every(time => {
    const hasStart = Boolean(time.start);
    const hasEnd = Boolean(time.end);
    return (!hasStart && !hasEnd) || (isHHMM(time.start) && isHHMM(time.end));
  });
}

function normalizeEventList(value) {
  if (!Array.isArray(value)) return [];

  return value
    .map(event => {
      const days = normalizeScheduleDays(event && event.days);
      const times = Array.isArray(event && event.times) ? event.times : [];

      return {
        ...(event && typeof event === "object" ? event : {}),
        date: String(event && event.date ? event.date : "").trim(),
        title: String(event && event.title ? event.title : "").trim(),
        days,
        times: Array.from({ length: days }, (_, index) => ({
          start: String(times[index] && times[index].start ? times[index].start : "").trim(),
          end: String(times[index] && times[index].end ? times[index].end : "").trim()
        })),
        location: String(event && event.location ? event.location : "").trim(),
        company: eventCompanyOptions.includes(event && event.company) ? event.company : ""
      };
    })
    .filter(event =>
      /^\d{4}-\d{2}-\d{2}$/.test(event.date) &&
      event.title &&
      event.location &&
      event.company &&
      hasValidOptionalEventTimes(event)
    );
}

function parseSchedulePayload(rawValue) {
  const empty = {
    batchHijnx: [],
    batchSb: [],
    events: [],
    tasks: [],
    testPickups: [],
    processingTasks: []
  };

  if (!rawValue) return empty;

  try {
    const parsed = JSON.parse(rawValue);
    if (parsed && !Array.isArray(parsed) && typeof parsed === "object") {
      return {
        ...parsed,
        batchHijnx: normalizeManagedBatchList(parsed.batchHijnx,parsed),
        batchSb: normalizeManagedBatchList(parsed.batchSb,parsed),
        events: normalizeEventList(parsed.events),
        tasks: Array.isArray(parsed.tasks)
          ? parsed.tasks
              .map(normalizeScheduleTask)
              .filter(task => task.text)
          : [],
        testPickups: normalizeTestPickups(parsed.testPickups),
        processingTasks: normalizeProcessingTasks(parsed.processingTasks)
      };
    }

    if (Array.isArray(parsed)) {
      return {
        ...empty,
        tasks: parsed
          .map(normalizeScheduleTask)
          .filter(task => task.text),
        testPickups: [],
        processingTasks: []
      };
    }
  } catch (err) {
    // Older saved calendar entries are plain newline-delimited text.
  }

  return {
    ...empty,
    tasks: String(rawValue)
      .split("\n")
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => ({ text: line, days: 1, totalHours: 0, assignments: [] })),
    testPickups: [],
    processingTasks: []
  };
}

function normalizeProcessingTasks(value) {
  if (!Array.isArray(value)) return [];

  return value
    .map(item => {
      if (item && typeof item === "object") {
        return normalizeScheduleTask(item);
      }

      return {
        text: String(item || "").trim(),
        days: 1,
        totalHours: 0,
        assignments: []
      };
    })
    .filter(task => task.text);
}

function normalizeTestPickups(value) {
  if (!Array.isArray(value)) return [];

  return value
    .map(pickup => ({
      time: String(pickup && pickup.time ? pickup.time : "").trim(),
      items: Array.isArray(pickup && pickup.items)
        ? pickup.items.map(item => String(item || "").trim()).filter(Boolean)
        : []
    }))
    .filter(pickup => /^([01]\d|2[0-3]):[0-5]\d$/.test(pickup.time) && pickup.items.length);
}

function normalizeScheduleAssignments(value, days) {
  if (!Array.isArray(value)) return [];

  return value
    .map(assignment => ({
      dayIndex: Math.max(0, Number.parseInt(assignment && assignment.dayIndex, 10) || 0),
      employee: String(assignment && assignment.employee ? assignment.employee : "").trim(),
      hours: Math.max(0, Number.parseFloat(assignment && assignment.hours) || 0)
    }))
    .filter(assignment => assignment.dayIndex < days && assignment.employee && assignment.hours > 0);
}

function normalizeScheduleTask(task) {
  if(typeof task==="string")task={text:task};
  const text = String(task && task.text ? task.text : "").trim();
  const item = String(task && task.item ? task.item : "").trim();
  const units = Math.max(0, Number.parseFloat(task && task.units) || 0);
  const days = normalizeScheduleDays(task && task.days);
  const totalHours = Math.max(0, Number.parseFloat(task && task.totalHours) || 0);
  const scheduleDate = isIsoDate(task && task.scheduleDate) ? task.scheduleDate : "";
  const sourceBatchKey = String(task && task.sourceBatchKey ? task.sourceBatchKey : "").trim();
  const sourceBatchLabel = String(task && task.sourceBatchLabel ? task.sourceBatchLabel : "").trim();
  const sourceTaskOrder = Number.parseInt(task && task.sourceTaskOrder, 10);
  const hoursOverridden = Boolean(task && task.hoursOverridden);
  const assignments = normalizeScheduleAssignments(task && task.assignments, days);
  const completedDates = Array.isArray(task && task.completedDates)
    ? task.completedDates.filter(isIsoDate)
    : [];
  const generatedTaskPlanned = Boolean(task && (
    task.generatedTaskPlanned ||
    totalHours > 0 ||
    assignments.length ||
    hoursOverridden
  ));

  return {
    ...task,
    ...FacilityTaskModel.metadata(task||{}),
    text,
    item,
    units,
    scheduleDate,
    days,
    totalHours,
    assignments,
    batch_id: task?.batch_id,
    batch_task_id: task?.batch_task_id,
    sourceBatchKey,
    sourceBatchLabel,
    sourceTaskOrder: Number.isFinite(sourceTaskOrder) ? sourceTaskOrder : null,
    autoGenerated: Boolean(task && task.autoGenerated),
    processKey:task?.processKey,requirementId:task?.requirementId,
    hoursOverridden,
    generatedTaskPlanned,
    completedDates
  };
}

function getTaskDisplayText(task) {
  return (task.facilityTask||task.taskType==="tasks"&&FacilityTaskModel.isFacility(task,task.taskType)) ? task.text : task.item ? `${task.item} - ${task.text}` : task.text;
}

function getScheduleTasks(rawValue) {
  return parseSchedulePayload(rawValue).tasks;
}

function formatTaskHours(value) {
  const hours = Number.parseFloat(value);
  if (!Number.isFinite(hours)) return "0 hrs";
  const rounded = Math.round(hours * 100) / 100;
  return `${rounded.toLocaleString(undefined, { maximumFractionDigits: 2 })} hr${rounded === 1 ? "" : "s"}`;
}

const batchTaskColors = [
  { background: "#eef5fb", border: "#2364aa", text: "#123c69" },
  { background: "#f1f8ea", border: "#5d9b45", text: "#24451c" },
  { background: "#fff5df", border: "#d08a1f", text: "#5a3a10" },
  { background: "#f5eefb", border: "#7a4fb0", text: "#3f285c" },
  { background: "#eef8f6", border: "#258579", text: "#174f48" },
  { background: "#fdeff2", border: "#c7556b", text: "#6c2635" }
];

function getBatchColorIndex(sourceBatchKey) {
  const key = String(sourceBatchKey || "");
  let total = 0;
  for (let index = 0; index < key.length; index += 1) {
    total = (total + key.charCodeAt(index) * (index + 1)) % batchTaskColors.length;
  }
  return total;
}

function getBatchColorKey(task) {
  if (!task) return "";
  const label = String(task.sourceBatchLabel || "").trim();
  if (label) return label;

  const key = getGeneratedSourceBatchBaseKey(task.sourceBatchKey);
  return key;
}

function getGeneratedSourceBatchBaseKey(sourceBatchKey) {
  const key = String(sourceBatchKey || "").trim();
  const parts = key.split(":");
  if (parts.length >= 5) {
    return parts.slice(0, 3).join(":");
  }
  return key;
}

function normalizeGeneratedTaskText(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function getGeneratedTaskCompletionKeys(task) {
  if (task?.batch_task_id) return [`id:${task.batch_task_id}`];
  if (!task || !task.sourceBatchKey || !task.text) return [];
  const baseKey = getGeneratedSourceBatchBaseKey(task.sourceBatchKey);
  const order = task.sourceTaskOrder === null || task.sourceTaskOrder === undefined ? "" : String(task.sourceTaskOrder);
  const text = normalizeGeneratedTaskText(task.text);
  const label = String(task.sourceBatchLabel || "").trim();

  return [
    `base:${baseKey}:order:${order}:text:${text}`,
    label ? `label:${label}:order:${order}:text:${text}` : ""
  ].filter(Boolean);
}

function getCompletedGeneratedTaskKeys(tasks) {
  return tasks.reduce((keys, task) => {
    if (taskWasCompleted(task)) {
      getGeneratedTaskCompletionKeys(task).forEach(key => keys.add(key));
    }
    return keys;
  }, new Set());
}

function generatedTaskWasCompleted(task, completedGeneratedTaskKeys) {
  if (taskWasCompleted(task)) return true;
  return getGeneratedTaskCompletionKeys(task).some(key => completedGeneratedTaskKeys.has(key));
}

function applyBatchTaskColor(element, task) {
  if (!task || !task.sourceBatchKey) return;
  const color = batchTaskColors[getBatchColorIndex(getBatchColorKey(task))];
  element.classList.add("batch-colored-task");
  element.style.setProperty("--batch-task-bg", color.background);
  element.style.setProperty("--batch-task-border", color.border);
  element.style.setProperty("--batch-task-text", color.text);
  element.title = task.sourceBatchLabel || "";
}

let adminCalendarCardsByDate=new Map(),adminCalendarCardsSequence=-1,calendarBatchOpenSequence=0;

function calendarBatchFromCard(card,raw){
  const payload=parseSchedulePayload(raw);
  const list=card.brand==='sb'?payload.batchSb:payload.batchHijnx;
  const index=card.permanent?list.findIndex(batch=>batch.batch_id===card.batchId):list.findIndex((batch,index)=>
    (batch.legacyIndex??index)===card.number-1&&batch.item===card.product);
  if(index<0)throw Error("The original production batch changed. Refresh the calendar.");
  const batch=list[index];
  return {...batch,batchType:card.brand,batchIndex:batch.legacyIndex??index,scheduleDate:card.cookDate,selectedDate:card.date,
    scheduledTasks:card.tasks,calendarCard:card};
}

async function openCalendarProductionCard(card){
  const sequence=++calendarBatchOpenSequence;
  try{
    const response=await adminFetch("/admin/outstanding-production/calendar-cards?from="+card.date+"&to="+card.date+(card.ownerOnly?"&ownerBatchId="+encodeURIComponent(card.batchId):""));
    if(!response.ok)throw Error("Scheduled task details are temporarily unavailable.");
    const {cards}=await response.json();
    const selected=cards.find(row=>row.batchId===card.batchId&&row.date===card.date);
    if(!selected)throw Error("This production assignment changed. Refresh the calendar.");
    const ownerResponse=await adminFetch("/schedule?from="+selected.cookDate+"&to="+selected.cookDate);
    if(!ownerResponse.ok)throw Error("Could not load the original batch.");
    const [owner]=await ownerResponse.json();
    if(!owner)throw Error("The original batch was not found.");
    const batch=calendarBatchFromCard(selected,owner.tasks);
    if(sequence===calendarBatchOpenSequence&&getActiveAdminTabName()==="calendar"){
      adminScheduleRows.set(owner.schedule_date,owner.tasks);adminScheduleRevisions.set(owner.schedule_date,owner.revision);
      renderCalendarBatchModal(batch);
    }
  }catch(error){if(sequence===calendarBatchOpenSequence)showMessage(error.message,"error");}
}

function appendCalendarCardRole(container,card){
  const role=document.createElement('small');role.className='calendar-production-card-role';
  if(!card.tasks.length){
    role.textContent=card.legacyAssignmentsArchived?'Legacy assignments archived · original batch retained':card.otherWorkDates?.length?'Original batch date · work scheduled elsewhere':card.completed?'Historical batch · no individual task dates':'Unscheduled production work · no task dates assigned';
    container.append(role);
    if(card.otherWorkDates?.length){
      const other=document.createElement('small');other.className='calendar-production-card-role';
      const dates=card.otherWorkDates.map(work=>formatDisplayDate(work.date));
      other.textContent='Work scheduled: '+dates.slice(0,3).join(', ')+(dates.length>3?' +'+(dates.length-3)+' more':'');
      container.append(other);
    }
  }else if(card.date!==card.cookDate){
    role.textContent='Assigned work · Batch date '+formatDisplayDate(card.cookDate);container.append(role);
  }else{
    role.textContent='Batch date · assigned work';container.append(role);
  }
  if(card.unscheduledTasks&&card.tasks.length){const unscheduled=document.createElement('small');unscheduled.className='calendar-production-card-role';unscheduled.textContent=card.unscheduledTasks+' additional processes need a date';container.append(unscheduled);}
  if(card.schedulingConflict){const review=document.createElement('small');review.className='calendar-production-card-role';review.textContent='Review scheduling · original dates '+card.originalWorkDates.join(', ');container.append(review);}
  if(card.profileReviewRequired){const review=document.createElement('small');review.className='calendar-production-card-role';review.textContent='Standard processes · provisional profile';container.append(review);}
}

function renderCalendarProductionCards(container,cards,{draggable=true}={}){
  container.replaceChildren();
  for(const card of cards){
    const item=document.createElement('article');item.className='admin-batch-item consolidated-production-card';
    item.dataset.calendarBatchId=card.batchId;item.dataset.calendarWorkDate=card.date;
    const open=()=>openCalendarProductionCard(card);
    const title=document.createElement('strong');title.textContent=card.product;
    const meta=document.createElement('small');meta.textContent=[card.quantity!=null?card.quantity+' '+(card.basis||'units'):null,
      card.brand==='hijnx'?'Hijnx':card.brand==='sb'?'SB':card.brand,card.number!=null?'Batch '+card.number:null].filter(Boolean).join(' · ');
    item.append(title,meta);
    window.LaborCalculationHistory?.mark(item,{itemId:card.itemId,product:card.product,batchId:card.batchId});
    appendCalendarCardRole(item,card);
    if(draggable&&card.movable&&card.permanent){
      setupCalendarEventDrag(item,{kind:'production-card',grouped:true,batch_id:card.batchId,
        sourceDate:card.cookDate,date:card.date,open});
    }else if(draggable&&card.movable!==false&&card.cookDate===card.date){
      setupCalendarEventDrag(item,{kind:'batch',grouped:true,batch_id:card.permanent?card.batchId:undefined,batchType:card.brand,
        batchIndex:card.number-1,item:card.product,sourceDate:card.cookDate,date:card.date,open});
    }else{
      if(draggable){item.classList.add('calendar-card-locked');
        const status=document.createElement('small');status.className='calendar-card-lock-status';status.textContent=card.completed?'Completed · locked':card.movable===false?'No unfinished work to move':'Scheduling unavailable';item.append(status);}
      item.addEventListener('click',event=>{event.stopPropagation();open();});
    }
    if(card.tasks.length){
      const list=document.createElement('ul');list.className='calendar-production-task-list';
      for(const task of card.tasks){
        const row=document.createElement('li');
        if(!isFutureCalendarBatch(card.date)){
          const indicator=document.createElement('span');indicator.className='calendar-task-indicator '+(task.completed?'complete':'open');
          indicator.textContent=task.completed?'✓':'○';indicator.setAttribute('aria-label',task.completed?'Completed':'Incomplete');row.append(indicator);
        }
        const name=document.createElement('span');name.textContent=task.name;row.append(name);if(task.plannedHours!=null){const planned=document.createElement('small');planned.className='calendar-task-planned-hours';planned.textContent=' · '+new Intl.NumberFormat(undefined,{maximumFractionDigits:2}).format(task.plannedHours)+' h';row.append(planned);}
        list.append(row);
      }
      item.append(list);
    }
    const view=document.createElement('button');view.type='button';view.className='calendar-view-batch';view.textContent='View Batch';
    view.onclick=event=>{event.stopPropagation();open();};item.append(view);container.append(item);
  }
}

function appendBatchList(container,payload,date){
  const list=document.createElement('div');list.className='admin-batch-list';
  list.dataset.productionCardDate=date;container.append(list);
  if(adminCalendarCardsSequence===adminCalendarLoadSequence)renderCalendarProductionCards(list,adminCalendarCardsByDate.get(date)||[]);
}

function getBatchProgress(batch) {
  const checklist = batch.checklist || {};
  const applicable=batch.processPlan?batchChecklistItems.filter(check=>batch.processPlan.processes.some(row=>row.key===check.key&&row.applicable)):batchChecklistItems;
  const completed = applicable.filter(check => checklist[check.key]).length+(batch.adminTaskProgress?.completed||0);
  const total=applicable.length+(batch.adminTaskProgress?.total||0);
  return {
    completed,
    total,
    percent: total ? Math.round((completed / total) * 100) : 0
  };
}

function getBatchStatusText(batch) {
  const progress = getBatchProgress(batch);
  if (progress.completed === 0) return "Not started";
  if (progress.completed === progress.total) return "Completed";
  return `${progress.percent}% complete`;
}

function isBatchInProgress(batch) {
  const progress = getBatchProgress(batch);
  return progress.completed < progress.total;
}

function getPayloadBatchesByKey(payload) {
  const batchesByKey = new Map();

  [
    ...payload.batchHijnx.map((batch, index) => ({ type: "hijnx", index, batch })),
    ...payload.batchSb.map((batch, index) => ({ type: "sb", index, batch }))
  ].forEach(({ type, index, batch }) => {
    if (batch.batch_id) batchesByKey.set(batch.batch_id, batch);
    batchesByKey.set(getGeneratedBatchKey(type, batch.legacyIndex ?? index, batch.item), batch);
  });

  return batchesByKey;
}

function taskWasCompletedOn(task, isoDate) {
  return (task.completedDates || []).includes(isoDate);
}

function taskWasCompleted(task) {
  return (task.completedDates || []).length > 0;
}

function standardProcessProjection(task,activeDate,completed){
  if(!task.processKey)return {neededHours:task.totalHours};
  if(Array.isArray(task.plannedLaborAllocations)){const allocation=task.plannedLaborAllocations.find(row=>row.date===activeDate);return {neededHours:allocation?allocation.seconds/3600:0,completed,completedAny:completed,processKey:task.processKey};}
  const dates=isIsoDate(task.scheduleDate)?getTaskWorkDates(task,dateOnly(new Date(task.scheduleDate+'T00:00:00'))):[];
  const index=dates.findIndex(day=>toIsoDate(day)===activeDate);
  const assigned=(task.assignments||[]).filter(row=>row.dayIndex===index).reduce((sum,row)=>sum+row.hours,0);
  const total=dates.length===1?task.totalHours:assigned;
  return {neededHours:total,completed,completedAny:completed,processKey:task.processKey};
}
function shouldShowGeneratedProcessingTask(task, activeDateIso, scheduleDate, batch, completedGeneratedTaskKeys) {
  if(task.processKey&&Array.isArray(task.plannedLaborAllocations))return task.plannedLaborAllocations.some(row=>row.date===activeDateIso);
  if(task.legacyArchivedDays?.length){
    const dates=getTaskWorkDates(task,dateOnly(new Date((task.scheduleDate||scheduleDate)+'T00:00:00')));
    if(dates.every((day,index)=>task.legacyArchivedDays.some(record=>record.dayIndex===index&&record.date===toIsoDate(day))))return false;
    if(task.legacyArchivedDays.some(record=>record.date===activeDateIso))return false;
  }
  if(task.processKey&&batch?.processPlan)return isIsoDate(task.scheduleDate)&&getTaskWorkDates(task,dateOnly(new Date(task.scheduleDate+'T00:00:00'))).some(day=>toIsoDate(day)===activeDateIso);
  const completedOnDate = taskWasCompletedOn(task, activeDateIso);
  const completedForBatch = generatedTaskWasCompleted(task, completedGeneratedTaskKeys);
  const isScheduledDay = activeDateIso === scheduleDate;
  const isToday = activeDateIso === getTodayIsoDate();

  return completedOnDate ||
    isScheduledDay ||
    (isToday && batch && isBatchInProgress(batch) && !completedForBatch);
}

function isFutureCalendarBatch(scheduledDate, now=new Date()) {
  const timeZone=document.body.dataset.appLocation==='NY'?'America/New_York':'America/Chicago';
  const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now).map(part=>[part.type,part.value]));
  return scheduledDate>parts.year+'-'+parts.month+'-'+parts.day;
}

async function editCalendarSourceDay(date,task,batchId){
  if(!adminScheduleRevisions.has(date)){
    const response=await adminFetch("/schedule?from="+date+"&to="+date);
    if(!response.ok){showMessage("Could not load the original calendar day.","error");return;}
    const [row]=await response.json();if(!row){showMessage("The original calendar day was not found.","error");return;}adminScheduleRows.set(date,row.tasks);adminScheduleRevisions.set(date,row.revision);
  }
  closeAdminCalendarDayFocus();editScheduleDay(date);
  if(task){const field=[...document.querySelectorAll("#scheduleEditor .schedule-task-row")].find(row=>row.dataset.batchId===batchId&&(row.dataset.requirementId===task.id||task.checklistIds.includes(row.dataset.batchTaskId)));
    if(field){field.classList.add("batch-planner-detail-open");field.querySelector(".schedule-task-date")?.focus();field.scrollIntoView({block:"center"});}
  }
}

function appendCalendarBatchSummary(container,batch,{includeName=true}={}) {
  const summary=document.createElement('div');
  summary.className='calendar-batch-summary';
  if(includeName){
    const name=document.createElement('b');name.textContent=batch.item||'Production batch';summary.append(name);
  }
  const date=document.createElement('span');date.textContent='Scheduled '+formatDisplayDate(batch.selectedDate||batch.scheduleDate);
  const quantity=document.createElement('span');quantity.textContent=batch.units?'Quantity: '+batch.units+' (unit unspecified)':'Quantity not set';
  summary.append(date,quantity);
  if(batch.selectedDate&&batch.selectedDate!==batch.scheduleDate){const cook=document.createElement('span');cook.textContent='Original cook date '+formatDisplayDate(batch.scheduleDate);summary.append(cook);}
  const forecast=document.createElement('span');forecast.hidden=true;summary.append(forecast);
  const edit=document.createElement('button');edit.type='button';edit.textContent='Edit Batch';
  edit.onclick=()=>editCalendarSourceDay(batch.scheduleDate);
  summary.append(edit);container.append(summary);
  if(batch.batch_id)globalThis.ProductionCardForecasts?.batchSummary(batch).then(result=>{
    if(!summary.isConnected||!result)return;
    if(batch.units&&result.unit)quantity.textContent='Quantity: '+batch.units+' '+result.unit;
    if(result.seconds!=null){
      forecast.textContent='Estimated batch labor: '+new Intl.NumberFormat(undefined,{maximumFractionDigits:2}).format(result.seconds/3600)+' person-hours';
      forecast.hidden=false;
    }
  }).catch(()=>{});
}

function appendCalendarBatchChecklist(container,batch) {
  const selected=batch.selectedDate||batch.scheduleDate;
  if(isFutureCalendarBatch(selected))return;
  const ids=[...new Set((batch.scheduledTasks||[]).flatMap(task=>task.checklistIds||[]))];
  appendCompletionReconciliation(container,administrativeBatchId(batch),async()=>{
    closeAdminCalendarDayFocus();await loadAdminCalendar();
  },true,'calendar-modal',ids,'Scheduled '+formatDisplayDate(selected));
}

function appendGeneratedTaskMove(container,batch,task,source,index){
  const edit=document.createElement("button");edit.type="button";edit.textContent="Reschedule Task · "+task.name+(task.generatedAssignments.length>1?" ("+(index+1)+")":"");
  const form=document.createElement("form");form.hidden=true;form.className="calendar-task-move-form";
  const label=document.createElement("label");label.textContent="Task start date";
  const date=document.createElement("input");date.type="date";date.required=true;date.value=source.startDate;label.append(date);
  const save=document.createElement("button");save.type="submit";save.textContent="Save Task Date";
  const status=document.createElement("p");status.setAttribute("role","status");form.append(label,save,status);
  edit.onclick=()=>{form.hidden=!form.hidden;if(!form.hidden)date.focus();};
  form.onsubmit=async event=>{
    event.preventDefault();if(save.disabled)return;
    save.disabled=true;
    try{
      const response=await adminFetch("/schedule?from="+batch.scheduleDate+"&to="+batch.scheduleDate);
      if(!response.ok)throw Error("Could not load the original cook day.");
      const [row]=await response.json();
      if(!row)throw Error("The original cook day no longer exists.");
      const payload=parseSchedulePayload(row.tasks);
      const current=[...payload.tasks,...payload.processingTasks].find(task=>task.batch_id===batch.batch_id&&task.batch_task_id===source.taskId);
      if(!current||(current.scheduleDate||batch.scheduleDate)!==source.startDate)throw Error("This task changed. Reopen the batch before moving it.");
      const saved=await adminFetch("/admin/schedule/generated-task-date",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({sourceDate:batch.scheduleDate,newDate:date.value,workDate:batch.selectedDate||source.startDate,batch_id:batch.batch_id,batch_task_id:source.taskId,base_revision:row.revision})});
      if(!saved.ok)throw Error(await saved.text());
      closeAdminCalendarDayFocus();await loadAdminCalendar();
    }catch(error){status.textContent=error.message;save.disabled=false;}
  };
  container.append(edit,form);
}

// A transition is an explicit administrative review. Legacy dates and recorded
// evidence are displayed for reference; none of their hours are carried into a new plan.
function renderStandardizedTransition(container,batchId,profileId=null,onSaved=()=>{}){
  const request=async(path,body)=>{
    const response=await adminFetch('/admin/production-process-transition/'+encodeURIComponent(batchId)+'/'+path,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const data=await response.json();if(!response.ok)throw Error(data.message||'Transition review unavailable.');return data;
  };
  const selection=document.createElement('select'),status=document.createElement('p'),review=document.createElement('div');
  selection.setAttribute('aria-label','Standardized product profile');container.replaceChildren(selection,status,review);
  const reason=document.createElement('input');reason.placeholder='Reason for transition';reason.setAttribute('aria-label','Transition reason');
  const preview=document.createElement('button');preview.type='button';preview.textContent='Review transition';
  container.append(reason,preview);
  const choices={};let plan;
  function draw(value){
    plan=value;review.replaceChildren();
    const history=document.createElement('details'),caption=document.createElement('summary');caption.textContent='Original task history ('+value.tasks.length+')';history.append(caption);
    for(const task of value.tasks){const row=document.createElement('p');row.textContent=task.text+' · '+(task.scheduleDate||'No assigned date')+' · '+((task.completedDates||[]).length?'Completed on '+task.completedDates.join(', '):'No completed dates recorded');history.append(row);}
    const checklist=document.createElement('p');checklist.textContent='Original checklist: '+Object.entries(value.checklist).filter(([,checked])=>checked).map(([key])=>key).join(', ');history.append(checklist);review.append(history);
    for(const line of value.rows.filter(row=>row.applicable)){
      const group=document.createElement('div');group.className='calendar-transition-process';
      const label=document.createElement('strong');label.textContent=line.name;
      const dateLabel=document.createElement('label');dateLabel.textContent='Schedule date (optional)';
      const day=document.createElement('input');day.type='date';day.value=choices[line.key]?.date||'';dateLabel.append(day);
      const completeLabel=document.createElement('label'),complete=document.createElement('input');complete.type='checkbox';complete.checked=choices[line.key]?.completed===true;
      completeLabel.append(complete,document.createTextNode(' Confirm already completed'));
      const evidence=document.createElement('input');evidence.placeholder='Describe confirmed completion evidence';evidence.value=choices[line.key]?.evidence||'';evidence.hidden=!complete.checked;
      const change=()=>{choices[line.key]={date:day.value,completed:complete.checked,evidence:evidence.value};evidence.hidden=!complete.checked;plan=null;approve.disabled=true;};
      day.onchange=complete.onchange=evidence.oninput=change;
      group.append(label,dateLabel,completeLabel,evidence);review.append(group);
    }
    const notes=document.createElement('p');notes.textContent=value.conflicts.join(' ')||'Original tasks, dates, completion evidence and forecasts will be retained. Standardized labor starts with no inherited hours.';review.append(notes);
    const approve=document.createElement('button');approve.type='button';approve.textContent='Approve reviewed transition';approve.disabled=!!value.conflicts.length;
    approve.onclick=async()=>{if(!plan||!reason.value.trim()){status.textContent='Enter a transition reason and review the current decisions.';return;}
      if(!confirm('Apply this reviewed transition to the selected batch? Original evidence will remain available.'))return;
      approve.disabled=true;try{await request('apply',{versionId:selection.value||null,decisions:choices,token:plan.token,confirmed:true,reason:reason.value,reviewer:'Administrator',requestId:crypto.randomUUID()});status.textContent='Transition saved.';onSaved();}
      catch(error){status.textContent=error.message;approve.disabled=false;}};
    review.append(approve);
  }
  preview.onclick=async()=>{try{status.textContent='';draw(await request('preview',{versionId:selection.value||null,decisions:choices}));}catch(error){status.textContent=error.message;}};
  selection.onchange=()=>{plan=null;Object.keys(choices).forEach(key=>delete choices[key]);review.replaceChildren();};
  (async()=>{
    const queueResponse=await adminFetch('/admin/production-process-transition/candidates');
    if(!queueResponse.ok)throw Error('Could not load transition review queue.');
    const entries=await queueResponse.json(),batch=entries.find(row=>row.id===batchId);
    if(!batch)throw Error('This batch no longer requires transition review.');
    const effective=[batch.date,getTodayIsoDate()].sort().at(-1);
    const profilesResponse=await adminFetch('/admin/standard-process-profiles?date='+effective);
    if(!profilesResponse.ok)throw Error('Could not load product profiles.');
    const profiles=(await profilesResponse.json()).filter(profile=>profile.name===getBatchTaskItemName(batch.product)||profile.id===profileId);
    if(!profiles.length&&!batch.provisional)selection.add(new Option('Unconfigured standard processes — profile review required',''));
    for(const profile of profiles)selection.add(new Option(profile.name+' · Published profile',profile.id));
    if(profileId&&profiles.some(profile=>profile.id===profileId))selection.value=profileId;
    if(!selection.options.length){status.textContent='Publish a standardized product profile before adopting this provisional batch.';preview.disabled=true;return;}
    preview.click();
  })().catch(error=>{status.textContent=error.message;preview.disabled=true;});
}

function appendCalendarBatchScheduling(container,batch){
  const tasks=batch.scheduledTasks||[];
  if(tasks.length){
    const list=document.createElement('ul');list.className='calendar-modal-scheduled-tasks';
    for(const task of tasks){const li=document.createElement('li'),name=document.createElement('span');name.textContent=task.name;li.append(name);if(task.plannedHours!=null){const planned=document.createElement('small');planned.textContent=' · '+formatTaskHours(task.plannedHours)+' planned';li.append(planned);}list.append(li);}
    container.append(list);
  }
  const scheduling=document.createElement('details'),title=document.createElement('summary');title.textContent='Scheduling actions';scheduling.append(title);
  const move=document.createElement('button');move.type='button';move.textContent='Move Cook';
  move.onclick=()=>{
    if(scheduleDaySavePending||document.getElementById('scheduleEditor').classList.contains('active')){showMessage('Save or cancel the open day editor before moving a cook.','error');return;}
    closeAdminCalendarDayFocus();
    if(batch.batch_id)globalThis.ProductionRescheduling?.mobile({sourceDate:batch.scheduleDate,batch_id:batch.batch_id});
    else editScheduleDay(batch.scheduleDate);
  };
  if(batch.batch_id)scheduling.append(move);
  for(const task of tasks){
    if(task.generated){
      const assignments=task.generatedAssignments||[];
      for(const [index,source] of assignments.entries()){
        if(source.completed)continue;
        if(batch.batch_id&&source.taskId)appendGeneratedTaskMove(scheduling,batch,task,source,index);
        else {const edit=document.createElement("button");edit.type="button";edit.textContent="Edit task date · "+task.name;edit.onclick=()=>editCalendarSourceDay(batch.scheduleDate,task,batch.batch_id);scheduling.append(edit);}
      }
    }
    for(const [index,allocation] of task.allocations.entries()){
      if(allocation.completed)continue;
      const moveTask=document.createElement('button');moveTask.type='button';moveTask.textContent='Move Task · '+task.name+(task.allocations.length>1?' ('+(index+1)+')':'');
      moveTask.onclick=async()=>{closeAdminCalendarDayFocus();try{await globalThis.OutstandingProduction.moveAllocation(allocation);}catch(error){showMessage(error.message,'error');}};
      scheduling.append(moveTask);
    }
  }
  if(scheduling.children.length>1)container.append(scheduling);
}

function renderCalendarBatchModal(batch) {
  const panel=document.getElementById('adminCalendarDayFocus');
  const title=document.getElementById('adminCalendarDayFocusTitle');
  const body=document.getElementById('adminCalendarDayFocusBody');
  panel.classList.add('calendar-batch-modal');
  title.textContent=batch.item||'Production batch';
  body.replaceChildren();
  appendCalendarBatchSummary(body,batch,{includeName:false});
  if(batch.batch_id&&batch.processPlan&&!batch.calendarCard?.completed){const schedule=document.createElement('button');schedule.type='button';schedule.className='planning-primary calendar-schedule-labor';schedule.textContent='Schedule Batch Labor';schedule.onclick=()=>{if(scheduleDaySavePending||document.getElementById('scheduleEditor').classList.contains('active')){showMessage('Save or cancel the open day editor before scheduling labor.','error');return;}window.BatchLaborPlanning.openBatch(batch.batch_id,batch.selectedDate||batch.scheduleDate,async()=>{closeAdminCalendarDayFocus();await loadAdminCalendar();});};body.append(schedule);}
  if(batch.processPlan)window.LaborCalculationHistory?.link(body,{itemId:batch.processPlan.itemId,product:batch.item,batchId:batch.batch_id});
  if(batch.calendarCard)appendCalendarCardRole(body,batch.calendarCard);
  appendCalendarBatchScheduling(body,batch);
  if(batch.legacyProductionHistory){
    appendLegacyProductionHistory(body,batch.legacyProductionHistory);
  }
  if(batch.batch_id&&batch.calendarCard?.profileReviewRequired){
    const transition=document.createElement('details'),heading=document.createElement('summary'),workspace=document.createElement('div');
    heading.textContent='Apply published product profile';transition.append(heading,workspace);
    transition.addEventListener('toggle',()=>{if(transition.open&&!workspace.children.length)renderStandardizedTransition(workspace,batch.batch_id,null,()=>{closeAdminCalendarDayFocus();loadAdminCalendar();});});
    body.append(transition);
  }
  appendCalendarBatchChecklist(body,batch);
  panel.hidden=false;
  panel.querySelector('button').focus();
}

function openCalendarBatchById(date,payload,id) {
  for(const [batchType,list] of [['hijnx',payload.batchHijnx],['sb',payload.batchSb]]){
    const batchIndex=list.findIndex(batch=>batch.batch_id===id);
    if(batchIndex>=0){
      openCalendarProductionCard({batchId:id,date,ownerOnly:true});
      return true;
    }
  }
  return false;
}

function appendBatchDetail(container, batch) {
  const item = document.createElement("div");
  item.className = "calendar-focus-item";

  const title = document.createElement("b");
  title.className = "calendar-focus-batch-name";
  title.textContent = batch.item || "Production batch";
  item.appendChild(title);

  const units = document.createElement("span");
  units.className = "calendar-focus-batch-units";
  units.textContent = batch.units ? `${batch.units} units` : "Units not set";
  item.appendChild(units);

  appendActiveProductionChecklist(item,batch,true);
  window.ProductionEvidence?.appendProgress(item, batch, true);
  globalThis.ProductionCardForecasts?.append(item,batch);
  container.appendChild(item);
}

function appendEventList(container, events, draggable = false) {
  if (!events.length) return;

  const eventList = document.createElement("div");
  eventList.className = "admin-event-list";

  events.forEach(event => {
    const item = document.createElement("div");
    item.className = "admin-event-item";
    if (draggable && event.id && event.sourceDate) setupCalendarEventDrag(item, event);
    const timeText = event.start && event.end ? ` ${event.start}-${event.end}` : "";
    item.textContent = `${event.title}${timeText} - ${event.location} - ${event.company}`;
    eventList.appendChild(item);
  });

  container.appendChild(eventList);
}

function buildAdminEventsByDate(rows, visibleStart, visibleEnd) {
  const eventsByDate = new Map();
  const rangeStart = dateOnly(visibleStart);
  const rangeEnd = dateOnly(visibleEnd);

  rows.forEach(row => {
    const payload = parseSchedulePayload(row.tasks);
    payload.events.forEach(event => {
      const [year, month, day] = event.date.split("-").map(Number);
      const eventStart = new Date(year, month - 1, day);

      for (let index = 0; index < event.days; index += 1) {
        const eventDate = addDays(eventStart, index);
        if (eventDate < rangeStart || eventDate > rangeEnd) continue;

        const isoDate = toIsoDate(eventDate);
        if (!eventsByDate.has(isoDate)) {
          eventsByDate.set(isoDate, []);
        }

        const time = event.times[index] || { start: "", end: "" };
        eventsByDate.get(isoDate).push({
          ...event,
          title: event.title,
          start: time.start,
          end: time.end,
          location: event.location,
          company: event.company
        });
      }
    });
  });

  return eventsByDate;
}

function buildAdminProjectedTasksByDate(rows, visibleStart, visibleEnd, taskSelector = payload => payload.tasks) {
  const tasksByDate = new Map();
  const rangeStart = dateOnly(visibleStart);
  const rangeEnd = dateOnly(visibleEnd);
  const rangeStartIso = toIsoDate(rangeStart);
  const rangeEndIso = toIsoDate(rangeEnd);

  rows.forEach(row => {
    const [year, month, day] = row.schedule_date.split("-").map(Number);
    const rowStartDate = new Date(year, month - 1, day);
    const payload = parseSchedulePayload(row.tasks);
    const batchesByKey = getPayloadBatchesByKey(payload);

    const selectedTasks = taskSelector(payload);
    const taskType = selectedTasks === payload.processingTasks ? "processingTasks" : "tasks";
    const tasksForProjection = taskType === "processingTasks"
      ? getProcessingTasksWithGeneratedBatchFallback(payload, row)
      : selectedTasks;
    const completedGeneratedTaskKeys = taskType === "processingTasks"
      ? getCompletedGeneratedTaskKeys(tasksForProjection)
      : new Set();

    tasksForProjection.forEach((task, taskIndex) => {
      if((task.facilityTask||task.facilityEmployeeId||task.facilityEmployee)&&FacilityTaskModel.isFacility(task,taskType)){
        FacilityTasks.project(task,row,taskIndex,createProjectedTask,(day,projected)=>{if(day<rangeStartIso||day>rangeEndIso)return;if(!tasksByDate.has(day))tasksByDate.set(day,[]);tasksByDate.get(day).push(projected);});return;
      }
      if (taskType === "processingTasks" && task.autoGenerated && task.sourceBatchKey) {
        const sourceBatchKey = getGeneratedSourceBatchBaseKey(task.sourceBatchKey);
        const batch = task.batch_id ? batchesByKey.get(task.batch_id)
          : batchesByKey.get(sourceBatchKey) || batchesByKey.get(getBatchColorKey(task));
        for (
          let activeDate = rangeStart;
          activeDate <= rangeEnd;
          activeDate = addDays(activeDate, 1)
        ) {
          const activeDateIso = toIsoDate(activeDate);
          if (!task.processKey && activeDateIso < row.schedule_date) continue;

          const completedForBatch = task.processKey&&batch?.processPlan?Boolean(batch.checklist?.[task.processKey]):generatedTaskWasCompleted(task, completedGeneratedTaskKeys);
          const shouldShow = shouldShowGeneratedProcessingTask(task, activeDateIso, row.schedule_date, batch, completedGeneratedTaskKeys);

          if (!shouldShow) continue;
          if (!tasksByDate.has(activeDateIso)) {
            tasksByDate.set(activeDateIso, []);
          }
          tasksByDate.get(activeDateIso).push(createProjectedTask(task, row, taskType, taskIndex, activeDateIso, 0, {
            ...standardProcessProjection(task,activeDateIso,completedForBatch),
            remainingHours: completedForBatch ? 0 : standardProcessProjection(task,activeDateIso,completedForBatch).neededHours
          }));
        }
        return;
      }

      let remainingHours = task.totalHours;
      const startDate = isIsoDate(task.scheduleDate)
        ? dateOnly(new Date(`${task.scheduleDate}T00:00:00`))
        : rowStartDate;
      const workDates = getTaskWorkDates(task,startDate);

      workDates.forEach((activeDate, dayIndex) => {
        if(task.legacyArchivedDays?.some(record=>record.dayIndex===dayIndex&&record.date===toIsoDate(activeDate))) {
          remainingHours=Math.max(0,remainingHours-(task.assignments||[]).filter(row=>row.dayIndex===dayIndex).reduce((sum,row)=>sum+row.hours,0));return;
        }
        const dayAssignments = (task.assignments || [])
          .filter(assignment => assignment.dayIndex === dayIndex);
        const projectedTasks = [];

        if (task.totalHours > 0 && dayAssignments.length) {
          dayAssignments.forEach(assignment => {
            const appliedHours = Math.min(remainingHours, assignment.hours);
            remainingHours = Math.max(0, remainingHours - assignment.hours);
            if (appliedHours <= 0) return;

            projectedTasks.push({
              ...createProjectedTask(task, row, taskType, taskIndex, toIsoDate(activeDate), dayIndex),
              employee: assignment.employee,
              hours: appliedHours,
              remainingHours
            });
          });
        } else if (task.totalHours > 0) {
          projectedTasks.push(createProjectedTask(task, row, taskType, taskIndex, toIsoDate(activeDate), dayIndex, { remainingHours }));
        } else {
          projectedTasks.push(createProjectedTask(task, row, taskType, taskIndex, toIsoDate(activeDate), dayIndex));
        }

        if (activeDate < rangeStart || activeDate > rangeEnd) return;

        const isoDate = toIsoDate(activeDate);
        if (isoDate < rangeStartIso || isoDate > rangeEndIso) return;
        if (!tasksByDate.has(isoDate)) {
          tasksByDate.set(isoDate, []);
        }
        tasksByDate.get(isoDate).push(...projectedTasks);
      });
    });
  });

  return tasksByDate;
}

function getProcessingTasksWithGeneratedBatchFallback(payload) {
  // Historical definitions are reference data. Calendar work comes only from persisted assignments.
  return [...payload.processingTasks];
}

function buildAdminActiveScheduleByDate(rows, visibleStart, visibleEnd) {
  const activeSchedule = new Map();
  const rangeStart = dateOnly(visibleStart);
  const rangeEnd = dateOnly(visibleEnd);

  for (let date = rangeStart; date <= rangeEnd; date = addDays(date, 1)) {
    activeSchedule.set(toIsoDate(date), {
      batchHijnx: [],
      batchSb: [],
      events: [],
      tasks: [],
      testPickups: [],
      processingTasks: []
    });
  }

  rows.forEach(row => {
    const [year, month, day] = row.schedule_date.split("-").map(Number);
    const rowStartDate = new Date(year, month - 1, day);
    const payload = parseSchedulePayload(row.tasks);
    const batchesByKey = getPayloadBatchesByKey(payload);

    if (activeSchedule.has(row.schedule_date)) {
      const scheduleDay = activeSchedule.get(row.schedule_date);
      scheduleDay.batchHijnx = payload.batchHijnx;
      scheduleDay.batchSb = payload.batchSb;
      scheduleDay.testPickups = payload.testPickups;
    }

    payload.events.forEach(event => {
      const [eventYear, eventMonth, eventDay] = event.date.split("-").map(Number);
      const eventStart = new Date(eventYear, eventMonth - 1, eventDay);

      for (let index = 0; index < event.days; index += 1) {
        const eventDate = addDays(eventStart, index);
        if (eventDate < rangeStart || eventDate > rangeEnd) continue;

        const isoDate = toIsoDate(eventDate);
        if (!activeSchedule.has(isoDate)) {
          activeSchedule.set(isoDate, { batchHijnx: [], batchSb: [], events: [], tasks: [], testPickups: [], processingTasks: [] });
        }

        const time = event.times[index] || { start: "", end: "" };
        activeSchedule.get(isoDate).events.push({
          ...event,
          sourceDate: row.schedule_date,
          title: event.title,
          start: time.start,
          end: time.end,
          location: event.location,
          company: event.company
        });
      }
    });

    [
      { tasks: payload.tasks, taskType: "tasks" },
      { tasks: getProcessingTasksWithGeneratedBatchFallback(payload, row), taskType: "processingTasks" }
    ].forEach(({ tasks, taskType }) => {
      const completedGeneratedTaskKeys = taskType === "processingTasks"
        ? getCompletedGeneratedTaskKeys(tasks)
        : new Set();

      tasks.forEach((task, taskIndex) => {
        if((task.facilityTask||task.facilityEmployeeId||task.facilityEmployee)&&FacilityTaskModel.isFacility(task,taskType)){
          FacilityTasks.project(task,row,taskIndex,createProjectedTask,(day,projected)=>{const active=new Date(day+"T00:00:00");if(active<rangeStart||active>rangeEnd)return;if(!activeSchedule.has(day))activeSchedule.set(day,{batchHijnx:[],batchSb:[],events:[],tasks:[],testPickups:[],processingTasks:[]});activeSchedule.get(day).tasks.push(projected);});return;
        }
        if (taskType === "processingTasks" && task.autoGenerated && task.sourceBatchKey) {
          const sourceBatchKey = getGeneratedSourceBatchBaseKey(task.sourceBatchKey);
          const batch = task.batch_id ? batchesByKey.get(task.batch_id)
          : batchesByKey.get(sourceBatchKey) || batchesByKey.get(getBatchColorKey(task));
          for (
            let activeDate = rangeStart;
            activeDate <= rangeEnd;
            activeDate = addDays(activeDate, 1)
          ) {
            const activeDateIso = toIsoDate(activeDate);
            if (!task.processKey && activeDateIso < row.schedule_date) continue;

            const completedForBatch = task.processKey&&batch?.processPlan?Boolean(batch.checklist?.[task.processKey]):generatedTaskWasCompleted(task, completedGeneratedTaskKeys);
            const shouldShow = shouldShowGeneratedProcessingTask(task, activeDateIso, row.schedule_date, batch, completedGeneratedTaskKeys);

            if (!shouldShow) continue;
            if (!activeSchedule.has(activeDateIso)) {
              activeSchedule.set(activeDateIso, { batchHijnx: [], batchSb: [], events: [], tasks: [], testPickups: [], processingTasks: [] });
            }
            activeSchedule.get(activeDateIso).processingTasks.push(createProjectedTask(task, row, taskType, taskIndex, activeDateIso, 0, {
              ...standardProcessProjection(task,activeDateIso,completedForBatch),
              remainingHours: completedForBatch ? 0 : standardProcessProjection(task,activeDateIso,completedForBatch).neededHours
            }));
          }
          return;
        }

        let remainingHours = task.totalHours;
        const startDate = isIsoDate(task.scheduleDate)
          ? dateOnly(new Date(`${task.scheduleDate}T00:00:00`))
          : rowStartDate;
        const workDates = getTaskWorkDates(task,startDate);

        workDates.forEach((activeDate, dayIndex) => {
        if(task.legacyArchivedDays?.some(record=>record.dayIndex===dayIndex&&record.date===toIsoDate(activeDate))) {
          remainingHours=Math.max(0,remainingHours-(task.assignments||[]).filter(row=>row.dayIndex===dayIndex).reduce((sum,row)=>sum+row.hours,0));return;
        }
          const dayAssignments = (task.assignments || [])
            .filter(assignment => assignment.dayIndex === dayIndex);
          const projectedTasks = [];

          if (task.totalHours > 0 && dayAssignments.length) {
            dayAssignments.forEach(assignment => {
              const appliedHours = Math.min(remainingHours, assignment.hours);
              remainingHours = Math.max(0, remainingHours - assignment.hours);
              if (appliedHours <= 0) return;

              projectedTasks.push({
                ...createProjectedTask(task, row, taskType, taskIndex, toIsoDate(activeDate), dayIndex),
                employee: assignment.employee,
                hours: appliedHours,
                remainingHours
              });
            });
          } else if (task.totalHours > 0) {
            projectedTasks.push(createProjectedTask(task, row, taskType, taskIndex, toIsoDate(activeDate), dayIndex, { remainingHours }));
          } else {
            projectedTasks.push(createProjectedTask(task, row, taskType, taskIndex, toIsoDate(activeDate), dayIndex));
          }

          if (activeDate < rangeStart || activeDate > rangeEnd) return;

          const isoDate = toIsoDate(activeDate);
          if (!activeSchedule.has(isoDate)) {
            activeSchedule.set(isoDate, { batchHijnx: [], batchSb: [], events: [], tasks: [], testPickups: [], processingTasks: [] });
          }
          activeSchedule.get(isoDate)[taskType].push(...projectedTasks);
        });
      });
    });
  });

  return activeSchedule;
}

function appendTestPickupList(container, payload) {
  if (!payload.testPickups.length) return;

  const pickupList = document.createElement("div");
  pickupList.className = "admin-test-pickup-list";

  payload.testPickups.forEach(pickup => {
    const item = document.createElement("div");
    item.className = "admin-test-pickup";
    item.textContent = `Test Pick Up ${pickup.time}: ${pickup.items.join(", ")}`;
    pickupList.appendChild(item);
  });

  container.appendChild(pickupList);
}

function appendProcessingTaskList(container, processingTasks, className = "calendar-processing-tasks") {
  if (!processingTasks.length) return;

  const wrapper = document.createElement("div");
  wrapper.className = className;

  const heading = document.createElement("div");
  heading.className = "calendar-processing-heading";
  heading.textContent = "Processing Tasks";
  wrapper.appendChild(heading);

  const list = document.createElement("ol");
  list.className = "calendar-processing-task-list";

  groupDailyTaskAssignments(processingTasks).forEach(task => {
    const item = document.createElement("li");
    item.className = "calendar-processing-task";
    applyBatchTaskColor(item, task);
    item.textContent = task.assignedHours > 0
      ? `${getTaskDisplayText(task)} - ${formatTaskHours(task.assignedHours)}`
      : task.legacyDays > 1
        ? `${getTaskDisplayText(task)} - ${task.legacyDays} days`
        : getTaskDisplayText(task);
    list.appendChild(item);
  });

  wrapper.appendChild(list);
  container.appendChild(wrapper);
}

function buildAdminExpectedDeliveriesByDate(items, visibleStart, visibleEnd) {
  const deliveriesByDate = new Map();
  const rangeStartIso = toIsoDate(visibleStart);
  const rangeEndIso = toIsoDate(visibleEnd);

  items.forEach(item => {
    const isReceived = Boolean(item.received_date);
    const deliveryDate = isReceived ? item.received_date : item.expected_delivery_date;
    if (!deliveryDate || Number(item.import_needs_delivery_date)) return;
    if (deliveryDate < rangeStartIso || deliveryDate > rangeEndIso) return;

    if (!deliveriesByDate.has(deliveryDate)) {
      deliveriesByDate.set(deliveryDate, []);
    }

    deliveriesByDate.get(deliveryDate).push({
      ...item,
      calendar_delivery_status: isReceived ? "Delivered" : "Expected"
    });
  });

  return deliveriesByDate;
}

function appendAdminExpectedDeliveries(container, deliveries) {
  if (!deliveries.length) return;

  const section = document.createElement("div");
  section.className = "admin-calendar-deliveries";

  const groups = [
    ["Expected", deliveries.filter(delivery => delivery.calendar_delivery_status !== "Delivered")],
    ["Delivered", deliveries.filter(delivery => delivery.calendar_delivery_status === "Delivered")]
  ];

  groups.forEach(([label, group]) => {
    if (!group.length) return;

    const heading = document.createElement("div");
    heading.className = "admin-calendar-delivery-heading";
    heading.textContent = `${label} Deliveries`;
    section.appendChild(heading);

    group.forEach(delivery => {
      const item = document.createElement("div");
      item.className = "admin-calendar-delivery";
      item.textContent = `${delivery.standard_item_name || delivery.item_name} - QTY ${delivery.package_qty}`;
      section.appendChild(item);
    });
  });

  container.appendChild(section);
}

function getBatchRows(type) {
  return document.getElementById(type === "hijnx" ? "batchHijnxRows" : "batchSbRows");
}

function getProductionItemForBatchName(batchName) {
  const name = String(batchName || "").trim();
  if (!name) return null;

  const aliasName = productionBatchItemAliases[name] || name;
  const directMatch = allItems.find(item => item.name === name) ||
    allItems.find(item => item.name === aliasName) ||
    null;
  if (directMatch) return directMatch;

  const normalizeBatchName = value => String(value || "")
    .toLowerCase()
    .replace(/\b(\d+)\s*(?:pk|pack|pieces?|pcs|units?|chunks?)\b/g, "$1")
    .replace(/\b(?:hijnx|snackbar|edible|gummy|rso|vape|pen|beverage|space|chunk|chunks|og)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
  const normalizedNames = new Set([normalizeBatchName(name), normalizeBatchName(aliasName)]);
  return allItems.find(item =>
    [item.name, item.common_name, item.distru_name, item.alternate_names]
      .some(candidate => candidate && normalizedNames.has(normalizeBatchName(candidate)))
  ) || null;
}

function getProductionItemBatchSize(batchName) {
  const item = getProductionItemForBatchName(batchName);
  const batchSize = Number(item && item.batch_size);
  return Number.isFinite(batchSize) && batchSize > 0 ? batchSize : 0;
}

function getBatchTaskItemName(batchItem) {
  return productionBatchItemAliases[batchItem] || batchItem;
}

function getAssignedBatchTaskTemplate(itemName) {
  const itemId = getItemIdByName(itemName);
  if (!itemId) return [];

  return (itemTaskOptionsByItemId[itemId] || [])
    .map((taskId, index) => ({
      order: index + 1,
      task: getTaskNameById(taskId)
    }))
    .filter(templateTask => templateTask.task);
}

function getBatchTaskTemplate(batchItem) {
  const itemName = getBatchTaskItemName(batchItem);
  return batchTaskTemplatesByItem[itemName] || getAssignedBatchTaskTemplate(itemName);
}

function getGeneratedBatchKey(batchType, batchIndex, batchItem) {
  return `${batchType}:${batchIndex}:${batchItem}`;
}

function getGeneratedProcessingRows() {
  return Array.from(document.querySelectorAll("#processingTaskRows .schedule-task-row.batch-generated-task"));
}

function markGeneratedTaskPlanned(row) {
  if (row && row.dataset.autoGenerated === "true") {
    row.dataset.generatedTaskPlanned = "true";
  }
}

function getFirstPlannerAssignment(row) {
  return row.querySelector(".schedule-assignment-row");
}

function ensurePlannerAssignment(row) {
  let assignment = getFirstPlannerAssignment(row);
  if (!assignment) {
    addScheduleAssignment(row, {
      dayIndex: 0,
      employee: "Open",
      hours: Number.parseFloat(row.querySelector(".schedule-task-hours").value) || 0
    });
    assignment = getFirstPlannerAssignment(row);
  }
  return assignment;
}

function setPlannerAssignment(row, employeeValue, hoursValue) {
  markGeneratedTaskPlanned(row);
  const assignment = ensurePlannerAssignment(row);
  assignment.querySelector(".schedule-assignment-day").value = "0";
  assignment.querySelector(".schedule-assignment-employee").value = employeeValue;
  assignment.querySelector(".schedule-assignment-hours").value = hoursValue;
  updateScheduleTaskRemaining(row);
}

function createBatchPlannerField(labelText, control) {
  const field = document.createElement("div");
  field.className = "batch-plan-field";

  const label = document.createElement("label");
  label.textContent = labelText;
  field.appendChild(label);
  field.appendChild(control);

  return field;
}

function renderBatchTaskPlanner() {
  const planner = document.getElementById("batchTaskPlanner");
  if (!planner) return;

  const generatedRows = getGeneratedProcessingRows();
  planner.innerHTML = "";
  planner.hidden = !generatedRows.length;
  if (!generatedRows.length) return;

  const rowsByBatch = new Map();
  generatedRows.forEach(row => {
    const batchLabel = row.dataset.sourceBatchLabel || "Generated batch";
    if (!rowsByBatch.has(batchLabel)) rowsByBatch.set(batchLabel, []);
    rowsByBatch.get(batchLabel).push(row);
  });

  rowsByBatch.forEach((rows, batchLabel) => {
    rows.sort((a, b) =>
      (Number.parseInt(a.dataset.sourceTaskOrder, 10) || 0) - (Number.parseInt(b.dataset.sourceTaskOrder, 10) || 0)
    );

    const card = document.createElement("section");
    card.className = "batch-plan-card";

    const heading = document.createElement("h5");
    heading.textContent = batchLabel;
    card.appendChild(heading);

    rows.forEach(row => {
      const taskLine = document.createElement("div");
      taskLine.className = "batch-plan-task";

      const itemName = row.querySelector(".schedule-task-item").value;
      const taskName = row.querySelector(".schedule-task-input").value;
      const units = Number.parseFloat(row.querySelector(".schedule-task-units").value) || 0;
      const assignment = getFirstPlannerAssignment(row);

      const title = document.createElement("div");
      title.className = "batch-plan-task-title";
      const taskLabel = document.createElement("b");
      taskLabel.textContent = taskName || "Generated task";
      title.appendChild(taskLabel);
      const taskMeta = document.createElement("span");
      taskMeta.textContent = `${itemName || "No item"}${units ? ` - ${units.toLocaleString()} units` : ""}`;
      title.appendChild(taskMeta);
      taskLine.appendChild(title);

      const hoursInput = document.createElement("input");
      hoursInput.type = "number";
      hoursInput.min = "0";
      hoursInput.step = "0.25";
      hoursInput.value = row.querySelector(".schedule-task-hours").value || "";
      hoursInput.addEventListener("input", () => {
        row.querySelector(".schedule-task-hours").value = hoursInput.value;
        row.dataset.hoursOverridden = "true";
        markGeneratedTaskPlanned(row);
        const currentAssignment = getFirstPlannerAssignment(row);
        if (currentAssignment) {
          currentAssignment.querySelector(".schedule-assignment-hours").value = hoursInput.value;
        }
        updateScheduleTaskRemaining(row);
      });
      taskLine.appendChild(createBatchPlannerField("Hours", hoursInput));

      const employeeInput = createEmployeeInput(assignment ? assignment.querySelector(".schedule-assignment-employee").value : "Open");
      employeeInput.addEventListener("input", () => {
        const assignedHours = row.querySelector(".schedule-task-hours").value || "";
        markGeneratedTaskPlanned(row);
        setPlannerAssignment(row, employeeInput.value, assignedHours);
      });
      taskLine.appendChild(createBatchPlannerField("Person", employeeInput));

      const detailButton = document.createElement("button");
      detailButton.type = "button";
      detailButton.textContent = row.classList.contains("batch-planner-detail-open") ? "Hide Details" : "Details";
      detailButton.addEventListener("click", () => {
        row.classList.toggle("batch-planner-detail-open");
        detailButton.textContent = row.classList.contains("batch-planner-detail-open") ? "Hide Details" : "Details";
      });
      taskLine.appendChild(detailButton);

      card.appendChild(taskLine);
    });

    planner.appendChild(card);
  });
}

function refreshBatchRows(type) {
  const rows = getBatchRows(type).querySelectorAll(".batch-row");
  rows.forEach((row, index) => {
    row.querySelector(".batch-order").textContent = `${index + 1}.`;
    row.querySelector(".batch-action-up").disabled = index === 0;
    row.querySelector(".batch-action-down").disabled = index === rows.length - 1;
  });
}

let batchDraftSequence = 0;
let standardProfiles=[],calendarEditorProfiles=null;
function addBatchEntry(type, value = "", unitsValue = "") {
  const rows = getBatchRows(type);
  const row = document.createElement("div");
  row.className = "batch-row";
  row.dataset.batchId = value?.batch_id || "";
  row.dataset.processPlan=JSON.stringify(value?.processPlan||null);
  row.dataset.legacyIndex = value?.legacyIndex ?? "";
  row.dataset.editorBatchKey = row.dataset.batchId || `draft:${++batchDraftSequence}`;
  if (row.dataset.legacyIndex !== "") row.dataset.originalBatchKey = getGeneratedBatchKey(type, value.legacyIndex, value.item);
  row.dataset.batchNotes = JSON.stringify(value && Array.isArray(value.notes) ? value.notes : []);
  row.dataset.priority = value && [1, 2, 3].includes(value.priority) ? String(value.priority) : "2";
  row.dataset.metrcNumber = value && typeof value === "object" ? String(value.metrc_number || "") : "";

  const batchValue = value && typeof value === "object" ? value.item : value;
  const batchUnits = value && typeof value === "object" ? value.units : unitsValue;
  const batchChecklist = value && typeof value === "object" && value.checklist ? value.checklist : {};

  const header = document.createElement("div");
  header.className = "batch-row-header";
  const order = document.createElement("span");
  order.className = "batch-order";
  header.appendChild(order);
  row.appendChild(header);

  const input = document.createElement("select");
  input.className = "batch-input";
  input.setAttribute("aria-label", "Production item");

  const options = getProductionBatchOptions(type);
  const blankOption = document.createElement("option");
  blankOption.value = "";
  blankOption.text = type === "hijnx" ? "Select Hijnx batch" : "Select SB batch";
  input.appendChild(blankOption);

  options.forEach(optionValue => {
    const option = document.createElement("option");
    option.value = optionValue;
    option.text = optionValue;
    input.appendChild(option);
  });

  if (batchValue && !options.includes(batchValue)) {
    const existingOption = document.createElement("option");
    existingOption.value = batchValue;
    existingOption.text = batchValue;
    input.appendChild(existingOption);
  }

  input.value = batchValue;
  input.addEventListener("change", () => {
    const importedBatchSize = getProductionItemBatchSize(input.value);
    units.value = importedBatchSize ? String(importedBatchSize) : "";
    units.dataset.batchSizeAutofilled = importedBatchSize ? "true" : "false";
    syncGeneratedBatchTasksFromBatches();
  });
  row.appendChild(input);

  const units = document.createElement("input");
  units.type = "number";
  units.className = "batch-units";
  units.setAttribute("aria-label", "Batch quantity");
  units.min = "0";
  units.step = "1";
  units.placeholder = "Units";
  const savedUnits = Number(batchUnits) > 0 ? batchUnits : "";
  const initialBatchSize = savedUnits ? 0 : getProductionItemBatchSize(batchValue);
  units.value = savedUnits || (initialBatchSize ? String(initialBatchSize) : "");
  units.dataset.batchSizeAutofilled = initialBatchSize ? "true" : "false";
  units.addEventListener("input", () => {
    units.dataset.batchSizeAutofilled = "false";
    syncGeneratedBatchTasksFromBatches();
  });
  row.appendChild(units);

  const checklist = document.createElement("div");
  checklist.className = "batch-checklist";
  batchChecklistItems.forEach(check => {
    const label = document.createElement("label");
    label.className = "batch-checklist-item";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "batch-checklist-input";
    checkbox.dataset.checkKey = check.key;
    checkbox.checked = Boolean(batchChecklist[check.key]);
    if(value?.processPlan){checkbox.disabled=true;if(!value.processPlan.processes.some(process=>process.key===check.key&&process.applicable))label.title='Not Applicable';}

    label.appendChild(checkbox);
    label.append(document.createTextNode(check.label));
    checklist.appendChild(label);
  });
  row.appendChild(checklist);

  function batchAction(kind, icon, label, description) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "batch-action batch-action-" + kind;
    button.setAttribute("aria-label", label);
    button.title = description;
    const glyph = document.createElement("span");
    glyph.setAttribute("aria-hidden", "true");
    glyph.textContent = icon;
    button.appendChild(glyph);
    return button;
  }
  const removeButton = batchAction("remove", "×", "Remove batch", "Remove this batch from the edited day (Save Day to confirm)");
  removeButton.addEventListener("click", () => {
    if (input.value && !window.confirm(`Remove ${input.value} from this day? Changes take effect when you save the day.`)) return;
    const batchId = row.dataset.batchId;
    const draftKey = row.dataset.editorBatchKey;
    getGeneratedProcessingRows().forEach(taskRow => {
      if (taskRow.dataset.editorBatchKey === draftKey || (batchId && taskRow.dataset.batchId === batchId)) taskRow.remove();
    });
    row.remove();
    if (!rows.children.length) {
      addBatchEntry(type);
      syncGeneratedBatchTasksFromBatches();
      return;
    }
    refreshBatchRows(type);
    syncGeneratedBatchTasksFromBatches();
  });
  const actions = document.createElement("div");
  actions.className = "batch-row-actions";
  actions.setAttribute("role", "group");
  actions.setAttribute("aria-label", "Batch actions");

  for (const [kind, icon, label, direction] of [["up", "↑", "Move batch up", "previousElementSibling"], ["down", "↓", "Move batch down", "nextElementSibling"]]) {
    const move = batchAction(kind, icon, label, label + " within this production section");
    move.addEventListener("click", () => {
      const sibling = row[direction];
      if (!sibling) return;
      if (direction === "previousElementSibling") rows.insertBefore(row, sibling);
      else rows.insertBefore(sibling, row);
      refreshBatchRows(type);
      syncGeneratedBatchTasksFromBatches();
    });
    actions.appendChild(move);
  }
  actions.appendChild(removeButton);
  header.appendChild(actions);
  globalThis.ProductionCardForecasts?.editor(row,input,units,type);
  rows.appendChild(row);
  refreshBatchRows(type);
  return input;
}

function populateBatchRows(type, values) {
  const rows = getBatchRows(type);
  rows.innerHTML = "";

  if (!values.length) {
    addBatchEntry(type);
    return;
  }

  values.forEach(value => addBatchEntry(type, value));
}

function getBatchValues(type) {
  return Array.from(getBatchRows(type).querySelectorAll(".batch-row"))
    .map(row => ({
      batch_id: row.dataset.batchId || undefined,
      processPlan:JSON.parse(row.dataset.processPlan||'null'),
      _legacyIndex: row.dataset.legacyIndex ? Number(row.dataset.legacyIndex) : undefined,
      _newBatch: !row.dataset.batchId && !row.dataset.legacyIndex || undefined,
      notes: JSON.parse(row.dataset.batchNotes || "[]"),
      priority: [1, 2, 3].includes(Number(row.dataset.priority)) ? Number(row.dataset.priority) : 2,
      metrc_number: row.dataset.metrcNumber || "",
      item: row.querySelector(".batch-input").value.trim(),
      units: row.querySelector(".batch-units").value.trim(),
      checklist: Object.fromEntries(
        Array.from(row.querySelectorAll(".batch-checklist-input"))
          .map(input => [input.dataset.checkKey, input.checked])
      )
    }))
    .filter(batch => batch.item);
}

function syncGeneratedBatchTasksFromBatches() {
  const processingRows = document.getElementById("processingTaskRows");
  if (!processingRows) return;

  const existingGeneratedTasks = getProcessingTaskValues().filter(task => task.autoGenerated);
  const keptTasks = new Set();
  const activeEditorKeys = new Set(),newEditorKeys=new Set();
  processingRows.querySelectorAll(".schedule-task-row.batch-generated-task").forEach(row => row.remove());

  const batchRows = [
    ...["hijnx", "sb"].flatMap(type => Array.from(getBatchRows(type).querySelectorAll(".batch-row"))
      .filter(row => row.querySelector(".batch-input").value.trim()).map((row, index) => ({ type, index, row })))
  ];

  batchRows.forEach(({ type, index, row }) => {
    const batchItem = row.querySelector(".batch-input").value.trim();
    const batchUnits = Math.max(0, Number.parseFloat(row.querySelector(".batch-units").value) || 0);
    if (!batchItem) return;
    activeEditorKeys.add(row.dataset.editorBatchKey);

    const itemName = getBatchTaskItemName(batchItem);
    const pinned=JSON.parse(row.dataset.processPlan||'null');
    const isNew=!row.dataset.batchId&&!row.dataset.legacyIndex;
    if(isNew)newEditorKeys.add(row.dataset.editorBatchKey);
    const profile=pinned||(isNew?(calendarEditorProfiles||standardProfiles).find(profile=>profile.name===itemName):null);
    const defaults=['Cooking','Post Cooking Processing','Packaging','Sealed','Counted','Final Count in METRC'];
    const keys=['cooking','postCookingProcessing','packaging','sealed','counted','finalCountEnteredMetrc'];
    if(isNew&&row.querySelectorAll)for(const checkbox of row.querySelectorAll('.batch-checklist-input')){
      checkbox.disabled=true;const applicable=!profile||profile.processes.some(process=>process.key===checkbox.dataset.checkKey&&process.applicable);
      checkbox.checked=!applicable;checkbox.closest('label').title=applicable?'Confirmed after saving the batch':'Not Applicable';
    }
    const belongs=task=>task.editorBatchKey?task.editorBatchKey===row.dataset.editorBatchKey:
      task.batch_id?task.batch_id===row.dataset.batchId:row.dataset.originalBatchKey&&getGeneratedSourceBatchBaseKey(task.sourceBatchKey)===row.dataset.originalBatchKey;
    const template=profile?profile.processes.filter(process=>process.applicable).map(process=>({task:process.name,order:keys.indexOf(process.key)+1,processKey:process.key,requirementId:process.id})):
      isNew?defaults.map((task,index)=>({task,order:index+1,processKey:keys[index]})):
      existingGeneratedTasks.filter(belongs).map(task=>({task:task.text,order:task.sourceTaskOrder,processKey:task.processKey,requirementId:task.requirementId}));
    if (!template.length) return;

    const sourceBatchLabel = `${type === "hijnx" ? "Hijnx" : "SB"} batch ${index + 1}: ${batchItem}`;

    template
      .slice()
      .sort((a, b) => a.order - b.order || a.task.localeCompare(b.task))
      .forEach(templateTask => {
        const sourceBatchKey = getGeneratedBatchKey(type, index, batchItem);
        const matches = existingGeneratedTasks.filter(task => {
          const belongs = task.editorBatchKey ? task.editorBatchKey === row.dataset.editorBatchKey
            : task.batch_id ? task.batch_id === row.dataset.batchId
            : row.dataset.originalBatchKey && getGeneratedSourceBatchBaseKey(task.sourceBatchKey) === row.dataset.originalBatchKey;
          return belongs && (!isNew||task.item===itemName) && task.text === templateTask.task &&
            (task.sourceTaskOrder === templateTask.order || (task.sourceTaskOrder == null &&
              template.filter(step => step.task === task.text).length === 1));
        });
        if (matches.length > 1) return;
        const existingTask = matches[0];
        if (existingTask) keptTasks.add(existingTask);
        const generatedTaskPlanned = Boolean(existingTask && (
          existingTask.totalHours > 0 ||
          (existingTask.assignments || []).length ||
          existingTask.hoursOverridden
        ));
        const preserveHours = Boolean(existingTask && generatedTaskPlanned);
        const taskValue = {
          item: itemName,
          text: templateTask.task,
          processKey:templateTask.processKey,requirementId:templateTask.requirementId,
          units: batchUnits,
          scheduleDate: existingTask ? existingTask.scheduleDate||"" : document.getElementById("schedule_edit_date").value || "",
          totalHours: preserveHours ? existingTask.totalHours : 0,
          days: existingTask ? existingTask.days : 1,
          assignments: existingTask ? existingTask.assignments : [],
          autoGenerated: true,
          batch_id: existingTask && !existingTask.batch_id ? undefined : row.dataset.batchId || undefined,
          batch_task_id: existingTask?.batch_task_id,
          editorBatchKey: row.dataset.editorBatchKey,
          sourceBatchKey,
          sourceBatchLabel,
          sourceTaskOrder: templateTask.order,
          hoursOverridden: Boolean(preserveHours),
          generatedTaskPlanned,
          workDates:existingTask?.workDates,
          legacyArchivedDays:existingTask?.legacyArchivedDays,
          completedDates: existingTask ? existingTask.completedDates : []
        };
        const taskSelect = addScheduleTask(taskValue, taskValue.days, "processingTaskRows");
        const taskRow = taskSelect.closest(".schedule-task-row");

      });
  });

  for (const task of existingGeneratedTasks) {
    if (keptTasks.has(task) || (task.editorBatchKey && (!activeEditorKeys.has(task.editorBatchKey)||newEditorKeys.has(task.editorBatchKey)))) continue;
    addScheduleTask(task, task.days, "processingTaskRows");
  }
  renderBatchTaskPlanner();
}

function refreshEventRows() {
  document.querySelectorAll(".event-row").forEach((row, index) => {
    const label = row.querySelector(".event-row-number");
    if (label) label.textContent = `Event ${index + 1}`;
  });
}

function setupHHMMInput(input) {
  input.inputMode = "numeric";
  input.maxLength = 5;
  input.pattern = "([01]\\d|2[0-3]):[0-5]\\d";
  input.placeholder = "00:00";
  input.title = "Enter time as HH:MM";
  input.addEventListener("input", () => {
    input.value = input.value
      .replace(/[^\d:]/g, "")
      .replace(/^(\d{2})(\d)/, "$1:$2")
      .slice(0, 5);
  });
  input.addEventListener("blur", () => {
    input.value = normalizeHHMMInput(input.value);
  });
}

function normalizeHHMMInput(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  const digits = text.replace(/\D/g, "");

  if (/^\d{1,2}:\d{2}$/.test(text)) {
    const [hour, minute] = text.split(":");
    return `${hour.padStart(2, "0")}:${minute}`;
  }

  if (/^\d{3,4}$/.test(digits)) {
    const padded = digits.padStart(4, "0");
    return `${padded.slice(0, 2)}:${padded.slice(2)}`;
  }

  return text;
}

function renderEventTimeRows(row, times = []) {
  const container = row.querySelector(".event-day-times");
  const days = Math.max(1, Number.parseInt(row.querySelector(".event-days").value, 10) || 1);
  container.innerHTML = "";

  for (let index = 0; index < days; index += 1) {
    const time = times[index] || {};
    const timeRow = document.createElement("div");
    timeRow.className = "event-day-time-row";

    const label = document.createElement("span");
    label.textContent = `Day ${index + 1}`;
    timeRow.appendChild(label);

    const start = document.createElement("input");
    start.type = "text";
    start.className = "event-start-time";
    start.value = time.start || "";
    setupHHMMInput(start);
    timeRow.appendChild(start);

    const end = document.createElement("input");
    end.type = "text";
    end.className = "event-end-time";
    end.value = time.end || "";
    setupHHMMInput(end);
    timeRow.appendChild(end);

    container.appendChild(timeRow);
  }
}

function addEventEntry(value = {}) {
  const rows = document.getElementById("eventRows");
  const row = document.createElement("div");
  row.className = "event-row";
  row.eventMetadata = value && typeof value === "object" ? { ...value } : {};

  const heading = document.createElement("b");
  heading.className = "event-row-number";
  row.appendChild(heading);

  const grid = document.createElement("div");
  grid.className = "event-row-grid";

  const dateInput = document.createElement("input");
  dateInput.type = "date";
  dateInput.className = "event-date";
  dateInput.value = value.date || document.getElementById("schedule_edit_date").value || toIsoDate(new Date());
  grid.appendChild(createOrderField("Date", dateInput));

  const title = document.createElement("input");
  title.type = "text";
  title.className = "event-title";
  title.value = value.title || "";
  grid.appendChild(createOrderField("Event Title", title));

  const days = document.createElement("input");
  days.type = "number";
  days.className = "event-days";
  days.min = "1";
  days.step = "1";
  days.value = String(Math.max(1, Number.parseInt(value.days, 10) || 1));
  days.addEventListener("input", () => renderEventTimeRows(row, getEventTimesFromRow(row)));
  grid.appendChild(createOrderField("Length of Days", days));

  const location = document.createElement("input");
  location.type = "text";
  location.className = "event-location";
  location.value = value.location || "";
  grid.appendChild(createOrderField("Location", location));

  const company = document.createElement("select");
  company.className = "event-company";
  const blankOption = document.createElement("option");
  blankOption.value = "";
  blankOption.text = "Company Participating";
  company.appendChild(blankOption);
  eventCompanyOptions.forEach(optionValue => {
    const option = document.createElement("option");
    option.value = optionValue;
    option.text = optionValue;
    company.appendChild(option);
  });
  company.value = value.company || "";
  grid.appendChild(createOrderField("Company Participating", company));

  const removeButton = document.createElement("button");
  removeButton.type = "button";
  removeButton.textContent = "Remove";
  removeButton.addEventListener("click", () => {
    row.remove();
    refreshEventRows();
  });
  grid.appendChild(removeButton);

  row.appendChild(grid);

  const timeContainer = document.createElement("div");
  timeContainer.className = "event-day-times";
  row.appendChild(timeContainer);

  rows.appendChild(row);
  renderEventTimeRows(row, value.times || []);
  refreshEventRows();
  return title;
}

function populateEventRows(events) {
  const rows = document.getElementById("eventRows");
  rows.innerHTML = "";
  events.forEach(event => addEventEntry(event));
}

function getEventTimesFromRow(row) {
  return Array.from(row.querySelectorAll(".event-day-time-row")).map(timeRow => ({
    start: normalizeHHMMInput(timeRow.querySelector(".event-start-time").value),
    end: normalizeHHMMInput(timeRow.querySelector(".event-end-time").value)
  }));
}

function getEventValues() {
  return Array.from(document.querySelectorAll(".event-row"))
    .map(row => ({
      ...(row.eventMetadata || {}),
      date: row.querySelector(".event-date").value,
      title: row.querySelector(".event-title").value.trim(),
      days: Math.max(1, Number.parseInt(row.querySelector(".event-days").value, 10) || 1),
      times: getEventTimesFromRow(row),
      location: row.querySelector(".event-location").value.trim(),
      company: row.querySelector(".event-company").value
    }))
    .filter(event => event.title || event.location || event.company || event.times.some(time => time.start || time.end));
}

function validateEvents(events) {
  const invalid = events.find(event =>
    !event.date ||
    !event.title ||
    !event.location ||
    !event.company ||
    event.times.length !== event.days ||
    !hasValidOptionalEventTimes(event)
  );

  if (invalid) {
    throw new Error("Each Event needs a date, title, location, company, and valid HH:MM start/end times when times are entered.");
  }
}

function appendOrderedTaskList(container, tasks, className) {
  const lines = Array.isArray(tasks) ? tasks : getScheduleTasks(tasks);
  if (!lines.length) return;

  const list = document.createElement("ol");
  list.className = className;

  lines.forEach(task => {
    const item = document.createElement("li");
    applyBatchTaskColor(item, task);
    const parts = [getTaskDisplayText(task)];
    if (task.employee && task.hours) {
      parts.push(`${task.employee}: ${formatTaskHours(task.hours)}`);
    } else if (task.totalHours) {
      parts.push(`${formatTaskHours(task.remainingHours)} remaining`);
    } else if (task.days > 1) {
      parts.push(`${task.days} days`);
    }
    if (task.employee && Number.isFinite(task.remainingHours)) {
      parts.push(`${formatTaskHours(task.remainingHours)} left`);
    }
    item.textContent = parts.join(" - ");
    list.appendChild(item);
  });

  container.appendChild(list);
}

function groupDailyTaskAssignments(tasks) {
  const groups = new Map();

  tasks.forEach(task => {
    const generatedCompletionKeys = getGeneratedTaskCompletionKeys(task);
    const generatedTaskKey = task.taskType === "processingTasks" && generatedCompletionKeys.length
      ? `${task.taskType}\n${task.sourceScheduleDate || ""}\n${generatedCompletionKeys.find(key => key.startsWith("label:")) || generatedCompletionKeys[0]}`
      : "";
    const key = generatedTaskKey || `${task.taskType || ""}\n${task.sourceScheduleDate || ""}\n${task.sourceTaskIndex ?? ""}\n${task.sourceBatchKey || ""}\n${task.item || ""}\n${task.text}`;
    if (!groups.has(key)) {
      groups.set(key, {
        ...FacilityTaskModel.metadata(task,task.activeDate),
        facilityActualHours:task.facilityActualHours??null,
        item: task.item || "",
        text: task.text,
        taskType: task.taskType || "tasks",
        sourceScheduleDate: task.sourceScheduleDate || "",
        sourceRevision:task.sourceRevision,
        sourceTaskIndex: Number.isInteger(task.sourceTaskIndex) ? task.sourceTaskIndex : null,
        activeDate: task.activeDate || "",
        batch_id: task.batch_id,
        batch_task_id: task.batch_task_id,
        sourceBatchKey: task.sourceBatchKey || "",
        sourceBatchLabel: task.sourceBatchLabel || "",
        assignedHours: 0,
        neededHours: 0,
        remainingHours: task.remainingHours,
        people: new Map(),
        legacyDays: task.days || 1,
        completed: Boolean(task.completed),
        completedAny: Boolean(task.completedAny),
        taskCount: 0,
        completedCount: 0
      });
    }

    const group = groups.get(key);
    group.taskCount += 1;
    group.completedAny = group.completedAny || Boolean(task.completedAny);
    if (task.completed) group.completedCount += 1;
    group.completed = group.completed || Boolean(task.completed);
    if (task.completed && Number.isInteger(task.sourceTaskIndex)) {
      group.sourceTaskIndex = task.sourceTaskIndex;
    }
    if (task.hours) {
      group.assignedHours += task.hours;
    }
    if (task.neededHours) {
      group.neededHours += task.neededHours;
    }
    if (Number.isFinite(task.remainingHours)) {
      group.remainingHours = task.remainingHours;
    }
    if (task.employee && task.hours) {
      group.people.set(task.employee, (group.people.get(task.employee) || 0) + task.hours);
    }
  });

  return Array.from(groups.values());
}

function createProjectedTask(task, row, taskType, taskIndex, activeDate, dayIndex, overrides = {}) {
  return {
    ...FacilityTaskModel.metadata(task,activeDate),
    item: task.item,
    text: task.text,
    days: task.days,
    totalHours: task.totalHours,
    neededHours: task.totalHours,
    units: task.units,
    scheduleDate: task.scheduleDate,
    workDates:task.workDates,
    batch_id: task.batch_id,
    batch_task_id: task.batch_task_id,
    sourceBatchKey: task.sourceBatchKey,
    sourceBatchLabel: task.sourceBatchLabel,
    sourceTaskOrder: task.sourceTaskOrder,
    sourceScheduleDate: row.schedule_date,
    sourceRevision:row.revision,
    sourceTaskIndex: taskIndex,
    taskType,
    activeDate,
    dayIndex,
    completed: (task.completedDates || []).includes(activeDate),
    completedAny: taskWasCompleted(task),
    ...overrides
  };
}

async function toggleScheduleTaskCompletion(task, completed, checkbox) {
  if (!task.sourceScheduleDate || !task.activeDate || !Number.isInteger(task.sourceTaskIndex)) return;

  checkbox.disabled = true;
  const previous = !completed;

  try {
    const res = await adminFetch("/schedule/task-completion", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceDate: task.sourceScheduleDate,
        activeDate: task.activeDate,
        taskType: task.taskType || "tasks",
        taskIndex: task.sourceTaskIndex,
        task: {
          item: task.item,
          text: task.text,
          units: task.units,
          scheduleDate: task.scheduleDate || task.sourceScheduleDate,
          totalHours: task.totalHours,
          days: task.days,
          assignments: [],
          autoGenerated: Boolean(task.sourceBatchKey),
          batch_id: task.batch_id,
          batch_task_id: task.batch_task_id,
          sourceBatchKey: task.sourceBatchKey,
          sourceBatchLabel: task.sourceBatchLabel,
          sourceTaskOrder: task.sourceTaskOrder,
          completedDates: []
        },
        completed
      })
    });

    if (!res.ok) throw new Error(await res.text());
    const saved = await res.json();
    await loadAdminCalendar();
    if (saved.checklistEvidencePending) showMessage("Task completion saved. Checklist evidence needs administrator review.", "error");
  } catch (err) {
    checkbox.checked = previous;
    checkbox.closest(".calendar-focus-item")?.classList.toggle("task-completed", previous);
    showMessage(err.message || "Could not update task completion.", "error");
  } finally {
    checkbox.disabled = false;
  }
}

function appendTaskCompletionControl(item, task) {
  if(FacilityTaskModel.isFacility(task,task.taskType)){FacilityTasks.activity(item,task,async()=>{await loadAdminCalendar();});return;}
  if (!task.sourceScheduleDate || !task.activeDate || !Number.isInteger(task.sourceTaskIndex)) return;

  const label = document.createElement("label");
  label.className = "task-completion-control";

  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = Boolean(task.completed);
  if(task.processKey){checkbox.disabled=true;label.title="Confirm this process through the Production Checklist.";}
  checkbox.addEventListener("change", () => {
    item.classList.toggle("task-completed", checkbox.checked);
    toggleScheduleTaskCompletion(task, checkbox.checked, checkbox);
  });

  label.appendChild(checkbox);
  label.append(document.createTextNode("Completed"));
  item.appendChild(label);
  item.classList.toggle("task-completed", checkbox.checked);
}

function appendCalendarTaskSummary(container, tasks, className, title="Facility Tasks") {
  const lines = Array.isArray(tasks) ? tasks : getScheduleTasks(tasks);
  if (!lines.length) return;

  const heading = document.createElement("div");
  heading.className = "calendar-kitchen-heading";
  heading.textContent = title;
  container.appendChild(heading);

  const list = document.createElement("ol");
  list.className = className;

  groupDailyTaskAssignments(lines).forEach(task => {
    const item = document.createElement("li");
    applyBatchTaskColor(item, task);
    item.textContent = task.assignedHours > 0
      ? `${getTaskDisplayText(task)} - ${formatTaskHours(task.assignedHours)}`
      : task.neededHours > 0
        ? `${getTaskDisplayText(task)} - ${formatTaskHours(task.neededHours)} needed`
      : task.legacyDays > 1
        ? `${getTaskDisplayText(task)} - ${task.legacyDays} days`
        : getTaskDisplayText(task);
    list.appendChild(item);
  });

  container.appendChild(list);
}

function renderAdminFocusedDay(isoDate, payload, projectedTasks, projectedProcessingTasks, deliveries, events) {
  const panel = document.getElementById("adminCalendarDayFocus");
  const title = document.getElementById("adminCalendarDayFocusTitle");
  const body = document.getElementById("adminCalendarDayFocusBody");
  if (!panel || !title || !body) return;

  panel.classList.remove("calendar-batch-modal");
  title.textContent = formatDisplayDate(isoDate);
  body.innerHTML = "";

  const section = (headingText, fill, className) => {
    const block = document.createElement("div");
    block.className = `calendar-focus-section ${className}`;
    const heading = document.createElement("h4");
    heading.textContent = headingText;
    block.appendChild(heading);
    fill(block);
    body.appendChild(block);
  };

  section("Events", block => appendFocusLines(block, events, event => {
    const timeText = event.start && event.end ? ` ${event.start}-${event.end}` : "";
    return `${event.title}${timeText} - ${event.location} - ${event.company}`;
  }, "No events scheduled."), "focus-events");

  section("Production Batches", block => {
    if(adminCalendarCardsSequence!==adminCalendarLoadSequence){block.appendChild(createFocusEmpty("Production assignments are loading. Reopen this day once the calendar has loaded."));return;}
    const cards=adminCalendarCardsByDate.get(isoDate)||[];
    if(!cards.length){block.appendChild(createFocusEmpty("No production batches."));return;}
    renderCalendarProductionCards(block,cards,{draggable:false});
  }, "focus-batches");

  section("Facility Tasks", block => appendTaskFocusDetails(block, projectedTasks.filter(task=>!task.sourceBatchKey&&!task.batch_id), "No facility tasks scheduled."), "focus-kitchen");

  section("Deliveries", block => appendFocusLines(block, deliveries, delivery =>
    `${delivery.calendar_delivery_status}: ${delivery.standard_item_name || delivery.item_name} - QTY ${delivery.package_qty || ""}`.trim(),
  "No deliveries."), "focus-deliveries");

  section("Test Pick Ups", block => appendFocusLines(block, payload.testPickups, pickup =>
    `Test Pick Up ${pickup.time}: ${pickup.items.join(", ")}`,
  "No test pick ups."), "focus-pickups");

  section("Processing Tasks", block => appendTaskFocusDetails(block, projectedProcessingTasks.filter(task=>!task.sourceBatchKey&&!task.batch_id), "No processing tasks."), "focus-processing");

  panel.hidden = false;
  const closeButton = panel.querySelector("button");
  if (closeButton) closeButton.focus();
}

function renderAdminFocusedScheduleDay(isoDate, scheduleDay, deliveries) {
  renderAdminFocusedDay(
    isoDate,
    scheduleDay,
    scheduleDay.tasks || [],
    scheduleDay.processingTasks || [],
    deliveries,
    scheduleDay.events || []
  );
}

function closeAdminCalendarDayFocus() {
  const panel = document.getElementById("adminCalendarDayFocus");
  const body = document.getElementById("adminCalendarDayFocusBody");
  if (!panel) return;

  panel.hidden = true;
  panel.classList.remove("calendar-batch-modal");
  if (body) body.innerHTML = "";
}

function createFocusEmpty(text) {
  const empty = document.createElement("div");
  empty.className = "calendar-focus-empty";
  empty.textContent = text;
  return empty;
}

function appendFocusLines(container, lines, formatLine, emptyText) {
  if (!lines.length) {
    container.appendChild(createFocusEmpty(emptyText));
    return;
  }

  lines.forEach(line => {
    const item = document.createElement("div");
    item.className = "calendar-focus-item";
    item.textContent = formatLine(line);
    container.appendChild(item);
  });
}

function appendTaskFocusDetails(block, projectedTasks, emptyText) {
  const groups = groupDailyTaskAssignments(projectedTasks)
    .filter(task => FacilityTaskModel.isFacility(task,task.taskType)||task.completed || !task.completedAny);
  if (!groups.length) {
    block.appendChild(createFocusEmpty(emptyText));
    return;
  }

  groups.forEach(task => {
    const item = document.createElement("div");
    item.className = "calendar-focus-item";
    applyBatchTaskColor(item, task);
    const titleLine = document.createElement("b");
    titleLine.className = "calendar-task-title";
    const hoursText = task.assignedHours > 0
      ? `${formatTaskHours(task.assignedHours)} assigned`
      : Number.isFinite(task.neededHours)
        ? `${formatTaskHours(task.neededHours)} needed`
        : "No hours assigned";
    titleLine.textContent = `${getTaskDisplayText(task)} - ${hoursText}`;
    item.appendChild(titleLine);
    appendTaskCompletionControl(item, task);

    if (task.people.size) {
      const people = document.createElement("div");
      people.textContent = `${task.people.size} person${task.people.size === 1 ? "" : "s"} assigned`;
      item.appendChild(people);

      const list = document.createElement("ul");
      task.people.forEach((hours, employee) => {
        const person = document.createElement("li");
        person.textContent = `${employee}: ${formatTaskHours(hours)}`;
        list.appendChild(person);
      });
      item.appendChild(list);
    } else if (!task.neededHours) {
      item.appendChild(createFocusEmpty("No person hours assigned for this day."));
    }

    if (Number.isFinite(task.remainingHours)) {
      const remaining = document.createElement("div");
      remaining.textContent = `${formatTaskHours(task.remainingHours)} remaining after this day`;
      item.appendChild(remaining);
    }

    block.appendChild(item);
  });
}

const adminPanels = {
  overview: "operationsOverviewPanel",
  daily: "dailyPanel",
  calendar: "calendarPanel",
  outstandingProduction: "outstandingProductionPanel",
  productionLabor: "productionLaborPanel",
  review: "reviewPanel",
  entries: "entriesPanel",
  productionCapacity: "productionCapacityPanel",
  employeeAvailability: "employeeAvailabilityPanel",
  productionPerformance: "productionPerformancePanel",
  ordered: "orderedPanel",
  storage: "storagePanel",
  bulkInventory: "bulkInventoryPanel",
  activeSkus: "activeSkusPanel",
  deliveryAssignments: "deliveryAssignmentsPanel",
  productionRequirements: "productionRequirementsPanel",
  laborEstimateHistory: "laborEstimateHistoryPanel",
  historicalLaborCalculator: "historicalLaborCalculatorPanel",
  productionReadiness: "productionReadinessPanel",
  itemTasks: "itemTaskManagementPanel",
  employeeDirectory: "employeeDirectoryPanel",
  alertRecipients: "alertRecipientsPanel",
  batches: "batchTrackerPanel",
  incompleteDataBatches: "incompleteDataBatchesPanel"
};

function showAdminTab(tabName, context) {
  if (!Object.hasOwn(adminPanels, tabName)) return;
  if (tabName !== "bulkInventory" && typeof BulkInventory !== "undefined") BulkInventory.leave();
  clearAdminPrintModes();
  for (const [key, panelId] of Object.entries(adminPanels)) {
    document.getElementById(panelId).classList.toggle("active", key === tabName);
  }

  window.ApplicationShell?.setActive(tabName, context);
  window.LaborCalculationHistory?.activate(tabName);
  showMessage("");
  return loadActiveAdminTabData(context);
}

async function loadReport() {
  clearAdminPrintModes();

  const entriesRes = await adminFetch("/admin/entries");
  if (!entriesRes.ok) {
    const text = await entriesRes.text();
    showMessage("Entries load failed: " + text, "error");
    return;
  }

  const data = await entriesRes.json();

  const from = document.getElementById("from_date").value;
  const to = document.getElementById("to_date").value;
  const emp = document.getElementById("employee_filter").value;
  const item = document.getElementById("item_filter").value;
  const task = document.getElementById("task_filter").value;

  allEntries = data;
  loadEmployeeSelects();
  reportData = data.filter(entry => {
    if (from && entry.work_date < from) return false;
    if (to && entry.work_date > to) return false;
    if (emp && entry.employee !== emp) return false;
    if (item && entry.item !== item) return false;
    if (task && entry.task !== task) return false;
    return true;
  });

  closeEntryFocusWindow();
  renderTable();
  renderSummary();

  const itemTaskReport = document.getElementById("itemTaskRateReport");
  if (itemTaskReport && !itemTaskReport.hidden) {
    renderItemTaskRateReport();
  }
}

function appendCell(row, value, label = "") {
  const cell = document.createElement("td");
  cell.dataset.label = label;
  cell.textContent = value;
  row.appendChild(cell);
}

function getEntryDataStatus(entry) {
  return entry.data_status || (entry.work_date < "2026-05-21" ? "test data" : "live");
}

function formatSecondsPerUnit(value) {
  const secondsPerUnit = Number(value) || 0;
  if (!secondsPerUnit) return "0 sec/unit";
  return `${secondsPerUnit.toLocaleString(undefined, {
    maximumFractionDigits: 2
  })} sec/unit`;
}

function formatUnitsPerHour(value) {
  const unitsPerHour = Number(value) || 0;
  if (!unitsPerHour) return "0 units/hr";
  return `${unitsPerHour.toLocaleString(undefined, {
    maximumFractionDigits: 1
  })} units/hr`;
}

function formatRatePair(row) {
  return `${formatSecondsPerUnit(row.secondsPerUnit)}, ${formatUnitsPerHour(row.unitsPerHour)}`;
}

function summarizeProductionRates(entries, groupKeys) {
  const groups = new Map();

  entries.forEach(entry => {
    const quantity = Number(entry.quantity) || 0;
    const seconds = Number(entry.duration_seconds) || 0;
    if (quantity <= 0 || seconds <= 0) return;

    const values = groupKeys.map(key => entry[key] || "Unknown");
    const mapKey = values.join("\n");

    if (!groups.has(mapKey)) {
      groups.set(mapKey, {
        values,
        entries: 0,
        quantity: 0,
        seconds: 0
      });
    }

    const group = groups.get(mapKey);
    group.entries += 1;
    group.quantity += quantity;
    group.seconds += seconds;
  });

  return Array.from(groups.values())
    .map(group => ({
      ...group,
      secondsPerUnit: group.quantity ? group.seconds / group.quantity : 0,
      unitsPerHour: group.seconds ? (group.quantity / group.seconds) * 3600 : 0
    }))
    .sort((a, b) => {
      const labelCompare = a.values.join(" ").localeCompare(b.values.join(" "));
      return labelCompare || a.secondsPerUnit - b.secondsPerUnit;
    });
}

function appendAverageSummaryList(container, heading, rows, formatRow) {
  if (!rows.length) return;

  const section = document.createElement("div");
  section.className = "average-summary";

  const title = document.createElement("h4");
  title.textContent = heading;
  section.appendChild(title);

  const list = document.createElement("ol");
  list.className = "average-summary-list";
  rows.forEach(row => {
    const item = document.createElement("li");
    item.textContent = formatRow(row);
    list.appendChild(item);
  });
  section.appendChild(list);

  container.appendChild(section);
}

function getEntriesFilterDescription() {
  const from = document.getElementById("from_date").value;
  const to = document.getElementById("to_date").value;
  const employee = document.getElementById("employee_filter").value;
  const item = document.getElementById("item_filter").value;
  const task = document.getElementById("task_filter").value;
  const filters = [];

  if (from || to) {
    filters.push(`Dates: ${from || "Any"} to ${to || "Any"}`);
  }
  if (employee) filters.push(`Employee: ${employee}`);
  if (item) filters.push(`Item: ${item}`);
  if (task) filters.push(`Task: ${task}`);

  return filters.length ? filters.join(" | ") : "All entries";
}

function appendReportCell(row, value, className = "") {
  const cell = document.createElement("td");
  if (className) cell.className = className;
  cell.textContent = value;
  row.appendChild(cell);
}

function getEntryFilterValues() {
  return {
    from: document.getElementById("from_date").value,
    to: document.getElementById("to_date").value,
    employee: document.getElementById("employee_filter").value,
    item: document.getElementById("item_filter").value,
    task: document.getElementById("task_filter").value
  };
}

function shouldShowDetailedEntriesTable() {
  const filters = getEntryFilterValues();
  return Boolean(filters.from || filters.to || filters.employee || filters.item || filters.task);
}

function renderItemTaskRateReport() {
  const container = document.getElementById("itemTaskRateReport");
  const rows = summarizeProductionRates(reportData, ["item", "task"]);
  container.hidden = false;
  container.innerHTML = "";

  const header = document.createElement("div");
  header.className = "printable-report-header";

  const titleBlock = document.createElement("div");
  const title = document.createElement("h3");
  title.textContent = "Task Average Seconds Per Unit by Item";
  titleBlock.appendChild(title);

  const meta = document.createElement("div");
  meta.className = "printable-report-meta";
  meta.textContent = `${getEntriesFilterDescription()} | Generated ${new Date().toLocaleString()}`;
  titleBlock.appendChild(meta);
  header.appendChild(titleBlock);

  const actions = document.createElement("div");
  actions.className = "printable-report-actions";

  const printButton = document.createElement("button");
  printButton.type = "button";
  printButton.textContent = "Print / Save PDF";
  printButton.addEventListener("click", printItemTaskRateReport);
  actions.appendChild(printButton);

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.textContent = "Hide Report";
  closeButton.addEventListener("click", () => {
    clearAdminPrintModes();
    container.hidden = true;
  });
  actions.appendChild(closeButton);

  header.appendChild(actions);
  container.appendChild(header);

  if (!rows.length) {
    const empty = document.createElement("p");
    empty.className = "printable-report-empty";
    empty.textContent = "No completed entries with quantity and time match the current filters.";
    container.appendChild(empty);
    return;
  }

  const table = document.createElement("table");
  table.className = "item-task-rate-table";
  const headerRow = document.createElement("tr");
  ["Task", "Entries", "Total Qty", "Total Time", "Avg Sec/Unit", "Avg Units/Hour"].forEach(label => {
    const cell = document.createElement("th");
    cell.textContent = label;
    headerRow.appendChild(cell);
  });
  table.appendChild(headerRow);

  const rowsByItem = new Map();
  rows.forEach(row => {
    const item = row.values[0];
    if (!rowsByItem.has(item)) rowsByItem.set(item, []);
    rowsByItem.get(item).push(row);
  });

  rowsByItem.forEach((itemRows, itemName) => {
    const itemRow = document.createElement("tr");
    itemRow.className = "item-group-row";
    const itemCell = document.createElement("td");
    itemCell.colSpan = 6;
    itemCell.textContent = itemName;
    itemRow.appendChild(itemCell);
    table.appendChild(itemRow);

    itemRows.forEach(row => {
      const taskRow = document.createElement("tr");
      appendReportCell(taskRow, row.values[1]);
      appendReportCell(taskRow, row.entries, "number-cell");
      appendReportCell(taskRow, row.quantity.toLocaleString(), "number-cell");
      appendReportCell(taskRow, secondsToHMS(row.seconds), "number-cell");
      appendReportCell(taskRow, formatSecondsPerUnit(row.secondsPerUnit), "number-cell");
      appendReportCell(taskRow, formatUnitsPerHour(row.unitsPerHour), "number-cell");
      table.appendChild(taskRow);
    });
  });

  container.appendChild(table);

  const transferRows = summarizeProductionRates(reportData, ["task"]);
  const transfer = document.createElement("div");
  transfer.className = "task-average-transfer-data";
  const transferTitle = document.createElement("h4");
  transferTitle.textContent = "Task Average Transfer Data";
  transfer.appendChild(transferTitle);
  const transferHelp = document.createElement("p");
  transferHelp.textContent = "Keep this section in the saved PDF. A new location can upload the PDF to show these as ghost averages.";
  transfer.appendChild(transferHelp);
  transferRows.forEach(row => {
    const line = document.createElement("div");
    line.className = "task-average-transfer-line";
    line.textContent = [
      "TASK_AVERAGE",
      row.values[0],
      Number(row.secondsPerUnit || 0).toFixed(6),
      row.entries,
      Number(row.quantity || 0).toFixed(6),
      Number(row.seconds || 0).toFixed(6)
    ].join("|");
    transfer.appendChild(line);
  });
  container.appendChild(transfer);
}

async function generateItemTaskRateReport() {
  clearAdminPrintModes();
  await loadReport();
  renderItemTaskRateReport();
  document.getElementById("itemTaskRateReport").scrollIntoView({ behavior: "smooth", block: "start" });
}

function clearAdminPrintModes() {
  document.body.classList.remove("printing-admin-calendar");
  document.body.classList.remove("printing-item-task-report");
  document.body.classList.remove("printing-concern-report");
}

function printItemTaskRateReport() {
  const container = document.getElementById("itemTaskRateReport");
  if (container.hidden) {
    renderItemTaskRateReport();
  }

  clearAdminPrintModes();
  document.body.classList.add("printing-item-task-report");
  window.print();
}

function createDetailedEntriesTable(entries) {
  const table = document.createElement("table");
  table.className = "mobile-stack";
  const headerRow = document.createElement("tr");
  headerRow.className = "table-heading-row";

  const labels = ["Date", "Status", "Employee", "Item", "Dispensary", "Task", "Qty", "Time", "Sec/Unit", "Notes", "Action"];
  labels.forEach(label => {
    const th = document.createElement("th");
    th.textContent = label === "Action" ? "" : label;
    headerRow.appendChild(th);
  });
  table.appendChild(headerRow);

  entries.forEach(entry => {
    const row = document.createElement("tr");
    const dataStatus = getEntryDataStatus(entry);
    if (dataStatus === "test data") {
      row.classList.add("test-data-row");
      row.style.backgroundColor = "#f1f1f1";
      row.style.color = "#777";
    }

    appendCell(row, entry.work_date, labels[0]);
    appendCell(row, dataStatus, labels[1]);
    appendCell(row, entry.employee, labels[2]);
    appendCell(row, entry.item, labels[3]);
    appendCell(row, entry.dispensary_name || "", labels[4]);
    appendCell(row, entry.task, labels[5]);
    appendCell(row, entry.quantity || 0, labels[6]);
    appendCell(row, secondsToHMS(entry.duration_seconds), labels[7]);
    appendCell(row, Math.round(entry.sec_per_unit || 0), labels[8]);
    appendCell(row, entry.notes || "", labels[9]);

    const actionCell = document.createElement("td");
    actionCell.dataset.label = labels[10];
    const editButton = document.createElement("button");
    editButton.type = "button";
    editButton.textContent = "Edit";
    editButton.addEventListener("click", () => editEntry(entry.log_id));
    actionCell.appendChild(editButton);

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.textContent = "Delete";
    deleteButton.addEventListener("click", () => deleteEntry(entry.log_id));
    actionCell.appendChild(deleteButton);
    row.appendChild(actionCell);

    table.appendChild(row);
  });

  return table;
}

function getEntryGroupLabel(item, task) {
  return `${item} - ${task}`;
}

function groupEntriesByItemAndTask(entries) {
  const groups = new Map();

  entries.forEach(entry => {
    const item = entry.item || "Unknown Item";
    const task = entry.task || "Unknown Task";
    const key = `${item}\n${task}`;
    if (!groups.has(key)) {
      groups.set(key, { item, task });
    }
  });

  return Array.from(groups.values()).sort((a, b) =>
    getEntryGroupLabel(a.item, a.task).localeCompare(getEntryGroupLabel(b.item, b.task))
  );
}

function createGroupedEntriesTable() {
  const groups = groupEntriesByItemAndTask(reportData);
  const table = document.createElement("table");
  table.className = "mobile-stack";
  const headerRow = document.createElement("tr");
  headerRow.className = "table-heading-row";

  ["Label", "Item", "Task"].forEach(label => {
    const th = document.createElement("th");
    th.textContent = label;
    headerRow.appendChild(th);
  });
  table.appendChild(headerRow);

  groups.forEach(group => {
    const item = group.item;
    const task = group.task;
    const row = document.createElement("tr");
    row.className = "entry-group-row";
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.setAttribute("aria-label", `Show entries for ${getEntryGroupLabel(item, task)}`);

    appendCell(row, getEntryGroupLabel(item, task), "Label");
    appendCell(row, item, "Item");
    appendCell(row, task, "Task");

    row.addEventListener("click", () => showEntryFocusWindow(item, task));
    row.addEventListener("keydown", event => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      showEntryFocusWindow(item, task);
    });

    table.appendChild(row);
  });

  return table;
}

function renderTable() {
  const container = document.getElementById("table");
  container.innerHTML = "";

  if (!reportData.length) {
    const empty = document.createElement("p");
    empty.className = "printable-report-empty";
    empty.textContent = "No entries match the current filters.";
    container.appendChild(empty);
    return;
  }

  if (shouldShowDetailedEntriesTable()) {
    container.appendChild(createDetailedEntriesTable(reportData));
    return;
  }

  container.appendChild(createGroupedEntriesTable());
}

function showEntryFocusWindow(item, task) {
  const container = document.getElementById("entryFocusWindow");
  const entries = reportData.filter(entry => entry.item === item && entry.task === task);
  const totalQty = entries.reduce((sum, entry) => sum + (Number(entry.quantity) || 0), 0);
  const totalTime = entries.reduce((sum, entry) => sum + (Number(entry.duration_seconds) || 0), 0);
  const avgSeconds = totalQty ? totalTime / totalQty : 0;
  const unitsPerHour = totalTime ? (totalQty / totalTime) * 3600 : 0;

  container.hidden = false;
  container.innerHTML = "";

  const header = document.createElement("div");
  header.className = "entry-focus-header";

  const titleBlock = document.createElement("div");
  const title = document.createElement("h3");
  title.textContent = getEntryGroupLabel(item, task);
  titleBlock.appendChild(title);

  const meta = document.createElement("div");
  meta.className = "entry-focus-meta";
  meta.textContent = `${entries.length} entries | Total Qty: ${totalQty.toLocaleString()} | Total Time: ${secondsToHMS(totalTime)} | ${formatSecondsPerUnit(avgSeconds)} | ${formatUnitsPerHour(unitsPerHour)}`;
  titleBlock.appendChild(meta);
  header.appendChild(titleBlock);

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.textContent = "Close";
  closeButton.addEventListener("click", closeEntryFocusWindow);
  header.appendChild(closeButton);

  container.appendChild(header);
  container.appendChild(createDetailedEntriesTable(entries));
  container.scrollIntoView({ behavior: "smooth", block: "start" });
}

function closeEntryFocusWindow() {
  const container = document.getElementById("entryFocusWindow");
  if (!container) return;
  container.hidden = true;
  container.innerHTML = "";
}

function renderSummary() {
  let totalQty = 0;
  let totalTime = 0;

  reportData.forEach(entry => {
    totalQty += entry.quantity || 0;
    totalTime += entry.duration_seconds || 0;
  });

  const avg = totalQty ? Math.round(totalTime / totalQty) : 0;
  const unitsPerHour = totalTime ? (totalQty / totalTime) * 3600 : 0;
  const emp = document.getElementById("employee_filter").value;
  const item = document.getElementById("item_filter").value;
  const task = document.getElementById("task_filter").value;
  const summary = document.getElementById("summary");

  summary.innerHTML = `
    <div class="summary-line">
      <span><b>Total Qty:</b> ${totalQty}</span>
      <span><b>Total Time:</b> ${secondsToHMS(totalTime)}</span>
      <span><b>Avg Sec/Unit:</b> ${avg}</span>
      <span><b>Avg Units/Hour:</b> ${formatUnitsPerHour(unitsPerHour)}</span>
    </div>
  `;

  if (emp) {
    appendAverageSummaryList(
      summary,
      `${emp} average rates by item and task`,
      summarizeProductionRates(reportData, ["item", "task"]),
      row => `${row.values[0]} - ${row.values[1]}: ${formatRatePair(row)}`
    );
    return;
  }

  if (item && !task) {
    appendAverageSummaryList(
      summary,
      `Average rates by task and employee for ${item}`,
      summarizeProductionRates(reportData, ["task", "employee"]),
      row => `${row.values[0]} - ${row.values[1]}: ${formatRatePair(row)}`
    );
    return;
  }

  if (item || task) {
    appendAverageSummaryList(
      summary,
      `Average rates by employee for ${[item, task].filter(Boolean).join(" - ")}`,
      summarizeProductionRates(reportData, ["employee"]),
      row => `${row.values[0]}: ${formatRatePair(row)}`
    );
  }
}

function editEntry(logId) {
  const entry = allEntries.find(item => item.log_id === logId);
  if (!entry) return;

  document.getElementById("edit_log_id").value = entry.log_id;
  document.getElementById("edit_work_date").value = entry.work_date;
  selectEntryEmployee("edit_employee", entry.employee);
  document.getElementById("edit_item").value = String(entry.item_id);
  document.getElementById("edit_task").value = String(entry.task_id);
  document.getElementById("edit_dispensary_name").value = entry.dispensary_name || "";
  updateAdminDispensaryField();
  document.getElementById("edit_quantity").value = entry.quantity || 0;
  document.getElementById("edit_time").value = secondsToHMS(entry.duration_seconds);
  document.getElementById("edit_notes").value = entry.notes || "";
  document.getElementById("editPanel").classList.add("active");
  showMessage("");
  document.getElementById("edit_quantity").focus();
}

function cancelEntryEdit() {
  document.getElementById("editPanel").classList.remove("active");
  document.getElementById("edit_log_id").value = "";
  showMessage("");
}

async function saveEntryEdit() {
  const logId = document.getElementById("edit_log_id").value;
  const durationSeconds = parseHMSToSeconds(document.getElementById("edit_time").value);

  if (!logId) return;

  if (durationSeconds === null) {
    showMessage("Enter time as HH:MM:SS, MM:SS, or total seconds.", "error");
    return;
  }

  const payload = {
    work_date: document.getElementById("edit_work_date").value,
    employee: document.getElementById("edit_employee").value,
    item_id: document.getElementById("edit_item").value,
    task_id: document.getElementById("edit_task").value,
    dispensary_name: document.getElementById("edit_dispensary_name").value,
    quantity: document.getElementById("edit_quantity").value,
    duration_seconds: durationSeconds,
    notes: document.getElementById("edit_notes").value
  };

  const res = await adminFetch(`/admin/entries/${logId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Save failed: " + text, "error");
    return;
  }

  cancelEntryEdit();
  showMessage("Entry updated.", "success");
  await loadReport();
}

async function deleteEntry(logId) {
  const entry = allEntries.find(item => item.log_id === logId);
  if (!entry) return;

  const label = `${entry.work_date} - ${entry.employee} - ${entry.item} - ${entry.task}`;
  const shouldDelete = confirm(`Delete this entry?\n\n${label}\n\nThis cannot be undone.`);
  if (!shouldDelete) return;

  const res = await adminFetch(`/admin/entries/${logId}`, {
    method: "DELETE"
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Delete failed: " + text, "error");
    return;
  }

  if (document.getElementById("edit_log_id").value === String(logId)) {
    cancelEntryEdit();
  }

  showMessage("Entry deleted.", "success");
  await loadReport();
}

function renderFlaggedEntryReview() {
  const container = document.getElementById("flaggedEntryReviewTable");
  container.innerHTML = "";

  if (!flaggedReviewEntries.length) {
    const empty = document.createElement("p");
    empty.className = "printable-report-empty";
    empty.textContent = "No entries need review.";
    container.appendChild(empty);
    return;
  }

  const table = document.createElement("table");
  table.className = "mobile-stack";
  const headerRow = document.createElement("tr");
  headerRow.className = "table-heading-row";
  const labels = ["Date", "Employee", "Item", "Dispensary", "Task", "Qty", "Time", "Sec/Unit", "Alert Level", "Reason", "Notes", "Action"];

  labels.forEach(label => {
    const th = document.createElement("th");
    th.textContent = label === "Action" ? "" : label;
    headerRow.appendChild(th);
  });
  table.appendChild(headerRow);

  flaggedReviewEntries.forEach(entry => {
    const row = document.createElement("tr");
    row.className = "flagged-entry-row";

    [
      entry.work_date,
      entry.employee,
      entry.item,
      entry.dispensary_name || "",
      entry.task,
      entry.quantity || 0,
      secondsToHMS(entry.duration_seconds),
      formatSecondsPerUnit(entry.sec_per_unit),
      entry.seconds_per_unit_alert_level ? formatSecondsPerUnit(entry.seconds_per_unit_alert_level) : "",
      entry.flag_reason || "",
      entry.notes || ""
    ].forEach((value, index) => {
      const cell = document.createElement("td");
      cell.dataset.label = labels[index];
      cell.textContent = value;
      if (labels[index] === "Reason") {
        cell.className = "flagged-entry-reason";
      }
      row.appendChild(cell);
    });

    const actionCell = document.createElement("td");
    actionCell.dataset.label = labels[11];
    actionCell.className = "flagged-entry-actions";

    const editButton = document.createElement("button");
    editButton.type = "button";
    editButton.textContent = "Edit";
    editButton.addEventListener("click", () => editReviewEntry(entry.log_id));
    actionCell.appendChild(editButton);

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.textContent = "Delete";
    deleteButton.addEventListener("click", () => deleteReviewEntry(entry.log_id));
    actionCell.appendChild(deleteButton);

    const dismissButton = document.createElement("button");
    dismissButton.type = "button";
    dismissButton.textContent = "Dismiss";
    dismissButton.addEventListener("click", () => dismissReviewEntry(entry.log_id));
    actionCell.appendChild(dismissButton);

    row.appendChild(actionCell);
    table.appendChild(row);
  });

  container.appendChild(table);
}

function renderConcernEntries() {
  const container = document.getElementById("entryConcernsTable");
  container.innerHTML = "";
  const activeConcernEntries = getActiveConcernEntries();

  if (!activeConcernEntries.length) {
    const empty = document.createElement("p");
    empty.className = "printable-report-empty";
    empty.textContent = "No entries of concern.";
    container.appendChild(empty);
    return;
  }

  const table = document.createElement("table");
  table.className = "mobile-stack";
  const headerRow = document.createElement("tr");
  headerRow.className = "table-heading-row";
  const labels = ["Date", "Employee", "Item", "Dispensary", "Task", "Qty", "Time", "Reason", "Entry Notes", "Follow-up Notes", "Action"];

  labels.forEach(label => {
    const th = document.createElement("th");
    th.textContent = label === "Action" ? "" : label;
    headerRow.appendChild(th);
  });
  table.appendChild(headerRow);

  activeConcernEntries.forEach(entry => {
    const row = document.createElement("tr");
    row.className = "flagged-entry-row";

    [
      entry.work_date,
      entry.employee,
      entry.item,
      entry.dispensary_name || "",
      entry.task,
      entry.quantity || 0,
      secondsToHMS(entry.duration_seconds),
      entry.flag_reason || "Dismissed for follow-up",
      entry.notes || ""
    ].forEach((value, index) => {
      const cell = document.createElement("td");
      cell.dataset.label = labels[index];
      cell.textContent = value;
      if (labels[index] === "Reason") {
        cell.className = "flagged-entry-reason";
      }
      row.appendChild(cell);
    });

    const notesCell = document.createElement("td");
    notesCell.dataset.label = "Follow-up Notes";

    const notesWrapper = document.createElement("div");
    notesWrapper.className = "concern-notes";

    const notesInput = document.createElement("textarea");
    notesInput.value = entry.concern_notes || "";
    notesInput.placeholder = "Enter details of actions taken";
    notesInput.setAttribute("aria-label", "Details of actions taken");
    notesWrapper.appendChild(notesInput);

    const saveButton = document.createElement("button");
    saveButton.type = "button";
    saveButton.textContent = "Save Notes";
    saveButton.addEventListener("click", () => saveConcernNotes(entry.log_id, notesInput.value));
    notesWrapper.appendChild(saveButton);

    notesCell.appendChild(notesWrapper);
    row.appendChild(notesCell);

    const actionCell = document.createElement("td");
    actionCell.dataset.label = labels[10];
    actionCell.className = "flagged-entry-actions";

    const editButton = document.createElement("button");
    editButton.type = "button";
    editButton.textContent = "Edit";
    editButton.addEventListener("click", () => editReviewEntry(entry.log_id));
    actionCell.appendChild(editButton);

    const undoButton = document.createElement("button");
    undoButton.type = "button";
    undoButton.textContent = "Undo Dismissal";
    undoButton.addEventListener("click", () => undoConcernDismissal(entry.log_id));
    actionCell.appendChild(undoButton);

    row.appendChild(actionCell);
    table.appendChild(row);
  });

  container.appendChild(table);
}

function getActiveConcernEntries() {
  return concernEntries.filter(entry => !String(entry.concern_notes || "").trim());
}

function getLoggedConcernEntries() {
  return concernEntries.filter(entry => String(entry.concern_notes || "").trim());
}

function renderLoggedConcernEmployees() {
  const container = document.getElementById("loggedConcernEmployees");
  const focus = document.getElementById("loggedConcernFocus");
  container.innerHTML = "";
  if (focus) {
    focus.hidden = true;
    focus.innerHTML = "";
  }

  const loggedEntries = getLoggedConcernEntries();
  if (!loggedEntries.length) {
    const empty = document.createElement("p");
    empty.className = "printable-report-empty";
    empty.textContent = "No logged entries of concern.";
    container.appendChild(empty);
    return;
  }

  const employees = [...new Set(loggedEntries.map(entry => entry.employee || "Unknown Employee"))]
    .sort((a, b) => a.localeCompare(b));

  employees.forEach(employee => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `${employee} (${loggedEntries.filter(entry => (entry.employee || "Unknown Employee") === employee).length})`;
    button.addEventListener("click", () => showLoggedConcernFocus(employee));
    container.appendChild(button);
  });
}

async function loadFlaggedEntryReview() {
  const count = document.getElementById("detailedTimingReviewCount");
  count.textContent = "Flagged entry count unavailable.";
  const [reviewRes, concernsRes] = await Promise.all([
    adminFetch("/admin/flagged-entries"),
    adminFetch("/admin/concern-entries")
  ]);

  if (!reviewRes.ok) {
    const text = await reviewRes.text();
    showMessage("Entries for review load failed: " + text, "error");
    return;
  }

  if (!concernsRes.ok) {
    const text = await concernsRes.text();
    showMessage("Entries of concern load failed: " + text, "error");
    return;
  }

  flaggedReviewEntries = await reviewRes.json();
  count.textContent = flaggedReviewEntries.length + " flagged entries in this queue.";
  concernEntries = await concernsRes.json();
  renderFlaggedEntryReview();
  renderConcernEntries();
  renderLoggedConcernEmployees();
}

function editReviewEntry(logId) {
  const entry = findReviewEntry(logId);
  if (!entry) return;

  document.getElementById("review_edit_log_id").value = entry.log_id;
  document.getElementById("review_edit_work_date").value = entry.work_date;
  selectEntryEmployee("review_edit_employee", entry.employee);
  document.getElementById("review_edit_item").value = String(entry.item_id);
  fillReviewTaskOptions(entry.item_id, entry.task_id);
  document.getElementById("review_edit_task").value = String(entry.task_id);
  document.getElementById("review_edit_dispensary_name").value = entry.dispensary_name || "";
  document.getElementById("review_edit_quantity").value = entry.quantity || 0;
  document.getElementById("review_edit_time").value = secondsToHMS(entry.duration_seconds);
  document.getElementById("review_edit_notes").value = entry.notes || "";
  document.getElementById("reviewEditPanel").classList.add("active");
  showMessage("");
  document.getElementById("review_edit_quantity").focus();
}

function findReviewEntry(logId) {
  return flaggedReviewEntries.find(item => item.log_id === logId) ||
    concernEntries.find(item => item.log_id === logId);
}

function cancelReviewEntryEdit() {
  document.getElementById("reviewEditPanel").classList.remove("active");
  document.getElementById("review_edit_log_id").value = "";
  showMessage("");
}

async function saveReviewEntryEdit() {
  const logId = document.getElementById("review_edit_log_id").value;
  const durationSeconds = parseHMSToSeconds(document.getElementById("review_edit_time").value);

  if (!logId) return;

  if (durationSeconds === null) {
    showMessage("Enter time as HH:MM:SS, MM:SS, or total seconds.", "error");
    return;
  }

  const payload = {
    work_date: document.getElementById("review_edit_work_date").value,
    employee: document.getElementById("review_edit_employee").value,
    item_id: document.getElementById("review_edit_item").value,
    task_id: document.getElementById("review_edit_task").value,
    dispensary_name: document.getElementById("review_edit_dispensary_name").value,
    quantity: document.getElementById("review_edit_quantity").value,
    duration_seconds: durationSeconds,
    notes: document.getElementById("review_edit_notes").value
  };

  const res = await adminFetch(`/admin/entries/${logId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Save failed: " + text, "error");
    return;
  }

  cancelReviewEntryEdit();
  showMessage("Entry updated.", "success");
  await loadFlaggedEntryReview();
}

async function deleteReviewEntry(logId) {
  const entry = flaggedReviewEntries.find(item => item.log_id === logId);
  if (!entry) return;

  const label = `${entry.work_date} - ${entry.employee} - ${entry.item} - ${entry.task}`;
  const shouldDelete = confirm(`Delete this entry?\n\n${label}\n\nThis cannot be undone.`);
  if (!shouldDelete) return;

  const res = await adminFetch(`/admin/entries/${logId}`, {
    method: "DELETE"
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Delete failed: " + text, "error");
    return;
  }

  if (document.getElementById("review_edit_log_id").value === String(logId)) {
    cancelReviewEntryEdit();
  }

  showMessage("Entry deleted.", "success");
  await loadFlaggedEntryReview();
}

async function dismissReviewEntry(logId) {
  const entry = flaggedReviewEntries.find(item => item.log_id === logId);
  if (!entry) return;

  const res = await adminFetch(`/admin/entries/${logId}/concern`, {
    method: "POST"
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Dismiss failed: " + text, "error");
    return;
  }

  if (document.getElementById("review_edit_log_id").value === String(logId)) {
    cancelReviewEntryEdit();
  }

  showMessage("Entry moved to entries of concern.", "success");
  await loadFlaggedEntryReview();
}

async function saveConcernNotes(logId, notes) {
  const res = await adminFetch(`/admin/entries/${logId}/concern-notes`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ notes })
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Concern notes save failed: " + text, "error");
    return;
  }

  showMessage("Concern notes saved.", "success");
  const entry = concernEntries.find(item => item.log_id === logId);
  if (entry) entry.concern_notes = notes;
  renderConcernEntries();
  renderLoggedConcernEmployees();
}

async function undoConcernDismissal(logId) {
  const entry = concernEntries.find(item => item.log_id === logId);
  if (!entry) return;

  const res = await adminFetch(`/admin/entries/${logId}/concern`, {
    method: "DELETE"
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Undo dismissal failed: " + text, "error");
    return;
  }

  if (document.getElementById("review_edit_log_id").value === String(logId)) {
    cancelReviewEntryEdit();
  }

  showMessage("Dismissal undone.", "success");
  await loadFlaggedEntryReview();
}

function getConcernEntryRateText(entry) {
  const quantity = Number(entry.quantity) || 0;
  const seconds = Number(entry.duration_seconds) || 0;
  if (quantity <= 0 || seconds <= 0) return "No rate";
  return formatSecondsPerUnit(seconds / quantity);
}

function getConcernEntryAverageText(entry) {
  const average = Number(entry.task_average_seconds_per_unit) || 0;
  return average > 0 ? formatSecondsPerUnit(average) : "No average";
}

function getConcernEntryRateDeltaText(entry) {
  const quantity = Number(entry.quantity) || 0;
  const seconds = Number(entry.duration_seconds) || 0;
  const average = Number(entry.task_average_seconds_per_unit) || 0;
  if (quantity <= 0 || seconds <= 0 || average <= 0) return "";

  const entryRate = seconds / quantity;
  const difference = entryRate - average;
  if (!difference) return "Matches average";
  return `${formatSecondsPerUnit(Math.abs(difference))} ${difference > 0 ? "slower" : "faster"} than average`;
}

function showLoggedConcernFocus(employee) {
  const focus = document.getElementById("loggedConcernFocus");
  const entries = getLoggedConcernEntries()
    .filter(entry => (entry.employee || "Unknown Employee") === employee)
    .sort((a, b) => b.work_date.localeCompare(a.work_date) || b.log_id - a.log_id);

  focus.hidden = false;
  focus.innerHTML = "";

  const header = document.createElement("div");
  header.className = "printable-report-header";

  const titleBlock = document.createElement("div");
  const title = document.createElement("h3");
  title.textContent = `Logged Entries of Concern - ${employee}`;
  titleBlock.appendChild(title);

  const meta = document.createElement("div");
  meta.className = "printable-report-meta";
  meta.textContent = `${entries.length} entr${entries.length === 1 ? "y" : "ies"} | Generated ${new Date().toLocaleString()}`;
  titleBlock.appendChild(meta);
  header.appendChild(titleBlock);

  const actions = document.createElement("div");
  actions.className = "printable-report-actions";

  const printButton = document.createElement("button");
  printButton.type = "button";
  printButton.textContent = "Print Report";
  printButton.addEventListener("click", printLoggedConcernReport);
  actions.appendChild(printButton);

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.textContent = "Close";
  closeButton.addEventListener("click", () => {
    focus.hidden = true;
    focus.innerHTML = "";
  });
  actions.appendChild(closeButton);

  header.appendChild(actions);
  focus.appendChild(header);

  if (!entries.length) {
    const empty = document.createElement("p");
    empty.className = "printable-report-empty";
    empty.textContent = "No logged entries of concern for this employee.";
    focus.appendChild(empty);
    return;
  }

  const table = document.createElement("table");
  table.className = "mobile-stack";
  const headerRow = document.createElement("tr");
  ["Date", "Item", "Dispensary", "Task", "Qty", "Employee Time", "Employee Rate", "Task Avg Rate", "Comparison", "Notes"].forEach(label => {
    const th = document.createElement("th");
    th.textContent = label;
    headerRow.appendChild(th);
  });
  table.appendChild(headerRow);

  entries.forEach(entry => {
    const row = document.createElement("tr");
    appendCell(row, entry.work_date, "Date");
    appendCell(row, entry.item, "Item");
    appendCell(row, entry.dispensary_name || "", "Dispensary");
    appendCell(row, entry.task, "Task");
    appendCell(row, entry.quantity || 0, "Qty");
    appendCell(row, secondsToHMS(entry.duration_seconds), "Employee Time");
    appendCell(row, getConcernEntryRateText(entry), "Employee Rate");
    appendCell(row, getConcernEntryAverageText(entry), "Task Avg Rate");
    appendCell(row, getConcernEntryRateDeltaText(entry), "Comparison");
    appendCell(row, entry.notes || "", "Entry Notes");
    appendCell(row, entry.concern_notes || "", "Follow-up Notes");
    table.appendChild(row);
  });

  focus.appendChild(table);
  focus.scrollIntoView({ behavior: "smooth", block: "start" });
}

function printLoggedConcernReport() {
  const focus = document.getElementById("loggedConcernFocus");
  if (focus.hidden) return;

  clearAdminPrintModes();
  document.body.classList.add("printing-concern-report");
  window.print();
}

function calculateProductionEstimate(itemId, quantity) {
  if (!Number.isSafeInteger(quantity) || quantity <= 0) return null;
  const taskIds = new Set((itemTaskOptionsByItemId[String(itemId)] || []).map(String));
  const rows = allTasks.filter(task => taskIds.has(String(task.id))).map(task => {
    const recorded = Number(task.average_seconds_per_unit);
    const reference = taskAverageReferencesByName[normalizeTaskAverageReferenceName(task.name)];
    const imported = Number(reference?.average_seconds_per_unit);
    const hasRecorded = Number.isFinite(recorded) && recorded > 0;
    const hasImported = Number.isFinite(imported) && imported > 0;
    const candidate=typeof planningRatesByItemTask==='undefined'?null:planningRatesByItemTask[`${itemId}:${task.id}`];
    const resolved=candidate?.source?.startsWith('remote_')&&Date.now()-Date.parse(candidate.cacheRetrievedAt)>=86400000?null:candidate;
    const average = hasRecorded ? recorded : hasImported ? imported : resolved?.value ?? null;
    return {
      name: task.name,
      average,
      source: hasRecorded ? "Local measured" : hasImported ? "Imported ghost average" : resolved?.label || "No data available",
      seconds: average === null ? null : average * quantity
    };
  });
  return {
    rows,
    missing: rows.filter(row => row.seconds === null).length,
    totalSeconds: rows.reduce((total, row) => total + (row.seconds ?? 0), 0)
  };
}

function formatProductionEstimateTime(seconds) {
  const rounded = Math.ceil(seconds);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  return `${hours}h ${minutes}m ${rounded % 60}s`;
}

async function openProductionEstimate() {
  const select = document.getElementById("productionEstimateItem");
  const previous = select.value;
  const results = document.getElementById("productionEstimateResults");
  select.replaceChildren(new Option("Loading items…", ""));
  select.disabled = true;
  results.textContent = "Loading current tasks and averages…";
  document.getElementById("productionEstimateDialog").showModal();
  try {
    if (!await loadItemTaskManagement()) throw new Error("Could not load production items and averages.");
    select.replaceChildren(new Option("Select a production item", ""));
    allItems.forEach(item => select.add(new Option(
      `${item.name}${item.production_company ? ` — ${item.production_company}` : ""}`, String(item.id)
    )));
    if (allItems.some(item => String(item.id) === previous)) select.value = previous;
    select.disabled = false;
    renderProductionEstimate();
  } catch (error) {
    results.textContent = `${error.message} Close and reopen the estimator to try again.`;
  }
}

function renderProductionEstimate() {
  const results = document.getElementById("productionEstimateResults");
  results.replaceChildren();
  const itemId = document.getElementById("productionEstimateItem").value;
  if (!itemId) {
    results.textContent = "Select a production item to see its tasks.";
    return;
  }
  const quantity=Number(document.getElementById("productionEstimateQuantity").value);
  const standard=standardProfiles.find(profile=>String(profile.itemId)===itemId);
  if(standard&&Number.isSafeInteger(quantity)&&quantity>0){
    results.textContent='Calculating standardized processes…';
    adminFetch('/admin/production-requirements/versions/'+standard.id+'/forecast-preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({batchQuantity:quantity,apply:[],skip:[]})}).then(async response=>{
      if(!response.ok)throw Error('Process forecast unavailable.');const estimate=await response.json();
      if(document.getElementById('productionEstimateItem').value!==itemId||Number(document.getElementById('productionEstimateQuantity').value)!==quantity)return;
      results.replaceChildren();for(const row of estimate.rows){const line=document.createElement('p');line.textContent=row.name+' · '+(row.laborSeconds==null?'No data available':formatProductionEstimateTime(row.laborSeconds))+' · '+(row.rateProvenance?.label||'');results.append(line);}
      const total=document.createElement('p');total.textContent=estimate.totalLaborSeconds==null?'Incomplete estimate · Known '+(estimate.knownLaborSeconds==null?'Unavailable':formatProductionEstimateTime(estimate.knownLaborSeconds)):'Total estimated production labor · '+formatProductionEstimateTime(estimate.totalLaborSeconds);results.append(total);
    }).catch(error=>{results.textContent=error.message;});return;
  }
  const estimate = calculateProductionEstimate(itemId, quantity);
  if (!estimate) {
    results.textContent = "Enter a positive whole-number quantity.";
    return;
  }
  if (!estimate.rows.length) {
    results.textContent = "This item has no assigned tasks. Assign tasks in Item & Task Management before estimating production time.";
    return;
  }
  const wrapper = document.createElement("div");
  wrapper.className = "production-estimate-table";
  const table = document.createElement("table");
  const header = table.createTHead().insertRow();
  ["Task", "Average per unit", "Average source", "Estimated task time"].forEach(label => {
    const cell = document.createElement("th");
    cell.scope = "col";
    cell.textContent = label;
    header.appendChild(cell);
  });
  const body = table.createTBody();
  estimate.rows.forEach(row => {
    const tr = body.insertRow();
    [row.name, row.average === null ? "Unavailable" : `${row.average.toLocaleString(undefined, { maximumFractionDigits: 2 })} sec/unit`,
      row.source, row.seconds === null ? "Cannot estimate" : formatProductionEstimateTime(row.seconds)
    ].forEach(value => { tr.insertCell().textContent = value; });
  });
  wrapper.appendChild(table);
  results.appendChild(wrapper);
  const total = document.createElement("p");
  const label = document.createElement("strong");
  label.textContent = estimate.missing === estimate.rows.length
    ? "Total unavailable — all task averages are missing."
    : `${estimate.missing ? "Partial" : "Total"} estimated production labor time: ${formatProductionEstimateTime(estimate.totalSeconds)}`;
  total.appendChild(label);
  results.appendChild(total);
  if (estimate.missing) {
    const warning = document.createElement("p");
    warning.textContent = `${estimate.missing} of ${estimate.rows.length} tasks have no average and are excluded from the total. Record time or import averages to complete the estimate.`;
    results.appendChild(warning);
  }
}

async function loadItemTaskManagement() {
  const res = await adminFetch("/admin/item-task-management");
  if (!res.ok) {
    const text = await res.text();
    showMessage("Item and task management load failed: " + text, "error");
    return false;
  }

  const data = await res.json();
  standardProfiles=await readAdminJson("/admin/standard-process-profiles","Could not load standardized profiles.").catch(()=>standardProfiles);
  allItems = data.items || [];
  allItems.forEach(item => {
    if (Array.isArray(item.metrc_names)) return;
    try { item.metrc_names = JSON.parse(item.metrc_names || "[]"); } catch (err) { item.metrc_names = []; }
  });
  allTasks = data.tasks || [];
  planningRatesByItemTask=Object.fromEntries((data.planning_rates||[]).map(row=>[`${row.itemId}:${row.taskId}`,row.rate]));
  itemTaskManagementAssignments = data.assignments || [];
  itemTaskOptionsByItemId = buildItemTaskOptionsByItemId(itemTaskManagementAssignments);
  taskAverageReferencesByName = {};
  (data.task_average_references || []).forEach(reference => {
    taskAverageReferencesByName[normalizeTaskAverageReferenceName(reference.task_name)] = reference;
  });

  renderItemTaskManagement();
  renderMasterTaskList();
  return true;
}

function setItemMasterImportStatus(text, type = "") {
  const status = document.getElementById("itemMasterImportStatus");
  if (!status) return;
  status.textContent = text;
  status.className = type ? `message ${type}` : "message";
}

function renderItemMasterImportPreview(data) {
  const container = document.getElementById("itemMasterImportPreview");
  const applyButton = document.getElementById("applyItemMasterImportButton");
  container.innerHTML = "";
  const actions = data.actions || [];
  if (!actions.length) {
    applyButton.hidden = true;
    return;
  }

  const warning = document.createElement("div");
  warning.className = "item-master-warning";
  warning.textContent = `${data.summary.rename || 0} existing title(s) will be overwritten, ${data.summary.create || 0} new SKU(s) will be added, and ${data.summary.unchanged || 0} already match. Review the yellow rename rows before clicking “Do It.”`;
  container.appendChild(warning);

  const table = document.createElement("table");
  const header = document.createElement("tr");
  ["Action", "Current title", "Item Metrc Name", "Common name", "Match"].forEach(text => {
    const cell = document.createElement("th");
    cell.textContent = text;
    header.appendChild(cell);
  });
  table.appendChild(header);

  actions.forEach(action => {
    const row = document.createElement("tr");
    row.className = action.action;
    const values = [
      action.action === "rename" ? "RENAME (keeps data)" : action.action.toUpperCase(),
      action.current_name || "—",
      action.new_name,
      action.common_name || "—",
      action.match_score == null ? "—" : `${Math.round(action.match_score * 100)}%`
    ];
    values.forEach(value => {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.appendChild(cell);
    });
    table.appendChild(row);
  });
  container.appendChild(table);
  applyButton.hidden = false;
}

async function previewItemMasterImport() {
  const input = document.getElementById("itemMasterWorkbook");
  const file = input && input.files ? input.files[0] : null;
  if (!file) {
    setItemMasterImportStatus("Choose an .xlsx production item master.", "error");
    return;
  }

  pendingItemMasterImportToken = "";
  document.getElementById("applyItemMasterImportButton").hidden = true;
  document.getElementById("itemMasterImportPreview").innerHTML = "";
  setItemMasterImportStatus("Checking Metrc item names and looking for existing matches...");
  const res = await adminFetch("/admin/item-master/import-preview", {
    method: "POST",
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "X-Item-Master-File-Name": file.name
    },
    body: await file.arrayBuffer()
  });
  if (!res.ok) {
    setItemMasterImportStatus("Workbook check failed: " + await res.text(), "error");
    return;
  }

  const data = await res.json();
  pendingItemMasterImportToken = data.token;
  renderItemMasterImportPreview(data);
  setItemMasterImportStatus("Preview ready. No changes have been made yet.");
}

async function applyItemMasterImport() {
  if (!pendingItemMasterImportToken) return;
  const button = document.getElementById("applyItemMasterImportButton");
  button.disabled = true;
  setItemMasterImportStatus("Updating the item master and preserving linked data...");
  const res = await adminFetch("/admin/item-master/import-apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: pendingItemMasterImportToken })
  });
  button.disabled = false;
  if (!res.ok) {
    setItemMasterImportStatus("Item master update failed: " + await res.text(), "error");
    return;
  }

  const data = await res.json();
  pendingItemMasterImportToken = "";
  button.hidden = true;
  document.getElementById("itemMasterImportPreview").innerHTML = "";
  document.getElementById("itemMasterWorkbook").value = "";
  setItemMasterImportStatus(`Item master updated: ${data.summary.rename || 0} renamed, ${data.summary.create || 0} added, ${data.summary.unchanged || 0} refreshed.`, "success");
  await loadLookups();
  await loadItemTaskManagement();
}

function setTaskAverageImportStatus(text, type = "") {
  const status = document.getElementById("taskAverageImportStatus");
  if (!status) return;
  status.textContent = text;
  status.className = type ? `message ${type}` : "message";
}

async function importTaskAveragePdf() {
  const fileInput = document.getElementById("taskAveragePdf");
  const file = fileInput && fileInput.files ? fileInput.files[0] : null;
  if (!file) {
    setTaskAverageImportStatus("Choose a task average PDF or CSV to import.", "error");
    return;
  }

  setTaskAverageImportStatus("Importing ghost averages...");
  const isCsv = /\.csv$/i.test(file.name) || file.type === "text/csv";
  const res = await adminFetch("/admin/task-average-references/import", {
    method: "POST",
    headers: {
      "Content-Type": isCsv ? "text/csv" : "application/pdf",
      "X-Task-Average-File-Name": file.name
    },
    body: await file.arrayBuffer()
  });

  if (!res.ok) {
    const text = await res.text();
    setTaskAverageImportStatus("Ghost average import failed: " + text, "error");
    return;
  }

  const data = await res.json();
  fileInput.value = "";
  setTaskAverageImportStatus(`Imported ${data.imported || 0} ghost average${data.imported === 1 ? "" : "s"}.`, "success");
  await loadItemTaskManagement();
}

async function clearTaskAverageReferences() {
  if (!confirm("Clear all uploaded ghost averages? This will not change entries or alert settings.")) return;

  const res = await adminFetch("/admin/task-average-references", { method: "DELETE" });
  if (!res.ok) {
    const text = await res.text();
    setTaskAverageImportStatus("Could not clear ghost averages: " + text, "error");
    return;
  }

  setTaskAverageImportStatus("Ghost averages cleared.", "success");
  await loadItemTaskManagement();
}

function renderAlertRecipientTypeOptions(selectedTypes = []) {
  const container = document.getElementById("alertRecipientTypeOptions");
  if (!container) return;

  const selected = new Set(selectedTypes);
  container.innerHTML = "";

  const groups = [...alertRecipientGroups];
  const other = selectedTypes.filter(type => !alertRecipientGroups.some(group => group.options.some(option => option.value === type)));
  if (other.length) groups.push({
    label: "Saved subscriptions",
    options: other.map(value => ({ value, label: alertRecipientLabels.get(value) || value }))
  });
  for (const group of groups) {
    const box = document.createElement("fieldset");
    box.className = "alert-type-group";
    const legend = document.createElement("legend");
    legend.textContent = group.label;
    box.append(legend);
    for (const option of group.options) {
      const label = document.createElement("label");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "alert-recipient-type";
      checkbox.value = option.value;
      checkbox.checked = selected.has(option.value);
      const copy = document.createElement("span");
      copy.append(document.createTextNode(option.label));
      if (option.detail) {
        const detail = document.createElement("small");
        detail.textContent = option.detail;
        copy.append(detail);
      }
      label.append(checkbox, copy);
      box.append(label);
    }
    container.append(box);
  }
}

function getSelectedAlertRecipientTypes() {
  return Array.from(document.querySelectorAll(".alert-recipient-type:checked"))
    .map(input => input.value);
}

function resetAlertRecipientForm() {
  document.getElementById("alert_recipient_id").value = "";
  document.getElementById("alert_recipient_name").value = "";
  document.getElementById("alert_recipient_email").value = "";
  document.getElementById("alert_recipient_phone").value = "";
  document.getElementById("alert_recipient_receive_email").checked = false;
  document.getElementById("alert_recipient_receive_sms").checked = false;
  document.getElementById("alert_recipient_is_active").checked = true;
  renderAlertRecipientTypeOptions();
}

function getAlertRecipientPayload() {
  return {
    name: document.getElementById("alert_recipient_name").value,
    email: document.getElementById("alert_recipient_email").value,
    phone_number: document.getElementById("alert_recipient_phone").value,
    receive_email: document.getElementById("alert_recipient_receive_email").checked,
    receive_sms: document.getElementById("alert_recipient_receive_sms").checked,
    is_active: document.getElementById("alert_recipient_is_active").checked,
    alert_types: getSelectedAlertRecipientTypes()
  };
}

async function loadAlertRecipients() {
  renderAlertRecipientTypeOptions(getSelectedAlertRecipientTypes());
  const res = await adminFetch("/alert-recipients", {
    headers: { Accept: "application/json" },
    cache: "no-store"
  });
  if (!res.ok) {
    const text = await res.text();
    showMessage("Alert recipients load failed: " + text, "error");
    return;
  }

  allAlertRecipients = await res.json();
  renderAlertRecipients();
}

function renderAlertRecipients() {
  const container = document.getElementById("alertRecipientsList");
  if (!container) return;

  container.innerHTML = "";
  if (!allAlertRecipients.length) {
    const empty = document.createElement("div");
    empty.className = "alert-empty";
    empty.textContent = "No alert recipients.";
    container.appendChild(empty);
    return;
  }

  const table = document.createElement("table");
  const header = document.createElement("tr");
  ["Name", "Email", "Phone", "Channels", "Types", "Status", "Actions"].forEach(text => {
    const th = document.createElement("th");
    th.textContent = text;
    header.appendChild(th);
  });
  table.appendChild(header);

  allAlertRecipients.forEach(recipient => {
    const row = document.createElement("tr");
    const channels = [
      Number(recipient.receive_email) ? "Email" : "",
      Number(recipient.receive_sms) ? "SMS" : ""
    ].filter(Boolean).join(", ") || "In-app only";
    const status = Number(recipient.is_active) ? "Active" : "Inactive";

    [recipient.name, recipient.email || "-", recipient.phone_number || "-", channels, (recipient.alert_types || []).map(type => alertRecipientLabels.get(type) || type).join(", "), status].forEach((value, index) => {
      const cell = document.createElement("td");
      cell.textContent = value;
      if (index === 5) {
        cell.className = `alert-recipient-status${Number(recipient.is_active) ? "" : " inactive"}`;
      }
      row.appendChild(cell);
    });

    const actions = document.createElement("td");
    const editButton = document.createElement("button");
    editButton.type = "button";
    editButton.textContent = "Edit";
    editButton.addEventListener("click", () => editAlertRecipient(recipient.id));
    actions.appendChild(editButton);

    const toggleButton = document.createElement("button");
    toggleButton.type = "button";
    toggleButton.textContent = Number(recipient.is_active) ? "Deactivate" : "Activate";
    toggleButton.addEventListener("click", () => toggleAlertRecipientActive(recipient.id));
    actions.appendChild(toggleButton);

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.textContent = "Delete";
    deleteButton.addEventListener("click", () => deactivateAlertRecipient(recipient.id));
    actions.appendChild(deleteButton);
    row.appendChild(actions);

    table.appendChild(row);
  });

  container.appendChild(table);
}

function editAlertRecipient(id) {
  const recipient = allAlertRecipients.find(item => String(item.id) === String(id));
  if (!recipient) return;

  document.getElementById("alert_recipient_id").value = recipient.id;
  document.getElementById("alert_recipient_name").value = recipient.name || "";
  document.getElementById("alert_recipient_email").value = recipient.email || "";
  document.getElementById("alert_recipient_phone").value = recipient.phone_number || "";
  document.getElementById("alert_recipient_receive_email").checked = Boolean(Number(recipient.receive_email));
  document.getElementById("alert_recipient_receive_sms").checked = Boolean(Number(recipient.receive_sms));
  document.getElementById("alert_recipient_is_active").checked = Boolean(Number(recipient.is_active));
  renderAlertRecipientTypeOptions(recipient.alert_types || []);
  document.getElementById("alert_recipient_name").focus();
}

async function saveAlertRecipient() {
  const id = document.getElementById("alert_recipient_id").value;
  const payload = getAlertRecipientPayload();
  const url = id ? `/alert-recipients/${id}` : "/alert-recipients";
  const method = id ? "PUT" : "POST";

  const res = await adminFetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Alert recipient save failed: " + text, "error");
    return;
  }

  resetAlertRecipientForm();
  showMessage("Alert recipient saved.", "success");
  await loadAlertRecipients();
}

async function toggleAlertRecipientActive(id) {
  const recipient = allAlertRecipients.find(item => String(item.id) === String(id));
  if (!recipient) return;

  const res = await adminFetch(`/alert-recipients/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...recipient, is_active: !Number(recipient.is_active) })
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Alert recipient update failed: " + text, "error");
    return;
  }

  await loadAlertRecipients();
}

async function deactivateAlertRecipient(id) {
  const res = await adminFetch(`/alert-recipients/${id}`, { method: "DELETE" });
  if (!res.ok) {
    const text = await res.text();
    showMessage("Alert recipient deactivate failed: " + text, "error");
    return;
  }

  showMessage("Alert recipient deactivated.", "success");
  await loadAlertRecipients();
}

function createManagementNameEditor(record, kind) {
  const form = document.createElement("form");
  form.className = "management-name-editor";
  const input = document.createElement("input");
  input.type = "text";
  input.required = true;
  input.value = record.name;
  input.setAttribute("aria-label", `${kind} name: ${record.name}`);
  const button = document.createElement("button");
  button.type = "submit";
  button.textContent = `Save ${kind} Name`;
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  form.append(input, button, status);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) {
      status.textContent = `${kind} name is required.`;
      input.focus();
      return;
    }
    button.disabled = true;
    status.textContent = "Saving…";
    try {
      const body = { name };
      if (kind === "Task") body.seconds_per_unit_alert_level = record.seconds_per_unit_alert_level;
      const res = await adminFetch(`/admin/${kind === "Item" ? "items" : "tasks"}/${record.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      if (!res.ok) throw new Error(await res.text());
      await loadItemTaskManagement();
      showMessage(`${kind} name updated.`, "success");
    } catch (err) {
      status.textContent = `Save failed: ${err.message}`;
    } finally {
      button.disabled = false;
    }
  });
  return form;
}

function renderItemTaskManagement() {
  const container = document.getElementById("itemTaskManagementList");
  if (!container) return;
  container.innerHTML = "";

  allItems.forEach(item => {
    const card = document.createElement("div");
    card.className = "item-task-card";

    const header = document.createElement("div");
    header.className = "item-task-card-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "item-task-card-title";

    const title = createManagementNameEditor(item, "Item");
    titleWrap.appendChild(title);

    if (item.production_company) {
      const company = document.createElement("span");
      company.className = "item-task-company";
      company.textContent = item.production_company;
      titleWrap.appendChild(company);
    }

    if (Number(item.batch_size) > 0) {
      const batchSize = document.createElement("span");
      batchSize.className = "item-task-batch-size";
      batchSize.textContent = `Batch qty ${Number(item.batch_size).toLocaleString()}`;
      batchSize.title = item.master_source_file
        ? `Imported from ${item.master_source_file}`
        : "Saved master batch quantity";
      titleWrap.appendChild(batchSize);
    }

    header.appendChild(titleWrap);

    const editButton = document.createElement("button");
    editButton.type = "button";
    editButton.textContent = "Edit Task Assignments";
    editButton.addEventListener("click", () => editItemTaskAssignments(item.id));
    header.appendChild(editButton);
    card.appendChild(header);

    const metrcEditor = document.createElement("div");
    metrcEditor.className = "metrc-name-editor";
    const metrcLabel = document.createElement("label");
    metrcLabel.textContent = "Metrc name(s)";
    const metrcInput = document.createElement("textarea");
    metrcInput.value = (item.metrc_names || []).join("\n");
    metrcInput.placeholder = "One exact Metrc Item name per line";
    metrcInput.setAttribute("aria-label", `Metrc names for ${item.name}`);
    const metrcActions = document.createElement("div");
    metrcActions.className = "metrc-name-editor-actions";
    const metrcHelp = document.createElement("span");
    metrcHelp.className = "metrc-name-editor-help";
    metrcHelp.textContent = "Use separate lines for alternate Metrc names.";
    const metrcSave = document.createElement("button");
    metrcSave.type = "button";
    metrcSave.textContent = "Save Metrc Names";
    metrcSave.addEventListener("click", () => saveItemMetrcNames(item.id, metrcInput, metrcSave));
    metrcActions.appendChild(metrcHelp);
    metrcActions.appendChild(metrcSave);
    metrcEditor.appendChild(metrcLabel);
    metrcEditor.appendChild(metrcInput);
    metrcEditor.appendChild(metrcActions);
    card.appendChild(metrcEditor);

    const assignedTaskIds = itemTaskOptionsByItemId[String(item.id)] || [];
    if (!assignedTaskIds.length) {
      const empty = document.createElement("div");
      empty.className = "empty-entries";
      empty.textContent = "No tasks assigned.";
      card.appendChild(empty);
    } else {
      const list = document.createElement("ul");
      list.className = "item-task-list";
      assignedTaskIds
        .map(taskId => allTasks.find(task => String(task.id) === String(taskId)))
        .filter(Boolean)
        .sort((a, b) => a.name.localeCompare(b.name))
        .forEach(task => {
          const itemNode = document.createElement("li");
          itemNode.appendChild(createManagementNameEditor(task, "Task"));
          const rate=planningRatesByItemTask[`${item.id}:${task.id}`];
          const label=document.createElement('span');
          const recorded=Number(task.average_seconds_per_unit),reference=Number(taskAverageReferencesByName[normalizeTaskAverageReferenceName(task.name)]?.average_seconds_per_unit);
          label.textContent=recorded>0?formatSecondsPerUnit(recorded)+' · Local measured':reference>0?formatSecondsPerUnit(reference)+' · Imported reference':rate?formatSecondsPerUnit(rate.value)+' · '+rate.label:'No data available';
          itemNode.appendChild(label);
          list.appendChild(itemNode);
        });
      const help = document.createElement("p");
      help.textContent = "Task names are shared. Renaming a task updates it for every item using it.";
      card.appendChild(help);
      card.appendChild(list);
    }

    container.appendChild(card);
  });
}

async function saveItemMetrcNames(itemId, input, button) {
  const metrcNames = String(input.value || "")
    .split(/[\n,]+/)
    .map(value => value.trim())
    .filter(Boolean);
  button.disabled = true;
  const res = await adminFetch(`/active-skus/items/${itemId}/metrc-names`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ metrc_names: metrcNames })
  });
  button.disabled = false;
  if (!res.ok) {
    showMessage("Metrc names could not be saved: " + await res.text(), "error");
    return;
  }
  showMessage("Metrc names saved.", "success");
  await loadItemTaskManagement();
}

function renderMasterTaskList() {
  const container = document.getElementById("masterTaskList");
  if (!container) return;
  container.innerHTML = "";

  allTasks.forEach(task => {
    const row = document.createElement("div");
    row.className = "master-task-row";

    const input = document.createElement("input");
    input.type = "text";
    input.value = task.name;
    input.dataset.taskId = String(task.id);
    row.appendChild(input);

    const alertInput = document.createElement("input");
    alertInput.type = "number";
    alertInput.min = "0";
    alertInput.step = "0.01";
    alertInput.value = String(Number(task.seconds_per_unit_alert_level) || 0);
    alertInput.setAttribute("aria-label", `${task.name} alert seconds per unit`);
    row.appendChild(alertInput);

    const reference = taskAverageReferencesByName[normalizeTaskAverageReferenceName(task.name)];
    const referenceLabel = document.createElement("span");
    referenceLabel.className = `ghost-average master-task-reference${reference ? "" : " empty"}`;
    referenceLabel.textContent = reference
      ? `Ghost ${formatSecondsPerUnit(reference.average_seconds_per_unit)}`
      : "No ghost avg";
    if (reference) {
      referenceLabel.title = [
        `${reference.entries || 0} entries`,
        `Imported ${reference.imported_at || ""}`,
        reference.source_file_name ? `Source: ${reference.source_file_name}` : ""
      ].filter(Boolean).join(" | ");
    }
    row.appendChild(referenceLabel);

    const averageLabel = document.createElement("span");
    averageLabel.className = "master-task-average";
    averageLabel.textContent = Number(task.average_seconds_per_unit) > 0
      ? `Local measured ${formatSecondsPerUnit(task.average_seconds_per_unit)}`
      : "";
    row.appendChild(averageLabel);

    const saveButton = document.createElement("button");
    saveButton.type = "button";
    saveButton.textContent = "Save";
    saveButton.addEventListener("click", () => updateMasterTask(task.id, input.value, alertInput.value));
    row.appendChild(saveButton);

    container.appendChild(row);
  });
}

function editItemTaskAssignments(itemId) {
  const item = allItems.find(option => String(option.id) === String(itemId));
  if (!item) return;

  document.getElementById("item_task_edit_item_id").value = String(item.id);
  document.getElementById("itemTaskEditTitle").textContent = `Edit Tasks for ${item.name}`;

  const assignedTaskIds = new Set((itemTaskOptionsByItemId[String(item.id)] || []).map(String));
  const container = document.getElementById("itemTaskEditOptions");
  container.innerHTML = "";

  allTasks.forEach(task => {
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = String(task.id);
    checkbox.checked = assignedTaskIds.has(String(task.id));
    checkbox.addEventListener("change", updateItemTaskEditCount);
    label.appendChild(checkbox);
    label.appendChild(document.createTextNode(task.name));
    container.appendChild(label);
  });

  document.getElementById("itemTaskEditPanel").hidden = false;
  updateItemTaskEditCount();
  showMessage("");
  const firstCheckbox = container.querySelector("input");
  if (firstCheckbox) firstCheckbox.focus();
}

function updateItemTaskEditCount() {
  const checkedCount = document.querySelectorAll("#itemTaskEditOptions input:checked").length;
  const totalCount = document.querySelectorAll("#itemTaskEditOptions input").length;
  const count = document.getElementById("itemTaskEditCount");
  if (!count) return;
  count.textContent = `${checkedCount} of ${totalCount} task${totalCount === 1 ? "" : "s"} assigned to this item.`;
}

function cancelItemTaskEdit() {
  document.getElementById("itemTaskEditPanel").hidden = true;
  document.getElementById("item_task_edit_item_id").value = "";
  document.getElementById("itemTaskEditOptions").innerHTML = "";
  showMessage("");
}

async function saveItemTaskAssignments() {
  const itemId = document.getElementById("item_task_edit_item_id").value;
  if (!itemId) return;

  const taskIds = Array.from(document.querySelectorAll("#itemTaskEditOptions input:checked"))
    .map(input => Number(input.value));

  const res = await adminFetch(`/admin/items/${itemId}/tasks`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ task_ids: taskIds })
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Save failed: " + text, "error");
    return;
  }

  cancelItemTaskEdit();
  showMessage("Item tasks updated.", "success");
  await loadItemTaskManagement();
}

async function addMasterTask() {
  const input = document.getElementById("new_master_task_name");
  const alertInput = document.getElementById("new_master_task_alert_level");
  const name = input.value.trim();
  const alertLevel = Number(alertInput.value) || 0;
  if (!name) {
    showMessage("Task name is required.", "error");
    input.focus();
    return;
  }
  if (alertLevel < 0) {
    showMessage("Alert level must be zero or greater.", "error");
    alertInput.focus();
    return;
  }

  const res = await adminFetch("/admin/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, seconds_per_unit_alert_level: alertLevel })
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Task add failed: " + text, "error");
    return;
  }

  input.value = "";
  alertInput.value = "";
  showMessage("Task added.", "success");
  await loadItemTaskManagement();
}

async function addNewItem() {
  const input = document.getElementById("new_item_name");
  const companySelect = document.getElementById("new_item_company");
  const name = input.value.trim();
  const productionCompany = companySelect.value;

  if (!name) {
    showMessage("Item name is required.", "error");
    input.focus();
    return;
  }

  const res = await adminFetch("/admin/items", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, production_company: productionCompany })
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Item add failed: " + text, "error");
    return;
  }

  input.value = "";
  companySelect.value = "Hijnx";
  showMessage("Item added.", "success");
  await loadLookups();
  await loadItemTaskManagement();
}

async function updateMasterTask(taskId, nameValue, alertLevelValue) {
  const name = String(nameValue || "").trim();
  const alertLevel = Number(alertLevelValue) || 0;
  if (!name) {
    showMessage("Task name is required.", "error");
    return;
  }
  if (alertLevel < 0) {
    showMessage("Alert level must be zero or greater.", "error");
    return;
  }

  const res = await adminFetch(`/admin/tasks/${taskId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, seconds_per_unit_alert_level: alertLevel })
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Task update failed: " + text, "error");
    return;
  }

  showMessage("Task updated.", "success");
  await loadItemTaskManagement();
}

function exportCSV() {
  if (!reportData.length) return;

  let csv = "Date,Status,Employee,Item,Dispensary,Task,Qty,Total Time,Sec/Unit,Notes\n";

  reportData.forEach(entry => {
    csv += [
      entry.work_date,
      getEntryDataStatus(entry),
      entry.employee,
      entry.item,
      entry.dispensary_name || "",
      entry.task,
      entry.quantity,
      entry.duration_seconds,
      Math.round(entry.sec_per_unit || 0),
      entry.notes || ""
    ].map(csvValue).join(",") + "\n";
  });

  const blob = new Blob([csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);

  const a = document.createElement("a");
  a.href = url;
  a.download = "report.csv";
  a.click();
  URL.revokeObjectURL(url);
}

function countGroupedTasks(tasks) {
  return groupDailyTaskAssignments(tasks).length;
}

function createDailyReportCard({ title, count, note, className, onFocus }) {
  const card = document.createElement("button");
  card.type = "button";
  card.className = `daily-report-card ${className}`;
  card.addEventListener("click", onFocus);

  const heading = document.createElement("h4");
  heading.textContent = title;
  card.appendChild(heading);

  const countElement = document.createElement("div");
  countElement.className = "daily-report-card-count";
  countElement.textContent = String(count);
  card.appendChild(countElement);

  const noteElement = document.createElement("div");
  noteElement.className = "daily-report-card-note";
  noteElement.textContent = note;
  card.appendChild(noteElement);

  return card;
}

function showDailyReportFocus(titleText, fill) {
  const panel = document.getElementById("dailyReportFocus");
  const title = document.getElementById("dailyReportFocusTitle");
  const body = document.getElementById("dailyReportFocusBody");
  if (!panel || !title || !body) return;

  title.textContent = titleText;
  body.innerHTML = "";
  fill(body);
  panel.hidden = false;
  const closeButton = panel.querySelector("button");
  if (closeButton) closeButton.focus();
}

function closeDailyReportFocus() {
  const panel = document.getElementById("dailyReportFocus");
  const body = document.getElementById("dailyReportFocusBody");
  if (!panel) return;

  panel.hidden = true;
  if (body) body.innerHTML = "";
}

function getBatchesFromScheduleRows(rows) {
  return rows.flatMap(row => {
    const payload = parseSchedulePayload(row.tasks);
    return [
      ...payload.batchHijnx.map((batch, index) => ({
        label: "Hijnx",
        batchType: "hijnx",
        batchIndex: batch.legacyIndex ?? index,
        scheduleDate: row.schedule_date,
        revision: row.revision,
        ...batch
      })),
      ...payload.batchSb.map((batch, index) => ({
        label: "SB",
        batchType: "sb",
        batchIndex: batch.legacyIndex ?? index,
        scheduleDate: row.schedule_date,
        revision: row.revision,
        ...batch
      }))
    ];
  });
}

function appendLegacyProductionHistory(container,history){
  const details=document.createElement('details'),summary=document.createElement('summary');summary.textContent='Historical legacy evidence';details.append(summary);
  const date=document.createElement('p');date.textContent='Original batch date '+history.originalDate+' · Original work dates '+(history.originalDates?.join(', ')||'unspecified');details.append(date);
  for(const entry of history.originalTasks||[]){const task=entry.task,line=document.createElement('p');line.textContent=(task.text||'Historical task')+' · '+(task.scheduleDate||'Unscheduled')+' · '+(task.completedDates?.length?'Recorded completion '+task.completedDates.join(', '):'Completion unconfirmed')+' · '+(task.totalHours??'Unknown')+' recorded/scheduled hours';details.append(line);}
  container.append(details);
}
function appendCompletionReconciliation(card,batchId,reload,open=false,compact=false,due=[],dueLabel="Scheduled today") {
  const worklist=compact==="worklist"||compact==="calendar-modal";
  const panel=document.createElement('details'), heading=document.createElement('summary');
  heading.textContent=compact?'Checklist & labor':'Edit completion and actual labor';if(compact){panel.addEventListener('click',event=>event.stopPropagation());panel.addEventListener('keydown',event=>event.stopPropagation());}panel.dataset.adminProductionChecklist='';panel.dataset.batchId=batchId;panel.className=compact==='calendar-modal'?'admin-completion worklist-completion calendar-quick-completion':worklist?'admin-completion worklist-completion':compact?'admin-completion calendar-quick-completion':'admin-completion';panel.append(heading);card.append(panel);
  panel.addEventListener('toggle',async()=>{
    if(!panel.open||panel.dataset.loaded)return;
    const message=document.createElement('p');panel.append(message);
    try{
      const root='/admin/outstanding-production/batches/'+encodeURIComponent(batchId);
      const response=await adminFetch(root+'/admin-completion'),data=await response.json();
      if(!response.ok)throw Error(data.message);
      const model=data;
      if(data.batch.processPlan)window.LaborCalculationHistory?.link(panel,{itemId:data.batch.itemId,product:data.batch.name,batchId:data.batch.id});
      if(data.batch.legacyProductionHistory)appendLegacyProductionHistory(panel,data.batch.legacyProductionHistory);
      if(data.batch.legacyProductionHistory?.historical){message.textContent="Historical batch · legacy evidence retained.";panel.dataset.loaded="true";return;}
      if(data.batch.archivedTasks?.length){
        const history=document.createElement('details'),title=document.createElement('summary');title.textContent='Archived legacy assignments ('+data.batch.archivedAssignmentCount+')';history.append(title);
        for(const task of data.batch.archivedTasks){const line=document.createElement('p');line.textContent=task.text+' · '+task.legacyArchivedDays.map(day=>day.date+' ('+((task.completedDates||[]).includes(day.date)?'recorded complete':'completion unconfirmed')+')').join(', ');history.append(line);}panel.append(history);
        if(data.batch.legacyAssignmentsArchived){message.textContent='Archived legacy assignments are retained as read-only history.';panel.dataset.loaded='true';return;}
      }
      const fields=[],latest=new Map();
      for(const receipt of data.checklistConfirmations)for(const entry of receipt.laborEntries||[])latest.set(entry.id,entry);
      function input(label,type,parent=panel){
        const wrap=document.createElement('label'),control=document.createElement('input');control.type=type;wrap.append(document.createTextNode(label+' '),control);parent.append(wrap);return control;
      }
      if(!compact&&data.measurementEligibility){const status=document.createElement('p');status.textContent=data.measurementEligibility.eligible?'Verified measurement evidence':'Measurement review · '+data.measurementEligibility.reasons.join(', ');panel.append(status);}
      const combined=document.createElement('p');combined.textContent='Recorded employee sessions · '+(data.actual?.finalized==null?'Unknown':(data.actual.finalized/3600000).toFixed(2)+' person-hours');panel.append(combined);
      if(data.batch.processPlan&&data.batch.permanent)window.AdaptiveLabor?.fullRecord(panel,data.batch.id,reload);
      if(data.progress.expected?.reviewedAdditionalSeconds!=null){const actual=document.createElement('p');actual.textContent='Known combined actual labor · '+(data.progress.expected.actualSeconds/3600).toFixed(2)+' person-hours (includes reviewed labor)';panel.append(actual);}
      for(const line of data.batch.requirements.filter(row=>!['cancelled','closed','not_applicable'].includes(row.status))){
        const row=document.createElement('div');row.className=compact?'calendar-quick-task':'capacity-grid';panel.append(row);
        const complete=input(line.name+' complete','checkbox',row);complete.checked=line.status==='completed';
        if(due.includes(line.id)){const flag=document.createElement('strong');flag.className='worklist-due';flag.textContent=dueLabel;row.append(flag);}
        const attribution=document.createElement('small');attribution.textContent=line.completion?.completedAt?('Completed '+line.completion.completedAt+' · '+(line.completion.reviewer||line.completion.employeeName|| (line.completion.employeeId?'Employee '+line.completion.employeeId:'Recorded confirmation'))):line.status==='completed'?'Completed · attribution unavailable':'Open';
        if(worklist){const detail=document.createElement('details'),title=document.createElement('summary');title.textContent='Completion details';detail.append(title,attribution);row.append(detail);}else row.append(attribution);
        const labor=document.createElement(compact?'div':'details');if(!compact){const laborHeading=document.createElement('summary');laborHeading.textContent='Actual labor';labor.append(laborHeading);}row.append(labor);
        const hours=input('Combined person-hours','number',labor);hours.min='0';hours.step='any';
        const prior=latest.get(line.id);
        const actual=data.progress.requirements.find(item=>item.id===line.id);
        if(actual?.completionUnconfirmed){const note=document.createElement('small');note.textContent='Completion Unconfirmed — Full Labor Recorded';row.append(note);}
        if(data.batch.processPlan&&line.processKey)window.AdaptiveLabor?.editor(row,{batchId:data.batch.id,processKey:line.processKey,name:line.name,quantity:Number(data.batch.quantity),unit:data.batch.basis,rate:actual?.rateProvenance||line.rateProvenance,reload:()=>reload(data.batch.id)});
        const allocation=data.laborAllocation?.rows.find(task=>task.id===line.id);
        const recorded=allocation?(allocation.directMs+allocation.allocatedMs)/1000:actual?.attributedSeconds??actual?.phaseSeconds;
        const reliable=recorded>0?recorded:null;
        if(compact){const info=document.createElement('small');info.textContent=allocation?.reviewedTotalMs!=null?'Saved reviewed total: '+(allocation.reviewedTotalMs/3600000).toFixed(2)+' h':prior?.seconds!=null?'Previous reviewed total · review current labor evidence':reliable!=null?'Recorded/allocated: '+(reliable/3600).toFixed(2)+' h':line.status==='completed'?'Completed · missing labor':'Labor unknown';row.append(info);}
        if(prior){hours.value=prior.seconds==null?'':String(prior.seconds/3600);hours.title='Previous reviewed total';}
        else if(reliable!=null){hours.value=String(reliable/3600);hours.title='Existing attributed person-hours for review';}hours.placeholder='Unknown';
        const mode=document.createElement('select');mode.setAttribute('aria-label',line.name+' measurement type');
        for(const [value,label] of [['total','Confirmed inclusive total'],['additional','Additional unrecorded labor'],['correction','Correction'],['clear','Mark previous measurement unknown']])mode.add(new Option(label,value));
        if(!compact)labor.append(mode);
        if(!compact&&(reliable!=null||prior?.seconds!=null)){
          const use=document.createElement('button');use.type='button';use.textContent='Use existing labor for review';use.onclick=()=>{hours.value=(prior?.seconds??reliable)/3600;mode.value=prior?'correction':'total';hours.dispatchEvent(new Event('input'));};labor.append(use);
        }
        const field={line,complete,hours,mode,initialHours:hours.value,edited:false};hours.oninput=hours.onchange=()=>{field.edited=true;};
        mode.onchange=()=>{
          field.edited=true;
          hours.disabled=mode.value==='clear';
          if(mode.value==='additional'){hours.value='';hours.placeholder='Additional hours only';}
          else if(mode.value==='clear')hours.value='';
        };
        fields.push(field);
      }
      const controls=document.createElement('div');controls.className='readiness-controls';panel.append(controls);
      const metrc=input('Explicitly confirm Final Count in METRC','checkbox'),laborReview=document.createElement('details'),laborTitle=document.createElement('summary');laborTitle.textContent='Labor correction review';laborReview.append(laborTitle);panel.append(laborReview);
      const basis=input('Confirm combined employee person-hours, counted once across processes','checkbox',laborReview),reviewer=input('Declared reviewing administrator','text',laborReview),reason=input('Correction reason / note','text',laborReview);
      // The input labels already establish the unit and inclusive-total basis.
      // Keep the confirmation visible, with that routine basis selected by default.
      basis.checked=true;reviewer.value='Administrator';
      if(compact){laborReview.open=true;reviewer.parentElement.hidden=true;const hint=document.createElement('small');hint.textContent='Enter combined person-hours across employees, including any recorded sessions. A reason is required when correcting saved hours or entering zero.';laborReview.append(hint);}
      const save=document.createElement('button');save.type='button';save.textContent='Save completion and labor';controls.append(save);
      const waitConfirmation=fields.some(row=>row.line.review?.dependencies?.some(dependency=>dependency.waitHours>0))?input('Confirm all required waiting periods actually elapsed (historical correction)','checkbox'):null;
      const saveStatus=document.createElement('p');saveStatus.setAttribute('role','status');saveStatus.className='completion-save-status';controls.append(saveStatus);
      let pending=null;
      save.onclick=async()=>{
        save.disabled=true;saveStatus.textContent='Saving…';saveStatus.classList.remove('error');
        let committed=false;
        try{
          const entries=fields.map(row=>{
            const edited=row.hours.value!==row.initialHours||row.edited&&(row.mode.value!=='total'||!latest.has(row.line.id));
            return {id:row.line.id,completed:row.complete.checked,hours:edited&&row.hours.value!==''&&row.mode.value!=='clear'?Number(row.hours.value):null,mode:edited?row.mode.value:'total'};
          });
          if(entries.some(entry=>entry.hours!=null||entry.mode==='clear')&&!basis.checked){laborReview.open=true;basis.focus();throw Error('Confirm combined person-hours before saving.');}
          if(entries.some(entry=>entry.mode==='clear'||entry.hours!=null&&(latest.has(entry.id)||entry.hours===0||entry.mode==='correction'))&&!reason.value.trim()){laborReview.open=true;reason.focus();throw Error('Enter a correction reason for changed or zero hours.');}
          const metadata=worklist?dailyMetrcBatches.find(entry=>administrativeBatchId(entry)===batchId&&entry.metadataBaseRevision===model.calendarRevision):null;
          const body={calendarRevision:metadata?.revision??model.calendarRevision,reviewer:reviewer.value,reason:reason.value,measurementBasis:basis.checked?'person-hours':null,metrcConfirmed:metrc.checked,confirmedHistoricalWaits:waitConfirmation?.checked===true,entries};
          const fingerprint=JSON.stringify(body);if(pending?.fingerprint!==fingerprint)pending={fingerprint,requestId:crypto.randomUUID()};
          // Keep the unsaved form visible even if the administrator session expires.
          const result=await fetch(root+'/reconcile-completion',{method:'POST',redirect:'manual',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,requestId:pending.requestId})});
          if(result.status===401||result.status===403||result.type==='opaqueredirect')throw Error('Administrator access expired. Sign in again in another tab, then retry.');
          const value=await result.json().catch(()=>null);
          if(!result.ok)throw Error(value?.message||'Save failed (HTTP '+result.status+').');
          if(!value?.batch?.id)throw Error('Save confirmation unavailable. Retry to verify the original request.');
          committed=true;saveStatus.textContent='Completion and labor saved.';showMessage('Completion and labor saved.','success');
          await reload(value.batch.id);
        }catch(error){
          saveStatus.classList.toggle('error',!committed);
          saveStatus.textContent=committed?'Saved successfully. Refresh the workspace to see your changes.':(error.message||'Save failed.')+' Your changes remain entered.';
          if(saveStatus.isConnected)saveStatus.scrollIntoView({block:'nearest'});
        }finally{save.disabled=false;}
      };
      if(compact&&!worklist){panel.dataset.loaded='true';return;}
      const all=document.createElement('button');all.type='button';all.textContent='Complete All';all.onclick=()=>{
        const final=fields.find(row=>row.line.processKey==='finalCountEnteredMetrc'&&row.line.status!=='completed');
        if(final&&!confirm('Confirm that Final Count has been entered in METRC?'))return;
        if(final)metrc.checked=true;fields.forEach(row=>row.complete.checked=true);save.click();
      };controls.prepend(all);
      const reopen=document.createElement('button');reopen.type='button';reopen.textContent='Reopen Batch';reopen.onclick=()=>{if(confirm('Reopen all completed work in this batch?')){fields.forEach(row=>row.complete.checked=false);save.click();}};controls.append(reopen);
      if(!data.batch.permanent){
        const initialize=document.createElement('button');initialize.type='button';initialize.textContent='Enable actual quantity records';
        initialize.onclick=async()=>{initialize.disabled=true;try{
          const result=await adminFetch(root+'/reconcile-completion',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({requestId:crypto.randomUUID(),calendarRevision:model.calendarRevision,initialize:true,entries:[]})});
          const value=await result.json();if(!result.ok)throw Error(value.message);await reload(value.batch.id);
        }catch(error){message.textContent=error.message;}finally{initialize.disabled=false;}};panel.append(initialize);
      }
      const output=data.output;
      if(data.evidenceWarning){const warning=document.createElement('p');warning.textContent=data.evidenceWarning;panel.append(warning);}
      if(data.batch.permanent&&!data.batch.processPlan&&(data.legacyOutputAllowed||data.legacyOutput)){
        const legacyOutputPanel=document.createElement('details'),summary=document.createElement('summary');summary.textContent='Review actual output (unmapped legacy evidence)';legacyOutputPanel.append(summary);panel.append(legacyOutputPanel);
        const notice=document.createElement('p');notice.textContent='This quantity is retained in the batch audit history until its product and measurement relationship can be reviewed.';legacyOutputPanel.append(notice);
        const quantity=input('Actual quantity','number',legacyOutputPanel);quantity.min='0';quantity.step='any';quantity.value=data.legacyOutput?.quantity??'';
        const unit=input('Measurement unit','text',legacyOutputPanel);unit.value=data.legacyOutput?.unit||'';
        const note=input('Output review reason','text',legacyOutputPanel);
        const record=document.createElement('button');record.type='button';record.textContent='Save actual quantity';legacyOutputPanel.append(record);
        record.onclick=async()=>{record.disabled=true;try{
          if(quantity.value==='')throw Error('Enter an actual quantity.');
          const result=await adminFetch(root+'/reconcile-completion',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({requestId:crypto.randomUUID(),calendarRevision:model.calendarRevision,reason:note.value,entries:[],legacyOutput:{quantity:Number(quantity.value),unit:unit.value}})});
          const value=await result.json();if(!result.ok)throw Error(value.message);await reload(value.batch.id);
        }catch(error){message.textContent=error.message;}finally{record.disabled=false;}};
      }
      if(output){
        const outputPanel=document.createElement('details'),summary=document.createElement('summary');summary.textContent='Review production output';outputPanel.append(summary);panel.append(outputPanel);
        const basisField=input('Confirmed output basis','text',outputPanel);basisField.value=output.basis||'';
        const quantity=input('Accepted output quantity','number',outputPanel);quantity.min='0';quantity.step='any';
        const outputReason=input('Output confirmation / correction reason','text',outputPanel);
        const existing=document.createElement('select');existing.setAttribute('aria-label','Output record to correct');existing.add(new Option('New accepted output',''));
        const superseded=new Set(output.history.map(row=>row.supersedes_id));
        for(const row of output.history.filter(row=>row.kind==='accepted'&&!row.batch_task_id&&!row.phase&&!superseded.has(row.id)))existing.add(new Option(row.quantity+' '+row.basis+' · '+row.effective_at,row.id));
        existing.onchange=()=>{const row=output.history.find(item=>item.id===existing.value);if(row){quantity.value=row.quantity;basisField.value=row.basis;}};
        outputPanel.append(existing);if(existing.options.length===2){existing.selectedIndex=1;existing.onchange();}
        let pendingOutput=null;
        const outputWrite=async body=>{
          const values={...body,basis:basisField.value,reason:outputReason.value};
          const fingerprint=JSON.stringify(values);
          if(pendingOutput?.fingerprint!==fingerprint)pendingOutput={fingerprint,requestId:crypto.randomUUID()};
          const response=await adminFetch('/admin/production-output/'+encodeURIComponent(batchId),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...values,request_id:pendingOutput.requestId})});
          const saved=await response.json().catch(()=>null);
          if(!response.ok)throw Error(saved?.message||'Output save failed (HTTP '+response.status+').');
          if(!saved?.id)throw Error('Output save confirmation unavailable. Retry to verify the original request.');
          pendingOutput=null;await reload();
        };
        for(const [label,action] of [['Confirm planned output basis',()=>outputWrite({kind:'plan',planned:output.planned,previous_plan:output.history.find(row=>row.kind==='plan'&&!superseded.has(row.id))?.id||null})],
          ['Save accepted output',()=>{if(quantity.value==='')throw Error('Enter an actual output quantity.');const row=output.history.find(item=>item.id===existing.value);return outputWrite({kind:'accepted',quantity:Number(quantity.value),...(row?{supersedes_id:row.id,revision:row.revision}:{})});}]]){
          const control=document.createElement('button');control.type='button';control.textContent=label;control.onclick=async()=>{control.disabled=true;try{await action();}catch(error){message.textContent=error.message;}finally{control.disabled=false;}};outputPanel.append(control);
        }
      }
      const audit=document.createElement('details'),auditLabel=document.createElement('summary');auditLabel.textContent='Administrative correction history';audit.append(auditLabel);
      for(const receipt of data.checklistConfirmations.filter(item=>item.actor==='administrator')){
        const item=document.createElement('p');item.textContent=receipt.recordedAt+' · '+(receipt.reviewer||'Administrator')+' · '+(receipt.reason||'')+' · '+receipt.tasks.map(task=>task.name+' '+(task.completed===false?'reopened':'completed')).join(', ')+' '+(receipt.laborEntries||[]).map(entry=>(entry.seconds==null?'Unknown':entry.seconds/3600+' person-hours')+' ('+entry.mode+')').join(', ')+(receipt.legacyOutput?' · Actual output '+receipt.legacyOutput.quantity+' '+receipt.legacyOutput.unit:'');audit.append(item);
      }panel.append(audit);
      panel.dataset.loaded='true';
    }catch(error){message.textContent=error.message;}
  });
  if(open)panel.open=true;return panel;
}

function appendLaborAllocation(card,batchId,reload){
  const panel=document.createElement('details'),title=document.createElement('summary');
  title.textContent='Allocate Labor';panel.append(title);card.append(panel);
  panel.addEventListener('toggle',async()=>{
    if(!panel.open||panel.dataset.loaded)return;
    panel.dataset.loaded='true';
    const message=document.createElement('p');panel.append(message);
    try{
      const root='/admin/outstanding-production/batches/'+encodeURIComponent(batchId);
      const response=await adminFetch(root+'/admin-completion'),detail=await response.json();
      if(!response.ok)throw Error(detail.message);
      const model=detail.laborAllocation;
      if(!model){message.textContent='A permanent batch and confirmed product relationship are required to allocate recorded labor.';return;}
      const hours=ms=>(ms/3600000).toFixed(3)+' h';
      const latest=new Map();for(const receipt of detail.checklistConfirmations)for(const entry of receipt.laborEntries||[])latest.set(entry.id,entry);
      const summary=document.createElement('p');summary.textContent=detail.batch.name+' · Actual output '+(detail.output?.groups?.find(group=>!group.batch_task_id&&!group.phase&&group.basis===detail.output.basis)?.accepted??detail.legacyOutput?.quantity??'Unknown')+' '+(detail.output?.basis??detail.legacyOutput?.unit??'')+' · Recorded '+hours(model.recordedMs)+' · Direct '+hours(model.directMs)+' · Allocated '+hours(model.allocatedMs);panel.append(summary);
      const candidates=[];
      if(model.candidates.length){
        const label=document.createElement('p');label.textContent='Associate finished product-only sessions with this batch after reviewing the employee and date.';panel.append(label);
        for(const source of model.candidates){
          const wrap=document.createElement('label'),box=document.createElement('input');box.type='checkbox';box.checked=model.selected.includes(source.id);wrap.append(box,document.createTextNode(' '+source.employee+' · '+source.date+' · '+hours(source.ms)));panel.append(wrap,document.createElement('br'));candidates.push({source,box});
        }
      }
      const remaining=document.createElement('p');panel.append(remaining);
      const table=document.createElement('table');table.className='labor-allocation-table';panel.append(table);
      const header=table.insertRow();
      for(const text of ['Process','Direct labor','Allocated hours','Combined recorded','Manual labor / reviewed total']){const th=document.createElement('th');th.textContent=text;header.append(th);}
      const fields=[];
      for(const task of model.rows){
        const row=table.insertRow();row.insertCell().textContent=task.name;row.insertCell().textContent=hours(task.directMs);
        const input=document.createElement('input');input.type='number';input.min='0';input.step='any';input.value=String(task.allocatedMs/3600000);input.setAttribute('aria-label','Allocated hours for '+task.name);row.insertCell().append(input);
        fields.push({task,input,combined:row.insertCell()});const prior=latest.get(task.id);row.insertCell().textContent=task.manualAdditionalMs!=null?hours(task.manualAdditionalMs)+' additional':prior?.seconds!=null?hours(prior.seconds*1000)+' reviewed total':'Unknown';
        for(const [index,cell] of [...row.cells].entries())cell.dataset.label=header.cells[index].textContent;
      }
      const reason=document.createElement('input');reason.placeholder='Review reason';reason.setAttribute('aria-label','Allocation review reason');panel.append(reason);
      const save=document.createElement('button');save.type='button';save.textContent='Save reviewed allocations';panel.append(save);
      function recalculate(){
        const selectedPool=model.poolMs+candidates.reduce((sum,{source,box})=>sum+(box.checked&&!model.selected.includes(source.id)?source.poolMs:!box.checked&&model.selected.includes(source.id)?-source.poolMs:0),0);
        const total=fields.reduce((sum,{input})=>sum+Math.round(Number(input.value)*3600000),0);
        for(const {task,input,combined} of fields)combined.textContent=hours(task.directMs+Math.round(Number(input.value)*3600000));
        remaining.textContent='Remaining unassigned: '+hours(selectedPool-total);
        save.disabled=total>selectedPool||fields.some(({input})=>!input.validity.valid)||model.unreliable;
      }
      for(const {input} of fields)input.oninput=recalculate;
      for(const {box} of candidates)box.onchange=recalculate;
      if(model.stale||model.unreliable)message.textContent='Some labor evidence changed or requires review. Check the records before saving.';
      recalculate();
      let pending;
      save.onclick=async()=>{save.disabled=true;try{
        const body={token:model.token,reason:reason.value,sources:candidates.filter(row=>row.box.checked).map(row=>row.source.id),entries:fields.map(({task,input})=>({id:task.id,ms:Math.round(Number(input.value)*3600000)}))};
        const fingerprint=JSON.stringify(body);if(pending?.fingerprint!==fingerprint)pending={fingerprint,requestId:crypto.randomUUID()};
        const result=await adminFetch(root+'/labor-allocation',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,requestId:pending.requestId})});
        const value=await result.json();if(!result.ok)throw Error(value.message);
        await reload();
      }catch(error){message.textContent=error.message;recalculate();}};
      const audit=document.createElement('details'),label=document.createElement('summary');label.textContent='Allocation history';audit.append(label);panel.append(audit);
      for(const entry of model.history){const row=document.createElement('p');row.textContent=entry.recordedAt+' · '+entry.reviewer+' · '+entry.reason+' · '+hours(entry.allocations.reduce((sum,allocation)=>sum+allocation.ms,0));audit.append(row);}
    }catch(error){message.textContent=error.message;delete panel.dataset.loaded;}
  });
}

function createBatchTrackerCard(batch, completed) {
  const progress = getBatchProgress(batch);
  const card = document.createElement("article");
  card.className = `batch-tracker-card${completed ? " completed" : ""}`;

  const title = document.createElement("div");
  title.className = "batch-tracker-title";
  title.textContent = `${batch.label}: ${batch.item}`;
  card.appendChild(title);

  const scheduled = document.createElement("div");
  scheduled.className = "batch-tracker-meta";
  scheduled.textContent = `Scheduled day: ${formatDisplayDate(batch.scheduleDate)}`;
  card.appendChild(scheduled);
  if (!batch.batch_id) {
    const notice = document.createElement("p");
    notice.textContent = "This batch can use the checklist. Batch-linked Production Tracking requires a permanent batch ID.";
    card.appendChild(notice);
  }

  if (batch.units) {
    const units = document.createElement("div");
    units.className = "batch-tracker-meta";
    units.textContent = `Units: ${batch.units}`;
    card.appendChild(units);
  }

  const progressRow = document.createElement("div");
  progressRow.className = "batch-tracker-progress";

  const pie = document.createElement("div");
  pie.className = "daily-batch-pie";
  pie.style.setProperty("--progress", `${progress.percent}%`);
  progressRow.appendChild(pie);

  const status = document.createElement("div");
  status.className = "batch-tracker-status";
  status.textContent = `${progress.percent}% - ${getBatchStatusText(batch)}`;
  progressRow.appendChild(status);
  card.appendChild(progressRow);

  const checklist = document.createElement("ul");
  for(const check of batchChecklistItems) {
    const row=document.createElement("li");
    row.textContent=check.label+(batch.processPlan&&!batch.processPlan.processes.some(process=>process.key===check.key&&process.applicable)?" · Not Applicable":batch.checklist?.[check.key]?" · Complete":" · Open");
    checklist.append(row);
  }
  const checklistOverview=document.createElement("details"),checklistTitle=document.createElement("summary");checklistTitle.textContent="Checklist overview";checklistOverview.append(checklistTitle,checklist);card.append(checklistOverview);
  if(batch.batch_id) window.ProductionProgress?.admin(card,batch.batch_id,{readOnly:true});
  if(batch.processPlan)window.LaborCalculationHistory?.link(card,{itemId:batch.processPlan.itemId,product:batch.item,batchId:batch.batch_id});
  appendCompletionReconciliation(card,administrativeBatchId(batch),loadBatchTracker);
  appendLaborAllocation(card,administrativeBatchId(batch),loadBatchTracker);
  return card;
}

function administrativeBatchId(batch) {
  return batch.batch_id||'legacy:'+batch.scheduleDate+':'+batch.batchType+':'+batch.batchIndex;
}

function appendActiveProductionChecklist(card,batch,open=false) {
  const reload=async id=>{
    if(getActiveAdminTabName()==='calendar'){
      closeAdminCalendarDayFocus();await loadAdminCalendar();
    }else await loadDailyReport(id);
  };
  const panel=appendCompletionReconciliation(card,administrativeBatchId(batch),reload,open,getActiveAdminTabName()==='calendar');
  panel.addEventListener('click',event=>event.stopPropagation());
  if(batch.batch_id)window.ProductionProgress?.admin(card,batch.batch_id,{onSaved:()=>reload(batch.batch_id)});
}

function formatBatchTrackerDayHeading(isoDate) {
  const [year, month, day] = isoDate.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return `${dayNames[date.getDay()]} ${formatDisplayDate(isoDate)}`;
}

function renderBatchTrackerSection(containerId, batches, emptyText, completed = false) {
  const container = document.getElementById(containerId);
  container.innerHTML = "";

  if (!batches.length) {
    const empty = document.createElement("div");
    empty.className = "calendar-focus-empty";
    empty.textContent = emptyText;
    container.appendChild(empty);
    return;
  }

  const batchesByDate = new Map();
  batches.forEach(batch => {
    if (!batchesByDate.has(batch.scheduleDate)) {
      batchesByDate.set(batch.scheduleDate, []);
    }
    batchesByDate.get(batch.scheduleDate).push(batch);
  });

  batchesByDate.forEach((dayBatches, scheduleDate) => {
    const dayGroup = document.createElement("section");
    dayGroup.className = "batch-tracker-day";

    const heading = document.createElement("div");
    heading.className = "batch-tracker-day-heading";
    heading.textContent = formatBatchTrackerDayHeading(scheduleDate);
    dayGroup.appendChild(heading);

    const cards = document.createElement("div");
    cards.className = "batch-tracker-day-cards";
    dayBatches.forEach(batch => cards.appendChild(createBatchTrackerCard(batch, completed)));
    dayGroup.appendChild(cards);

    container.appendChild(dayGroup);
  });
}

async function loadIncompleteDataBatches(){
  const panel=document.getElementById('incompleteDataBatchesPanel');
  panel.replaceChildren();
  const title=document.createElement('h3');title.textContent='Incomplete Data Batches';panel.append(title);
  const search=document.createElement('input');search.type='search';search.placeholder='Product, batch, date, process or missing data';search.setAttribute('aria-label',search.placeholder);panel.append(search);
  const count=document.createElement('p'),host=document.createElement('div');panel.append(count,host);
  try{
    const response=await adminFetch('/admin/incomplete-data-batches'),rows=await response.json();
    if(!response.ok)throw Error(rows.message);
    const category=document.createElement('select');category.setAttribute('aria-label','Missing-data category');category.add(new Option('All missing-data categories',''));
    for(const [value,label] of [['labor','Labor measurement'],['quantity','Quantity or output'],['scope','Production scope'],['completion','Completion'],['legacy','Legacy scope']])category.add(new Option(label,value));
    panel.insertBefore(category,count);
    function render(){
      host.replaceChildren();const filtered=rows.filter(row=>JSON.stringify(row).toLowerCase().includes(search.value.trim().toLowerCase())&&(!category.value||row.reasons.some(reason=>reason.includes(category.value))));
      count.textContent=filtered.length+' of '+rows.length+' batches requiring reconciliation';
      for(const row of filtered){
        const article=document.createElement('article');article.className='batch-tracker-card';
        const heading=document.createElement('h4');heading.textContent=row.name+' · '+(row.legacy?'Cook date '+row.date+' · completion date unresolved':row.date);article.append(heading);
        const details=document.createElement('p');details.textContent=row.id+' · Quantity '+row.quantity+' · '+row.reasons.join(', ');article.append(details);
        if(Number.isFinite(row.unassignedHours)){const unassigned=document.createElement('p');unassigned.textContent='Unassigned recorded labor: '+row.unassignedHours.toFixed(2)+' person-hours';article.append(unassigned);}
        if(row.remaining){const work=document.createElement('p');work.textContent='Confirmed operational completion · Known remaining labor '+(row.remaining.knownSeconds==null?'Unknown':row.remaining.knownSeconds/3600+' person-hours');article.append(work);}
        for(const entry of row.measurements){const line=document.createElement('p');line.textContent=entry.name+' · '+(entry.seconds==null?'Unknown':entry.seconds/3600+' person-hours');article.append(line);}
        appendCompletionReconciliation(article,row.id,loadIncompleteDataBatches);appendLaborAllocation(article,row.id,loadIncompleteDataBatches);host.append(article);
      }
    }
    search.oninput=category.onchange=render;render();
  }catch(error){count.textContent=error.message;}
}

async function loadBatchTracker() {
  const todayDate = dateOnly(new Date());
  const from = document.getElementById("completionHistoryFrom").value || toIsoDate(addDays(todayDate, -3650));
  const to = document.getElementById("completionHistoryTo").value || toIsoDate(addDays(todayDate, 1095));
  const scheduleRes = await fetch(`/schedule?from=${from}&to=${to}`);

  if (!scheduleRes.ok) {
    showMessage("Could not load production completion history.", "error");
    return;
  }

  const rows = await scheduleRes.json();
  const search=document.getElementById("completionHistorySearch").value.trim().toLowerCase();
  const batches = getBatchesFromScheduleRows(rows).filter(batch=>[batch.item,batch.batch_id,batch.scheduleDate,batch.label]
    .some(value=>String(value||"").toLowerCase().includes(search)));
  const workingBatches = batches
    .filter(batch => {
      const progress = getBatchProgress(batch);
      return progress.completed < progress.total;
    })
    .sort((a, b) => a.scheduleDate.localeCompare(b.scheduleDate));
  const completedBatches = batches
    .filter(batch => {
      const progress = getBatchProgress(batch);
      return progress.completed === progress.total;
    })
    .sort((a, b) => b.scheduleDate.localeCompare(a.scheduleDate));

  const filter=document.getElementById("completionHistoryStatus").value;
  renderBatchTrackerSection("batchTrackerWorking", filter==="completed"?[]:workingBatches, "No working batches.");
  renderBatchTrackerSection("batchTrackerCompleted", filter==="open"?[]:completedBatches, "No completed batches.", true);
}

async function loadDailyReport(batchId) {
  closeDailyReportFocus();
  const grid=document.getElementById("dailyReportGrid"),container=document.getElementById("dailyWorkingBatches");
  grid.replaceChildren();
  const result=await OutstandingProduction.daily(container,batchId);
  if(!result)return;
  const today=result.date,todayDate=new Date(today+"T12:00:00");
  document.getElementById("dailyReportTitle").textContent="Today’s Production · "+formatDisplayDate(today);
  try{
    const from=toIsoDate(addDays(todayDate,-3650));
    const response=await adminFetch('/schedule?from='+from+'&to='+today);
    if(!response.ok)throw Error('Facility task schedule unavailable.');
    const rows=await response.json();
    const facility=(buildAdminProjectedTasksByDate(rows,todayDate,todayDate).get(today)||[]).filter(task=>FacilityTaskModel.isFacility(task,task.taskType));
    const section=document.createElement('details'),heading=document.createElement('summary');
    heading.textContent='Facility Tasks · '+countGroupedTasks(facility);section.append(heading);
    appendTaskFocusDetails(section,facility,'No facility tasks scheduled.');grid.append(section);
  }catch(error){grid.textContent=error.message;}
}

function refreshScheduleTaskRows() {
  document.querySelectorAll(".schedule-task-row").forEach((row, index, rows) => {
    row.querySelector(".schedule-task-order").textContent = `${index + 1}.`;
    row.querySelector(".schedule-task-up").disabled = index === 0;
    row.querySelector(".schedule-task-down").disabled = index === rows.length - 1;
    updateScheduleTaskRemaining(row);
  });
}

function ensureScheduleEmployeeDatalist() {
  let datalist = document.getElementById("scheduleAssignmentEmployees");
  if (datalist) return datalist;

  datalist = document.createElement("datalist");
  datalist.id = "scheduleAssignmentEmployees";

  ["Open", ...window.employeeNames].forEach(employee => {
    const option = document.createElement("option");
    option.value = employee;
    datalist.appendChild(option);
  });

  document.body.appendChild(datalist);
  return datalist;
}

function createEmployeeInput(value = "") {
  const input = document.createElement("input");
  input.type = "text";
  input.className = "schedule-assignment-employee";
  input.placeholder = "Person";
  input.setAttribute("list", ensureScheduleEmployeeDatalist().id);
  input.value = value;
  return input;
}

function addScheduleAssignment(taskRow, value = {}) {
  const assignments = taskRow.querySelector(".schedule-assignment-rows");
  const row = document.createElement("div");
  row.className = "schedule-assignment-row";

  const days = Math.max(1, Number.parseInt(taskRow.querySelector(".schedule-task-days").value, 10) || 1);
  const daySelect = document.createElement("select");
  daySelect.className = "schedule-assignment-day";
  for (let index = 0; index < days; index += 1) {
    const option = document.createElement("option");
    option.value = String(index);
    option.text = `Day ${index + 1}`;
    daySelect.appendChild(option);
  }
  daySelect.value = String(Math.min(days - 1, Math.max(0, Number.parseInt(value.dayIndex, 10) || 0)));
  row.appendChild(daySelect);

  const employee = createEmployeeInput(value.employee || "");
  row.appendChild(employee);

  const hours = document.createElement("input");
  hours.type = "number";
  hours.className = "schedule-assignment-hours";
  hours.min = "0";
  hours.step = "0.25";
  hours.placeholder = "Hours";
  hours.value = value.hours || "";
  hours.addEventListener("input", () => {
    markGeneratedTaskPlanned(taskRow);
    updateScheduleTaskRemaining(taskRow);
  });
  row.appendChild(hours);

  const removeButton = document.createElement("button");
  removeButton.type = "button";
  removeButton.textContent = "Remove";
  removeButton.addEventListener("click", () => {
    row.remove();
    updateScheduleTaskRemaining(taskRow);
  });
  row.appendChild(removeButton);

  assignments.appendChild(row);
  updateScheduleTaskRemaining(taskRow);
}

function refreshScheduleAssignmentDays(taskRow) {
  const days = Math.max(1, Number.parseInt(taskRow.querySelector(".schedule-task-days").value, 10) || 1);
  taskRow.querySelectorAll(".schedule-assignment-day").forEach(select => {
    const selected = Math.min(days - 1, Math.max(0, Number.parseInt(select.value, 10) || 0));
    select.innerHTML = "";
    for (let index = 0; index < days; index += 1) {
      const option = document.createElement("option");
      option.value = String(index);
      option.text = `Day ${index + 1}`;
      select.appendChild(option);
    }
    select.value = String(selected);
  });
}

function updateScheduleTaskRemaining(taskRow) {
  const total = Math.max(0, Number.parseFloat(taskRow.querySelector(".schedule-task-hours").value) || 0);
  const assigned = Array.from(taskRow.querySelectorAll(".schedule-assignment-hours"))
    .reduce((sum, input) => sum + (Number.parseFloat(input.value) || 0), 0);
  const remaining = Math.max(0, total - assigned);
  const summary = taskRow.querySelector(".schedule-task-remaining");
  if (!summary) return;

  summary.textContent = total
    ? `${formatTaskHours(remaining)} remaining`
    : "Enter total hours";
  summary.classList.toggle("over-assigned", assigned > total && total > 0);
  if (assigned > total && total > 0) {
    summary.textContent = `${formatTaskHours(assigned - total)} over assigned`;
  }
}

function createScheduleItemSelect(value = "") {
  const select = document.createElement("select");
  select.className = "schedule-task-item";

  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.text = "Select Item";
  select.appendChild(placeholder);

  allItems.forEach(item => {
    const option = document.createElement("option");
    option.value = item.name;
    option.text = item.name;
    select.appendChild(option);
  });

  if (value && !allItems.some(item => item.name === value)) {
    const existingOption = document.createElement("option");
    existingOption.value = value;
    existingOption.text = value;
    select.appendChild(existingOption);
  }

  select.value = value;
  return select;
}

function renderScheduleTaskSelect(select, itemName, selectedTask = "") {
  const itemId = getItemIdByName(itemName);
  const allowedTaskIds = (itemTaskOptionsByItemId[itemId] || []).map(String);
  const allowedTaskNames = allowedTaskIds
    .map(getTaskNameById)
    .filter(Boolean);

  select.innerHTML = "";

  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.text = itemName ? "Select Task" : "Select Item First";
  select.appendChild(placeholder);

  allowedTaskNames.forEach(taskName => {
    const option = document.createElement("option");
    option.value = taskName;
    option.text = taskName;
    select.appendChild(option);
  });

  if (selectedTask && !allowedTaskNames.includes(selectedTask)) {
    const existingOption = document.createElement("option");
    existingOption.value = selectedTask;
    existingOption.text = selectedTask;
    select.appendChild(existingOption);
  }

  select.value = selectedTask && Array.from(select.options).some(option => option.value === selectedTask)
    ? selectedTask
    : "";
}

function createScheduleTaskField(labelText, control) {
  const field = document.createElement("div");
  field.className = "schedule-task-field";

  const label = document.createElement("label");
  label.textContent = labelText;
  field.appendChild(label);
  field.appendChild(control);

  return field;
}

function formatEstimatedHours(value) {
  const hours = Number(value) || 0;
  if (!hours) return "";
  return String(Math.round(hours * 100) / 100);
}

const scheduleRateRequests = new Map();
function loadScheduleTaskRate(item, task) {
  const key = JSON.stringify([item, task]);
  const cached = scheduleRateRequests.get(key);
  if (cached && cached.expires > Date.now()) return cached.promise;
  const entry = { expires: Date.now() + 60000 };
  entry.promise = (async () => {
    try {
      const params = new URLSearchParams({ item, task });
      const res = await adminFetch(`/admin/item-task-rate?${params.toString()}`);
      if (!res.ok) throw new Error("Time estimate unavailable");
      const data=await res.json();
      if(data.rate_provenance?.source?.startsWith("remote_")||data.rate_provenance?.source==="accepted_remote_replacement")entry.expires=0;
      return data;
    } catch (error) {
      if (scheduleRateRequests.get(key) === entry) scheduleRateRequests.delete(key);
      return null;
    }
  })();
  scheduleRateRequests.set(key, entry);
  return entry.promise;
}

async function autoFillScheduleTaskHours(row, force = false) {
  if (row.dataset.autoGenerated === "true" || row.dataset.hoursOverridden === "true") return;

  const unitsInput = row.querySelector(".schedule-task-units");
  const itemSelect = row.querySelector(".schedule-task-item");
  const taskSelect = row.querySelector(".schedule-task-input");
  const hoursInput = row.querySelector(".schedule-task-hours");
  if (!unitsInput || !itemSelect || !taskSelect || !hoursInput) return;

  const units = Number.parseFloat(unitsInput.value);
  const item = itemSelect.value;
  const task = taskSelect.value;
  if (!Number.isFinite(units) || units <= 0 || !item || !task) return;

  const requestId = String((Number(row.dataset.rateRequestId) || 0) + 1);
  row.dataset.rateRequestId = requestId;
  const rate = await loadScheduleTaskRate(item, task);
  if (!rate || row.dataset.rateRequestId !== requestId || !row.isConnected || scheduleDaySavePending || row.dataset.hoursOverridden==="true") return;

  const unitsPerHour = Number(rate.units_per_hour) || 0;
  const source=row.querySelector('.schedule-rate-source');
  if (unitsPerHour <= 0) {hoursInput.title="No data available";if(source)source.textContent="No data available";hoursInput.value="";updateScheduleTaskRemaining(row);return;}
  hoursInput.title=rate.rate_provenance?.label||"Local measured";
  if(source)source.textContent=hoursInput.title;

  hoursInput.value = formatEstimatedHours(units / unitsPerHour);
  row.dataset.hoursOverridden = "false";
  updateScheduleTaskRemaining(row);
  if (row.classList.contains("batch-generated-task")) {
    const assignment = getFirstPlannerAssignment(row);
    if (assignment) assignment.querySelector(".schedule-assignment-hours").value = hoursInput.value;
    renderBatchTaskPlanner();
  }
}

function addScheduleTask(value = "", daysValue = 1, rowsId = "scheduleTaskRows",legacyLinked=false) {
  if(rowsId==="scheduleTaskRows"&&!legacyLinked)return FacilityTasks.add(typeof value==="object"?value:{text:value,days:daysValue});
  const rows = document.getElementById(rowsId);
  const row = document.createElement("div");
  row.className = "schedule-task-row";
  row.dataset.rowsId = rowsId;
  const task = value && typeof value === "object" ? value : { text: value, days: daysValue };
  if(task.workDates)row.dataset.workDates=JSON.stringify(task.workDates);
  row.dataset.originalWorkDate=task.scheduleDate||"";
  row.dataset.originalWorkDays=String(task.days||1);
  row.dataset.hoursOverridden = task.hoursOverridden ? "true" : "false";
  if(task.legacyArchivedDays?.length){row.dataset.legacyArchivedDays=JSON.stringify(task.legacyArchivedDays);if(task.legacyArchivedDays.length>=Number(task.days||1))row.hidden=true;}
  row.dataset.completedDates = JSON.stringify(Array.isArray(task.completedDates) ? task.completedDates.filter(isIsoDate) : []);
  if (task.autoGenerated) {
    row.classList.add("batch-generated-task");
    row.dataset.autoGenerated = "true";
    row.dataset.generatedTaskPlanned = task.generatedTaskPlanned ? "true" : "false";
    row.dataset.processKey=task.processKey||'';row.dataset.requirementId=task.requirementId||'';
    row.dataset.batchId = task.batch_id || "";
    row.dataset.batchTaskId = task.batch_task_id || "";
    row.dataset.editorBatchKey = task.editorBatchKey || "";
    row.dataset.sourceBatchKey = task.sourceBatchKey || "";
    row.dataset.sourceBatchLabel = task.sourceBatchLabel || "";
    row.dataset.sourceTaskOrder = task.sourceTaskOrder === null || task.sourceTaskOrder === undefined ? "" : String(task.sourceTaskOrder);
  }

  const order = document.createElement("span");
  order.className = "schedule-task-order";
  row.appendChild(order);

  const itemSelect = createScheduleItemSelect(task.item || "");
  row.appendChild(createScheduleTaskField("Item", itemSelect));

  const input = document.createElement("select");
  input.className = "schedule-task-input";
  renderScheduleTaskSelect(input, itemSelect.value, task.text || "");
  if(task.autoGenerated){itemSelect.disabled=true;input.disabled=true;}
  itemSelect.addEventListener("change", () => {
    renderScheduleTaskSelect(input, itemSelect.value);
    autoFillScheduleTaskHours(row);
  });
  row.appendChild(createScheduleTaskField("Task", input));

  const units = document.createElement("input");
  units.type = "number";
  units.className = "schedule-task-units";
  units.min = "0";
  units.step = "1";
  units.value = task.units || "";
  units.placeholder = "Units";
  units.title = "Units";
  units.addEventListener("input", () => {
    autoFillScheduleTaskHours(row);
  });
  row.appendChild(createScheduleTaskField("Units", units));

  const totalHours = document.createElement("input");
  totalHours.type = "number";
  totalHours.className = "schedule-task-hours";
  totalHours.min = "0";
  totalHours.step = "0.25";
  totalHours.value = task.totalHours || "";
  totalHours.placeholder = "Total hours";
  totalHours.title = "Total hours";
  totalHours.addEventListener("input", () => {
    row.dataset.hoursOverridden = "true";
    row.querySelector('.schedule-rate-source').textContent="Manual hours";
    markGeneratedTaskPlanned(row);
    updateScheduleTaskRemaining(row);
  });
  const hoursField=createScheduleTaskField("Hours", totalHours);
  const rateSource=document.createElement('small');rateSource.className='schedule-rate-source';
  rateSource.textContent=task.hoursOverridden?'Manual hours':task.totalHours?'Saved planned hours':'';
  hoursField.append(rateSource);row.appendChild(hoursField);

  const scheduleDate = document.createElement("input");
  scheduleDate.type = "date";
  scheduleDate.className = "schedule-task-date";
  scheduleDate.value = isIsoDate(task.scheduleDate)
    ? task.scheduleDate
    : task.autoGenerated ? "" : document.getElementById("schedule_edit_date").value || "";
  row.appendChild(createScheduleTaskField("Task Date", scheduleDate));

  input.addEventListener("change", () => {
    autoFillScheduleTaskHours(row);
  });

  const days = document.createElement("input");
  days.type = "number";
  days.className = "schedule-task-days";
  days.min = "1";
  days.step = "1";
  days.value = String(Math.max(1, Number.parseInt(task.days, 10) || 1));
  days.title = "Days";
  days.addEventListener("input", () => {
    refreshScheduleAssignmentDays(row);
    updateScheduleTaskRemaining(row);
  });
  row.appendChild(createScheduleTaskField("Days", days));

  const taskActions = document.createElement("div");
  taskActions.className = "schedule-task-actions";

  const upButton = document.createElement("button");
  upButton.type = "button";
  upButton.className = "schedule-task-up";
  upButton.textContent = "Up";
  upButton.addEventListener("click", () => {
    if (row.previousElementSibling) {
      rows.insertBefore(row, row.previousElementSibling);
      refreshScheduleTaskRows();
    }
  });
  taskActions.appendChild(upButton);

  const downButton = document.createElement("button");
  downButton.type = "button";
  downButton.className = "schedule-task-down";
  downButton.textContent = "Down";
  downButton.addEventListener("click", () => {
    if (row.nextElementSibling) {
      rows.insertBefore(row.nextElementSibling, row);
      refreshScheduleTaskRows();
    }
  });
  taskActions.appendChild(downButton);

  const removeButton = document.createElement("button");
  removeButton.type = "button";
  removeButton.textContent = "Remove";
  removeButton.addEventListener("click", () => {
    row.remove();
    if (!rows.children.length) {
      addScheduleTask("", 1, rowsId);
      return;
    }
    refreshScheduleTaskRows();
  });
  taskActions.appendChild(removeButton);
  row.appendChild(taskActions);

  const assignmentPanel = document.createElement("div");
  assignmentPanel.className = "schedule-assignment-panel";

  if (task.autoGenerated && task.sourceBatchLabel) {
    const generatedNote = document.createElement("div");
    generatedNote.className = "schedule-generated-note";
    generatedNote.textContent = `Generated from ${task.sourceBatchLabel}`;
    assignmentPanel.appendChild(generatedNote);
  }

  const assignmentHeader = document.createElement("div");
  assignmentHeader.className = "schedule-assignment-header";
  const remaining = document.createElement("span");
  remaining.className = "schedule-task-remaining";
  assignmentHeader.appendChild(remaining);

  const addAssignmentButton = document.createElement("button");
  addAssignmentButton.type = "button";
  addAssignmentButton.textContent = "Add Person Hours";
  addAssignmentButton.addEventListener("click", () => addScheduleAssignment(row));
  assignmentHeader.appendChild(addAssignmentButton);
  assignmentPanel.appendChild(assignmentHeader);

  const assignmentRows = document.createElement("div");
  assignmentRows.className = "schedule-assignment-rows";
  assignmentPanel.appendChild(assignmentRows);
  row.appendChild(assignmentPanel);

  rows.appendChild(row);
  if (Array.isArray(task.assignments)) {
    task.assignments.forEach(assignment => addScheduleAssignment(row, assignment));
  }
  refreshScheduleTaskRows();
  return input;
}

function populateScheduleTaskRows(tasks, rowsId = "scheduleTaskRows", addEmptyRow = true) {
  const rows = document.getElementById(rowsId);
  rows.innerHTML = "";

  const lines = Array.isArray(tasks) ? tasks : getScheduleTasks(tasks);
  if (!lines.length) {
    if (addEmptyRow) addScheduleTask("", 1, rowsId);
    return;
  }

  lines.forEach(task => addScheduleTask(task, 1, rowsId));
}

function refreshTestPickupRows() {
  document.querySelectorAll(".test-pickup-row").forEach((row, index) => {
    row.querySelector(".schedule-task-order").textContent = `${index + 1}.`;
  });
}

function addTestPickupSelectedItem(container, itemName) {
  const item = String(itemName || "").trim();
  if (!item) return;

  const existingItems = Array.from(container.querySelectorAll(".test-pickup-selected-item"))
    .map(element => element.dataset.itemName);
  if (existingItems.includes(item)) return;

  const chip = document.createElement("span");
  chip.className = "test-pickup-selected-item";
  chip.dataset.itemName = item;
  chip.append(document.createTextNode(item));

  const removeButton = document.createElement("button");
  removeButton.type = "button";
  removeButton.textContent = "Remove";
  removeButton.addEventListener("click", () => chip.remove());
  chip.appendChild(removeButton);

  container.appendChild(chip);
}

function addTestPickup(value = { time: "", items: [] }) {
  const rows = document.getElementById("testPickupRows");
  const row = document.createElement("div");
  row.className = "test-pickup-row";

  const order = document.createElement("span");
  order.className = "schedule-task-order";
  row.appendChild(order);

  const timeInput = document.createElement("input");
  timeInput.type = "text";
  timeInput.className = "test-pickup-time";
  timeInput.placeholder = "00:00";
  timeInput.inputMode = "numeric";
  timeInput.maxLength = 5;
  timeInput.pattern = "([01]\\d|2[0-3]):[0-5]\\d";
  timeInput.title = "Enter time as HH:MM";
  timeInput.value = value.time || "";
  timeInput.addEventListener("input", () => {
    timeInput.value = timeInput.value
      .replace(/[^\d:]/g, "")
      .replace(/^(\d{2})(\d)/, "$1:$2")
      .slice(0, 5);
  });
  row.appendChild(timeInput);

  const itemPicker = document.createElement("div");
  itemPicker.className = "test-pickup-item-picker";

  const itemSelect = document.createElement("select");
  itemSelect.className = "test-pickup-item-select";

  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.text = "Select item";
  itemSelect.appendChild(placeholder);

  getAllProductionBatchOptions().forEach(itemName => {
    const option = document.createElement("option");
    option.value = itemName;
    option.text = itemName;
    itemSelect.appendChild(option);
  });
  itemPicker.appendChild(itemSelect);

  const selectedItems = document.createElement("div");
  selectedItems.className = "test-pickup-selected-items";

  const addItemButton = document.createElement("button");
  addItemButton.type = "button";
  addItemButton.textContent = "Add Item";
  addItemButton.addEventListener("click", () => {
    addTestPickupSelectedItem(selectedItems, itemSelect.value);
    itemSelect.value = "";
  });
  itemPicker.appendChild(addItemButton);
  itemPicker.appendChild(selectedItems);

  if (Array.isArray(value.items)) {
    value.items.forEach(item => addTestPickupSelectedItem(selectedItems, item));
  }

  row.appendChild(itemPicker);

  const removeButton = document.createElement("button");
  removeButton.type = "button";
  removeButton.textContent = "Remove";
  removeButton.addEventListener("click", () => {
    row.remove();
    refreshTestPickupRows();
  });
  row.appendChild(removeButton);

  rows.appendChild(row);
  refreshTestPickupRows();
  return timeInput;
}

function populateTestPickupRows(testPickups) {
  const rows = document.getElementById("testPickupRows");
  rows.innerHTML = "";
  testPickups.forEach(pickup => addTestPickup(pickup));
}

function getTestPickupValues() {
  return Array.from(document.querySelectorAll(".test-pickup-row"))
    .map(row => ({
      time: row.querySelector(".test-pickup-time").value.trim(),
      items: Array.from(row.querySelectorAll(".test-pickup-selected-item"))
        .map(item => item.dataset.itemName)
        .filter(Boolean)
    }))
    .filter(pickup => pickup.time || pickup.items.length);
}

function getProcessingTaskValues() {
  return getScheduleTaskValues("#processingTaskRows .schedule-task-row");
}

function getScheduleTaskValues(selector) {
  return Array.from(document.querySelectorAll(selector))
    .map(row => {
      const days = Math.max(1, Number.parseInt(row.querySelector(".schedule-task-days").value, 10) || 1);
      return {
        item: row.querySelector(".schedule-task-item").value.trim(),
        text: row.querySelector(".schedule-task-input").value.trim(),
        units: Math.max(0, Number.parseFloat(row.querySelector(".schedule-task-units").value) || 0),
        scheduleDate: row.querySelector(".schedule-task-date").value || "",
        workDates:row.dataset.workDates&&row.dataset.originalWorkDate===row.querySelector(".schedule-task-date").value&&Number(row.dataset.originalWorkDays)===days?JSON.parse(row.dataset.workDates):row.dataset.workDates?null:undefined,
        totalHours: Math.max(0, Number.parseFloat(row.querySelector(".schedule-task-hours").value) || 0),
        days,
        assignments: Array.from(row.querySelectorAll(".schedule-assignment-row"))
          .map(assignmentRow => ({
            dayIndex: Math.max(0, Number.parseInt(assignmentRow.querySelector(".schedule-assignment-day").value, 10) || 0),
            employee: assignmentRow.querySelector(".schedule-assignment-employee").value.trim(),
            hours: Math.max(0, Number.parseFloat(assignmentRow.querySelector(".schedule-assignment-hours").value) || 0)
          }))
          .filter(assignment => assignment.dayIndex < days && assignment.employee && assignment.hours > 0),
        autoGenerated: row.dataset.autoGenerated === "true",
        generatedTaskPlanned: row.dataset.generatedTaskPlanned === "true",
        processKey:row.dataset.processKey||undefined,requirementId:row.dataset.requirementId||undefined,
        batch_id: row.dataset.batchId || undefined,
        batch_task_id: row.dataset.batchTaskId || undefined,
        editorBatchKey: row.dataset.editorBatchKey || undefined,
        sourceBatchKey: row.dataset.sourceBatchKey || "",
        sourceBatchLabel: row.dataset.sourceBatchLabel || "",
        sourceTaskOrder: row.dataset.sourceTaskOrder === "" ? null : Number.parseInt(row.dataset.sourceTaskOrder, 10),
        hoursOverridden: row.dataset.hoursOverridden === "true",
        legacyArchivedDays:row.dataset.legacyArchivedDays?JSON.parse(row.dataset.legacyArchivedDays):undefined,
        completedDates: JSON.parse(row.dataset.completedDates || "[]").filter(isIsoDate)
      };
    })
    .filter(task => task.text);
}

function resetOrderedForm(force = false) {
  const card = document.querySelector(".ordered-add-action");
  if (!force && card?.dataset.draftActive === "true") return;
  if (card) card.dataset.draftActive = "false";
  document.getElementById("ordered_date_ordered").value = toIsoDate(new Date());
  document.getElementById("ordered_expected_delivery_date").value = "";
  document.getElementById("ordered_item_supplier").value = "";
  document.getElementById("ordered_department").value = "";
  document.getElementById("ordered_import_pdf").value = "";
  document.getElementById("orderedImportResult").textContent = "";
  setOrderedAddStatus("");
  document.getElementById("orderedItemRows").innerHTML = "";
  addOrderedItemRow();
}

function setOrderedAddStatus(text, type = "") {
  const status = document.getElementById("orderedAddStatus");
  if (!status) return;
  status.textContent = text;
  status.className = type ? `message ${type}` : "message";
}

function addOrderedItemRow(value = { item_name: "", package_qty: "" }) {
  const rows = document.getElementById("orderedItemRows");
  const row = document.createElement("div");
  row.className = "ordered-item-row";

  const itemName = document.createElement("input");
  itemName.type = "text";
  itemName.className = "ordered-item-name";
  itemName.placeholder = "Item Name";
  itemName.value = value.item_name || "";
  row.appendChild(itemName);

  const packageQty = document.createElement("input");
  packageQty.type = "number";
  packageQty.className = "ordered-item-package-qty";
  packageQty.min = "0";
  packageQty.step = "1";
  packageQty.placeholder = "Package QTY";
  packageQty.value = value.package_qty || "";
  row.appendChild(packageQty);

  const removeButton = document.createElement("button");
  removeButton.type = "button";
  removeButton.textContent = "Remove";
  removeButton.addEventListener("click", () => {
    row.remove();
    if (!rows.children.length) {
      addOrderedItemRow();
    }
  });
  row.appendChild(removeButton);

  rows.appendChild(row);
  return itemName;
}

function getOrderedItemRows() {
  return Array.from(document.querySelectorAll(".ordered-item-row"))
    .map(row => ({
      item_name: row.querySelector(".ordered-item-name").value.trim(),
      package_qty: row.querySelector(".ordered-item-package-qty").value
    }))
    .filter(item => item.item_name || item.package_qty);
}

function validateOrderedDeliveryPayload(payload) {
  if (!payload.date_ordered) return "Date ordered is required.";
  if (!payload.expected_delivery_date) return "Expected delivery date is required.";
  if (!payload.item_supplier.trim()) return "Item supplier is required.";
  if (!payload.department.trim()) return "Department is required.";
  if (!payload.items.length) return "Add at least one ordered item.";

  const incompleteItem = payload.items.find(item => !item.item_name || item.package_qty === "");
  if (incompleteItem) return "Each ordered item needs an item name and package QTY.";

  const invalidQty = payload.items.find(item => {
    const qty = Number(item.package_qty);
    return !Number.isInteger(qty) || qty < 0;
  });
  if (invalidQty) return "Package QTY must be a whole number zero or greater.";

  return "";
}

function resetAdminOrderRequestForm() {
  document.getElementById("admin_request_date").value = toIsoDate(new Date());
  document.getElementById("admin_requester_name").value = "";
  document.getElementById("admin_request_department").value = "";
  document.getElementById("admin_request_item_needed").value = "";
  document.getElementById("admin_request_qty_needed").value = "";
  document.getElementById("admin_request_suggested_retailer").value = "";
}

function setupAdminTimeInput(id) {
  const input = document.getElementById(id);
  if (!input) return;

  input.pattern = "([01]\\d|2[0-3]):[0-5]\\d";
  input.title = "Time as HH:MM";
  input.addEventListener("input", () => {
    input.value = input.value
      .replace(/[^\d:]/g, "")
      .replace(/^(\d{2})(\d)/, "$1:$2")
      .slice(0, 5);
  });
}

function resetAdminManualReceivedForm(force = false) {
  if (!force && !document.getElementById("adminManualReceivedWindow").hidden) return;
  ManualReceivedEntry.reset("admin_manual_received");
  const dateOrdered = document.getElementById("admin_manual_received_date_ordered");
  if (!dateOrdered) return;

  const today = toIsoDate(new Date());
  dateOrdered.value = today;
  document.getElementById("admin_manual_received_expected_delivery_date").value = today;
  document.getElementById("admin_manual_received_item_name").value = "";
  document.getElementById("admin_manual_received_package_qty").value = "";
  document.getElementById("admin_manual_received_units_per_package").value = "";
  document.getElementById("admin_manual_received_item_supplier").value = "";
  document.getElementById("admin_manual_received_department").value = "";
  document.getElementById("admin_manual_received_date").value = today;
  document.getElementById("admin_manual_received_time").value = "";
  document.getElementById("admin_manual_received_location").value = "";
  document.getElementById("admin_manual_received_by").value = "";
  document.getElementById("admin_manual_received_notes").value = "";
  document.getElementById("admin_manual_received_image_1").value = "";
  document.getElementById("admin_manual_received_image_2").value = "";
}

function readAdminOrderedImageFileAsDataUrl(file, maxSize = 1200, quality = 0.78) {
  return new Promise((resolve, reject) => {
    if (!file) {
      resolve("");
      return;
    }

    const fileName = file.name || "";
    const supportedExtension = /\.(png|jpe?g|webp|gif|heic|heif)$/i.test(fileName);
    if (!file.type.startsWith("image/") && !supportedExtension) {
      reject(new Error("Only image files can be uploaded."));
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      let originalDataUrl = String(reader.result || "");
      const extensionMime = fileName.match(/\.heic$/i)
        ? "image/heic"
        : fileName.match(/\.heif$/i)
          ? "image/heif"
          : "";
      if (extensionMime && !originalDataUrl.startsWith("data:image/")) {
        originalDataUrl = originalDataUrl.replace(/^data:[^;,]*;base64,/, `data:${extensionMime};base64,`);
      }
      const image = new Image();
      image.onload = () => {
        const scale = Math.min(1, maxSize / Math.max(image.width, image.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(image.width * scale));
        canvas.height = Math.max(1, Math.round(image.height * scale));
        const context = canvas.getContext("2d");
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      image.onerror = () => resolve(originalDataUrl);
      image.src = originalDataUrl;
    };
    reader.onerror = () => reject(new Error("Could not read one of the selected images."));
    reader.readAsDataURL(file);
  });
}

async function getAdminOrderedReceiveImagesFromInputs(firstInput, secondInput) {
  return {
    received_image_1: await readAdminOrderedImageFileAsDataUrl(firstInput && firstInput.files ? firstInput.files[0] : null),
    received_image_2: await readAdminOrderedImageFileAsDataUrl(secondInput && secondInput.files ? secondInput.files[0] : null)
  };
}

function appendAdminOrderedImageList(container, item) {
  const images = [item.received_image_1, item.received_image_2].filter(Boolean);
  if (!images.length) return;

  const list = document.createElement("div");
  list.className = "ordered-image-list";

  images.forEach((src, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("aria-label", `Open received image ${index + 1}`);
    button.addEventListener("click", () => openAdminOrderedImageFocusWindow(src, index + 1));

    const image = document.createElement("img");
    image.src = src;
    image.alt = `Received image ${index + 1}`;
    const fallbackLabel = document.createElement("span");
    fallbackLabel.textContent = `Image ${index + 1}`;
    image.addEventListener("error", () => {
      image.hidden = true;
      fallbackLabel.style.display = "block";
    });
    button.appendChild(image);
    button.appendChild(fallbackLabel);
    list.appendChild(button);
  });

  container.appendChild(list);
}

function openAdminOrderedImageFocusWindow(src, imageNumber = 1) {
  const modal = document.getElementById("adminOrderedImageFocusWindow");
  const image = document.getElementById("adminOrderedImageFocusImage");
  const title = document.getElementById("adminOrderedImageFocusTitle");
  if (!modal || !image || !title) return;

  title.textContent = `Received Image ${imageNumber}`;
  image.src = src;
  modal.hidden = false;
  document.body.style.overflow = "hidden";
  const closeButton = modal.querySelector(".ordered-modal-close");
  if (closeButton) closeButton.focus();
}

function closeAdminOrderedImageFocusWindow() {
  const modal = document.getElementById("adminOrderedImageFocusWindow");
  const image = document.getElementById("adminOrderedImageFocusImage");
  if (!modal) return;

  modal.hidden = true;
  if (image) image.removeAttribute("src");
  document.body.style.overflow = "";
}

function openAdminManualReceivedWindow() {
  const modal = document.getElementById("adminManualReceivedWindow");
  if (!modal) return;

  ManualReceivedEntry.prepare("admin_manual_received", modal);
  modal.hidden = false;
  document.body.style.overflow = "hidden";
  const firstField = document.getElementById("admin_manual_received_item_name");
  if (firstField) firstField.focus();
}

function closeAdminManualReceivedWindow() {
  const modal = document.getElementById("adminManualReceivedWindow");
  if (!modal) return;

  modal.hidden = true;
  document.body.style.overflow = "";
}

function isAdminMobileOrderedView() {
  return window.matchMedia("(max-width: 900px)").matches;
}

function toggleAdminMobileOrderedPanel(button) {
  const panel = button.closest(".ordered-card, .ordered-section");
  if (!panel) return;

  const willFocus = !panel.classList.contains("mobile-focused");
  document
    .querySelectorAll("#orderedPanel .ordered-card.mobile-focused, #orderedPanel .ordered-section.mobile-focused")
    .forEach(openPanel => {
      if (openPanel !== panel) openPanel.classList.remove("mobile-focused");
    });

  panel.classList.toggle("mobile-focused", willFocus);

  if (willFocus && isAdminMobileOrderedView()) {
    panel.scrollIntoView({ block: "start", behavior: "smooth" });
    const firstField = panel.querySelector("input, select, textarea, button:not(.ordered-mobile-toggle)");
    if (firstField) firstField.focus({ preventScroll: true });
  }
}

async function loadOrderedItems() {
  const res = await adminFetch("/ordered-items", {
    headers: { Accept: "application/json" },
    cache: "no-store"
  });

  if (!res.ok) {
    showMessage("Could not load ordered items.", "error");
    return;
  }

  allOrderedItems = await res.json();
  renderOrderedItemsTable();
}

async function loadOrderRequests() {
  const res = await adminFetch("/order-requests", {
    headers: { Accept: "application/json" },
    cache: "no-store"
  });

  if (!res.ok) {
    showMessage("Could not load item requests.", "error");
    return;
  }

  allOrderRequests = await res.json();
  renderAdminOrderRequests();
}

async function loadOrderedAdminData(context) {
  await Promise.all([loadOrderRequests(), loadOrderedItems(), StorageLocations.prepare()]);
  if (getActiveAdminTabName() !== "ordered") return;
  if (context?.receiving) return openAdminManualReceivedWindow();
  if (!context?.focus) return;
  const field = document.getElementById(context.focus);
  const group = field?.closest(".ordered-card");
  const toggle = group?.querySelector(".ordered-mobile-toggle");
  if (toggle && toggle.getClientRects().length && !field.getClientRects().length) toggle.click();
  field?.focus();
  field?.scrollIntoView({ block: "center" });
}

async function saveAdminOrderRequest() {
  const payload = {
    request_date: document.getElementById("admin_request_date").value,
    requester_name: document.getElementById("admin_requester_name").value,
    department: document.getElementById("admin_request_department").value,
    item_needed: document.getElementById("admin_request_item_needed").value,
    qty_needed: document.getElementById("admin_request_qty_needed").value,
    suggested_retailer: document.getElementById("admin_request_suggested_retailer").value
  };

  const res = await adminFetch("/order-requests", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Request save failed: " + text, "error");
    return;
  }

  resetAdminOrderRequestForm();
  showMessage("Item request submitted.", "success");
  await loadOrderRequests();
}

async function saveAdminManualReceivedItem() {
  return ManualReceivedEntry.save(true);
}

function renderAdminOrderRequests() {
  const container = document.getElementById("adminOrderRequests");
  const count = document.getElementById("adminOrderRequestsCount");
  const mobileCount = document.getElementById("adminOrderRequestsMobileCount");
  const openRequests = allOrderRequests.filter(request => !request.ordered_item_id);
  container.innerHTML = "";
  if (count) {
    count.textContent = `${openRequests.length} open`;
  }
  if (mobileCount) {
    mobileCount.textContent = `${openRequests.length} open`;
  }

  if (!openRequests.length) {
    const empty = document.createElement("div");
    empty.className = "message";
    empty.textContent = "No item requests yet.";
    container.appendChild(empty);
    return;
  }

  const table = document.createElement("table");
  table.className = "mobile-stack";
  const headerRow = document.createElement("tr");
  headerRow.className = "table-heading-row";
  const labels = [
    "Date",
    "Name",
    "Department",
    "Item Needed",
    "QTY Needed",
    "Suggested Retailer",
    "Status",
    "Ordered"
  ];
  labels.forEach(label => {
    const th = document.createElement("th");
    th.textContent = label;
    headerRow.appendChild(th);
  });
  table.appendChild(headerRow);

  openRequests.forEach(request => {
    const row = document.createElement("tr");
    appendCell(row, request.request_date, labels[0]);
    appendCell(row, request.requester_name, labels[1]);
    appendCell(row, request.department || "", labels[2]);
    appendCell(row, request.item_needed, labels[3]);
    appendCell(row, request.qty_needed, labels[4]);
    appendCell(row, request.suggested_retailer || "", labels[5]);
    appendCell(row, request.status, labels[6]);

    const orderedCell = document.createElement("td");
    orderedCell.dataset.label = labels[7];
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = Boolean(request.ordered_item_id);
    checkbox.disabled = Boolean(request.ordered_item_id);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        showRequestOrderForm(request, orderedCell, checkbox);
      }
    });
    orderedCell.appendChild(checkbox);
    row.appendChild(orderedCell);

    appendMobileSummaryRow(table, labels, request.item_needed, row);
    table.appendChild(row);
  });

  container.appendChild(table);
}

function createOrderField(labelText, input) {
  const field = document.createElement("div");
  const label = document.createElement("label");
  label.textContent = labelText;
  field.appendChild(label);
  field.appendChild(input);
  return field;
}

function showRequestOrderForm(request, cell, checkbox) {
  const existingForm = cell.querySelector(".request-order-form");
  if (existingForm) {
    existingForm.classList.add("active");
    return;
  }

  const form = document.createElement("div");
  form.className = "request-order-form active";

  const dateOrdered = document.createElement("input");
  dateOrdered.type = "date";
  dateOrdered.value = toIsoDate(new Date());
  form.appendChild(createOrderField("Date Ordered", dateOrdered));

  const packageQty = document.createElement("input");
  packageQty.type = "number";
  packageQty.min = "1";
  packageQty.step = "1";
  packageQty.value = request.qty_needed || "";
  form.appendChild(createOrderField("Unit-package QTY Ordered", packageQty));

  const unitsPerPackage = document.createElement("input");
  unitsPerPackage.type = "number";
  unitsPerPackage.min = "0";
  unitsPerPackage.step = "1";
  form.appendChild(createOrderField("Units Per Package", unitsPerPackage));

  const retailer = document.createElement("input");
  retailer.type = "text";
  retailer.value = request.suggested_retailer || "";
  form.appendChild(createOrderField("Retailer", retailer));

  const expectedDelivery = document.createElement("input");
  expectedDelivery.type = "date";
  form.appendChild(createOrderField("Expected Delivery", expectedDelivery));

  const saveButton = document.createElement("button");
  saveButton.type = "button";
  saveButton.textContent = "Save Ordered";
  saveButton.addEventListener("click", () => markRequestOrdered(request.id, {
    date_ordered: dateOrdered.value,
    package_qty: packageQty.value,
    units_per_package: unitsPerPackage.value,
    retailer: retailer.value,
    expected_delivery_date: expectedDelivery.value
  }));
  form.appendChild(saveButton);

  const cancelButton = document.createElement("button");
  cancelButton.type = "button";
  cancelButton.textContent = "Cancel";
  cancelButton.addEventListener("click", () => {
    checkbox.checked = false;
    form.remove();
  });
  form.appendChild(cancelButton);

  cell.appendChild(form);
  expectedDelivery.focus();
}

async function markRequestOrdered(requestId, payload) {
  const res = await adminFetch(`/admin/order-requests/${requestId}/order`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Could not mark request ordered: " + text, "error");
    return;
  }

  showMessage("Item request marked ordered and added to expected deliveries.", "success");
  await loadOrderedAdminData();
  window.productionTrackerAlerts?.load();
}

function renderOrderedItemsTable() {
  renderExpectedDeliveriesTable();
  renderNeedsDeliveryDateTable();
  renderReceivedDeliveriesTable();
}

function appendOrderedReviewMeta(container, labelText, value) {
  if (value === undefined || value === null || value === "") return;

  const meta = document.createElement("div");
  const label = document.createElement("b");
  label.textContent = labelText;
  meta.appendChild(label);
  meta.appendChild(document.createTextNode(value));
  container.appendChild(meta);
}

function createAdminOrderedReviewCard(item, state) {
  const card = document.createElement("article");
  card.className = `ordered-review-card ${state || ""}`.trim();

  const body = document.createElement("div");

  const title = document.createElement("div");
  title.className = "ordered-review-title";
  title.textContent = item.standard_item_name || item.item_name;
  body.appendChild(title);

  const meta = document.createElement("div");
  meta.className = "ordered-review-meta";
  appendOrderedReviewMeta(meta, "Original description", item.original_description || item.item_name);
  appendOrderedReviewMeta(meta, "Inventory mapping", item.standard_item_name || "Unmapped");
  appendOrderedReviewMeta(meta, "Ordered", item.date_ordered);
  appendOrderedReviewMeta(meta, "Expected", item.expected_delivery_date);
  appendOrderedReviewMeta(meta, "QTY", item.package_qty);
  appendOrderedReviewMeta(meta, "Units/Package", item.units_per_package);
  appendOrderedReviewMeta(meta, "Company", item.item_company);
  appendOrderedReviewMeta(meta, "Supplier", item.item_supplier);
  appendOrderedReviewMeta(meta, "Department", item.department);
  appendOrderedReviewMeta(meta, "Requested By", item.requested_by);
  if (item.received_date) {
    appendOrderedReviewMeta(meta, "Received by", item.received_by || "Not recorded");
    appendOrderedReviewMeta(meta, "Received", item.received_date);
    appendOrderedReviewMeta(meta, "Time", item.received_time);
    appendOrderedReviewMeta(meta, "Location", item.received_location);
    appendOrderedReviewMeta(meta, "Notes", item.received_notes);
    appendAdminOrderedImageList(meta, item);
  }
  body.appendChild(meta);
  card.appendChild(body);

  const actions = document.createElement("div");
  actions.className = "ordered-review-actions";
  card.appendChild(actions);

  return { card, actions };
}

function createAdminOrderedEditField(labelText, input) {
  const label = document.createElement("label");
  const span = document.createElement("span");
  span.textContent = labelText;
  label.appendChild(span);
  label.appendChild(input);
  return label;
}

function createAdminOrderedEditInput(type, value = "") {
  const input = document.createElement("input");
  input.type = type;
  input.value = value || "";
  return input;
}

function showAdminOrderedEditForm(card, item) {
  const existingForm = card.querySelector(".ordered-edit-form");
  if (existingForm) {
    existingForm.remove();
    return;
  }

  const form = document.createElement("div");
  form.className = "ordered-edit-form";

  const dateOrdered = createAdminOrderedEditInput("date", item.date_ordered);
  const expectedDate = createAdminOrderedEditInput("date", item.expected_delivery_date);
  const itemName = createAdminOrderedEditInput("text", item.item_name);
  const itemCompany = createAdminOrderedEditInput("text", item.item_company);
  const packageQty = createAdminOrderedEditInput("number", item.package_qty);
  packageQty.min = "0";
  packageQty.step = "1";
  const unitsPerPackage = createAdminOrderedEditInput("number", item.units_per_package);
  unitsPerPackage.min = "0";
  unitsPerPackage.step = "1";
  const supplier = createAdminOrderedEditInput("text", item.item_supplier);
  const department = createAdminOrderedEditInput("text", item.department);

  form.appendChild(createAdminOrderedEditField("Date Ordered", dateOrdered));
  form.appendChild(createAdminOrderedEditField("Expected", expectedDate));
  form.appendChild(createAdminOrderedEditField("Item", itemName));
  form.appendChild(createAdminOrderedEditField("Company", itemCompany));
  form.appendChild(createAdminOrderedEditField("Package QTY", packageQty));
  form.appendChild(createAdminOrderedEditField("Units/Package", unitsPerPackage));
  form.appendChild(createAdminOrderedEditField("Supplier", supplier));
  form.appendChild(createAdminOrderedEditField("Department", department));

  const receivedBy = createAdminOrderedEditInput("text", item.received_by || ""); receivedBy.maxLength = 200;
  if (item.received_date) form.appendChild(createAdminOrderedEditField("Received by", receivedBy));
  const actions = document.createElement("div");
  actions.className = "ordered-edit-actions";

  const saveButton = document.createElement("button");
  saveButton.type = "button";
  saveButton.textContent = "Save Changes";
  saveButton.addEventListener("click", () => saveAdminOrderedItemEdit(item.id, {
    ...(item.received_date ? { received_by: receivedBy.value } : {}),
    date_ordered: dateOrdered.value,
    expected_delivery_date: expectedDate.value,
    item_name: itemName.value,
    item_company: itemCompany.value,
    package_qty: packageQty.value,
    units_per_package: unitsPerPackage.value,
    item_supplier: supplier.value,
    department: department.value
  }));
  actions.appendChild(saveButton);

  const cancelButton = document.createElement("button");
  cancelButton.type = "button";
  cancelButton.textContent = "Cancel";
  cancelButton.addEventListener("click", () => form.remove());
  actions.appendChild(cancelButton);

  form.appendChild(actions);
  card.appendChild(form);
  itemName.focus();
}

async function saveAdminOrderedItemEdit(itemId, payload) {
  const res = await adminFetch(`/ordered-items/${itemId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Could not update ordered item: " + text, "error");
    return;
  }

  showMessage("Ordered item updated.", "success");
  await loadOrderedAdminData();
  await loadAdminCalendar();
}

function appendAdminDeleteOrderedItemButton(container, item) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Delete";
  button.addEventListener("click", () => deleteAdminOrderedItem(item.id));
  container.appendChild(button);
}

function appendAdminEditOrderedItemButton(container, card, item) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Edit";
  button.addEventListener("click", () => showAdminOrderedEditForm(card, item));
  container.appendChild(button);
}

function appendMobileSummaryRow(table, labels, title, detailRow) {
  const summaryRow = document.createElement("tr");
  summaryRow.className = "mobile-summary-row";
  const summaryCell = document.createElement("td");
  summaryCell.colSpan = labels.length;
  summaryCell.dataset.label = "Item";
  summaryCell.textContent = title;
  summaryCell.tabIndex = 0;
  summaryCell.setAttribute("role", "button");
  summaryCell.setAttribute("aria-expanded", "false");

  const toggle = () => {
    const willFocus = !detailRow.classList.contains("mobile-focused");
    table.querySelectorAll("tr.mobile-focused").forEach(row => {
      if (row !== detailRow) row.classList.remove("mobile-focused");
    });
    table.querySelectorAll(".mobile-summary-row td[aria-expanded='true']").forEach(cell => {
      if (cell !== summaryCell) cell.setAttribute("aria-expanded", "false");
    });
    detailRow.classList.toggle("mobile-focused", willFocus);
    summaryCell.setAttribute("aria-expanded", String(willFocus));
  };

  summaryCell.addEventListener("click", toggle);
  summaryCell.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggle();
    }
  });

  summaryRow.appendChild(summaryCell);
  table.appendChild(summaryRow);
}

async function deleteAdminOrderedItem(itemId) {
  if (!window.confirm("Delete this ordered item?")) return;

  const res = await adminFetch(`/ordered-items/${itemId}`, {
    method: "DELETE"
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Could not delete ordered item: " + text, "error");
    return;
  }

  showMessage("Ordered item deleted.", "success");
  await loadOrderedAdminData();
  await loadAdminCalendar();
}

function renderExpectedDeliveriesTable() {
  const container = document.getElementById("adminExpectedDeliveries");
  const count = document.getElementById("adminExpectedDeliveriesCount");
  const mobileCount = document.getElementById("adminExpectedDeliveriesMobileCount");
  container.innerHTML = "";
  const expectedDeliveries = allOrderedItems.filter(item => !item.received_date && !Number(item.import_needs_delivery_date));
  if (count) {
    count.textContent = `${expectedDeliveries.length} expected`;
  }
  if (mobileCount) {
    mobileCount.textContent = `${expectedDeliveries.length} expected`;
  }

  if (!expectedDeliveries.length) {
    const empty = document.createElement("div");
    empty.className = "message";
    empty.textContent = "No expected deliveries.";
    container.appendChild(empty);
    return;
  }

  const list = document.createElement("div");
  list.className = "ordered-review-list";

  expectedDeliveries.forEach(item => {
    const { card, actions } = createAdminOrderedReviewCard(item, "");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    const label = document.createElement("label");
    label.className = "receive-toggle";
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        showAdminReceiveForm(item.id, actions, checkbox);
      }
    });
    label.appendChild(checkbox);
    label.appendChild(document.createTextNode("Received"));
    actions.appendChild(label);
    appendAdminEditOrderedItemButton(actions, card, item);
    appendAdminDeleteOrderedItemButton(actions, item);

    list.appendChild(card);
  });

  container.appendChild(list);
}

function renderNeedsDeliveryDateTable() {
  const container = document.getElementById("adminNeedsDeliveryDateDeliveries");
  const count = document.getElementById("adminNeedsDeliveryDateCount");
  const mobileCount = document.getElementById("adminNeedsDeliveryDateMobileCount");
  if (!container) return;

  container.innerHTML = "";
  const deliveries = allOrderedItems.filter(item => !item.received_date && Number(item.import_needs_delivery_date));
  if (count) {
    count.textContent = `${deliveries.length} need date`;
  }
  if (mobileCount) {
    mobileCount.textContent = `${deliveries.length} need date`;
  }

  if (!deliveries.length) {
    const empty = document.createElement("div");
    empty.className = "message";
    empty.textContent = "No imported deliveries need a delivery date.";
    container.appendChild(empty);
    return;
  }

  const list = document.createElement("div");
  list.className = "ordered-review-list";

  deliveries.forEach(item => {
    const { card, actions } = createAdminOrderedReviewCard(item, "needs-date");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Set Date";
    button.addEventListener("click", () => {
      showAdminExpectedDateForm(item, actions);
    });
    actions.appendChild(button);
    appendAdminEditOrderedItemButton(actions, card, item);
    appendAdminDeleteOrderedItemButton(actions, item);

    list.appendChild(card);
  });

  container.appendChild(list);
}

function showAdminExpectedDateForm(item, cell) {
  const existingForm = cell.querySelector(".request-order-form");
  if (existingForm) {
    existingForm.classList.add("active");
    const firstInput = existingForm.querySelector("input");
    if (firstInput) firstInput.focus();
    return;
  }

  const form = document.createElement("div");
  form.className = "request-order-form active";

  const expectedDate = document.createElement("input");
  expectedDate.type = "date";
  expectedDate.value = item.expected_delivery_date || toIsoDate(new Date());
  form.appendChild(createOrderField("Expected Delivery Date", expectedDate));

  const saveButton = document.createElement("button");
  saveButton.type = "button";
  saveButton.textContent = "Save Expected Date";
  saveButton.addEventListener("click", () => saveAdminExpectedDeliveryDate(item.id, expectedDate.value));
  form.appendChild(saveButton);

  const cancelButton = document.createElement("button");
  cancelButton.type = "button";
  cancelButton.textContent = "Cancel";
  cancelButton.addEventListener("click", () => form.remove());
  form.appendChild(cancelButton);

  cell.appendChild(form);
  expectedDate.focus();
}

async function saveAdminExpectedDeliveryDate(itemId, expectedDeliveryDate) {
  if (!expectedDeliveryDate) {
    showMessage("Expected delivery date is required.", "error");
    return;
  }

  const res = await adminFetch(`/ordered-items/${itemId}/expected-date`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expected_delivery_date: expectedDeliveryDate })
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Could not set expected delivery date: " + text, "error");
    return;
  }

  showMessage("Expected delivery date set.", "success");
  await loadOrderedAdminData();
  await loadAdminCalendar();
  window.productionTrackerAlerts?.load();
}

function showAdminReceiveForm(itemId, cell, checkbox) {
  const existingForm = cell.querySelector(".request-order-form");
  if (existingForm) {
    existingForm.classList.add("active");
    return;
  }

  const form = document.createElement("div");
  form.className = "request-order-form active";

  const receivedDate = document.createElement("input");
  receivedDate.type = "date";
  receivedDate.value = toIsoDate(new Date());
  form.appendChild(createOrderField("Received Date", receivedDate));

  const receivedTime = document.createElement("input");
  receivedTime.type = "text";
  receivedTime.placeholder = "00:00";
  receivedTime.inputMode = "numeric";
  receivedTime.maxLength = 5;
  receivedTime.pattern = "([01]\\d|2[0-3]):[0-5]\\d";
  receivedTime.title = "Received time as HH:MM";
  receivedTime.addEventListener("input", () => {
    receivedTime.value = receivedTime.value
      .replace(/[^\d:]/g, "")
      .replace(/^(\d{2})(\d)/, "$1:$2")
      .slice(0, 5);
  });
  form.appendChild(createOrderField("Time", receivedTime));

  const unitsInput = EquipmentInventory.unitsInput(allOrderedItems.find(item => item.id === itemId)?.units_per_package);
  form.appendChild(createOrderField("Items per package (optional)", unitsInput));
  const receivedByInput = document.createElement("input"); receivedByInput.type = "text"; receivedByInput.maxLength = 200; receivedByInput.setAttribute("aria-label", "Received by");
  form.appendChild(createOrderField("Received by", receivedByInput));
  const location = StorageLocations.createSelect();
  form.appendChild(createOrderField("Location", location));

  const notes = document.createElement("textarea");
  form.appendChild(createOrderField("Notes", notes));

  const imageWrap = document.createElement("div");
  imageWrap.className = "ordered-image-inputs";

  const imageOne = document.createElement("input");
  imageOne.type = "file";
  imageOne.accept = "image/*,.heic,.heif";
  imageWrap.appendChild(imageOne);

  const imageTwo = document.createElement("input");
  imageTwo.type = "file";
  imageTwo.accept = "image/*,.heic,.heif";
  imageWrap.appendChild(imageTwo);
  form.appendChild(imageWrap);

  const status = document.createElement("div");
  status.className = "message";
  form.appendChild(status);

  const saveButton = document.createElement("button");
  saveButton.type = "button";
  saveButton.textContent = "Save Received";
  saveButton.addEventListener("click", async () => {
    saveButton.disabled = true;
    try {
      await saveAdminReceivedItem(itemId, {
        units_per_package: unitsInput.value === "" ? null : Number(unitsInput.value),
        received_by: receivedByInput.value,
        received_date: receivedDate.value,
        received_time: receivedTime.value,
        received_location: location.value,
        received_notes: notes.value,
        imageOne,
        imageTwo
      }, status);
    } finally {
      saveButton.disabled = false;
    }
  });
  form.appendChild(saveButton);

  const cancelButton = document.createElement("button");
  cancelButton.type = "button";
  cancelButton.textContent = "Cancel";
  cancelButton.addEventListener("click", () => {
    checkbox.checked = false;
    form.remove();
  });
  form.appendChild(cancelButton);

  cell.appendChild(form);
  location.focus();
}

function showAdminReceiveMessage(text, type, statusNode) {
  showMessage(text, type);
  if (!statusNode) return;
  statusNode.textContent = text;
  statusNode.className = type ? `message ${type}` : "message";
}

async function saveAdminReceivedItem(itemId, payload, statusNode = null) {
  const receivedTime = String(payload.received_time || "").trim();
  const receivedLocation = String(payload.received_location || "").trim();

  if (!payload.received_date) {
    showAdminReceiveMessage("Received date is required.", "error", statusNode);
    return;
  }

  if (!receivedLocation) {
    showAdminReceiveMessage("Received location is required.", "error", statusNode);
    return;
  }

  if (receivedTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(receivedTime)) {
    showAdminReceiveMessage("Received time must use HH:MM format.", "error", statusNode);
    return;
  }

  payload.received_time = receivedTime;
  payload.received_location = receivedLocation;
  const imageOne = payload.imageOne;
  const imageTwo = payload.imageTwo;
  delete payload.imageOne;
  delete payload.imageTwo;

  try {
    Object.assign(payload, await getAdminOrderedReceiveImagesFromInputs(imageOne, imageTwo));
  } catch (err) {
    showAdminReceiveMessage(err.message, "error", statusNode);
    return;
  }

  let res;
  try {
    res = await adminFetch(`/ordered-items/${itemId}/receive`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
  } catch (err) {
    showAdminReceiveMessage("Could not mark delivery received: " + err.message, "error", statusNode);
    return;
  }

  if (!res.ok) {
    const text = await res.text();
    showAdminReceiveMessage("Could not mark delivery received: " + text, "error", statusNode);
    return;
  }

  showAdminReceiveMessage("Delivery marked received.", "success", statusNode);
  await loadOrderedAdminData();
  await loadAdminCalendar();
  window.productionTrackerAlerts?.load();
}

function renderReceivedDeliveriesTable() {
  const container = document.getElementById("adminReceivedDeliveries");
  const count = document.getElementById("adminReceivedDeliveriesCount");
  const mobileCount = document.getElementById("adminReceivedDeliveriesMobileCount");
  container.innerHTML = "";
  const receivedDeliveries = allOrderedItems
    .filter(item => item.received_date)
    .sort((a, b) => {
      const dateCompare = String(b.received_date).localeCompare(String(a.received_date));
      if (dateCompare) return dateCompare;
      return String(a.item_name || "").localeCompare(String(b.item_name || ""));
    });
  if (count) {
    count.textContent = `${receivedDeliveries.length} received`;
  }
  if (mobileCount) {
    mobileCount.textContent = `${receivedDeliveries.length} received`;
  }

  if (!receivedDeliveries.length) {
    const empty = document.createElement("div");
    empty.className = "message";
    empty.textContent = "No received deliveries yet.";
    container.appendChild(empty);
    return;
  }

  const list = document.createElement("div");
  list.className = "ordered-received-day-list";
  const groups = groupAdminReceivedDeliveriesByDate(receivedDeliveries);

  groups.forEach(group => {
    const groupCard = document.createElement("div");
    groupCard.className = "ordered-received-day-group";

    const dateButton = document.createElement("button");
    dateButton.type = "button";
    dateButton.className = "ordered-received-date-row";
    dateButton.addEventListener("click", () => openAdminReceivedDayFocusWindow(group.date, group.items));

    const dateText = document.createElement("span");
    dateText.textContent = formatDisplayDate(group.date);
    dateButton.appendChild(dateText);

    const countText = document.createElement("span");
    countText.textContent = `${group.items.length} received`;
    dateButton.appendChild(countText);
    groupCard.appendChild(dateButton);

    const itemList = document.createElement("ul");
    itemList.className = "ordered-received-item-list";
    group.items.forEach(item => {
      const row = document.createElement("li");
      const itemButton = document.createElement("button");
      itemButton.type = "button";
      itemButton.className = "ordered-received-item-button";
      itemButton.textContent = item.standard_item_name || item.item_name || "Received item";
      itemButton.addEventListener("click", () => openAdminReceivedDayFocusWindow(group.date, group.items));
      row.appendChild(itemButton);
      itemList.appendChild(row);
    });
    groupCard.appendChild(itemList);

    list.appendChild(groupCard);
  });

  container.appendChild(list);
}

function groupAdminReceivedDeliveriesByDate(items) {
  const groups = new Map();
  items.forEach(item => {
    const date = item.received_date;
    if (!groups.has(date)) groups.set(date, []);
    groups.get(date).push(item);
  });

  return Array.from(groups.entries()).map(([date, groupItems]) => ({
    date,
    items: groupItems
  }));
}

function appendAdminReceivedItemActions(actions, card, item) {
  const undoButton = document.createElement("button");
  undoButton.type = "button";
  undoButton.textContent = "Undo";
  undoButton.addEventListener("click", async () => {
    await undoAdminReceivedItem(item.id);
    closeAdminReceivedDayFocusWindow();
  });
  actions.appendChild(undoButton);
  appendAdminEditOrderedItemButton(actions, card, item);
  appendAdminDeleteOrderedItemButton(actions, item);
}

function openAdminReceivedDayFocusWindow(receivedDate, items) {
  const modal = document.getElementById("adminReceivedDayFocusWindow");
  const title = document.getElementById("adminReceivedDayFocusTitle");
  const body = document.getElementById("adminReceivedDayFocusBody");
  if (!modal || !title || !body) return;

  title.textContent = `Received Deliveries - ${formatDisplayDate(receivedDate)}`;
  body.innerHTML = "";

  const list = document.createElement("div");
  list.className = "ordered-review-list";
  items.forEach(item => {
    const { card, actions } = createAdminOrderedReviewCard(item, "received");
    appendAdminReceivedItemActions(actions, card, item);
    list.appendChild(card);
  });
  body.appendChild(list);

  modal.hidden = false;
  const closeButton = modal.querySelector(".ordered-modal-close");
  if (closeButton) closeButton.focus();
}

function closeAdminReceivedDayFocusWindow() {
  const modal = document.getElementById("adminReceivedDayFocusWindow");
  const body = document.getElementById("adminReceivedDayFocusBody");
  if (!modal) return;
  modal.hidden = true;
  if (body) body.innerHTML = "";
}

async function undoAdminReceivedItem(itemId) {
  const res = await adminFetch(`/ordered-items/${itemId}/undo-receive`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" }
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Could not undo received delivery: " + text, "error");
    return;
  }

  showMessage("Delivery moved back to expected deliveries.", "success");
  await loadOrderedItems();
}

async function saveOrderedItem() {
  const saveControl = document.querySelector(".ordered-add-action .ordered-actions button");
  if (saveControl?.disabled) return;
  const items = getOrderedItemRows();
  const payload = {
    date_ordered: document.getElementById("ordered_date_ordered").value,
    expected_delivery_date: document.getElementById("ordered_expected_delivery_date").value,
    items,
    item_supplier: document.getElementById("ordered_item_supplier").value,
    department: document.getElementById("ordered_department").value
  };
  const validationMessage = validateOrderedDeliveryPayload(payload);
  if (validationMessage) {
    setOrderedAddStatus(validationMessage, "error");
    showMessage(validationMessage, "error");
    return;
  }

  const saveButton = document.querySelector(".ordered-add-action .ordered-actions button");
  if (saveButton) saveButton.disabled = true;
  setOrderedAddStatus("Saving ordered delivery...");

  let saved = false;
  const controls = Array.from(document.querySelectorAll(".ordered-add-action input, .ordered-add-action button"))
    .map(control => ({ control, disabled: control.disabled }));
  controls.forEach(({control}) => { control.disabled = true; });
  if (saveButton) saveButton.textContent = "Saving…";
  try {
    const res = await adminFetch("/admin/ordered-items", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const text = await res.text();
      const message = "Ordered delivery save failed: " + text;
      setOrderedAddStatus(message, "error");
      showMessage(message, "error");
      return;
    }

    saved = true;
    resetOrderedForm(true);
    showMessage("Ordered delivery added.", "success");
    setOrderedAddStatus("Ordered delivery added.", "success");
    await loadOrderedItems();
    await loadAdminCalendar();
    window.productionTrackerAlerts?.load();
  } catch (err) {
    const message = saved ? "Items were saved, but the list could not refresh. Refresh Ordered Items and Receiving before adding anything again." : "Ordered delivery save failed: " + err.message;
    setOrderedAddStatus(message, "error");
    showMessage(message, "error");
  } finally {
    controls.forEach(({control, disabled}) => { control.disabled = disabled; });
    if (saveButton) { saveButton.disabled = false; saveButton.textContent = "Add Ordered Delivery"; }
  }
}

function importOrderedPdf(button) {
  return importOrderedPdfs({
    button,
    fileInput: document.getElementById("ordered_import_pdf"),
    departmentInput: document.getElementById("ordered_import_department"),
    result: document.getElementById("orderedImportResult"),
    post: adminFetch,
    endpoint: "/admin/ordered-items/import-pdf",
    showItems: true,
    onImported: async () => {
      await loadOrderedItems();
      await loadAdminCalendar();
      window.productionTrackerAlerts?.load();
    }
  });
}

async function importProductionNeedsPdf() {
  const fileInput = document.getElementById("productionNeedsPdf");
  const file = fileInput && fileInput.files && fileInput.files[0];

  if (!file) {
    showMessage("Choose a production needs PDF to review.", "error");
    return;
  }

  const res = await adminFetch("/admin/production-needs/import-pdf", {
    method: "POST",
    headers: {
      "Content-Type": "application/pdf",
      "X-Production-Needs-File-Name": file.name
    },
    body: file
  });

  if (!res.ok) {
    const text = await res.text();
    showMessage("Production needs import failed: " + text, "error");
    return;
  }

  const parsed = await res.json();
  renderProductionNeeds(parsed.items || [], getProductionNeedsMetaText(parsed));
  fileInput.value = "";
  showMessage("Production needs report loaded.", "success");
}

document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    if (!document.getElementById("dailyReportFocus").hidden) {
      closeDailyReportFocus();
    }
    if (!document.getElementById("itemTaskEditPanel").hidden) {
      cancelItemTaskEdit();
    }
    if (!document.getElementById("adminCalendarDayFocus").hidden) {
      closeAdminCalendarDayFocus();
    }
    closeAdminManualReceivedWindow();
    closeAdminReceivedDayFocusWindow();
    closeAdminOrderedImageFocusWindow();
  }
});

document.getElementById("dailyReportFocus").addEventListener("click", event => {
  if (event.target.id === "dailyReportFocus") {
    closeDailyReportFocus();
  }
});

document.getElementById("adminCalendarDayFocus").addEventListener("click", event => {
  if (event.target.id === "adminCalendarDayFocus") {
    closeAdminCalendarDayFocus();
  }
});

document.getElementById("adminReceivedDayFocusWindow").addEventListener("click", event => {
  if (event.target.id === "adminReceivedDayFocusWindow") {
    closeAdminReceivedDayFocusWindow();
  }
});

document.getElementById("adminOrderedImageFocusWindow").addEventListener("click", event => {
  if (event.target.id === "adminOrderedImageFocusWindow") {
    closeAdminOrderedImageFocusWindow();
  }
});

window.addEventListener("afterprint", () => {
  clearAdminPrintModes();
});

window.addEventListener("focus", () => {
  setTimeout(clearAdminPrintModes, 250);
});

if (window.matchMedia) {
  const printMediaQuery = window.matchMedia("print");
  const handlePrintMediaChange = event => {
    if (!event.matches) clearAdminPrintModes();
  };

  if (printMediaQuery.addEventListener) {
    printMediaQuery.addEventListener("change", handlePrintMediaChange);
  } else if (printMediaQuery.addListener) {
    printMediaQuery.addListener(handlePrintMediaChange);
  }
}

function getActiveAdminTabName() {
  return Object.keys(adminPanels).find(key =>
    document.getElementById(adminPanels[key]).classList.contains("active")
  ) || "daily";
}

async function loadActiveAdminTabData(context, { refresh = false } = {}) {
  switch (getActiveAdminTabName()) {
    case "overview": return OperationsOverview.load();
    case "daily": return loadDailyReport(context?.batchId);
    case "calendar": return loadAdminCalendar();
    case "outstandingProduction": return OutstandingProduction.open(context);
    case "productionLabor": return ProductionLaborAdmin.load(context);
    case "review":
      if (context?.queue === "attribution" || refresh && ProductionLaborAdmin.attributionOpen()) {
        await ProductionLaborAdmin.openAttribution();
      }
      return loadFlaggedEntryReview();
    case "entries": return loadReport();
    case "productionCapacity": return context?.roster?ProductionCapacity.open(context?.date,true):ProductionPlanning.open(context?.date);
    case "employeeAvailability": return ProductionCapacity.availability(context?.date, context?.employeeId);
    case "productionPerformance": return ProductionProgress.performance();
    case "ordered": return loadOrderedAdminData(context);
    case "storage": return StorageLocations.load();
    case "bulkInventory": return BulkInventory.load();
    case "activeSkus": return CurrentPackages.load();
    case "deliveryAssignments": return DeliveryAssignments.load();
    case "productionRequirements": return ProductionRequirements.open(context?.itemId, context?.taskId);
    case "laborEstimateHistory": return LaborCalculationHistory.open(context);
    case "historicalLaborCalculator": return HistoricalLaborCalculator.open();
    case "productionReadiness": return refresh ? ProductionReadiness.load() : ProductionReadiness.open();
    case "itemTasks": return loadItemTaskManagement();
    case "employeeDirectory": return loadEmployeeChoices();
    case "alertRecipients": return loadAlertRecipients();
    case "batches": return loadBatchTracker();
    case "incompleteDataBatches": return loadIncompleteDataBatches();
  }
}

async function refreshAdminApp() {
  const refreshButton = document.getElementById("adminRefreshButton");
  if (refreshButton) refreshButton.disabled = true;
  showMessage("Refreshing data...");

  try {
    const hasAccess = await ensureAdminAccess();
    if (!hasAccess) return;

    if (getActiveAdminTabName() !== "overview") {
      await loadLookups();
      await loadProductionNeedsReport();
    }
    await loadActiveAdminTabData(undefined, { refresh: true });
    window.LaborCalculationHistory?.refresh();
    window.productionTrackerAlerts?.load();
    showMessage("Data refreshed.", "success");
  } catch (err) {
    showMessage("Refresh failed: " + err.message, "error");
  } finally {
    if (refreshButton) refreshButton.disabled = false;
  }
}

async function initAdmin() {
  const hasAccess = await ensureAdminAccess();
  if (!hasAccess) return;

  try {
    await loadLookups();
    loadEmployeeSelects();
    setDefaultCalendarRange();
    resetOrderedForm();
    resetAdminOrderRequestForm();
    resetAdminManualReceivedForm();
    resetAlertRecipientForm();
    setupAdminTimeInput("admin_manual_received_time");
    await loadProductionNeedsReport();
  } catch (err) {
    showMessage("Admin data load failed: " + err.message, "error");
  }
  await window.ApplicationShell.restoreSection();
}

// Wait for the remaining application scripts, including navigation, before
// the cached build check can start the page's first data load.
window.addEventListener('DOMContentLoaded',()=>window.productionTrackerLaunchReady.then(initAdmin),{once:true});
