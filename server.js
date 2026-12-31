console.log("SERVER ACTIVE - CORRECT FILE");

const express = require("express");
const crypto = require("crypto");
const path = require("path");
const { readFileSync } = require("fs");
const { execFileSync } = require("child_process");
const nodemailer = require("nodemailer");
const twilio = require("twilio");
const readXlsxFile = require("read-excel-file/node");
const { strFromU8, strToU8, unzipSync, zipSync } = require("fflate");
const db = require("./db");
const entryAlertThresholds = require("./entry-alert-thresholds.json");
const sharedScheduleMode = process.env.CALENDAR_AUTHORITY === "primary";
if (process.env.CALENDAR_AUTHORITY && !["primary","legacy"].includes(process.env.CALENDAR_AUTHORITY)) {
  throw new Error("Set CALENDAR_AUTHORITY to primary or legacy.");
}
if (sharedScheduleMode && db.calendar === db) throw new Error("Primary shared-schedule mode requires a separate shared calendar database.");
const calendarDb = sharedScheduleMode ? db : (db.calendar || db);
const hasSeparateCalendarDb = calendarDb !== db;
const { createCalendarStore, revision: calendarRevision } = require("./server/calendar-store");
const productionIdentity = require("./server/production-identity");
const standardProcesses=require("./server/standard-processes");
const { completeBatch } = require("./server/complete-batch");
const sharedSchedule=sharedScheduleMode ? require("./server/shared-calendar").createSharedCalendar({
  primary:db,shared:db.calendar,url:process.env.TURSO_CALENDAR_URL,withTransaction,allSql,getSql,runSql
}) : null;
const checklistConfirmations = require("./server/checklist-confirmations")({
  primary:db,calendar:calendarDb,location:db.deploymentIdentity?.code ?? 'local',
  runSql,getSql,allSql,withTransaction
});
const calendarStore = createCalendarStore({ database: calendarDb,
  mirrorDatabase: hasSeparateCalendarDb ? db : null, getSql, runSql,
  withTransaction, commitReceipt:checklistConfirmations.commit,commitTransition:(...args)=>productionProcessTransition.commit(...args),
  onCommit: async (previous,saved,actor,tx)=>{
    if (!actor?.receipt&&!actor?.transition&&!actor?.legacyArchive) await outstandingProduction.observeChecklist(previous,saved,actor,tx);
    await sharedSchedule?.enqueue(previous,saved,tx);
  },
  onSaved: (previous,saved,actor) => actor?.transition?undefined:outstandingProduction.observeChecklist(previous,saved,actor) });
const inventory = require("./server/equipment-inventory")({ runSql, allSql, getSql, addMissingColumn, withTransaction, getStock: () => storageStock });
const currentPackages = require("./server/current-packages")({ runSql, allSql, getSql, withTransaction,
  readWorkbook: buffer => readXlsxFile(repairWorkbookDimensions(buffer)) });
const storageOrganization = require("./server/storage-organization")({runSql,getSql,allSql,withTransaction});
const { createActivityAlerts, types: activityAlertTypes } = require("./server/activity-alerts");
const activityAlerts = createActivityAlerts({
  calendarStore, allSql, parseSchedule: parseSchedulePayloadForCleanup,
  subscribed: activityAlertSubscriptions,
  publish: alert => createAlert({ ...alert, channels: ["in_app", "email", "sms"] }),
  wasPublished: async key => Boolean(await getSql("SELECT 1 FROM alerts WHERE event_key = ?", [key]))
});
const deliveryAssignments = require("./server/delivery-assignments");
const deliveryOptions = { readWorkbook: readXlsxFile, runSql, allSql, getSql, withTransaction,
  cardsAdded: activityAlerts.deliveryCardsAdded, recordManual: db.deploymentIdentity?.code === 'IL'
    ? (tx, source) => dropboxDelivery.recordManual(tx, source) : undefined };
const deliveryService = deliveryAssignments.createService(deliveryOptions);
const dropboxDelivery = require('./server/dropbox-delivery-sync').create({
  location: db.deploymentIdentity?.code, runSql, getSql, withTransaction, delivery: deliveryService, requireAdmin: requireAdminAccessRoute
});

const bulkInventory = require("./server/bulk-inventory")({
  runSql, allSql, getSql, withTransaction, auditSaved: activityAlerts.auditSaved
});
const storageStock = require("./server/storage-stock")({runSql,getSql,allSql,withTransaction});
const employees = require("./server/employees")({ runSql, allSql, withTransaction });
const app = express();

app.use(express.json({ limit: "14mb" }));

const PORT = process.env.PORT || 3000;
const ACCESS_CODE = process.env.ACCESS_CODE || "5838";
const ADMIN_ACCESS_CODE = process.env.ADMIN_ACCESS_CODE || "0187";
const ACCESS_COOKIE = "manufacturing_tracker_access";
const ADMIN_ACCESS_COOKIE = "manufacturing_tracker_admin_access";
const ACCESS_SECRET = process.env.ACCESS_SESSION_SECRET || `${ACCESS_CODE}:${ADMIN_ACCESS_CODE}`;
const MAX_SCHEDULE_TASKS_LENGTH = 100000;
function getAppBuildId() {
  const deployedCommit = process.env.RENDER_GIT_COMMIT ||
    process.env.RENDER_COMMIT ||
    process.env.SOURCE_VERSION ||
    process.env.COMMIT_SHA;
  if (deployedCommit) return deployedCommit;

  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: __dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch (err) {
    return "local-unversioned";
  }
}

const APP_BUILD_ID = getAppBuildId();
let alertEmailTransporter = null;
let alertSmsClient = null;
const pendingItemMasterImports = new Map();
const pendingActiveSkuImports = new Map();
const ITEM_MASTER_IMPORT_TTL_MS = 30 * 60 * 1000;

const ACTIVITY_ALERT_TYPES = new Set(Object.values(activityAlertTypes));
const ALERT_TYPE_OPTIONS = Object.freeze([
  "recipe_published",
  "delivery_added",
  "delivery_scheduled",
  "delivery_completed",
  "low_inventory",
  "task_assigned",
  "system_error"
]);

function normalizeEntryAlertName(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function getEntrySecondsPerUnit(durationSeconds, quantity) {
  const qty = Number(quantity) || 0;
  if (qty <= 0) return 0;
  return (Number(durationSeconds) || 0) / qty;
}

function formatSecondsPerUnit(value) {
  const secondsPerUnit = Number(value) || 0;
  if (!secondsPerUnit) return "0 sec/unit";
  return `${secondsPerUnit.toLocaleString(undefined, { maximumFractionDigits: 2 })} sec/unit`;
}

function getEntryAlertReason(entry) {
  const secondsPerUnit = getEntrySecondsPerUnit(entry.duration_seconds, entry.quantity);
  if (secondsPerUnit === 0) return "0 sec/unit";

  const threshold = Number(entry.seconds_per_unit_alert_level) || 0;
  if (threshold > 0 && secondsPerUnit >= threshold) {
    return `${formatSecondsPerUnit(secondsPerUnit)} at or over ${formatSecondsPerUnit(threshold)} alert level`;
  }

  return "";
}

function parseCookies(header = "") {
  return Object.fromEntries(
    header
      .split(";")
      .map(cookie => cookie.trim())
      .filter(Boolean)
      .map(cookie => {
        const equalsIndex = cookie.indexOf("=");
        if (equalsIndex === -1) return [cookie, ""];
        return [
          decodeURIComponent(cookie.slice(0, equalsIndex)),
          decodeURIComponent(cookie.slice(equalsIndex + 1))
        ];
      })
  );
}

function createAccessToken(level) {
  return crypto
    .createHmac("sha256", ACCESS_SECRET)
    .update(`${level}-access-granted`)
    .digest("hex");
}

function hasAdminAccess(req) {
  const cookies = parseCookies(req.headers.cookie || "");
  return cookies[ADMIN_ACCESS_COOKIE] === createAccessToken("admin");
}

function hasAppAccess(req) {
  const cookies = parseCookies(req.headers.cookie || "");
  return cookies[ACCESS_COOKIE] === createAccessToken("app") || hasAdminAccess(req);
}

function sendAccessCookie(res, level) {
  const cookieName = level === "admin" ? ADMIN_ACCESS_COOKIE : ACCESS_COOKIE;

  res.cookie(cookieName, createAccessToken(level), {
    httpOnly: true,
    sameSite: "lax",
    path: "/"
  });
}

function clearAccessCookie(res) {
  res.clearCookie(ACCESS_COOKIE, {
    httpOnly: true,
    sameSite: "lax",
    path: "/"
  });
  res.clearCookie(ADMIN_ACCESS_COOKIE, {
    httpOnly: true,
    sameSite: "lax",
    path: "/"
  });
}

function isAdminPath(rawPath) {
  // Access redirects may include cache-busting or other query parameters.
  // Authorization must always be based on the pathname alone; otherwise an
  // app-level session can be bounced indefinitely between /access and admin.
  const rawPathname = String(rawPath || "").split(/[?#]/, 1)[0];
  let pathname = rawPathname.toLowerCase();
  try { pathname = decodeURIComponent(rawPathname).toLowerCase(); } catch {}
  return pathname === "/admin.html" || pathname.startsWith("/admin/");
}

function getSafeNextPath(rawValue) {
  const nextPath = String(rawValue || "/");
  if (!nextPath.startsWith("/") || nextPath.startsWith("//")) return "/";
  if (nextPath === "/access" || nextPath === "/access.html") return "/";
  return nextPath;
}

function accessRedirect(nextPath) {
  return `/access?next=${encodeURIComponent(nextPath)}`;
}

const identity = db.deploymentIdentity;
const shellTitle = identity ? `Manufacturing Tracker — ${identity.name}` : "Manufacturing Tracker — Location unverified";
const publicDir = path.join(__dirname, "public");

function sendShell(file) {
  const template = readFileSync(path.join(publicDir, file), "utf8");
  const html = template.replaceAll("{{APP_TITLE}}", shellTitle)
    .replaceAll("{{APP_LOCATION}}", identity?.code || "")
    .replaceAll("{{APP_LABEL}}", identity?.label || "Tracker")
    .replaceAll("{{APP_ACCENT}}", identity?.accent || "#475569");
  return (req, res) => res.set("Cache-Control", "no-store").type("html").send(html);
}

const sendAccessShell = sendShell("access.html");

app.get("/access", (req, res) => {
  const nextPath = getSafeNextPath(req.query.next);
  if (isAdminPath(nextPath) && hasAdminAccess(req)) return res.redirect(nextPath);
  if (!isAdminPath(nextPath) && hasAppAccess(req)) return res.redirect(nextPath);
  res.set("Cache-Control", "no-store");
  sendAccessShell(req, res);
});

app.get("/access.html", (req, res) => {
  const nextPath = getSafeNextPath(req.query.next);
  if (isAdminPath(nextPath) && hasAdminAccess(req)) return res.redirect(nextPath);
  if (!isAdminPath(nextPath) && hasAppAccess(req)) return res.redirect(nextPath);
  res.set("Cache-Control", "no-store");
  sendAccessShell(req, res);
});

// PWA install assets must be reachable before the access gate so Safari/Chrome
// can read the manifest, service worker, and icons during home-screen install.
// This exposes only static shell metadata/artwork, not database-backed routes.
app.get("/manifest.json", (req, res) => {
  const manifest = require("./public/manifest.json");
  if (!identity) return res.status(404).end();
  res.set("Cache-Control", "no-store").type("application/manifest+json").json({
    ...manifest, name: shellTitle, short_name: identity.label, theme_color: identity.accent
  });
});

app.get("/service-worker.js", (req, res) => {
  res.type("application/javascript");
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "public", "service-worker.js"));
});

app.get("/pwa-install.js", (req, res) => {
  res.type("application/javascript");
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "public", "pwa-install.js"));
});

app.get("/app-version", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    build: APP_BUILD_ID,
    checked_at: new Date().toISOString()
  });
});

app.get(/^\/icons\/.+\.png$/, (req, res) => {
  res.sendFile(path.join(__dirname, "public", req.path));
});

app.post("/access", (req, res) => {
  const submittedCode = String(req.body.code || "");
  const nextPath = getSafeNextPath(req.body.next);

  if (submittedCode === ADMIN_ACCESS_CODE) {
    sendAccessCookie(res, "admin");
    return res.json({ message: "Admin access granted", redirect: nextPath || "/admin.html" });
  }

  if (submittedCode === ACCESS_CODE) {
    sendAccessCookie(res, "app");
    return res.json({
      message: "Access granted",
      redirect: isAdminPath(nextPath) ? "/" : nextPath
    });
  }

  return res.status(401).json({ message: "Invalid access code" });
});

app.post("/logout", (req, res) => {
  clearAccessCookie(res);
  res.json({ message: "Access cleared" });
});

// Dedicated peer authentication is checked before the browser login middleware.
app.get("/internal/production-rates/v1/catalog", (req,res) => productionRateExchange.response(req,res,'catalog'));
app.get("/internal/production-rates/v1/rates", (req,res) => productionRateExchange.response(req,res,'rates'));

app.use((req, res, next) => {
  if (isAdminPath(req.path)) {
    if (hasAdminAccess(req)) return next();

    const acceptsHtml = (req.headers.accept || "").includes("text/html");
    if (req.method === "GET" && acceptsHtml) {
      return res.redirect(accessRedirect(req.originalUrl));
    }

    return res.status(403).json({ message: "Admin access code required" });
  }

  if (hasAppAccess(req)) return next();

  const acceptsHtml = (req.headers.accept || "").includes("text/html");
  if (req.method === "GET" && acceptsHtml) {
    return res.redirect(accessRedirect(req.originalUrl));
  }

  return res.status(401).json({ message: "Access code required" });
});

// Retain the shared script interface so both portals use current database choices.
app.get("/employees.js", async (req, res) => {
  try {
    const rows = await employees.list();
    res.set("Cache-Control", "no-store").type("application/javascript")
      .send(`window.employeeNames = ${JSON.stringify(rows.map(row => row.name))};`);
  } catch (err) { res.status(500).send("Could not load employee names"); }
});
app.get("/admin/employees", async (req, res) => {
  try { res.set("Cache-Control", "no-store").json(await employees.list(true)); }
  catch (err) { res.status(500).send(err.message); }
});
app.get("/admin/employees/legacy-review", async (req, res) => {
  try {
    const rows = await allSql(`WITH names AS (
      SELECT employee AS historical_name, COUNT(*) AS entries FROM time_logs
      WHERE employee IS NOT NULL AND trim(employee) <> '' GROUP BY employee
    ), candidates AS (
      SELECT name, id AS employee_id FROM employee_choices
      UNION SELECT name, employee_id FROM employee_name_aliases
    )
    SELECT n.*, COUNT(DISTINCT c.employee_id) AS candidate_count,
      GROUP_CONCAT(DISTINCT c.employee_id) AS candidate_ids
    FROM names n LEFT JOIN candidates c ON trim(n.historical_name) = c.name COLLATE NOCASE
    GROUP BY n.historical_name ORDER BY n.historical_name`);
    res.set("Cache-Control", "no-store").json(rows.map(row => ({
      ...row, status: row.candidate_count > 1 ? "Ambiguous" : row.candidate_count ? "Name match, unverified" : "Unresolved"
    })));
  } catch (err) { res.status(500).send("Could not review historical employee names."); }
});
app.post("/admin/employees", async (req, res) => {
  try { await employees.add(req.body.name); res.json(await employees.list(true)); }
  catch (err) { res.status(err.status || 500).send(err.message); }
});
app.put("/admin/employees/:id", async (req, res) => {
  try { await employees.rename(req.params.id, req.body.name); res.json(await employees.list(true)); }
  catch (err) { res.status(err.status || 500).send(err.message); }
});
app.delete("/admin/employees/:id", async (req, res) => {
  try { await employees.remove(req.params.id); res.json(await employees.list(true)); }
  catch (err) { res.status(err.status || 500).send(err.message); }
});
app.post("/admin/employees/:id/reactivate", async (req, res) => {
  try { await employees.reactivate(req.params.id); res.json(await employees.list(true)); }
  catch (err) { res.status(err.status || 500).send(err.message); }
});

app.get(["/", "/index.html"], sendShell("index.html"));
app.get("/admin.html", sendShell("admin.html"));

app.use(express.static("public", {
  setHeaders(res, filePath) {
    if (/\.(html|js|css)$/i.test(filePath)) {
      res.setHeader("Cache-Control", "no-store");
    }
  }
}));

const itemNames = [
  "Daytime Focus Micro Pump",
  "Good Night Sleep Micro Pump",
  "Main Squeeze Party Pouch",
  "Micro Dots (50-piece packs)",
  "RSO Whoopie Hi",
  "Space Chunk OG 1 chunk (pcs)",
  "Space Chunk ALPHA OG 2 chunk (units)",
  "Space Chunk REX OG 1 chunk (units)",
  "Space Chunk REX OG 2 chunk (units)",
  "Space Chunk ZUUL OG 1 chunk (units)",
  "Space Chunk ZUUL OG 2 chunk (units)",
  "Space Chunk 1 chunk CBD 50mg 1-1 (pcs)",
  "Space Chunks CBD 2 chunks 1-1 (units)",
  "Space Chunk CBN 1 chunk (pcs)",
  "Space Chunk CBN 2 chunk (units)",
  "Space Chunk Mini 10 chunk (units)",
  "Space Chunk SUGAR FREE 10pk (units)",
  "Space Chunk SUGAR FREE 2pk (units)",
  "Shooters Triple Citrus",
  "Shooters Sour Watermelon",
  "Shooters Sour Blu Raz",
  "Grape 1g",
  "Mango 1g",
  "Lemon 1g",
  "Watermelon 1g",
  "Cherry 2g",
  "Strawberry 2g",
  "Peach 2g",
  "Pheotera 2oz Stick",
  "Hijnx 1oz Stick",
  "Big Stick",
  "Small Stick",
  "Tiny Stick",
  "Swag",
  "Delivery Order"
];

const taskNames = [
  "FIlling (Slot Machine)",
  "Filling (Filling Machine)",
  "Filling (SB Vapes)",
  "FIlling (Hijnx Vapes)",
  "Tiny Stick Filling (tray)",
  "Depositing (truffly)",
  "Depositing (muffly)",
  "Depositing (Beldos)",
  "Cooking (kettle)",
  "Capping (shooters)",
  "Capping (SB Vapes)",
  "Capping (Hijnx Vapes)",
  "Capping (Tinctures)",
  "Capping (Topicals)",
  "Packaging",
  "Popping",
  "Sugaring",
  "Nerding",
  "Sealing",
  "SB Sealing",
  "Bagging (5's)",
  "Bagging (10's)",
  "Bagging (20's)",
  "Bagging (SB 25's)",
  "Counting (5's)",
  "Counting (SB 5's)",
  "Exit Label Stickering",
  "Packaging Labels Stickering",
  "Correction Stickering",
  "Seal-Stickering (shooters)",
  "Swag Press",
  "Swag Assembly",
  "Swag Counting",
  "Pulling/Seperating Order",
  "Counting/Verifying Order"
];

const itemTaskNames = Object.freeze({
  "Daytime Focus Micro Pump": [
    "FIlling (Slot Machine)",
    "Capping (Tinctures)",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)"
  ],
  "Good Night Sleep Micro Pump": [
    "FIlling (Slot Machine)",
    "Capping (Tinctures)",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)"
  ],
  "Main Squeeze Party Pouch": [
    "Depositing (Beldos)",
    "Packaging",
    "Counting (5's)",
    "Bagging (10's)"
  ],
  "Micro Dots (50-piece packs)": [
    "Popping",
    "Packaging",
    "Sealing",
    "Counting (5's)",
    "Bagging (20's)"
  ],
  "RSO Whoopie Hi": [
    "Depositing (Beldos)",
    "Packaging",
    "Sealing",
    "Counting (5's)",
    "Bagging (10's)",
    "Packaging Labels Stickering",
    "Correction Stickering"
  ],
  "Space Chunk OG 1 chunk (pcs)": [
    "Depositing (truffly)",
    "Nerding",
    "Popping",
    "Sugaring",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)",
    "Packaging Labels Stickering",
    "Correction Stickering"
  ],
  "Space Chunk ALPHA OG 2 chunk (units)": [
    "Depositing (truffly)",
    "Nerding",
    "Popping",
    "Sugaring",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)",
    "Packaging Labels Stickering",
    "Correction Stickering"
  ],
  "Space Chunk REX OG 1 chunk (units)": [
    "Depositing (truffly)",
    "Nerding",
    "Popping",
    "Sugaring",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)",
    "Packaging Labels Stickering",
    "Correction Stickering"
  ],
  "Space Chunk REX OG 2 chunk (units)": [
    "Depositing (truffly)",
    "Nerding",
    "Popping",
    "Sugaring",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)",
    "Packaging Labels Stickering",
    "Correction Stickering"
  ],
  "Space Chunk ZUUL OG 1 chunk (units)": [
    "Depositing (truffly)",
    "Nerding",
    "Popping",
    "Sugaring",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)",
    "Packaging Labels Stickering",
    "Correction Stickering"
  ],
  "Space Chunk ZUUL OG 2 chunk (units)": [
    "Depositing (truffly)",
    "Nerding",
    "Popping",
    "Sugaring",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)",
    "Packaging Labels Stickering",
    "Correction Stickering"
  ],
  "Space Chunk 1 chunk CBD 50mg 1-1 (pcs)": [
    "Depositing (truffly)",
    "Nerding",
    "Popping",
    "Sugaring",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)",
    "Packaging Labels Stickering",
    "Correction Stickering"
  ],
  "Space Chunks CBD 2 chunks 1-1 (units)": [
    "Depositing (truffly)",
    "Nerding",
    "Popping",
    "Sugaring",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)",
    "Packaging Labels Stickering",
    "Correction Stickering"
  ],
  "Space Chunk CBN 1 chunk (pcs)": [
    "Depositing (truffly)",
    "Nerding",
    "Popping",
    "Sugaring",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)",
    "Packaging Labels Stickering",
    "Correction Stickering"
  ],
  "Space Chunk CBN 2 chunk (units)": [
    "Depositing (truffly)",
    "Nerding",
    "Popping",
    "Sugaring",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)",
    "Packaging Labels Stickering",
    "Correction Stickering"
  ],
  "Space Chunk Mini 10 chunk (units)": [
    "Depositing (muffly)",
    "Depositing (truffly)",
    "Nerding",
    "Popping",
    "Sugaring",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)",
    "Packaging Labels Stickering",
    "Correction Stickering"
  ],
  "Space Chunk SUGAR FREE 10pk (units)": [
    "Depositing (muffly)",
    "Depositing (truffly)",
    "Nerding",
    "Popping",
    "Sugaring",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)",
    "Packaging Labels Stickering",
    "Correction Stickering"
  ],
  "Space Chunk SUGAR FREE 2pk (units)": [
    "Depositing (truffly)",
    "Nerding",
    "Popping",
    "Sugaring",
    "Packaging",
    "Counting (5's)",
    "Bagging (20's)",
    "Packaging Labels Stickering",
    "Correction Stickering"
  ],
  "Shooters Triple Citrus": [
    "Filling (Filling Machine)",
    "Capping (shooters)",
    "Seal-Stickering (shooters)",
    "Bagging (10's)"
  ],
  "Shooters Sour Watermelon": [
    "Filling (Filling Machine)",
    "Capping (shooters)",
    "Seal-Stickering (shooters)",
    "Bagging (10's)"
  ],
  "Shooters Sour Blu Raz": [
    "Filling (Filling Machine)",
    "Capping (shooters)",
    "Seal-Stickering (shooters)",
    "Bagging (10's)"
  ],
  "Grape 1g": [
    "Filling (SB Vapes)",
    "Capping (SB Vapes)",
    "SB Sealing",
    "Counting (SB 5's)",
    "Bagging (SB 25's)"
  ],
  "Mango 1g": [
    "Filling (SB Vapes)",
    "Capping (SB Vapes)",
    "SB Sealing",
    "Counting (SB 5's)",
    "Bagging (SB 25's)"
  ],
  "Lemon 1g": [
    "Filling (SB Vapes)",
    "Capping (SB Vapes)",
    "SB Sealing",
    "Counting (SB 5's)",
    "Bagging (SB 25's)"
  ],
  "Watermelon 1g": [
    "Filling (SB Vapes)",
    "Capping (SB Vapes)",
    "SB Sealing",
    "Counting (SB 5's)",
    "Bagging (SB 25's)"
  ],
  "Cherry 2g": [
    "Filling (SB Vapes)",
    "Capping (SB Vapes)",
    "SB Sealing",
    "Counting (SB 5's)",
    "Bagging (SB 25's)"
  ],
  "Strawberry 2g": [
    "Filling (SB Vapes)",
    "Capping (SB Vapes)",
    "SB Sealing",
    "Counting (SB 5's)",
    "Bagging (SB 25's)"
  ],
  "Peach 2g": [
    "Filling (SB Vapes)",
    "Capping (SB Vapes)",
    "SB Sealing",
    "Counting (SB 5's)",
    "Bagging (SB 25's)"
  ],
  "Big Stick": [
    "Filling (Filling Machine)",
    "Capping (Topicals)",
    "Packaging",
    "Sealing",
    "Bagging (5's)"
  ],
  "Small Stick": [
    "Capping (Topicals)",
    "Packaging",
    "Sealing",
    "Counting (5's)",
    "Bagging (20's)"
  ],
  "Tiny Stick": [
    "Tiny Stick Filling (tray)",
    "Capping (Topicals)",
    "Packaging",
    "Sealing",
    "Counting (5's)",
    "Bagging (20's)"
  ],
  "Swag": [
    "Swag Press",
    "Swag Assembly",
    "Swag Counting"
  ],
  "Delivery Order": [
    "Exit Label Stickering",
    "Pulling/Seperating Order",
    "Counting/Verifying Order"
  ]
});

const globalItemTaskNames = Object.freeze([
  "Exit Label Stickering",
  "Sealing"
]);

const itemTaskRateGroups = Object.freeze([
  {
    name: "vapes 1g",
    taskNames: ["Filling (SB Vapes)", "Capping (SB Vapes)", "SB Sealing", "Counting (SB 5's)", "Bagging (SB 25's)"],
    itemNames: ["Grape 1g", "Mango 1g", "Lemon 1g", "Watermelon 1g"]
  },
  {
    name: "Vapes 2g",
    taskNames: ["Filling (SB Vapes)", "Capping (SB Vapes)", "SB Sealing", "Counting (SB 5's)", "Bagging (SB 25's)"],
    itemNames: ["Cherry 2g", "Peach 2g", "Strawberry 2g"]
  },
  {
    name: "Space Chunks 1pc",
    taskNames: ["Depositing (truffly)", "Nerding", "Popping", "Sugaring", "Packaging", "Sealing", "Counting (5's)", "Bagging (20's)"],
    itemNames: [
      "Space Chunk OG 1 chunk (pcs)",
      "Space Chunk REX OG 1 chunk (units)",
      "Space Chunk ZUUL OG 1 chunk (units)",
      "Space Chunk 1 chunk CBD 50mg 1-1 (pcs)",
      "Space Chunk CBN 1 chunk (pcs)"
    ]
  },
  {
    name: "Space Chunks 2pc",
    taskNames: ["Depositing (truffly)", "Nerding", "Popping", "Sugaring", "Packaging", "Sealing", "Counting (5's)", "Bagging (20's)"],
    itemNames: [
      "Space Chunk ALPHA OG 2 chunk (units)",
      "Space Chunk REX OG 2 chunk (units)",
      "Space Chunk ZUUL OG 2 chunk (units)",
      "Space Chunks CBD 2 chunks 1-1 (units)",
      "Space Chunk CBN 2 chunk (units)",
      "Space Chunk SUGAR FREE 2pk (units)"
    ]
  },
  {
    name: "Space Chunks 10pc",
    taskNames: ["Depositing (truffly)", "Nerding", "Popping", "Sugaring", "Packaging", "Sealing", "Counting (5's)", "Bagging (20's)"],
    itemNames: ["Space Chunk Mini 10 chunk (units)", "Space Chunk SUGAR FREE 10pk (units)"]
  },
  {
    name: "Shooters",
    taskNames: ["Filling (Filling Machine)", "Capping (shooters)", "Seal-Stickering (shooters)", "Bagging (10's)"],
    itemNames: ["Shooters Triple Citrus", "Shooters Sour Watermelon", "Shooters Sour Blu Raz"]
  }
]);

function runSql(sql, params = [], database = db) {
  return new Promise((resolve, reject) => {
    database.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve(this);
    });
  });
}

const localTransactionQueues = new WeakMap();
async function withTransaction(operation, database = db) {
  if (typeof database.transaction === "function") {
    const transaction = await database.transaction("write");

    try {
      const result = await operation(transaction);
      await transaction.commit();
      return result;
    } catch (err) {
      try {
        await transaction.rollback();
      } catch (rollbackErr) {
        console.error("Rollback failed:", rollbackErr.message);
      }
      throw err;
    }
  }

  // SQLite exposes a single transaction per connection. Serialize local writes
  // so independent review receipts cannot accidentally share a transaction.
  const previous=localTransactionQueues.get(database)||Promise.resolve();
  const pending=previous.then(async()=>{
    await runSql("BEGIN TRANSACTION", [], database);

    try {
      const result = await operation(database);
      await runSql("COMMIT", [], database);
      return result;
    } catch (err) {
      try {
        await runSql("ROLLBACK", [], database);
      } catch (rollbackErr) {
        console.error("Rollback failed:", rollbackErr.message);
      }
      throw err;
    }
  });
  const settled=pending.catch(()=>{});
  localTransactionQueues.set(database,settled);
  try{return await pending;}
  finally{if(localTransactionQueues.get(database)===settled)localTransactionQueues.delete(database);}
}

function allSql(sql, params = [], database = db) {
  return new Promise((resolve, reject) => {
    database.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows);
    });
  });
}

function getSql(sql, params = [], database = db) {
  return new Promise((resolve, reject) => {
    database.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row);
    });
  });
}

function isEmailAddress(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

function isE164PhoneNumber(value) {
  return /^\+[1-9]\d{1,14}$/.test(String(value || "").trim());
}

function normalizeBooleanFlag(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback ? 1 : 0;
  if (value === true || value === 1 || value === "1") return 1;
  if (value === false || value === 0 || value === "0") return 0;
  if (String(value).toLowerCase() === "true") return 1;
  if (String(value).toLowerCase() === "false") return 0;
  return fallback ? 1 : 0;
}

function normalizeAlertTypes(value) {
  let rawTypes = value;
  if (typeof rawTypes === "string") {
    try {
      rawTypes = JSON.parse(rawTypes);
    } catch (err) {
      rawTypes = rawTypes.split(",");
    }
  }

  if (!Array.isArray(rawTypes)) return [];

  return Array.from(new Set(
    rawTypes
      .map(type => normalizeRequiredText(type))
      .filter(Boolean)
  ));
}

function alertRecipientMatchesType(recipient, alertType) {
  const types = normalizeAlertTypes(recipient.alert_types);
  return types.includes(alertType) || (!ACTIVITY_ALERT_TYPES.has(alertType) && types.includes("all"));
}

async function activityAlertSubscriptions() {
  const recipients = await allSql("SELECT alert_types FROM alert_recipients WHERE COALESCE(is_active, 1) = 1");
  return new Set(recipients.flatMap(recipient => normalizeAlertTypes(recipient.alert_types)));
}

function validateAlertRecipientPayload(body, existing = {}) {
  const name = normalizeRequiredText(body.name !== undefined ? body.name : existing.name);
  const email = normalizeRequiredText(body.email !== undefined ? body.email : existing.email);
  const phoneNumber = normalizeRequiredText(body.phone_number !== undefined ? body.phone_number : existing.phone_number);
  const receiveEmail = normalizeBooleanFlag(
    body.receive_email !== undefined ? body.receive_email : existing.receive_email,
    false
  );
  const receiveSms = normalizeBooleanFlag(
    body.receive_sms !== undefined ? body.receive_sms : existing.receive_sms,
    false
  );
  const isActive = normalizeBooleanFlag(
    body.is_active !== undefined ? body.is_active : existing.is_active,
    true
  );
  const alertTypes = normalizeAlertTypes(body.alert_types !== undefined ? body.alert_types : existing.alert_types);

  if (!name) throw new Error("Recipient name is required");
  if (receiveEmail && !isEmailAddress(email)) throw new Error("A valid email address is required when email alerts are enabled");
  if (email && !isEmailAddress(email)) throw new Error("Email address is not valid");
  if (receiveSms && !isE164PhoneNumber(phoneNumber)) throw new Error("A valid E.164 phone number is required when SMS alerts are enabled");
  if (phoneNumber && !isE164PhoneNumber(phoneNumber)) throw new Error("Phone number must use E.164 format, like +18475551234");
  if (!alertTypes.length) throw new Error("Select at least one alert type");

  return {
    name,
    email,
    phone_number: phoneNumber,
    receive_email: receiveEmail,
    receive_sms: receiveSms,
    alert_types: JSON.stringify(alertTypes),
    is_active: isActive
  };
}

function getAlertEmailConfig() {
  const host = normalizeRequiredText(process.env.SMTP_HOST);
  const port = Number(process.env.SMTP_PORT);
  const user = normalizeRequiredText(process.env.SMTP_USER);
  const pass = normalizeRequiredText(process.env.SMTP_PASS);
  const from = normalizeRequiredText(process.env.ALERT_FROM_EMAIL);

  if (!host || !Number.isInteger(port) || port <= 0 || !user || !pass || !from) {
    return null;
  }

  return {
    host,
    port,
    user,
    pass,
    from
  };
}

function getAlertEmailTransporter(config) {
  if (alertEmailTransporter) return alertEmailTransporter;

  alertEmailTransporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.port === 465,
    auth: {
      user: config.user,
      pass: config.pass
    }
  });

  return alertEmailTransporter;
}

async function sendAlertEmail(alert, recipient) {
  const config = getAlertEmailConfig();
  if (!config) {
    console.warn("Alert email requested but SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, and ALERT_FROM_EMAIL are not fully configured.");
    return { sent: false, error: "Email SMTP settings are not fully configured" };
  }

  if (!isEmailAddress(recipient.email)) {
    return { sent: false, error: `Recipient ${recipient.name} does not have a valid email address` };
  }

  const lines = [
    alert.message,
    "",
    `Type: ${alert.type}`,
    alert.related_record_id ? `Related record: ${alert.related_record_id}` : ""
  ].filter(Boolean);

  await getAlertEmailTransporter(config).sendMail({
    from: config.from,
    to: recipient.email,
    subject: alert.title,
    text: lines.join("\n")
  });

  return { sent: true, error: "" };
}

function getAlertSmsConfig() {
  const accountSid = normalizeRequiredText(process.env.TWILIO_ACCOUNT_SID);
  const authToken = normalizeRequiredText(process.env.TWILIO_AUTH_TOKEN);
  const from = normalizeRequiredText(process.env.TWILIO_FROM_PHONE);

  if (!accountSid || !authToken || !isE164PhoneNumber(from)) return null;

  return { accountSid, authToken, from };
}

function getAlertSmsClient(config) {
  if (alertSmsClient) return alertSmsClient;
  alertSmsClient = twilio(config.accountSid, config.authToken);
  return alertSmsClient;
}

async function sendAlertSms(alert, recipient) {
  const config = getAlertSmsConfig();
  if (!config) {
    console.warn("Alert SMS requested but TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_PHONE are not fully configured.");
    return { sent: false, error: "Twilio settings are not fully configured" };
  }

  if (!isE164PhoneNumber(recipient.phone_number)) {
    return { sent: false, error: `Recipient ${recipient.name} does not have a valid E.164 phone number` };
  }

  const fullMessage = `${alert.title}: ${alert.message}`;
  const body = ACTIVITY_ALERT_TYPES.has(alert.type) && fullMessage.length > 1400
    ? fullMessage.slice(0, 1340).trimEnd() + "… See app Alerts for the full list."
    : fullMessage;
  await getAlertSmsClient(config).messages.create({
    from: config.from,
    to: recipient.phone_number,
    body
  });

  return { sent: true, error: "" };
}

async function notifyAlertRecipients(alert) {
  const recipients = await allSql(`
    SELECT id, name, email, phone_number, receive_email, receive_sms, alert_types, is_active
    FROM alert_recipients
    WHERE COALESCE(is_active, 1) = 1
  `);
  const matchingRecipients = recipients.filter(recipient => alertRecipientMatchesType(recipient, alert.type));
  let sentEmail = false;
  let sentSms = false;
  const emailErrors = [];
  const smsErrors = [];

  for (const recipient of matchingRecipients) {
    if (Number(recipient.receive_email)) {
      try {
        const result = await sendAlertEmail(alert, recipient);
        sentEmail = sentEmail || result.sent;
        if (result.error) emailErrors.push(`${recipient.name}: ${result.error}`);
      } catch (err) {
        emailErrors.push(`${recipient.name}: ${err.message}`);
      }
    }

    if (Number(recipient.receive_sms)) {
      try {
        const result = await sendAlertSms(alert, recipient);
        sentSms = sentSms || result.sent;
        if (result.error) smsErrors.push(`${recipient.name}: ${result.error}`);
      } catch (err) {
        smsErrors.push(`${recipient.name}: ${err.message}`);
      }
    }
  }

  await runSql(
    `UPDATE alerts
     SET sent_email = ?,
         sent_sms = ?,
         email_error = ?,
         sms_error = ?
     WHERE id = ?`,
    [
      sentEmail ? 1 : 0,
      sentSms ? 1 : 0,
      emailErrors.join("; "),
      smsErrors.join("; "),
      alert.id
    ]
  );

  if (emailErrors.length) console.warn("Alert email warning:", emailErrors.join("; "));
  if (smsErrors.length) console.warn("Alert SMS warning:", smsErrors.join("; "));

  return {
    sent_email: sentEmail ? 1 : 0,
    sent_sms: sentSms ? 1 : 0,
    email_error: emailErrors.join("; "),
    sms_error: smsErrors.join("; ")
  };
}

async function createAlert({
  recipient = "all",
  type,
  title,
  message,
  related_record_id = null,
  event_key = null,
  channels = ["in_app"]
}) {
  const alertType = normalizeRequiredText(type);
  const alertTitle = normalizeRequiredText(title);
  const alertMessage = normalizeRequiredText(message);
  const alertRecipient = normalizeRequiredText(recipient) || "all";
  const relatedRecordId = related_record_id === undefined || related_record_id === null || related_record_id === ""
    ? null
    : String(related_record_id);

  if (!alertType || !alertTitle || !alertMessage) {
    throw new Error("Alert type, title, and message are required");
  }

  const result = await getSql(
    `INSERT INTO alerts (recipient, type, title, message, related_record_id, sent_email, sent_sms, event_key)
     VALUES (?, ?, ?, ?, ?, 0, 0, ?)
     ON CONFLICT(event_key) DO NOTHING RETURNING id`,
    [alertRecipient, alertType, alertTitle, alertMessage, relatedRecordId, event_key]
  );
  if (!result) return null;

  const alert = {
    id: result.id,
    recipient: alertRecipient,
    type: alertType,
    title: alertTitle,
    message: alertMessage,
    related_record_id: relatedRecordId,
    is_read: 0,
    sent_email: 0,
    sent_sms: 0,
    email_error: "",
    sms_error: ""
  };

  const channelList = Array.isArray(channels) ? channels : ["in_app"];
  if (channelList.includes("email") || channelList.includes("sms")) {
    notifyAlertRecipients(alert).catch(err => {
      console.warn("Could not notify alert recipients:", err.message);
    });
  }

  return alert;
}

function createDeliveryScheduledAlert(relatedRecordId) {
  // Add future app event triggers as small wrappers like this, then call them
  // immediately after the event write succeeds. Include "email" and/or "sms"
  // in channels when alert recipients should be notified outside the app.
  return createAlert({
    type: "delivery_scheduled",
    title: "Delivery Scheduled",
    message: "A new delivery has been scheduled. Check Expected Deliveries.",
    related_record_id: relatedRecordId,
    channels: ["in_app", "email", "sms"]
  });
}

function createDeliveryAddedAlert(relatedRecordId, { needsDeliveryDate = false } = {}) {
  return createAlert({
    type: "delivery_added",
    title: "Delivery Added",
    message: needsDeliveryDate
      ? "A delivery item has been added and needs to be scheduled. Check Needs Delivery Date."
      : "A delivery item has been added. Check Expected Deliveries.",
    related_record_id: relatedRecordId,
    channels: ["in_app", "email", "sms"]
  });
}

async function addMissingColumn(table, column, definition, database = db) {
  const columns = await allSql(`PRAGMA table_info(${table})`, [], database);
  const exists = columns.some(c => c.name === column);
  if (exists) return false;

  await runSql(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`, [], database);
  console.log(`Added missing column: ${table}.${column}`);
  return true;
}

async function seedNames(table, names) {
  for (const name of names) {
    await runSql(`
      INSERT INTO ${table} (name)
      SELECT ?
      WHERE NOT EXISTS (
        SELECT 1 FROM ${table} WHERE name = ?
      )
    `, [name, name]);
  }
}

async function seedInitialItems() {
  const rows = await allSql("SELECT COUNT(*) AS count FROM items");
  if ((Number(rows[0] && rows[0].count) || 0) === 0) {
    await seedNames("items", itemNames);
  }
}

async function seedItemProductionCompanies() {
  const companyByItemName = new Map([
    ["Daytime Focus Micro Pump", "Hijnx"],
    ["Good Night Sleep Micro Pump", "Hijnx"],
    ["Main Squeeze Party Pouch", "Hijnx"],
    ["Micro Dots (50-piece packs)", "Hijnx"],
    ["RSO Whoopie Hi", "Hijnx"],
    ["Big Stick", "Hijnx"],
    ["Small Stick", "Hijnx"],
    ["Tiny Stick", "Hijnx"],
    ["Space Chunk OG 1 chunk (pcs)", "Hijnx"],
    ["Space Chunk ALPHA OG 2 chunk (units)", "Hijnx"],
    ["Space Chunk REX OG 1 chunk (units)", "Hijnx"],
    ["Space Chunk REX OG 2 chunk (units)", "Hijnx"],
    ["Space Chunk ZUUL OG 1 chunk (units)", "Hijnx"],
    ["Space Chunk ZUUL OG 2 chunk (units)", "Hijnx"],
    ["Space Chunk 1 chunk CBD 50mg 1-1 (pcs)", "Hijnx"],
    ["Space Chunks CBD 2 chunks 1-1 (units)", "Hijnx"],
    ["Space Chunk CBN 1 chunk (pcs)", "Hijnx"],
    ["Space Chunk CBN 2 chunk (units)", "Hijnx"],
    ["Space Chunk Mini 10 chunk (units)", "Hijnx"],
    ["Space Chunk SUGAR FREE 10pk (units)", "Hijnx"],
    ["Space Chunk SUGAR FREE 2pk (units)", "Hijnx"],
    ["Shooters Triple Citrus", "Hijnx"],
    ["Shooters Sour Watermelon", "Hijnx"],
    ["Shooters Sour Blu Raz", "Hijnx"],
    ["Pheotera 2oz Stick", "Hijnx"],
    ["Hijnx 1oz Stick", "Hijnx"],
    ["Grape 1g", "Snackbar"],
    ["Mango 1g", "Snackbar"],
    ["Lemon 1g", "Snackbar"],
    ["Watermelon 1g", "Snackbar"],
    ["Cherry 2g", "Snackbar"],
    ["Strawberry 2g", "Snackbar"],
    ["Peach 2g", "Snackbar"]
  ]);

  for (const [name, company] of companyByItemName.entries()) {
    await runSql(`
      UPDATE items
      SET production_company = ?
      WHERE name = ?
        AND (production_company IS NULL OR production_company = '')
    `, [company, name]);
  }
}

function normalizeProductionCompany(value) {
  const company = normalizeRequiredText(value);
  if (/^hijnx$/i.test(company)) return "Hijnx";
  if (/^snackbar$/i.test(company)) return "Snackbar";
  return "";
}

async function removeNames(table, names) {
  for (const name of names) {
    await runSql(`DELETE FROM ${table} WHERE name = ?`, [name]);
  }
}

async function logLookupCount(table) {
  const rows = await allSql(`SELECT COUNT(*) AS count FROM ${table}`);
  console.log(`${table} rows: ${rows[0].count}`);
}

async function seedItemTaskAssignments() {
  const countRows = await allSql("SELECT COUNT(*) AS count FROM item_task_assignments");
  const existingCount = Number(countRows[0] && countRows[0].count) || 0;
  if (existingCount > 0) return;

  const [items, tasks] = await Promise.all([
    allSql("SELECT id, name FROM items"),
    allSql("SELECT id, name FROM tasks")
  ]);
  const itemIdsByName = new Map(items.map(item => [item.name, item.id]));
  const taskIdsByName = new Map(tasks.map(task => [task.name, task.id]));

  for (const [itemName, taskNamesForItem] of Object.entries(itemTaskNames)) {
    const itemId = itemIdsByName.get(itemName);
    if (!itemId) continue;

    const assignedTaskNames = [...new Set([...taskNamesForItem, ...globalItemTaskNames])];
    for (const taskName of assignedTaskNames) {
      const taskId = taskIdsByName.get(taskName);
      if (!taskId) continue;

      await runSql(`
        INSERT INTO item_task_assignments (item_id, task_id)
        SELECT ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM item_task_assignments WHERE item_id = ? AND task_id = ?
        )
      `, [itemId, taskId, itemId, taskId]);
    }
  }

  console.log("Seeded item task assignments from defaults.");
}

async function seedTaskAlertLevels() {
  const thresholdsByTaskName = new Map();

  entryAlertThresholds.forEach(rule => {
    const threshold = Number(rule.secondsPerUnitAlertLevel) || 0;
    if (threshold <= 0) return;

    const taskKey = normalizeEntryAlertName(rule.task);
    const currentThreshold = thresholdsByTaskName.get(taskKey);
    if (!currentThreshold || threshold < currentThreshold) {
      thresholdsByTaskName.set(taskKey, threshold);
    }
  });

  const tasks = await allSql("SELECT id, name, seconds_per_unit_alert_level FROM tasks");
  for (const task of tasks) {
    const existingThreshold = Number(task.seconds_per_unit_alert_level) || 0;
    if (existingThreshold > 0) continue;

    const threshold = thresholdsByTaskName.get(normalizeEntryAlertName(task.name)) || 0;
    if (threshold <= 0) continue;

    await runSql(
      "UPDATE tasks SET seconds_per_unit_alert_level = ? WHERE id = ?",
      [threshold, task.id]
    );
  }
}

function isIsoDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

const batchChecklistStepKeys = {
  "Cooking": "cooking",
  "Post Cooking Processing": "postCookingProcessing",
  "Packaging": "packaging",
  "Sealed": "sealed",
  "Counted": "counted"
};

const productionBatchItemAliases = {
  "Alpha Chunk - 1pk": "Space Chunk OG 1 chunk (pcs)",
  "Alpha Chunk - 2pk": "Space Chunk ALPHA OG 2 chunk (units)",
  "Chill Chunk - 1pk": "Space Chunk CBN 1 chunk (pcs)",
  "Chill Chunk - 2pk": "Space Chunk CBN 2 chunk (units)",
  "Hijnx Shooter - Sour Blue Razz 2oz": "Shooters Sour Blu Raz",
  "Hijnx Shooter - Triple Citrus": "Shooters Triple Citrus",
  "Hijnx Shooter - Watermelon": "Shooters Sour Watermelon",
  "MiNi's Chunks - 10pk": "Space Chunk Mini 10 chunk (units)",
  "Micro Dots": "Micro Dots (50-piece packs)",
  "Pheotera 2oz Stick": "Big Stick",
  "Hijnx 1oz Stick": "Small Stick",
  "Rex Chunk - 2pk": "Space Chunk REX OG 2 chunk (units)",
  "Sleep Chunk - 1pk": "Space Chunk CBN 1 chunk (pcs)",
  "Sleep Chunk - 2pk": "Space Chunk CBN 2 chunk (units)",
  "Sugar Free MiNi's - 10pk": "Space Chunk SUGAR FREE 10pk (units)",
  "Whoopie Hi": "RSO Whoopie Hi",
  "Zuul Chunk - 2pk": "Space Chunk ZUUL OG 2 chunk (units)",
  "Snackbar Vape - Cherry Pomegranate Lemon 2g": "Cherry 2g",
  "Snackbar Vape - Grape Crush": "Grape 1g",
  "Snackbar Vape - Lemon Yuzu": "Lemon 1g",
  "Snackbar Vape - Mango Magic": "Mango 1g",
  "Snackbar Vape - Peach Passion Fruit 2g": "Peach 2g",
  "Snackbar Vape - Strawberry Dragonfruit 2g": "Strawberry 2g",
  "Snackbar Vape - Watermelon Lychee 1g": "Watermelon 1g"
};

const chunkOnePackItems = [
  "Space Chunk OG 1 chunk (pcs)",
  "Space Chunk REX OG 1 chunk (units)",
  "Space Chunk ZUUL OG 1 chunk (units)",
  "Space Chunk 1 chunk CBD 50mg 1-1 (pcs)",
  "Space Chunk CBN 1 chunk (pcs)"
];
const chunkTwoPackItems = [
  "Space Chunk ALPHA OG 2 chunk (units)",
  "Space Chunk REX OG 2 chunk (units)",
  "Space Chunk ZUUL OG 2 chunk (units)",
  "Space Chunks CBD 2 chunks 1-1 (units)",
  "Space Chunk CBN 2 chunk (units)",
  "Space Chunk SUGAR FREE 2pk (units)"
];
const chunkTenPackItems = [
  "Space Chunk Mini 10 chunk (units)",
  "Space Chunk SUGAR FREE 10pk (units)"
];
const shooterItems = [
  "Shooters Triple Citrus",
  "Shooters Sour Watermelon",
  "Shooters Sour Blu Raz"
];
const sbVapeItems = [
  "Grape 1g",
  "Mango 1g",
  "Lemon 1g",
  "Watermelon 1g",
  "Cherry 2g",
  "Strawberry 2g",
  "Peach 2g"
];

function makeCompletionRequirement(entries) {
  return entries.reduce((requirements, [stepLabel, taskNames]) => {
    const stepKey = batchChecklistStepKeys[stepLabel];
    if (stepKey && taskNames.length) {
      requirements[stepKey] = taskNames;
    }
    return requirements;
  }, {});
}

function buildBatchCompletionRequirements() {
  const requirements = new Map();
  const add = (itemName, entries) => {
    requirements.set(normalizeCompletionText(itemName), makeCompletionRequirement(entries));
  };
  const addMany = (items, entries) => items.forEach(itemName => add(itemName, entries));

  addMany(["Daytime Focus Micro Pump", "Good Night Sleep Micro Pump"], [
    ["Post Cooking Processing", ["FIlling (Slot Machine)", "Capping (Tinctures)"]],
    ["Packaging", ["Packaging Product (Into CR Bag)"]],
    ["Sealed", ["Sealing"]],
    ["Counted", ["Counting (5's)", "Bagging (20's)"]]
  ]);
  addMany(["Main Squeeze Party Pouch", "RSO Whoopie Hi"], [
    ["Cooking", ["Depositing (Beldos)"]],
    ["Packaging", ["Packaging Product (Into CR Bag)"]],
    ["Sealed", ["Sealing"]],
    ["Counted", ["Counting (5's)", "Bagging (10's)"]]
  ]);
  add("Micro Dots (50-piece packs)", [
    ["Post Cooking Processing", ["popping"]],
    ["Packaging", ["Dots Popper Packing (50's)", "Packaging Product (Into CR Bag)"]],
    ["Sealed", ["Sealing"]],
    ["Counted", ["Counting (5's)", "Bagging (20's)"]]
  ]);
  addMany(chunkOnePackItems, [
    ["Cooking", ["Depositing (truffly)", "Nerding"]],
    ["Post Cooking Processing", ["Popping", "Sugaring"]],
    ["Packaging", ["Packaging Gummies 1pk"]],
    ["Sealed", ["Sealing"]],
    ["Counted", ["Counting (5's)", "Bagging (20's)"]]
  ]);
  addMany(chunkTwoPackItems, [
    ["Cooking", ["Depositing (truffly)", "Nerding"]],
    ["Post Cooking Processing", ["Popping", "Sugaring"]],
    ["Packaging", ["Packaging Gummies 2pk"]],
    ["Sealed", ["Sealing"]],
    ["Counted", ["Counting (5's)", "Bagging (20's)"]]
  ]);
  addMany(chunkTenPackItems, [
    ["Cooking", ["Depositing (truffly)", "Nerding"]],
    ["Post Cooking Processing", ["Popping", "Sugaring"]],
    ["Packaging", ["Packaging Gummies 10pk"]],
    ["Sealed", ["Sealing"]],
    ["Counted", ["Counting (5's)", "Bagging (20's)"]]
  ]);
  addMany(shooterItems, [
    ["Post Cooking Processing", ["Filling (Filling Machine)", "Capping (shooters)"]],
    ["Sealed", ["Seal-Stickering (shooters)"]],
    ["Counted", ["Bagging (10's)"]]
  ]);
  addMany(sbVapeItems, [
    ["Post Cooking Processing", ["Filling (SB Vapes)", "Capping (SB Vapes)"]],
    ["Packaging", ["SB Packaging & Sealing"]],
    ["Sealed", ["SB Packaging & Sealing"]],
    ["Counted", ["Counting (SB 5's)", "Bagging (SB 25's)"]]
  ]);
  add("Big Stick", [
    ["Post Cooking Processing", ["Filling (Filling Machine)", "Capping (Topicals)"]],
    ["Packaging", ["Packaging Product (Into CR Bag)"]],
    ["Sealed", ["sealing"]],
    ["Counted", ["Bagging (5's)"]]
  ]);
  add("Small Stick", [
    ["Post Cooking Processing", ["Capping (Topicals)"]],
    ["Packaging", ["Packaging Product (Into CR Bag)"]],
    ["Sealed", ["sealing"]],
    ["Counted", ["Counting (5's)", "Bagging (20's)"]]
  ]);
  add("Tiny Stick", [
    ["Post Cooking Processing", ["Tiny Stick Filling (tray)", "Capping (Topicals)"]],
    ["Packaging", ["Packaging Product (Into CR Bag)"]],
    ["Sealed", ["sealing"]],
    ["Counted", ["Counting (5's)", "Bagging (20's)"]]
  ]);

  return requirements;
}

function normalizeCompletionText(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function getCompletionTaskAliases(taskName) {
  const normalized = normalizeCompletionText(taskName);
  const aliases = new Set([normalized]);
  const addAliases = (...values) => values.forEach(value => aliases.add(normalizeCompletionText(value)));

  if ([
    "packaging product (into cr bag)",
    "dots popper packing (50's)",
    "packaging gummies 1pk",
    "packaging gummies 2pk",
    "packaging gummies 10pk"
  ].includes(normalized)) {
    addAliases("Packaging");
  }

  if (normalized === "sb packaging & sealing" || normalized === "sb sealing") {
    addAliases("SB Packaging & Sealing", "SB Sealing");
  }

  return aliases;
}

const batchCompletionRequirementsByItem = buildBatchCompletionRequirements();

function getCompletionItemName(batchItem) {
  return productionBatchItemAliases[batchItem] || batchItem;
}

function getBatchFromSourceKey(payload, sourceBatchKey, batchId) {
  if (batchId) return productionIdentity.batches(payload).find(entry => entry.batch.batch_id === batchId)?.batch || null;
  if (!sourceBatchKey || typeof sourceBatchKey !== "string") return null;

  const [batchType, rawIndex] = getGeneratedSourceBatchBaseKey(sourceBatchKey).split(":");
  const batchIndex = Number.parseInt(rawIndex, 10);
  if (!Number.isInteger(batchIndex) || batchIndex < 0) return null;

  const batchList = batchType === "hijnx"
    ? payload.batchHijnx
    : batchType === "sb"
      ? payload.batchSb
      : null;

  if (!Array.isArray(batchList)) return null;
  return batchList[batchIndex] || null;
}

function taskHasAnyCompletionDate(task) {
  return Array.isArray(task && task.completedDates) && task.completedDates.some(isIsoDate);
}

function getCompletedTaskAliasesForBatch(payload, sourceBatchKey, batchId) {
  const baseSourceBatchKey = getGeneratedSourceBatchBaseKey(sourceBatchKey);
  return (payload.processingTasks || [])
    .filter(task => task && (task.batch_id ? task.batch_id === batchId : getGeneratedSourceBatchBaseKey(task.sourceBatchKey) === baseSourceBatchKey) && taskHasAnyCompletionDate(task))
    .reduce((aliases, task) => {
      getCompletionTaskAliases(task.text).forEach(alias => aliases.add(alias));
      return aliases;
    }, new Set());
}

function updateBatchCompletionFromTask(payload, task) {
  if (!task || !task.sourceBatchKey) return;

  const batch = getBatchFromSourceKey(payload, task.sourceBatchKey, task.batch_id);
  if (!batch || typeof batch !== "object") return;

  if(batch.processPlan)return; // Standardized process milestones are confirmed through the durable checklist workflow.
  const itemName = getCompletionItemName(String(batch.item || task.item || "").trim());
  const requirements = batchCompletionRequirementsByItem.get(normalizeCompletionText(itemName));
  if (!requirements) return;

  const completedTaskAliases = getCompletedTaskAliasesForBatch(payload, task.sourceBatchKey, task.batch_id);
  batch.checklist = batch.checklist && typeof batch.checklist === "object" ? batch.checklist : {};
  // Only document-backed production steps are auto-updated here. Manual-only
  // checklist items, such as final Metrc count entry, stay user controlled.
  Object.entries(requirements).forEach(([stepKey, requiredTasks]) => {
    if (!requiredTasks.length) return;
    batch.checklist[stepKey] = requiredTasks.every(requiredTask => {
      const acceptableTasks = getCompletionTaskAliases(requiredTask);
      return Array.from(acceptableTasks).some(alias => completedTaskAliases.has(alias));
    });
  });
}

function parseSchedulePayloadForCleanup(rawValue) {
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
        batchHijnx: Array.isArray(parsed.batchHijnx) ? parsed.batchHijnx : typeof parsed.batchHijnx === "string" && parsed.batchHijnx.trim() ? [parsed.batchHijnx] : [],
        batchSb: Array.isArray(parsed.batchSb) ? parsed.batchSb : typeof parsed.batchSb === "string" && parsed.batchSb.trim() ? [parsed.batchSb] : [],
        events: Array.isArray(parsed.events) ? parsed.events : [],
        tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
        testPickups: Array.isArray(parsed.testPickups) ? parsed.testPickups : [],
        processingTasks: Array.isArray(parsed.processingTasks) ? parsed.processingTasks : []
      };
    }

    if (Array.isArray(parsed)) {
      return {
        ...empty,
        tasks: parsed
      };
    }
  } catch (err) {
    return {
      ...empty,
      tasks: String(rawValue)
        .split("\n")
        .map(line => line.trim())
        .filter(Boolean)
        .map(text => ({ text, days: 1 }))
    };
  }

  return empty;
}

const EVENT_EDITABLE_FIELDS = ["date", "title", "days", "times", "location", "company"];
const EVENT_SERVER_METADATA_FIELDS = ["outlookEventId", "outlookLastSyncedAt", "outlookSyncStatus"];

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ""));
}

function copyEditableEventFields(target, source) {
  EVENT_EDITABLE_FIELDS.forEach(field => {
    if (Object.prototype.hasOwnProperty.call(source, field)) target[field] = source[field];
  });
  return target;
}

async function getAllScheduleRows(database = calendarDb) {
  return allSql(
    "SELECT schedule_date, tasks, updated_at FROM schedule_days ORDER BY schedule_date",
    [],
    database
  );
}

function collectStoredEvents(rows) {
  const eventsById = new Map();
  rows.forEach(row => {
    const payload = parseSchedulePayloadForCleanup(row.tasks);
    payload.events.forEach(event => {
      if (event && isUuid(event.id) && !eventsById.has(event.id)) {
        eventsById.set(event.id, { event, scheduleDate: row.schedule_date });
      }
    });
  });
  return eventsById;
}

function reconcileIncomingEvents(incomingEvents, storedEventsById, scheduleDate) {
  const seenIds = new Set();

  function newEventId() {
    let id;
    do id = crypto.randomUUID(); while (seenIds.has(id) || storedEventsById.has(id));
    return id;
  }

  return incomingEvents.map(rawEvent => {
    const incoming = rawEvent && typeof rawEvent === "object" ? rawEvent : {};
    let id = isUuid(incoming.id) ? incoming.id : "";
    if (id && seenIds.has(id)) throw new Error(`Duplicate calendar event ID: ${id}`);

    const stored = id ? storedEventsById.get(id) : null;
    if (stored && stored.scheduleDate !== scheduleDate) {
      throw new Error(`Calendar event ID belongs to another schedule row: ${id}`);
    }
    // IDs and sync metadata are server-owned. Unknown client IDs are replaced.
    if (id && !stored) id = "";

    const event = stored ? { ...stored.event } : {};
    copyEditableEventFields(event, incoming);
    event.id = id || newEventId();

    if (!stored) {
      EVENT_SERVER_METADATA_FIELDS.forEach(field => delete event[field]);
    }

    seenIds.add(event.id);
    return event;
  });
}

async function ensureCalendarEventIds() {
  const changedRows = await withTransaction(async transaction => {
    const rows = await getAllScheduleRows(transaction);
    const usedIds = new Set();
    const changes = [];

    for (const row of rows) {
      const payload = parseSchedulePayloadForCleanup(row.tasks);
      let changed = false;
      payload.events = payload.events.map(rawEvent => {
        const event = rawEvent && typeof rawEvent === "object" ? { ...rawEvent } : {};
        if (!isUuid(event.id) || usedIds.has(event.id)) {
          do event.id = crypto.randomUUID(); while (usedIds.has(event.id));
          changed = true;
        }
        usedIds.add(event.id);
        return event;
      });

      if (changed) {
        const tasks = JSON.stringify(payload);
        await runSql(
          "UPDATE schedule_days SET tasks = ?, updated_at = datetime('now') WHERE schedule_date = ?",
          [tasks, row.schedule_date],
          transaction
        );
        await sharedSchedule?.enqueue(row,{schedule_date:row.schedule_date,tasks},transaction);
        changes.push({ scheduleDate: row.schedule_date, tasks });
      }
    }
    return changes;
  }, calendarDb);

  if (hasSeparateCalendarDb) {
    for (const row of changedRows) {
      try {
        await runSql(
          "UPDATE schedule_days SET tasks = ?, updated_at = datetime('now') WHERE schedule_date = ?",
          [row.tasks, row.scheduleDate]
        );
      } catch (err) {
        console.error(`Could not mirror event IDs for ${row.scheduleDate} to the primary database:`, err.message);
      }
    }
  }
}

function normalizeCompletionFallbackTask(value, sourceDate) {
  if (!value || typeof value !== "object") return null;

  const text = String(value.text || "").trim();
  const sourceBatchKey = String(value.sourceBatchKey || "").trim();
  if (!text || !sourceBatchKey) return null;

  const sourceTaskOrder = Number.parseInt(value.sourceTaskOrder, 10);
  const days = Math.max(1, Number.parseInt(value.days, 10) || 1);
  return {
    item: String(value.item || "").trim(),
    batch_id: value.batch_id || undefined,
    batch_task_id: value.batch_task_id || undefined,
    text,
    units: Math.max(0, Number.parseFloat(value.units) || 0),
    scheduleDate: isIsoDate(value.scheduleDate) ? value.scheduleDate : sourceDate,
    totalHours: Math.max(0, Number.parseFloat(value.totalHours) || 0),
    days,
    assignments: Array.isArray(value.assignments) ? value.assignments : [],
    autoGenerated: true,
    sourceBatchKey,
    sourceBatchLabel: String(value.sourceBatchLabel || "").trim(),
    sourceTaskOrder: Number.isFinite(sourceTaskOrder) ? sourceTaskOrder : null,
    hoursOverridden: Boolean(value.hoursOverridden),
    generatedTaskPlanned: Boolean(value.generatedTaskPlanned),
    completedDates: Array.isArray(value.completedDates)
      ? value.completedDates.filter(isIsoDate)
      : []
  };
}

function getGeneratedSourceBatchBaseKey(sourceBatchKey) {
  const key = String(sourceBatchKey || "").trim();
  const parts = key.split(":");
  return parts.length >= 5 ? parts.slice(0, 3).join(":") : key;
}

function getCompletionTaskIdentities(task) {
  if (!task || !task.sourceBatchKey || !task.text) return [];
  const sourceBatchKey = getGeneratedSourceBatchBaseKey(task.sourceBatchKey);
  const sourceTaskOrder = task.sourceTaskOrder === null || task.sourceTaskOrder === undefined
    ? ""
    : String(task.sourceTaskOrder);
  const sourceBatchLabel = String(task.sourceBatchLabel || "").trim();
  const normalizedText = normalizeCompletionText(task.text);
  return [
    `${sourceBatchKey}:${sourceTaskOrder}:${task.text}`,
    `batch:${sourceBatchKey}:order:${sourceTaskOrder}:text:${normalizedText}`,
    sourceBatchLabel ? `label:${sourceBatchLabel}:order:${sourceTaskOrder}:text:${normalizedText}` : ""
  ].filter(Boolean);
}

function findCompletionTargetTasks(taskList, taskType, taskIndex, fallbackTask) {
  if (taskType !== "processingTasks" || !fallbackTask) {
    const task = taskList[taskIndex];
    return task && typeof task === "object" ? [task] : [];
  }

  if (fallbackTask.batch_task_id) {
    const matches = taskList.filter(task => task?.batch_task_id === fallbackTask.batch_task_id);
    if (matches.length !== 1 || matches[0].batch_id !== fallbackTask.batch_id) throw productionIdentity.conflict("Production task changed. Reload the calendar.");
    return matches;
  }
  if (fallbackTask.batch_id) {
    const matches = taskList.filter(task => task?.batch_id === fallbackTask.batch_id &&
      productionIdentity.taskKey(task) === productionIdentity.taskKey(fallbackTask));
    if (matches.length > 1) throw productionIdentity.conflict("Production task is ambiguous. Reload the calendar.");
    if (matches.length) return matches;
  }
  const fallbackIdentities = new Set(getCompletionTaskIdentities(fallbackTask));
  const matchingTasks = taskList.filter(task =>
    (!fallbackTask.batch_id || !task?.batch_id) && getCompletionTaskIdentities(task).some(identity => fallbackIdentities.has(identity))
  );

  if (matchingTasks.length > 1) throw productionIdentity.conflict("Legacy production task has multiple matches. Review the task links.");
  if (matchingTasks.length) return matchingTasks;

  if (fallbackTask.batch_id) fallbackTask.batch_task_id = crypto.randomUUID();
  taskList.push(fallbackTask);
  return [fallbackTask];
}

function setScheduleTaskCompletion(rawValue, taskType, taskIndex, activeDate, completed, fallbackTask = null) {
  const payload = parseSchedulePayloadForCleanup(rawValue);
  const taskList = taskType === "processingTasks" ? payload.processingTasks : payload.tasks;
  if (fallbackTask?.batch_id) {
    const owner=productionIdentity.findBatch(payload,fallbackTask);
    if(owner.batch.legacyProductionHistory&&(owner.batch.legacyProductionHistory.historical||!taskList.some(task=>task.batch_task_id===fallbackTask.batch_task_id&&task.processKey)))throw productionIdentity.conflict('Legacy production assignments are historical.');
  }
  const targetTasks = findCompletionTargetTasks(taskList, taskType, taskIndex, fallbackTask);
  if (!targetTasks.length) return null;

  targetTasks.forEach(task => {
    if(task.legacyArchivedDays?.some(day=>day.date===activeDate)||task.legacyArchivedDays?.length&&require('./server/legacy-task-archive').fullyArchived(task))throw productionIdentity.conflict('Archived legacy task assignments are read-only.');
    const completedDates = new Set(
      Array.isArray(task.completedDates)
        ? task.completedDates.filter(isIsoDate)
        : []
    );

    if (completed) {
      completedDates.add(activeDate);
    } else {
      completedDates.delete(activeDate);
    }

    task.completedDates = Array.from(completedDates).sort();
  });
  if (taskType === "processingTasks") {
    updateBatchCompletionFromTask(payload, targetTasks[0]);
  }
  return JSON.stringify(payload);
}

async function writeScheduleDayToDatabases(scheduleDate, tasks) {
  if(sharedSchedule)return calendarStore.update(scheduleDate,()=>tasks);
  const sql = `
    INSERT INTO schedule_days (schedule_date, tasks, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(schedule_date) DO UPDATE SET
      tasks = excluded.tasks,
      updated_at = excluded.updated_at
  `;

  if (hasSeparateCalendarDb) {
    const calendarResult = await runSql(sql, [scheduleDate, tasks], calendarDb);
    try {
      await runSql(sql, [scheduleDate, tasks]);
    } catch (err) {
      console.error(`Could not mirror calendar row ${scheduleDate} to the primary database:`, err.message);
    }
    return calendarResult;
  }

  return runSql(sql, [scheduleDate, tasks]);
}

async function reconcileCalendarDatabase() {
  if (!hasSeparateCalendarDb) return;

  const [primaryRows, initialCalendarRows] = await Promise.all([
    allSql("SELECT schedule_date, tasks, updated_at FROM schedule_days"),
    allSql("SELECT schedule_date, tasks, updated_at FROM schedule_days", [], calendarDb)
  ]);
  const calendarDates = new Set(initialCalendarRows.map(row => row.schedule_date));
  const seedSql = `
    INSERT INTO schedule_days (schedule_date, tasks, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(schedule_date) DO NOTHING
  `;

  // Preserve primary-only rows when a shared calendar is first introduced, but
  // never replace a row that already exists in the authoritative calendar.
  for (const row of primaryRows) {
    if (calendarDates.has(row.schedule_date)) continue;
    await runSql(seedSql, [row.schedule_date, row.tasks || "", row.updated_at || null], calendarDb);
  }

  const rows = await allSql(`
    SELECT schedule_date, tasks, updated_at
    FROM schedule_days
  `, [], calendarDb);

  const sql = `
    INSERT INTO schedule_days (schedule_date, tasks, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(schedule_date) DO UPDATE SET
      tasks = excluded.tasks,
      updated_at = excluded.updated_at
  `;

  for (const row of rows) {
    await runSql(sql, [
      row.schedule_date,
      row.tasks || "",
      row.updated_at || null
    ]);
  }

  console.log(`Reconciled ${rows.length} authoritative calendar rows to the primary database.`);
}

const productionLabor = require("./server/production-labor")({
  runSql, getSql, allSql, withTransaction,
  calendarRows: (tx, batchId) => allSql(`SELECT schedule_date, tasks FROM schedule_days
    WHERE instr(tasks, '"batch_id"') > 0 ${batchId ? 'AND instr(tasks, ?) > 0' : ''}
    ORDER BY schedule_date`, batchId ? [batchId] : [], hasSeparateCalendarDb ? calendarDb : tx || calendarDb),
  parseCalendar: parseSchedulePayloadForCleanup,
  batchAliases: productionBatchItemAliases
});
productionLabor.register(app);
const productionEvidence = require("./server/production-evidence")({
  runSql, getSql, allSql, withTransaction, labor: productionLabor
});
productionEvidence.register(app);
const productionReadiness = require("./server/production-readiness")({
  allSql,
  calendarRows: () => allSql("SELECT tasks FROM schedule_days ORDER BY schedule_date", [], calendarDb),
  batchAliases: productionBatchItemAliases,
  checklistRequirements: batchCompletionRequirementsByItem,
  checklistAliases: getCompletionTaskAliases,
  rateGroups: itemTaskRateGroups,
  requireAdmin: requireAdminAccessRoute,
  profileSummaries: () => productionRequirements.summaries()
});
const adaptiveLabor=require('./server/adaptive-production-labor').create({allSql,getSql,runSql,withTransaction,
  calendarRows:()=>getAllScheduleRows(calendarDb),parseCalendar:parseSchedulePayloadForCleanup,
  findProfile:(id,tx)=>productionRequirements.find(id,tx),findBatch:id=>outstandingProduction.findBatch(id),detail:id=>outstandingProduction.details(id,{skipPreview:true}),
  batchChoices:async()=>(await productionLabor.choices(undefined,undefined,{includeCompleted:true,strictProduct:true})).batches,
  planningProfile:(version,quantity)=>productionRequirements.planningProfile(version,quantity),
  receiptHistory:id=>checklistConfirmations.history(id),requireAdmin:requireAdminAccessRoute,location:db.deploymentIdentity?.code,history:()=>laborCalculationHistory});
adaptiveLabor.register(app);
const laborCalculationHistory=require('./server/production-labor-history').create({allSql,getSql,runSql,withTransaction,requireAdmin:requireAdminAccessRoute,location:db.deploymentIdentity?.code,context:()=>adaptiveLabor.context(),capacity:(from,to,data)=>productionCapacity.dashboard(from,to,undefined,undefined,undefined,data),capacityDates:async itemId=>{
  const {batches,generatedTasks}=require('./server/production-identity'),days=(await getAllScheduleRows(calendarDb)).map(row=>({date:row.schedule_date,payload:parseSchedulePayloadForCleanup(row.tasks)})),ids=new Set(),dates=[];
  for(const row of days)for(const {batch} of batches(row.payload))if(batch.processPlan?.itemId===itemId){ids.add(batch.batch_id);dates.push(row.date);}
  for(const row of days)for(const {task} of generatedTasks(row.payload))if(ids.has(task.batch_id))dates.push(task.scheduleDate,...Object.values(task.workDates||{}));
  for(const allocation of await productionCapacity.allocationRows())if(ids.has(allocation.batch_id))dates.push(allocation.work_date);
  return dates.filter(date=>typeof date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(date));
},observe:()=>adaptiveLabor.observeHistory()});
laborCalculationHistory.register(app);
const planningRates = require('./server/production-planning-rates').createPlanningRates({
  location:db.deploymentIdentity?.code,review:{view:tx=>productionRateReview.view(tx)},adaptive:adaptiveLabor
});
const historicalMapping=require('./server/production-historical-mapping').createHistoricalMapping({
  location:db.deploymentIdentity?.code,allSql,getSql,runSql,withTransaction,findProfile:(id,tx)=>productionRequirements.find(id,tx),requireAdmin:requireAdminAccessRoute
});
const productionRequirements = require("./server/production-requirements")({
  runSql, getSql, allSql, withTransaction, readiness: productionReadiness, requireAdmin: requireAdminAccessRoute, planningRates,readinessSummary:()=>productionManagementAdmin.portfolio(),planningConfiguration:async(id,tx)=>{const row=await getSql('SELECT payload FROM production_adaptive_product_settings WHERE item_id=? ORDER BY recorded_at DESC,rowid DESC LIMIT 1',[id],tx);return row?JSON.parse(row.payload):null;}
});
productionReadiness.register(app);
productionRequirements.register(app);
require('./server/historical-labor-calculator').register(app,{allSql,requireAdmin:requireAdminAccessRoute,location:db.deploymentIdentity?.code});
const facilityTaskRules = require("./server/facility-tasks");
const facilityTasks = facilityTaskRules.create({allSql,runSql,getSql,withTransaction,
  requireAdmin:requireAdminAccessRoute,calendarStore,parseCalendar:parseSchedulePayloadForCleanup,hasAdminAccess});
facilityTasks.register(app);
const productionForecastSnapshots = require("./server/production-forecast-snapshots")({
  runSql, getSql, allSql, withTransaction, labor: productionLabor, requirements: productionRequirements,
  requireAdmin: requireAdminAccessRoute
});
productionForecastSnapshots.register(app);
require("./server/production-card-forecasts")({
  allSql,
  calendarRange: (from,to) => allSql("SELECT schedule_date,tasks FROM schedule_days WHERE schedule_date BETWEEN ? AND ? ORDER BY schedule_date",
    [from,to], calendarDb),
  parseCalendar: parseSchedulePayloadForCleanup, batchAliases: productionBatchItemAliases, snapshots: productionForecastSnapshots,
  requirements: productionRequirements, labor: productionLabor, evidence: productionEvidence, requireAdmin: requireAdminAccessRoute,adaptive:adaptiveLabor
}).register(app);

const productionCapacity = require("./server/production-capacity")({
  allSql, getSql, runSql, withTransaction, calendarRows: () => getAllScheduleRows(calendarDb),
  parseCalendar: parseSchedulePayloadForCleanup, snapshots: productionForecastSnapshots, requirements: productionRequirements,
  labor: productionLabor, requireAdmin: requireAdminAccessRoute, location:db.deploymentIdentity?.code,adaptive:adaptiveLabor,
  allocationGuard: context => outstandingProduction.guard(context),
  rescheduleGuard: (batch,tx) => productionRescheduling.pendingGuard(batch,tx)
});
productionCapacity.register(app);

const readinessPolicy=require("./server/production-readiness-policy").create({allSql,getSql,runSql,withTransaction});
const outstandingProduction = require("./server/outstanding-production")({
  allSql,getSql,runSql,withTransaction,calendarRows: () => getAllScheduleRows(calendarDb),parseCalendar: parseSchedulePayloadForCleanup,
  capacity:productionCapacity,snapshots:productionForecastSnapshots,evidence:productionEvidence,labor:productionLabor,
  requirements:productionRequirements,requireAdmin:requireAdminAccessRoute,readinessPolicy:()=>readinessPolicy.current(),
  rescheduleGuard:(id,tx)=>productionRescheduling.pendingGuard(id,tx),
  scheduleHistory:ids=>productionRescheduling.historyFor(ids),
  readChecklistRevision:async day=>calendarRevision(await calendarStore.read(day)),
  confirmations:checklistConfirmations,location:db.deploymentIdentity?.code,
  saveConfirmation:async (receipt,expectedRevision)=>calendarStore.save(receipt.cookDate,expectedRevision,previous=>{
    const payload=parseSchedulePayloadForCleanup(previous?.tasks);
    const target={batch_id:receipt.batchId};
    if(receipt.legacyLocator){
      const {batchType,batchIndex,item}=receipt.legacyLocator;
      const field=batchType==='hijnx'?'batchHijnx':'batchSb';
      if(typeof payload[field]?.[batchIndex]==='string'&&payload[field][batchIndex].trim()===item)payload[field][batchIndex]={item};
    }
    const owner=productionIdentity.findBatch(payload,receipt.legacyLocator||target);
    const entry=owner.batch;
    if(receipt.legacyLocator){
      if(entry.batch_id)throw productionIdentity.conflict('Batch identity changed. Reload the checklist.');
      entry.batch_id=receipt.batchId;
    }
    for(const task of receipt.tasks)if(task.generated){
      const locator=task.generated, generated=payload[locator.field]?.[locator.index];
      if(!generated||generated.text!==locator.text||(generated.batch_id&&generated.batch_id!==receipt.batchId)||
        (generated.batch_task_id&&generated.batch_task_id!==locator.taskId))throw productionIdentity.conflict('Generated task changed. Reload the checklist.');
      generated.batch_id=receipt.batchId;generated.batch_task_id=locator.taskId;
      if(require('./server/legacy-task-archive').fullyArchived(generated,receipt.cookDate))throw productionIdentity.conflict('Archived legacy task assignments are read-only.');
      if(!task.identityOnly)generated.completedDates=task.completed===false?(generated.completedDates||[]).filter(date=>generated.legacyArchivedDays?.some(day=>day.date===date)):[...new Set([...(generated.completedDates||[]),require("./server/production-labor").centralDay(new Date(receipt.recordedAt))])].sort();
    }
    for(const task of receipt.tasks) if(task.checklistKey && Boolean(entry.checklist?.[task.checklistKey])!==(task.completed!==false)) {
      require("./server/batch-checklist").updateBatchChecklist(payload,{...target,key:task.checklistKey,completed:task.completed!==false,manual:true});
      task.changedChecklist=true;
    }
    entry.progressChecklistRequests={...entry.progressChecklistRequests,sequence:receipt.operationId};
    return JSON.stringify(payload);
  },{receipt}),
  setChecklist:async (batch,step,completed,employeeId,requestId,expectedRevision)=>{
    const read=await calendarStore.read(batch.cookDate);
    const saveBatch={batch_id:batch.id,key:step,completed};
    const find=payload=>productionIdentity.findBatch(payload,saveBatch).batch;
    if(read && find(parseSchedulePayloadForCleanup(read.tasks)).progressChecklistRequests?.[step]===requestId) return {};
    return calendarStore.save(batch.cookDate,expectedRevision,previous=>{
      const payload=parseSchedulePayloadForCleanup(previous?.tasks);
      require("./server/batch-checklist").updateBatchChecklist(payload,saveBatch);
      const entry=find(payload);
      entry.progressChecklistRequests={...entry.progressChecklistRequests,[step]:requestId};
      return JSON.stringify(payload);
    },{batchId:batch.id,step,employeeId});
  }
});
outstandingProduction.register(app);
const productionManagementAdmin=require("./server/production-management-admin").create({allSql,getSql,runSql,withTransaction,adaptive:adaptiveLabor,outstanding:outstandingProduction,policy:readinessPolicy,aliases:productionBatchItemAliases,normalizeMetrcName,normalizeProductionCompany,requireAdmin:requireAdminAccessRoute,location:db.deploymentIdentity?.code});
productionManagementAdmin.register(app);
const productionProcessTransition=require('./server/production-process-transition')({calendarStore,calendarRows:()=>getAllScheduleRows(calendarDb),parse:parseSchedulePayloadForCleanup,
  profiles:{...productionRequirements,matchesProduct:(label,name)=>label===name||productionBatchItemAliases[label]===name},allSql,runSql,getSql,calendarDatabase:calendarDb,location:db.deploymentIdentity?.code,capacity:productionCapacity,
  requireAdmin:requireAdminAccessRoute});
productionProcessTransition.register(app);
const legacyTaskArchive=require('./server/legacy-task-archive').create({calendarStore,calendarDb,allSql,runSql,getSql,
  parse:parseSchedulePayloadForCleanup,requireAdmin:requireAdminAccessRoute,location:db.deploymentIdentity?.code});
legacyTaskArchive.register(app);
const bulkStandardization=require('./server/production-bulk-standardization').create({calendarStore,calendarDb,allSql,getSql,runSql,
  parse:parseSchedulePayloadForCleanup,profiles:productionRequirements,aliases:productionBatchItemAliases,location:db.deploymentIdentity?.code,requireAdmin:requireAdminAccessRoute});
bulkStandardization.register(app);


const productionRateExchange = require("./server/production-rate-exchange").createProductionRateExchange({
  location:db.deploymentIdentity?.code,env:process.env,allSql,getSql,runSql,withTransaction,
  outstanding:outstandingProduction,requireAdmin:requireAdminAccessRoute
});
productionRateExchange.register(app);
const productionRateReview = require('./server/production-rate-review').createRateReview({
  location:db.deploymentIdentity?.code,allSql,getSql,runSql,withTransaction,
  exchange:productionRateExchange,localMeasured:outstandingProduction.localMeasured,requireAdmin:requireAdminAccessRoute
});
productionRateExchange.attachReview(productionRateReview);
productionRateReview.register(app);

const productionRescheduling = require("./server/production-rescheduling")({
  allSql,getSql,runSql,withTransaction,calendarDb,primaryDb:db,split:hasSeparateCalendarDb,
  parseCalendar:parseSchedulePayloadForCleanup,capacity:productionCapacity,outstanding:outstandingProduction,
  labor:productionLabor,requireAdmin:requireAdminAccessRoute,onScheduleChange:sharedSchedule?.enqueue
});
productionRescheduling.register(app);
require('./server/batch-labor-scheduling').create({calendarStore,parse:parseSchedulePayloadForCleanup,capacity:productionCapacity,outstanding:outstandingProduction,requireAdmin:requireAdminAccessRoute,pendingGuard:id=>productionRescheduling.pendingGuard(id),maxPayload:MAX_SCHEDULE_TASKS_LENGTH}).register(app);

async function initializeDatabase() {
  const cutover=await getSql("SELECT name FROM sqlite_master WHERE type='table' AND name='shared_schedule_authority'");
  const authority=cutover && await getSql("SELECT id FROM shared_schedule_authority WHERE id=1");
  if(authority && !sharedSchedule)throw new Error("This primary database has a reviewed calendar cutover. Keep CALENDAR_AUTHORITY=primary.");
  if(sharedSchedule)await sharedSchedule.initialize();
  await deliveryAssignments.initialize(runSql);
  if (dropboxDelivery) await dropboxDelivery.initialize();

  await employees.initialize();
  await runSql(`
    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      seconds_per_unit_alert_level REAL DEFAULT 0
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS task_average_references (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_name TEXT NOT NULL UNIQUE,
      average_seconds_per_unit REAL NOT NULL,
      entries INTEGER DEFAULT 0,
      total_quantity REAL DEFAULT 0,
      total_duration_seconds REAL DEFAULT 0,
      source_file_name TEXT,
      imported_at TEXT DEFAULT (datetime('now'))
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS item_task_assignments (
      item_id INTEGER NOT NULL,
      task_id INTEGER NOT NULL,
      PRIMARY KEY (item_id, task_id)
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS item_metrc_names (
      item_id INTEGER NOT NULL,
      metrc_name TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      PRIMARY KEY (item_id, normalized_name)
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS active_skus (
      sku_tag TEXT PRIMARY KEY,
      metrc_name TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      expiration_date TEXT,
      location TEXT NOT NULL,
      quantity REAL,
      unit_of_measure TEXT,
      source_file_name TEXT,
      imported_at TEXT DEFAULT (datetime('now'))
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS active_sku_withholdings (
      sku_tag TEXT PRIMARY KEY,
      withheld_at TEXT DEFAULT (datetime('now'))
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS deleted_active_skus (
      sku_tag TEXT PRIMARY KEY,
      metrc_name TEXT NOT NULL,
      item_name TEXT,
      expiration_date TEXT,
      location TEXT,
      quantity REAL,
      unit_of_measure TEXT,
      source_file_name TEXT,
      removal_reason TEXT NOT NULL DEFAULT 'import',
      removed_at TEXT DEFAULT (datetime('now'))
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS active_sku_selections (
      item_id INTEGER PRIMARY KEY,
      sku_tag TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS active_sku_import_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      selected_locations TEXT NOT NULL DEFAULT '[]',
      source_file_name TEXT,
      imported_at TEXT
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS time_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER,
      task_id INTEGER,
      employee TEXT,
      work_date TEXT,
      start_time TEXT,
      end_time TEXT,
      duration_seconds INTEGER,
      paused_seconds INTEGER DEFAULT 0,
      pause_started_at TEXT,
      quantity INTEGER,
      dispensary_name TEXT,
      notes TEXT,
      concern_dismissed_at TEXT,
      concern_notes TEXT
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS schedule_days (
      schedule_date TEXT PRIMARY KEY,
      tasks TEXT DEFAULT '',
      updated_at TEXT
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS production_needs_reports (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      file_name TEXT,
      generated_at TEXT,
      payload TEXT NOT NULL,
      uploaded_at TEXT DEFAULT (datetime('now'))
    )
  `);

  if (hasSeparateCalendarDb) {
    await runSql(`
      CREATE TABLE IF NOT EXISTS schedule_days (
        schedule_date TEXT PRIMARY KEY,
        tasks TEXT DEFAULT '',
        updated_at TEXT
      )
    `, [], calendarDb);
  }

  await runSql(`
    CREATE TABLE IF NOT EXISTS ordered_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date_ordered TEXT NOT NULL,
      expected_delivery_date TEXT NOT NULL,
      item_name TEXT NOT NULL,
      item_company TEXT NOT NULL,
      package_qty INTEGER NOT NULL,
      units_per_package INTEGER,
      item_supplier TEXT NOT NULL,
      department TEXT NOT NULL,
      request_id INTEGER,
      requested_by TEXT,
      received_date TEXT,
      received_time TEXT,
      received_location TEXT,
      received_notes TEXT,
      received_image_1 TEXT,
      received_image_2 TEXT,
      import_needs_delivery_date INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS order_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_date TEXT NOT NULL,
      requester_name TEXT NOT NULL,
      department TEXT,
      item_needed TEXT NOT NULL,
      qty_needed INTEGER NOT NULL,
      suggested_retailer TEXT,
      ordered_item_id INTEGER,
      ordered_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recipient TEXT DEFAULT 'all',
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      related_record_id TEXT,
      is_read INTEGER DEFAULT 0,
      sent_email INTEGER DEFAULT 0,
      sent_sms INTEGER DEFAULT 0,
      email_error TEXT,
      sms_error TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);

  await runSql(`
    CREATE TABLE IF NOT EXISTS alert_recipients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT,
      phone_number TEXT,
      receive_email INTEGER DEFAULT 0,
      receive_sms INTEGER DEFAULT 0,
      alert_types TEXT,
      is_active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);

  await addMissingColumn("time_logs", "item_id", "INTEGER");
  await addMissingColumn("tasks", "seconds_per_unit_alert_level", "REAL DEFAULT 0");
  await addMissingColumn("task_average_references", "task_name", "TEXT");
  await addMissingColumn("task_average_references", "average_seconds_per_unit", "REAL DEFAULT 0");
  await addMissingColumn("task_average_references", "entries", "INTEGER DEFAULT 0");
  await addMissingColumn("task_average_references", "total_quantity", "REAL DEFAULT 0");
  await addMissingColumn("task_average_references", "total_duration_seconds", "REAL DEFAULT 0");
  await addMissingColumn("task_average_references", "source_file_name", "TEXT");
  await addMissingColumn("task_average_references", "imported_at", "TEXT");
  await addMissingColumn("items", "production_company", "TEXT");
  await addMissingColumn("items", "common_name", "TEXT");
  await addMissingColumn("items", "distru_name", "TEXT");
  await addMissingColumn("items", "alternate_names", "TEXT");
  await addMissingColumn("items", "batch_size", "REAL");
  await addMissingColumn("items", "master_source_file", "TEXT");
  await addMissingColumn("items", "master_imported_at", "TEXT");
  await addMissingColumn("active_skus", "quantity", "REAL");
  await addMissingColumn("active_skus", "unit_of_measure", "TEXT");
  await addMissingColumn("deleted_active_skus", "removal_reason", "TEXT NOT NULL DEFAULT 'import'");
  await addMissingColumn("time_logs", "task_id", "INTEGER");
  await addMissingColumn("time_logs", "employee", "TEXT");
  await addMissingColumn("time_logs", "work_date", "TEXT");
  await addMissingColumn("time_logs", "start_time", "TEXT");
  await addMissingColumn("time_logs", "end_time", "TEXT");
  await addMissingColumn("time_logs", "duration_seconds", "INTEGER");
  await addMissingColumn("time_logs", "paused_seconds", "INTEGER DEFAULT 0");
  await addMissingColumn("time_logs", "pause_started_at", "TEXT");
  await addMissingColumn("time_logs", "quantity", "INTEGER");
  await addMissingColumn("time_logs", "dispensary_name", "TEXT");
  await addMissingColumn("time_logs", "notes", "TEXT");
  await addMissingColumn("time_logs", "concern_dismissed_at", "TEXT");
  await addMissingColumn("time_logs", "concern_notes", "TEXT");
  await addMissingColumn("schedule_days", "tasks", "TEXT DEFAULT ''");
  await addMissingColumn("schedule_days", "updated_at", "TEXT");
  await addMissingColumn("production_needs_reports", "file_name", "TEXT");
  await addMissingColumn("production_needs_reports", "generated_at", "TEXT");
  await addMissingColumn("production_needs_reports", "payload", "TEXT");
  await addMissingColumn("production_needs_reports", "uploaded_at", "TEXT");
  if (hasSeparateCalendarDb) {
    await addMissingColumn("schedule_days", "tasks", "TEXT DEFAULT ''", calendarDb);
    await addMissingColumn("schedule_days", "updated_at", "TEXT", calendarDb);
  }
  await addMissingColumn("ordered_items", "date_ordered", "TEXT");
  await addMissingColumn("ordered_items", "expected_delivery_date", "TEXT");
  await addMissingColumn("ordered_items", "item_name", "TEXT");
  await addMissingColumn("ordered_items", "item_company", "TEXT");
  await addMissingColumn("ordered_items", "package_qty", "INTEGER");
  await addMissingColumn("ordered_items", "units_per_package", "INTEGER");
  await addMissingColumn("ordered_items", "item_supplier", "TEXT");
  await addMissingColumn("ordered_items", "department", "TEXT");
  await addMissingColumn("ordered_items", "request_id", "INTEGER");
  await addMissingColumn("ordered_items", "requested_by", "TEXT");
  await addMissingColumn("ordered_items", "received_date", "TEXT");
  await addMissingColumn("ordered_items", "received_by", "TEXT");
  await addMissingColumn("ordered_items", "received_time", "TEXT");
  await addMissingColumn("ordered_items", "received_location", "TEXT");
  await addMissingColumn("ordered_items", "received_notes", "TEXT");
  await addMissingColumn("ordered_items", "received_image_1", "TEXT");
  await addMissingColumn("ordered_items", "received_image_2", "TEXT");
  await addMissingColumn("ordered_items", "import_needs_delivery_date", "INTEGER DEFAULT 0");
  await addMissingColumn("ordered_items", "created_at", "TEXT");
  await addMissingColumn("ordered_items", "updated_at", "TEXT");
  await runSql(`CREATE TABLE IF NOT EXISTS storage_locations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE UNIQUE
  )`);
  await runSql(`CREATE TABLE IF NOT EXISTS storage_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT, location_id INTEGER NOT NULL,
    item_name TEXT NOT NULL, quantity REAL NOT NULL, unit TEXT NOT NULL,
    notes TEXT, placed_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  await addMissingColumn("storage_locations", "deleted", "INTEGER NOT NULL DEFAULT 0");
  await runSql(`CREATE TABLE IF NOT EXISTS storage_delivery_placements (
    ordered_item_id INTEGER PRIMARY KEY, location_id INTEGER
  )`);
  await require("./server/reset-active-skus")({ runSql, getSql, withTransaction });
  await inventory.initialize();
  await storageOrganization.initialize();
  await storageStock.initialize();
  await bulkInventory.initialize();
  await bulkInventory.importReportItems();
  await currentPackages.initialize();
  for (const name of ["Production Storage", "Kitchen Storage", "Garage Storage", "Fire Ally", "SB/Vape Area", "Topicals Storage", "Fire Cabinet", "Upper Deck", "Vault"]) {
    await runSql("INSERT OR IGNORE INTO storage_locations (name) VALUES (?)", [name]);
  }

  await addMissingColumn("order_requests", "request_date", "TEXT");
  await addMissingColumn("order_requests", "requester_name", "TEXT");
  await addMissingColumn("order_requests", "department", "TEXT");
  await addMissingColumn("order_requests", "item_needed", "TEXT");
  await addMissingColumn("order_requests", "qty_needed", "INTEGER");
  await addMissingColumn("order_requests", "suggested_retailer", "TEXT");
  await addMissingColumn("order_requests", "ordered_item_id", "INTEGER");
  await addMissingColumn("order_requests", "ordered_at", "TEXT");
  await addMissingColumn("order_requests", "created_at", "TEXT");
  await addMissingColumn("order_requests", "updated_at", "TEXT");
  await addMissingColumn("alerts", "recipient", "TEXT DEFAULT 'all'");
  await addMissingColumn("alerts", "type", "TEXT");
  await addMissingColumn("alerts", "title", "TEXT");
  await addMissingColumn("alerts", "message", "TEXT");
  await addMissingColumn("alerts", "related_record_id", "TEXT");
  await addMissingColumn("alerts", "is_read", "INTEGER DEFAULT 0");
  await addMissingColumn("alerts", "sent_email", "INTEGER DEFAULT 0");
  await addMissingColumn("alerts", "sent_sms", "INTEGER DEFAULT 0");
  await addMissingColumn("alerts", "email_error", "TEXT");
  await addMissingColumn("alerts", "sms_error", "TEXT");
  await addMissingColumn("alerts", "created_at", "TEXT");
  await addMissingColumn("alerts", "event_key", "TEXT");
  await runSql("CREATE UNIQUE INDEX IF NOT EXISTS alert_event_key ON alerts(event_key)");
  await addMissingColumn("alert_recipients", "name", "TEXT");
  await addMissingColumn("alert_recipients", "email", "TEXT");
  await addMissingColumn("alert_recipients", "phone_number", "TEXT");
  await addMissingColumn("alert_recipients", "receive_email", "INTEGER DEFAULT 0");
  await addMissingColumn("alert_recipients", "receive_sms", "INTEGER DEFAULT 0");
  await addMissingColumn("alert_recipients", "alert_types", "TEXT");
  await addMissingColumn("alert_recipients", "is_active", "INTEGER DEFAULT 1");
  await addMissingColumn("alert_recipients", "created_at", "TEXT");
  await reconcileCalendarDatabase();
  await ensureCalendarEventIds();


  // The database becomes the durable item master after first initialization. This
  // prevents names replaced by a master-list import from being re-added on restart.
  await productionLabor.initialize();
  await productionEvidence.initialize();
  await productionRequirements.initialize();
  await historicalMapping.initialize();
  await productionProcessTransition.initialize();
  await legacyTaskArchive.initialize();
  await bulkStandardization.initialize();
  await productionForecastSnapshots.initialize();
  await productionCapacity.initialize();
  await adaptiveLabor.initialize();
  await laborCalculationHistory.initialize();
  await facilityTasks.initialize();
  await readinessPolicy.initialize();
  await productionManagementAdmin.initialize();
  await outstandingProduction.initialize();
  await checklistConfirmations.initialize();
  await productionRateExchange.initialize();
  await productionRateReview.initialize();
  await productionRescheduling.initialize();
  await seedInitialItems();
  await seedItemProductionCompanies();
  await removeNames("items", ["Item A", "Item B"]);
  await seedNames("tasks", taskNames);
  await removeNames("tasks", ["Assembly", "Cutting"]);
  await seedTaskAlertLevels();
  await seedItemTaskAssignments();
  await logLookupCount("items");
  await logLookupCount("tasks");
}

/* ---------- ALERTS ---------- */
app.get("/alerts", async (req, res) => {
  try {
    const rows = await allSql(`
      SELECT
        id,
        recipient,
        type,
        title,
        message,
        related_record_id,
        COALESCE(is_read, 0) AS is_read,
        COALESCE(sent_email, 0) AS sent_email,
        COALESCE(sent_sms, 0) AS sent_sms,
        email_error,
        sms_error,
        created_at
      FROM alerts
      ORDER BY datetime(created_at) DESC, id DESC
      LIMIT 100
    `);

    res.json(rows);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.post("/alerts", async (req, res) => {
  try {
    const alert = await createAlert({
      recipient: req.body.recipient,
      type: req.body.type,
      title: req.body.title,
      message: req.body.message,
      related_record_id: req.body.related_record_id,
      channels: normalizeAlertChannels(
        req.body.channels,
        req.body.sendEmail === true || req.body.send_email === true,
        req.body.sendSms === true || req.body.sendSMS === true || req.body.send_sms === true
      )
    });

    const row = await getSql("SELECT * FROM alerts WHERE id = ?", [alert.id]);
    res.status(201).json(row || alert);
  } catch (err) {
    res.status(400).send(err.message);
  }
});

app.patch("/alerts/read-all", async (req, res) => {
  try {
    const result = await runSql(
      "UPDATE alerts SET is_read = 1 WHERE COALESCE(is_read, 0) = 0"
    );

    res.json({ message: "Alerts marked read", changes: result.changes || 0 });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.patch("/alerts/:id/read", async (req, res) => {
  try {
    const result = await runSql(
      "UPDATE alerts SET is_read = 1 WHERE id = ?",
      [req.params.id]
    );

    if (result.changes === 0) return res.status(404).send("Alert not found");
    res.json({ message: "Alert marked read" });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

function requireAdminAccessRoute(req, res) {
  if (hasAdminAccess(req)) return true;
  res.status(403).json({ message: "Admin access code required" });
  return false;
}

function serializeAlertRecipient(row) {
  return {
    ...row,
    receive_email: Number(row.receive_email) ? 1 : 0,
    receive_sms: Number(row.receive_sms) ? 1 : 0,
    is_active: Number(row.is_active) ? 1 : 0,
    alert_types: normalizeAlertTypes(row.alert_types)
  };
}

function normalizeAlertChannels(value, sendEmail = false, sendSms = false) {
  const channels = Array.isArray(value) ? value.map(channel => normalizeRequiredText(channel)) : ["in_app"];
  if (!channels.includes("in_app")) channels.push("in_app");
  if (sendEmail && !channels.includes("email")) channels.push("email");
  if (sendSms && !channels.includes("sms")) channels.push("sms");
  return Array.from(new Set(channels.filter(Boolean)));
}

app.get("/alert-recipients", async (req, res) => {
  if (!requireAdminAccessRoute(req, res)) return;

  try {
    const rows = await allSql(`
      SELECT
        id,
        name,
        email,
        phone_number,
        COALESCE(receive_email, 0) AS receive_email,
        COALESCE(receive_sms, 0) AS receive_sms,
        alert_types,
        COALESCE(is_active, 1) AS is_active,
        created_at
      FROM alert_recipients
      ORDER BY COALESCE(is_active, 1) DESC, name COLLATE NOCASE ASC
    `);
    res.json(rows.map(serializeAlertRecipient));
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.post("/alert-recipients", async (req, res) => {
  if (!requireAdminAccessRoute(req, res)) return;

  try {
    const recipient = validateAlertRecipientPayload(req.body);
    const result = await runSql(
      `INSERT INTO alert_recipients (
         name,
         email,
         phone_number,
         receive_email,
         receive_sms,
         alert_types,
         is_active
       )
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        recipient.name,
        recipient.email,
        recipient.phone_number,
        recipient.receive_email,
        recipient.receive_sms,
        recipient.alert_types,
        recipient.is_active
      ]
    );
    const row = await getSql("SELECT * FROM alert_recipients WHERE id = ?", [result.lastID]);
    res.status(201).json(serializeAlertRecipient(row));
  } catch (err) {
    res.status(400).send(err.message);
  }
});

app.put("/alert-recipients/:id", async (req, res) => {
  if (!requireAdminAccessRoute(req, res)) return;

  try {
    const existing = await getSql("SELECT * FROM alert_recipients WHERE id = ?", [req.params.id]);
    if (!existing) return res.status(404).send("Alert recipient not found");

    const recipient = validateAlertRecipientPayload(req.body, existing);
    await runSql(
      `UPDATE alert_recipients
       SET name = ?,
           email = ?,
           phone_number = ?,
           receive_email = ?,
           receive_sms = ?,
           alert_types = ?,
           is_active = ?
       WHERE id = ?`,
      [
        recipient.name,
        recipient.email,
        recipient.phone_number,
        recipient.receive_email,
        recipient.receive_sms,
        recipient.alert_types,
        recipient.is_active,
        req.params.id
      ]
    );
    const row = await getSql("SELECT * FROM alert_recipients WHERE id = ?", [req.params.id]);
    res.json(serializeAlertRecipient(row));
  } catch (err) {
    res.status(400).send(err.message);
  }
});

app.delete("/alert-recipients/:id", async (req, res) => {
  if (!requireAdminAccessRoute(req, res)) return;

  try {
    const result = await runSql(
      "UPDATE alert_recipients SET is_active = 0 WHERE id = ?",
      [req.params.id]
    );
    if (result.changes === 0) return res.status(404).send("Alert recipient not found");
    res.json({ message: "Alert recipient deactivated" });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

/* ---------- ITEMS ---------- */
app.get("/items", (req, res) => {
  db.all("SELECT * FROM items ORDER BY name", [], (err, rows) => {
    if (err) return res.status(500).send(err.message);
    res.json(rows);
  });
});

function normalizeMetrcName(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function getExcelColumnNumber(reference) {
  const letters = String(reference || "").match(/^[A-Z]+/i);
  if (!letters) return 0;
  return letters[0].toUpperCase().split("").reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0);
}

function getExcelColumnName(number) {
  let result = "";
  for (let value = number; value > 0; value = Math.floor((value - 1) / 26)) {
    result = String.fromCharCode(65 + ((value - 1) % 26)) + result;
  }
  return result;
}

function repairWorkbookDimensions(buffer) {
  const files = unzipSync(new Uint8Array(buffer));
  Object.keys(files).filter(name => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name)).forEach(name => {
    let xml = strFromU8(files[name]);
    let maxRow = 1;
    let maxColumn = 1;
    for (const match of xml.matchAll(/<c\b[^>]*\br="([A-Z]+)(\d+)"/gi)) {
      maxColumn = Math.max(maxColumn, getExcelColumnNumber(match[1]));
      maxRow = Math.max(maxRow, Number(match[2]) || 1);
    }
    const dimension = `<dimension ref="A1:${getExcelColumnName(maxColumn)}${maxRow}" />`;
    xml = /<dimension\b[^>]*\/>/i.test(xml)
      ? xml.replace(/<dimension\b[^>]*\/>/i, dimension)
      : xml.replace(/<worksheet\b[^>]*>/i, match => `${match}\n${dimension}`);
    files[name] = strToU8(xml);
  });
  return Buffer.from(zipSync(files));
}

function formatWorkbookDate(value) {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, "0")}-${String(value.getUTCDate()).padStart(2, "0")}`;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

async function parseActiveSkuWorkbook(buffer) {
  let rows;
  try {
    rows = await readXlsxFile(repairWorkbookDimensions(buffer));
  } catch (err) {
    throw new Error("The uploaded file is not a readable Metrc Excel report.");
  }
  const headerIndex = rows.findIndex(row => {
    const names = new Set(row.map(value => String(value || "").trim().toLowerCase()));
    return names.has("tag") && names.has("location") && names.has("item") && names.has("expiration date") && names.has("quantity");
  });
  if (headerIndex === -1) {
    throw new Error('The report must include "Tag", "Location", "Item", "Quantity", and "Expiration Date" columns.');
  }
  const lookup = {};
  rows[headerIndex].forEach((value, index) => {
    lookup[String(value || "").trim().toLowerCase()] = index;
  });
  const seen = new Set();
  const parsedRows = [];
  rows.slice(headerIndex + 1).forEach(row => {
    const skuTag = String(row[lookup.tag] || "").trim();
    const metrcName = String(row[lookup.item] || "").trim().replace(/\s+/g, " ");
    const location = String(row[lookup.location] || "").trim().replace(/\s+/g, " ");
    if (!skuTag || !metrcName || !location || seen.has(skuTag)) return;
    seen.add(skuTag);
    parsedRows.push({
      sku_tag: skuTag,
      metrc_name: metrcName,
      normalized_name: normalizeMetrcName(metrcName),
      expiration_date: formatWorkbookDate(row[lookup["expiration date"]]),
      location,
      quantity: Number.isFinite(Number(row[lookup.quantity])) ? Number(row[lookup.quantity]) : null,
      unit_of_measure: lookup["unit of measure"] === undefined ? "" : String(row[lookup["unit of measure"]] || "").trim()
    });
  });
  if (!parsedRows.length) throw new Error("No active package rows were found in the report.");
  return parsedRows;
}

deliveryAssignments.register(app, {
  raw: express.raw({
    type: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream"],
    limit: "14mb"
  }),
  ...deliveryOptions, service: deliveryService
});
if (dropboxDelivery) dropboxDelivery.register(app);

app.post("/active-skus/import-preview", express.raw({
  type: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream"],
  limit: "14mb"
}), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).send("Choose a Metrc .xlsx report to upload.");
  try {
    const rows = await parseActiveSkuWorkbook(req.body);
    const token = crypto.randomUUID();
    const locations = Array.from(rows.reduce((counts, row) => {
      counts.set(row.location, (counts.get(row.location) || 0) + 1);
      return counts;
    }, new Map()).entries()).map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
    pendingActiveSkuImports.set(token, {
      rows,
      source_file: normalizeRequiredText(req.headers["x-active-sku-file-name"]) || "metrc-active-packages.xlsx",
      expires_at: Date.now() + ITEM_MASTER_IMPORT_TTL_MS
    });
    const previous = await getSql("SELECT selected_locations FROM active_sku_import_settings WHERE id = 1");
    let selectedLocations = [];
    try { selectedLocations = JSON.parse(previous && previous.selected_locations || "[]"); } catch (err) { selectedLocations = []; }
    res.json({ token, locations, selected_locations: selectedLocations, total_rows: rows.length });
  } catch (err) {
    res.status(400).send(err.message);
  }
});

app.post("/active-skus/import-apply", async (req, res) => {
  const token = normalizeRequiredText(req.body.token);
  const pending = pendingActiveSkuImports.get(token);
  if (!pending || pending.expires_at < Date.now()) {
    pendingActiveSkuImports.delete(token);
    return res.status(410).send("This import preview expired. Upload the report again.");
  }
  const available = new Set(pending.rows.map(row => row.location));
  const selectedLocations = Array.isArray(req.body.selected_locations)
    ? [...new Set(req.body.selected_locations.map(normalizeRequiredText).filter(name => available.has(name)))]
    : [];
  if (!selectedLocations.length) return res.status(400).send("Select at least one room to import.");
  const selected = new Set(selectedLocations);
  const candidateRows = pending.rows.filter(row => selected.has(row.location));
  let importedCount = 0;
  try {
    await withTransaction(async transaction => {
      const manuallyDeleted = await allSql(
        "SELECT sku_tag FROM deleted_active_skus WHERE removal_reason = 'manual'",
        [],
        transaction
      );
      const manuallyDeletedTags = new Set(manuallyDeleted.map(row => row.sku_tag));
      const importedRows = candidateRows.filter(row => !manuallyDeletedTags.has(row.sku_tag));
      importedCount = importedRows.length;
      const importedTags = importedRows.map(row => row.sku_tag);
      const importedPlaceholders = importedTags.length ? importedTags.map(() => "?").join(", ") : "NULL";
      const removedRows = await allSql(`
        SELECT
          sku.sku_tag,
          sku.metrc_name,
          sku.expiration_date,
          sku.location,
          sku.quantity,
          sku.unit_of_measure,
          sku.source_file_name,
          (
            SELECT items.name
            FROM item_metrc_names names
            JOIN items ON items.id = names.item_id
            WHERE names.normalized_name = sku.normalized_name
            LIMIT 1
          ) AS item_name
        FROM active_skus sku
        WHERE sku.sku_tag NOT IN (${importedPlaceholders})
      `, importedTags, transaction);
      for (const row of removedRows) {
        await runSql(`
          INSERT INTO deleted_active_skus (
            sku_tag, metrc_name, item_name, expiration_date, location, quantity,
            unit_of_measure, source_file_name, removal_reason, removed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'import', datetime('now'))
          ON CONFLICT(sku_tag) DO UPDATE SET
            metrc_name = excluded.metrc_name,
            item_name = excluded.item_name,
            expiration_date = excluded.expiration_date,
            location = excluded.location,
            quantity = excluded.quantity,
            unit_of_measure = excluded.unit_of_measure,
            source_file_name = excluded.source_file_name,
            removal_reason = 'import',
            removed_at = excluded.removed_at
        `, [row.sku_tag, row.metrc_name, row.item_name, row.expiration_date, row.location,
          row.quantity, row.unit_of_measure, row.source_file_name], transaction);
      }
      await runSql(`DELETE FROM deleted_active_skus WHERE sku_tag IN (${importedPlaceholders})`, importedTags, transaction);
      await runSql("DELETE FROM active_skus", [], transaction);
      for (const row of importedRows) {
        await runSql(`
          INSERT INTO active_skus (
            sku_tag, metrc_name, normalized_name, expiration_date, location, quantity, unit_of_measure,
            source_file_name, imported_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        `, [row.sku_tag, row.metrc_name, row.normalized_name, row.expiration_date, row.location,
          row.quantity, row.unit_of_measure, pending.source_file], transaction);
      }
      await runSql("DELETE FROM active_sku_selections WHERE sku_tag NOT IN (SELECT sku_tag FROM active_skus)", [], transaction);
      await runSql("DELETE FROM active_sku_withholdings WHERE sku_tag NOT IN (SELECT sku_tag FROM active_skus)", [], transaction);
      await runSql(`
        INSERT INTO active_sku_import_settings (id, selected_locations, source_file_name, imported_at)
        VALUES (1, ?, ?, datetime('now'))
        ON CONFLICT(id) DO UPDATE SET
          selected_locations = excluded.selected_locations,
          source_file_name = excluded.source_file_name,
          imported_at = excluded.imported_at
      `, [JSON.stringify(selectedLocations), pending.source_file], transaction);
    });
    pendingActiveSkuImports.delete(token);
    res.json({ message: "Active SKUs imported", imported: importedCount, selected_locations: selectedLocations });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.get("/active-skus/deleted", async (req, res) => {
  const search = normalizeRequiredText(req.query.search);
  const pattern = `%${search.toLowerCase()}%`;
  try {
    const rows = await allSql(`
      SELECT
        sku_tag,
        metrc_name,
        COALESCE(item_name, '') AS item_name,
        expiration_date,
        location,
        quantity,
        unit_of_measure,
        source_file_name,
        removal_reason,
        removed_at
      FROM deleted_active_skus
      WHERE ? = ''
        OR lower(sku_tag) LIKE ?
        OR lower(metrc_name) LIKE ?
        OR lower(COALESCE(item_name, '')) LIKE ?
      ORDER BY datetime(removed_at) DESC, sku_tag
      LIMIT 1000
    `, [search, pattern, pattern, pattern]);
    res.json(rows);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.get("/active-skus", async (req, res) => {
  try {
    const [items, aliases, skus, selections, settings] = await Promise.all([
      allSql("SELECT id, name FROM items ORDER BY name"),
      allSql("SELECT item_id, metrc_name FROM item_metrc_names ORDER BY metrc_name"),
      allSql(`SELECT sku.sku_tag, sku.metrc_name, sku.normalized_name, sku.expiration_date, sku.location,
          sku.quantity, sku.unit_of_measure,
          CASE WHEN withheld.sku_tag IS NULL THEN 0 ELSE 1 END AS is_withheld
        FROM active_skus sku
        LEFT JOIN active_sku_withholdings withheld ON withheld.sku_tag = sku.sku_tag
        ORDER BY CASE WHEN sku.expiration_date IS NULL OR sku.expiration_date = '' THEN 1 ELSE 0 END,
          sku.expiration_date, sku.sku_tag`),
      allSql("SELECT item_id, sku_tag FROM active_sku_selections"),
      getSql("SELECT selected_locations, source_file_name, imported_at FROM active_sku_import_settings WHERE id = 1")
    ]);
    const aliasesByItem = {};
    aliases.forEach(alias => {
      if (!aliasesByItem[alias.item_id]) aliasesByItem[alias.item_id] = [];
      aliasesByItem[alias.item_id].push(alias.metrc_name);
    });
    const currentByItem = Object.fromEntries(selections.map(row => [String(row.item_id), row.sku_tag]));
    res.json({
      items: items.map(item => {
        const metrcNames = aliasesByItem[item.id] || [];
        const normalizedNames = new Set(metrcNames.map(normalizeMetrcName));
        const matchedSkus = skus.filter(sku => normalizedNames.has(sku.normalized_name));
        const currentTag = currentByItem[String(item.id)];
        return {
          ...item,
          metrc_names: metrcNames,
          current_sku_tag: matchedSkus.some(sku => sku.sku_tag === currentTag) ? currentTag : null,
          skus: matchedSkus.map(({ normalized_name, ...sku }) => sku)
        };
      }),
      import: settings ? {
        selected_locations: JSON.parse(settings.selected_locations || "[]"),
        source_file_name: settings.source_file_name,
        imported_at: settings.imported_at
      } : null,
      unmatched_skus: skus.filter(sku => !aliases.some(alias => normalizeMetrcName(alias.metrc_name) === sku.normalized_name)).length,
      total_skus: skus.length
    });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.put("/active-skus/items/:id/metrc-names", async (req, res) => {
  const itemId = Number(req.params.id);
  const metrcNames = Array.isArray(req.body.metrc_names)
    ? [...new Map(req.body.metrc_names.map(value => String(value || "").trim().replace(/\s+/g, " ")).filter(Boolean)
      .map(name => [normalizeMetrcName(name), name])).values()]
    : null;
  if (!Number.isInteger(itemId) || itemId <= 0) return res.status(400).send("Invalid item.");
  if (!metrcNames) return res.status(400).send("Metrc names must be a list.");
  try {
    if (!await getSql("SELECT id FROM items WHERE id = ?", [itemId])) return res.status(404).send("Item not found.");
    if (metrcNames.length) {
      const normalizedNames = metrcNames.map(normalizeMetrcName);
      const placeholders = normalizedNames.map(() => "?").join(", ");
      const duplicate = await getSql(`
        SELECT names.metrc_name, items.name AS item_name
        FROM item_metrc_names names
        JOIN items ON items.id = names.item_id
        WHERE names.item_id <> ? AND names.normalized_name IN (${placeholders})
        LIMIT 1
      `, [itemId, ...normalizedNames]);
      if (duplicate) return res.status(409).send(`"${duplicate.metrc_name}" is already mapped to ${duplicate.item_name}.`);
    }
    await withTransaction(async transaction => {
      await runSql("DELETE FROM item_metrc_names WHERE item_id = ?", [itemId], transaction);
      for (const name of metrcNames) {
        await runSql("INSERT INTO item_metrc_names (item_id, metrc_name, normalized_name) VALUES (?, ?, ?)",
          [itemId, name, normalizeMetrcName(name)], transaction);
      }
      await runSql(`DELETE FROM active_sku_selections WHERE item_id = ? AND sku_tag NOT IN (
        SELECT sku_tag FROM active_skus WHERE normalized_name IN (
          SELECT normalized_name FROM item_metrc_names WHERE item_id = ?
        )
      )`, [itemId, itemId], transaction);
    });
    res.json({ item_id: itemId, metrc_names: metrcNames });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.put("/active-skus/items/:id/current", async (req, res) => {
  const itemId = Number(req.params.id);
  const skuTag = normalizeRequiredText(req.body.sku_tag);
  if (!Number.isInteger(itemId) || itemId <= 0 || !skuTag) return res.status(400).send("Choose a valid item and SKU.");
  try {
    const match = await getSql(`
      SELECT sku.sku_tag FROM active_skus sku
      JOIN item_metrc_names names ON names.normalized_name = sku.normalized_name
      LEFT JOIN active_sku_withholdings withheld ON withheld.sku_tag = sku.sku_tag
      WHERE names.item_id = ? AND sku.sku_tag = ?
        AND withheld.sku_tag IS NULL
    `, [itemId, skuTag]);
    if (!match) return res.status(400).send("That SKU is not mapped to this item.");
    await runSql(`
      INSERT INTO active_sku_selections (item_id, sku_tag, updated_at)
      VALUES (?, ?, datetime('now'))
      ON CONFLICT(item_id) DO UPDATE SET sku_tag = excluded.sku_tag, updated_at = excluded.updated_at
    `, [itemId, skuTag]);
    res.json({ item_id: itemId, sku_tag: skuTag });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.put("/active-skus/:skuTag/withheld", async (req, res) => {
  const skuTag = normalizeRequiredText(req.params.skuTag);
  const isWithheld = req.body.is_withheld === true;
  if (!skuTag) return res.status(400).send("Choose a valid SKU.");
  try {
    if (!await getSql("SELECT sku_tag FROM active_skus WHERE sku_tag = ?", [skuTag])) {
      return res.status(404).send("SKU not found.");
    }
    await withTransaction(async transaction => {
      if (isWithheld) {
        await runSql(`
          INSERT INTO active_sku_withholdings (sku_tag, withheld_at)
          VALUES (?, datetime('now'))
          ON CONFLICT(sku_tag) DO UPDATE SET withheld_at = excluded.withheld_at
        `, [skuTag], transaction);
        await runSql("DELETE FROM active_sku_selections WHERE sku_tag = ?", [skuTag], transaction);
      } else {
        await runSql("DELETE FROM active_sku_withholdings WHERE sku_tag = ?", [skuTag], transaction);
      }
    });
    res.json({ sku_tag: skuTag, is_withheld: isWithheld });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.delete("/active-skus/:skuTag", async (req, res) => {
  const skuTag = normalizeRequiredText(req.params.skuTag);
  if (!skuTag) return res.status(400).send("Choose a valid SKU.");
  try {
    const sku = await getSql(`
      SELECT
        active.sku_tag,
        active.metrc_name,
        active.expiration_date,
        active.location,
        active.quantity,
        active.unit_of_measure,
        active.source_file_name,
        (
          SELECT items.name
          FROM item_metrc_names names
          JOIN items ON items.id = names.item_id
          WHERE names.normalized_name = active.normalized_name
          LIMIT 1
        ) AS item_name
      FROM active_skus active
      WHERE active.sku_tag = ?
    `, [skuTag]);
    if (!sku) return res.status(404).send("SKU not found.");

    await withTransaction(async transaction => {
      await runSql(`
        INSERT INTO deleted_active_skus (
          sku_tag, metrc_name, item_name, expiration_date, location, quantity,
          unit_of_measure, source_file_name, removal_reason, removed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manual', datetime('now'))
        ON CONFLICT(sku_tag) DO UPDATE SET
          metrc_name = excluded.metrc_name,
          item_name = excluded.item_name,
          expiration_date = excluded.expiration_date,
          location = excluded.location,
          quantity = excluded.quantity,
          unit_of_measure = excluded.unit_of_measure,
          source_file_name = excluded.source_file_name,
          removal_reason = 'manual',
          removed_at = excluded.removed_at
      `, [sku.sku_tag, sku.metrc_name, sku.item_name, sku.expiration_date, sku.location,
        sku.quantity, sku.unit_of_measure, sku.source_file_name], transaction);
      await runSql("DELETE FROM active_sku_selections WHERE sku_tag = ?", [skuTag], transaction);
      await runSql("DELETE FROM active_sku_withholdings WHERE sku_tag = ?", [skuTag], transaction);
      await runSql("DELETE FROM active_skus WHERE sku_tag = ?", [skuTag], transaction);
    });
    res.json({ message: "SKU deleted", sku_tag: skuTag });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

/* ---------- TASKS ---------- */
app.get("/tasks", (req, res) => {
  db.all("SELECT id, name FROM tasks", [], (err, rows) => {
    if (err) return res.status(500).send(err.message);
    res.json(rows);
  });
});

app.get("/item-task-options", async (req, res) => {
  try {
    const assignments = await allSql(`
      SELECT item_id, task_id
      FROM item_task_assignments
      ORDER BY item_id, task_id
    `);
    const optionsByItemId = {};

    assignments.forEach(assignment => {
      if (!optionsByItemId[assignment.item_id]) {
        optionsByItemId[assignment.item_id] = [];
      }
      optionsByItemId[assignment.item_id].push(assignment.task_id);
    });

    res.json(optionsByItemId);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.get("/admin/item-task-management", async (req, res) => {
  try {
    const [items, tasks, assignments, taskAverageReferences] = await Promise.all([
      allSql(`
        SELECT
          id,
          name,
          COALESCE(production_company, '') AS production_company,
          COALESCE(common_name, '') AS common_name,
          COALESCE(distru_name, '') AS distru_name,
          COALESCE(alternate_names, '') AS alternate_names,
          COALESCE((
            SELECT json_group_array(metrc_name)
            FROM (SELECT metrc_name FROM item_metrc_names WHERE item_id = items.id ORDER BY metrc_name)
          ), '[]') AS metrc_names,
          batch_size,
          COALESCE(master_source_file, '') AS master_source_file,
          master_imported_at
        FROM items
        ORDER BY name
      `),
      allSql(`
        SELECT
          t.id,
          t.name,
          COALESCE(t.seconds_per_unit_alert_level, 0) AS seconds_per_unit_alert_level,
          CASE
            WHEN COALESCE(task_rates.total_quantity, 0) = 0 THEN NULL
            ELSE task_rates.total_duration_seconds * 1.0 / task_rates.total_quantity
          END AS average_seconds_per_unit
        FROM tasks t
        LEFT JOIN (
          SELECT
            task_id,
            SUM(COALESCE(duration_seconds, 0)) AS total_duration_seconds,
            SUM(COALESCE(quantity, 0)) AS total_quantity
          FROM time_logs
          WHERE end_time IS NOT NULL
          GROUP BY task_id
        ) task_rates ON task_rates.task_id = t.id
        ORDER BY t.name
      `),
      allSql(`
        SELECT item_id, task_id
        FROM item_task_assignments
        ORDER BY item_id, task_id
      `),
      allSql(`
        SELECT
          task_name,
          average_seconds_per_unit,
          entries,
          total_quantity,
          total_duration_seconds,
          source_file_name,
          imported_at
        FROM task_average_references
        ORDER BY task_name
      `)
    ]);

    res.json({ items, tasks, assignments, task_average_references: taskAverageReferences, planning_rates:await productionRequirements.planningTaskRates() });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.post(["/admin/task-average-references/import", "/admin/task-average-references/import-pdf"], express.raw({
  type: ["application/pdf", "text/csv", "application/csv", "application/vnd.ms-excel"],
  limit: "10mb"
}), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).send("Upload a task average PDF or CSV");
  }

  const sourceFileName = normalizeRequiredText(req.headers["x-task-average-file-name"]);
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  const isCsv = contentType.includes("csv") || /\.csv$/i.test(sourceFileName || "");
  const rows = isCsv
    ? parseTaskAverageReferenceCsv(req.body.toString("utf8"))
    : parseTaskAverageReferencePdf(req.body);

  if (!rows.length) {
    return res.status(400).send(isCsv
      ? "Could not find task average rows in this CSV"
      : "Could not find task average reference rows in this PDF");
  }

  try {
    await withTransaction(async transaction => {
      for (const row of rows) {
        await runSql(`
          INSERT INTO task_average_references (
            task_name,
            average_seconds_per_unit,
            entries,
            total_quantity,
            total_duration_seconds,
            source_file_name,
            imported_at
          )
          VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
          ON CONFLICT(task_name) DO UPDATE SET
            average_seconds_per_unit = excluded.average_seconds_per_unit,
            entries = excluded.entries,
            total_quantity = excluded.total_quantity,
            total_duration_seconds = excluded.total_duration_seconds,
            source_file_name = excluded.source_file_name,
            imported_at = excluded.imported_at
        `, [
          row.task_name,
          row.average_seconds_per_unit,
          row.entries,
          row.total_quantity,
          row.total_duration_seconds,
          sourceFileName || null
        ], transaction);
      }
    });

    res.status(201).json({
      message: "Task average references imported",
      imported: rows.length,
      rows
    });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.delete("/admin/task-average-references", async (req, res) => {
  try {
    const result = await runSql("DELETE FROM task_average_references");
    res.json({ message: "Task average references cleared", deleted: result.changes || 0 });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

function normalizeItemMatchName(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/\b(1|2|3|10)\s*(?:pk|pack|piece|pieces|pcs|units?|chunks?)\b/g, "$1")
    .replace(/\bmini'?s\b/g, "mini")
    .replace(/\bblu(?:e)?\s+raz+\b/g, "blue razz")
    .replace(/\bchill\b/g, "cbd")
    .replace(/\bsleep\b/g, "cbn")
    .replace(/\b\d+(?:\.\d+)?mg\b/g, " ")
    .replace(/\b(?:hijnx|snackbar|edible|gummy|rso|vape|pen|beverage|space|chunk|chunks|og|the)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function itemNameSimilarity(left, right) {
  const a = normalizeItemMatchName(left);
  const b = normalizeItemMatchName(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return Math.min(a.length, b.length) / Math.max(a.length, b.length) * 0.25 + 0.7;

  const aTokens = new Set(a.split(" "));
  const bTokens = new Set(b.split(" "));
  let intersection = 0;
  aTokens.forEach(token => {
    if (bTokens.has(token)) intersection += 1;
  });
  return intersection / Math.max(aTokens.size, bTokens.size);
}

function inferItemCompany(row) {
  const text = `${row.metrc_name} ${row.distru_name}`;
  if (/snackbar/i.test(text)) return "Snackbar";
  return "Hijnx";
}

async function parseItemMasterWorkbook(buffer) {
  let sheetRows;
  try {
    sheetRows = await readXlsxFile(buffer);
  } catch (err) {
    throw new Error("The uploaded file is not a readable Excel workbook.");
  }
  const headerRowIndex = sheetRows.findIndex(row =>
    row.some(value => normalizeRequiredText(value).toLowerCase() === "item metrc name")
  );
  if (headerRowIndex === -1 || sheetRows.length <= headerRowIndex + 1) {
    throw new Error('The workbook must contain a column named "Item Metrc Name".');
  }

  const headers = sheetRows[headerRowIndex].map(header => normalizeRequiredText(header));
  const headerLookup = headers.reduce((lookup, header, index) => {
    lookup[header.toLowerCase()] = index;
    return lookup;
  }, {});
  const metrcColumn = headerLookup["item metrc name"];
  if (metrcColumn === undefined) throw new Error('The workbook must contain a column named "Item Metrc Name".');

  const valueFor = (row, name) => {
    const column = headerLookup[name];
    return column === undefined ? "" : normalizeRequiredText(row[column]);
  };
  const uniqueNames = new Set();
  const rows = [];

  sheetRows.slice(headerRowIndex + 1).forEach((rawRow, index) => {
    const metrcName = normalizeRequiredText(rawRow[metrcColumn]);
    if (!metrcName) return;
    const key = metrcName.toLowerCase();
    if (uniqueNames.has(key)) return;
    uniqueNames.add(key);
    rows.push({
      row_number: headerRowIndex + index + 2,
      metrc_name: metrcName,
      common_name: valueFor(rawRow, "item common name"),
      distru_name: valueFor(rawRow, "item distru name"),
      alternate_names: valueFor(rawRow, "alternate or olld metrc names") || valueFor(rawRow, "alternate or old metrc names"),
      batch_size: Number(valueFor(rawRow, "batch size")) || null
    });
  });

  if (!rows.length) throw new Error('No rows have a value in "Item Metrc Name".');
  return rows;
}

function buildItemMasterPreview(importRows, items) {
  const claimedItemIds = new Set();
  return importRows.map(row => {
    const primaryAliases = [row.metrc_name, row.common_name, row.distru_name].filter(Boolean);
    const candidates = items
      .filter(item => !claimedItemIds.has(String(item.id)))
      .map(item => ({
        item,
        // Alternate names are useful supporting evidence, but many legacy Metrc
        // labels are generic enough to produce a false match on their own.
        score: Math.max(
          ...primaryAliases.map(alias => itemNameSimilarity(alias, item.name)),
          Math.min(itemNameSimilarity(row.alternate_names, item.name), 0.49)
        )
      }))
      .sort((a, b) => b.score - a.score);
    const best = candidates[0];
    const exact = items.find(item => item.name.toLowerCase() === row.metrc_name.toLowerCase() || item.previous_names?.some(name => name.toLowerCase() === row.metrc_name.toLowerCase()));
    if(exact&&claimedItemIds.has(String(exact.id)))throw new Error("Workbook contains multiple names for the same permanent product. Review the duplicate rows.");
    const matched = exact || (best && best.score >= 0.5 ? best.item : null);
    if (matched) claimedItemIds.add(String(matched.id));

    return {
      action: matched ? (matched.name === row.metrc_name ? "unchanged" : "rename") : "create",
      item_id: matched ? matched.id : null,
      current_name: matched ? matched.name : "",
      new_name: row.metrc_name,
      match_score: matched ? (exact ? 1 : Number(best.score.toFixed(2))) : null,
      warning: matched && matched.name !== row.metrc_name
        ? `Rename \"${matched.name}\" to the Metrc title while keeping item ID ${matched.id} and all linked data.`
        : "",
      ...row
    };
  });
}

app.post("/admin/item-master/import-preview", express.raw({
  type: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream"],
  limit: "10mb"
}), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).send("Choose an Excel workbook to upload.");
  try {
    const rows = await parseItemMasterWorkbook(req.body);
    const [items,previousNames] = await Promise.all([allSql("SELECT id, name FROM items ORDER BY name"),allSql("SELECT item_id,previous_name FROM production_catalog_name_history")]);
    for(const item of items)item.previous_names=previousNames.filter(row=>row.item_id===item.id).map(row=>row.previous_name);
    const actions = buildItemMasterPreview(rows, items);
    const token = crypto.randomUUID();
    pendingItemMasterImports.set(token, {
      actions,
      source_file: normalizeRequiredText(req.headers["x-item-master-file-name"]) || "item-master.xlsx",
      expires_at: Date.now() + ITEM_MASTER_IMPORT_TTL_MS
    });
    res.json({
      token,
      actions,
      summary: actions.reduce((result, action) => {
        result[action.action] += 1;
        return result;
      }, { rename: 0, create: 0, unchanged: 0 })
    });
  } catch (err) {
    res.status(400).send(err.message);
  }
});

app.post("/admin/item-master/import-apply", async (req, res) => {
  const token = normalizeRequiredText(req.body.token);
  const pending = pendingItemMasterImports.get(token);
  if (!pending || pending.expires_at < Date.now()) {
    pendingItemMasterImports.delete(token);
    return res.status(410).send("This preview expired. Upload the workbook again.");
  }

  try {
    await withTransaction(async transaction => {
      for (const action of pending.actions) {
        const company = inferItemCompany(action);
        if (action.action === "create") {
          if(await getSql('SELECT id FROM items WHERE lower(name)=lower(?)',[action.new_name],transaction)||await getSql('SELECT item_id FROM production_catalog_name_history WHERE previous_name=? COLLATE NOCASE',[action.new_name],transaction))throw Object.assign(new Error('The item master changed after preview. Review the workbook again.'),{status:409});
          await runSql(`
            INSERT INTO items (
              name, production_company, common_name, distru_name, alternate_names,
              batch_size, master_source_file, master_imported_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
          `, [action.new_name, company, action.common_name, action.distru_name, action.alternate_names,
            action.batch_size, pending.source_file], transaction);
        } else {
          await productionManagementAdmin.recordRename(action.item_id,action.current_name,action.new_name,transaction);
          await runSql(`
            UPDATE items SET
              name = ?, production_company = COALESCE(NULLIF(production_company, ''), ?),
              common_name = ?, distru_name = ?, alternate_names = ?, batch_size = ?,
              master_source_file = ?, master_imported_at = datetime('now')
            WHERE id = ?
          `, [action.new_name, company, action.common_name, action.distru_name, action.alternate_names,
            action.batch_size, pending.source_file, action.item_id], transaction);
        }
      }
    });
    await productionManagementAdmin.refreshAliases();
    pendingItemMasterImports.delete(token);
    res.json({ message: "Item master updated", summary: pending.actions.reduce((result, action) => {
      result[action.action] += 1;
      return result;
    }, { rename: 0, create: 0, unchanged: 0 }) });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.post("/admin/tasks", async (req, res) => {
  const name = normalizeRequiredText(req.body.name);
  const alertLevel = Number(req.body.seconds_per_unit_alert_level) || 0;
  if (!name) return res.status(400).send("Task name is required");
  if (alertLevel < 0) return res.status(400).send("Alert level must be zero or greater");

  try {
    const existing = await allSql("SELECT id FROM tasks WHERE lower(name) = lower(?)", [name]);
    if (existing.length) {
      return res.status(409).send("Task already exists");
    }

    const result = await runSql(
      "INSERT INTO tasks (name, seconds_per_unit_alert_level) VALUES (?, ?)",
      [name, alertLevel]
    );
    res.status(201).json({ id: result.lastID, name, seconds_per_unit_alert_level: alertLevel });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.post("/admin/items", async (req, res) => {
  const name = normalizeRequiredText(req.body.name);
  const productionCompany = normalizeProductionCompany(req.body.production_company);

  if (!name) return res.status(400).send("Item name is required");
  if (!productionCompany) return res.status(400).send("Company must be Hijnx or Snackbar");

  try {
    const existing = await allSql("SELECT id FROM items WHERE lower(name) = lower(?)", [name]);
    if (existing.length || await getSql("SELECT item_id FROM production_catalog_name_history WHERE previous_name=? COLLATE NOCASE",[name])) {
      return res.status(409).send("Item already exists");
    }

    const result = await runSql(
      "INSERT INTO items (name, production_company) VALUES (?, ?)",
      [name, productionCompany]
    );
    res.status(201).json({ id: result.lastID, name, production_company: productionCompany });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.put("/admin/items/:id", async (req, res) => {
  const itemId = Number(req.params.id);
  const name = normalizeRequiredText(req.body.name);
  if (!Number.isInteger(itemId) || itemId <= 0) return res.status(400).send("Invalid item");
  if (!name) return res.status(400).send("Item name is required");

  try {
    const duplicate = await allSql(
      "SELECT id FROM items WHERE lower(name) = lower(?) AND id <> ?",
      [name, itemId]
    );
    if (duplicate.length) return res.status(409).send("Item already exists");
    await withTransaction(async tx=>{
      const prior=await getSql('SELECT id,name FROM items WHERE id=?',[itemId],tx);
      if(!prior)throw Object.assign(new Error('Item not found'),{status:404});
      await productionManagementAdmin.recordRename(itemId,prior.name,name,tx);
      await runSql('UPDATE items SET name=? WHERE id=?',[name,itemId],tx);
    });
    await productionManagementAdmin.refreshAliases();
    res.json({ id: itemId, name });
  } catch (err) {
    res.status(err.status||500).send(err.message);
  }
});

app.put("/admin/tasks/:id", async (req, res) => {
  const name = normalizeRequiredText(req.body.name);
  const alertLevel = Number(req.body.seconds_per_unit_alert_level) || 0;
  const taskId = Number(req.params.id);

  if (!Number.isInteger(taskId) || taskId <= 0) {
    return res.status(400).send("Invalid task");
  }

  if (!name) return res.status(400).send("Task name is required");
  if (alertLevel < 0) return res.status(400).send("Alert level must be zero or greater");

  try {
    const duplicate = await allSql(
      "SELECT id FROM tasks WHERE lower(name) = lower(?) AND id <> ?",
      [name, taskId]
    );
    if (duplicate.length) {
      return res.status(409).send("Task already exists");
    }

    const result = await runSql(
      "UPDATE tasks SET name = ?, seconds_per_unit_alert_level = ? WHERE id = ?",
      [name, alertLevel, taskId]
    );
    if (result.changes === 0) {
      return res.status(404).send("Task not found");
    }

    res.json({ id: taskId, name, seconds_per_unit_alert_level: alertLevel });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.put("/admin/items/:id/tasks", async (req, res) => {
  const itemId = Number(req.params.id);
  const taskIds = Array.isArray(req.body.task_ids)
    ? [...new Set(req.body.task_ids.map(value => Number(value)).filter(value => Number.isInteger(value) && value > 0))]
    : null;

  if (!Number.isInteger(itemId) || itemId <= 0) {
    return res.status(400).send("Invalid item");
  }

  if (!taskIds) {
    return res.status(400).send("Task list is required");
  }

  try {
    const itemRows = await allSql("SELECT id FROM items WHERE id = ?", [itemId]);
    if (!itemRows.length) return res.status(404).send("Item not found");

    if (taskIds.length) {
      const placeholders = taskIds.map(() => "?").join(", ");
      const taskRows = await allSql(`SELECT id FROM tasks WHERE id IN (${placeholders})`, taskIds);
      if (taskRows.length !== taskIds.length) {
        return res.status(400).send("One or more tasks were not found");
      }
    }

    await runSql("DELETE FROM item_task_assignments WHERE item_id = ?", [itemId]);
    for (const taskId of taskIds) {
      await runSql("INSERT INTO item_task_assignments (item_id, task_id) VALUES (?, ?)", [itemId, taskId]);
    }

    res.json({ item_id: itemId, task_ids: taskIds });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

/* ---------- SCHEDULE ---------- */
app.get("/schedule", async (req, res) => {
  const { from, to } = req.query;

  if (!isIsoDate(from) || !isIsoDate(to)) {
    return res.status(400).send("Valid from and to dates are required");
  }

  try {
    let rows = await allSql(
      `SELECT schedule_date, tasks, updated_at
       FROM schedule_days
       WHERE schedule_date BETWEEN ? AND ?
       ORDER BY schedule_date`,
      [from, to],
      calendarDb
    );
    // Normal reads do not take a write transaction or scan unrelated dates.
    const ids = new Set();
    const needsRepair = rows.some(row => parseSchedulePayloadForCleanup(row.tasks).events.some(event => {
      if (!event || !isUuid(event.id) || ids.has(event.id)) return true;
      ids.add(event.id);
      return false;
    }));
    if (needsRepair) {
      await ensureCalendarEventIds();
      rows = await allSql("SELECT schedule_date, tasks, updated_at FROM schedule_days WHERE schedule_date BETWEEN ? AND ? ORDER BY schedule_date", [from, to], calendarDb);
    }
    res.set("Cache-Control", "no-store");
    res.json(rows.map(row => ({ ...row, revision: calendarRevision(row) })));
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.post("/admin/calendar/move-event", async (req, res) => {
  if (!requireAdminAccessRoute(req,res)) return;
  if (req.body.kind === "production-card" || req.body.kind === "batch" && req.body.batch_id) {
    return res.status(409).send("Use the production batch reschedule preview before moving a permanent batch.");
  }
  try {
    const rows = await require("./server/move-calendar-event")(req.body, {
      database: calendarDb, mirrorDatabase: hasSeparateCalendarDb ? db : null,
      withTransaction, getSql, runSql,onScheduleChange:sharedSchedule?.enqueue
    });
    res.json({ rows });
  } catch (err) { res.status(err.status || 500).send(err.message); }
});

app.get('/admin/standard-process-profiles',async(req,res)=>{
  if(!requireAdminAccessRoute(req,res))return;
  try{const profiles=await productionRequirements.standardizedProfiles(req.query.date||undefined);res.json(profiles.map(row=>({id:row.id,itemId:row.item_id,name:row.product_name,processes:row.requirements.map(req=>({key:req.processKey,id:req.id,name:req.name,applicable:req.disposition==='included'}))})));}
  catch(error){res.status(error.status||500).json({message:error.status?error.message:'Standard process profiles unavailable.'});}
});
// Move only the selected generated task's start date. The calendar remains
// authoritative and the existing cook identity, task identity and evidence stay intact.
app.put("/admin/schedule/generated-task-date", async (req,res)=>{
  if(!requireAdminAccessRoute(req,res))return;
  const {sourceDate,newDate,batch_id,batch_task_id,base_revision,workDate}=req.body||{};
  const validDay=value=>isIsoDate(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
  if(!validDay(sourceDate)||!validDay(newDate)||!productionIdentity.uuid(batch_id)||!productionIdentity.uuid(batch_task_id))return res.status(400).send("Choose a valid production task and date.");
  try{
    await productionRescheduling.pendingGuard(batch_id);
    const saved=await calendarStore.save(sourceDate,base_revision,previous=>{
      if(!previous)throw productionIdentity.conflict("The original cook day no longer exists.");
      const payload=parseSchedulePayloadForCleanup(previous.tasks);
      const owner=productionIdentity.findBatch(payload,{batch_id});
      const matches=productionIdentity.generatedTasks(payload).filter(({task})=>task.batch_id===batch_id&&task.batch_task_id===batch_task_id);
      if(matches.length!==1)throw productionIdentity.conflict("The scheduled task changed. Refresh the calendar.");
      const task=matches[0].task;
      if(task.processKey&&owner.batch.checklist?.[task.processKey]||!task.processKey&&task.completedDates?.length)throw productionIdentity.conflict('Completed work keeps its recorded schedule. Reopen the task before rescheduling.');
      if(matches[0].task.legacyArchivedDays?.length)throw productionIdentity.conflict('Use the consolidated card to move only the remaining unarchived assignment dates.');
      if(Array.isArray(task.plannedLaborAllocations)){if(!validDay(workDate))throw productionIdentity.conflict('Choose the specific scheduled portion to move.');const planned=require('./server/planned-process-labor');planned.apply(task,planned.move(task.plannedLaborAllocations,workDate,newDate));}
      else{task.scheduleDate=newDate;delete task.workDates;task.generatedTaskPlanned=true;}
      return JSON.stringify(payload);
    });
    res.json(saved);
  }catch(error){res.status(error.status||500).send(error.status?error.message:"Could not reschedule the production task.");}
});

app.put("/admin/schedule/:date", async (req, res) => {
  const scheduleDate = req.params.date;
  const tasks = String(req.body.tasks || "").trim();

  if (!isIsoDate(scheduleDate)) {
    return res.status(400).send("Invalid schedule date");
  }

  if (tasks.length > MAX_SCHEDULE_TASKS_LENGTH) {
    return res.status(400).send("Schedule payload is too large");
  }

  try {
    const saved = await calendarStore.save(scheduleDate, req.body.base_revision, async previous => {
      const incomingPayload = parseSchedulePayloadForCleanup(tasks);
      const originalPayload=parseSchedulePayloadForCleanup(previous?.tasks);
      const retainedLegacy=productionIdentity.generatedTasks(originalPayload).filter(({task})=>!task.processKey);
      if(incomingPayload.processingTasks.some(task=>!task.processKey&&!retainedLegacy.some(({task:old})=>old.batch_task_id&&old.batch_task_id===task.batch_task_id||old.sourceBatchKey===task.sourceBatchKey&&old.text===task.text)))throw productionIdentity.conflict('New production assignments must use standardized processes.');
      let storedEvents = collectStoredEvents(previous ? [previous] : []);
      // Only unfamiliar client IDs require a cross-day ownership check.
      if (incomingPayload.events.some(event => event && isUuid(event.id) && !storedEvents.has(event.id))) {
        storedEvents = collectStoredEvents(await getAllScheduleRows(calendarDb));
      }
      incomingPayload.events = reconcileIncomingEvents(incomingPayload.events, storedEvents, scheduleDate);
      const previousPayload=parseSchedulePayloadForCleanup(previous?.tasks);
      if(previousPayload.legacyUnlinkedTasks)incomingPayload.legacyUnlinkedTasks=previousPayload.legacyUnlinkedTasks;
      facilityTaskRules.reconcileDay(incomingPayload,previousPayload);
      const lineage=new Map();
      productionIdentity.reconcileProductionIdentity(incomingPayload,previousPayload,(entry,prior)=>lineage.set(entry.batch.batch_id,prior));
      if(productionIdentity.batches(incomingPayload).length){
        let profiles;
        const resolveProfile=async name=>{profiles??=await productionRequirements.standardizedProfiles(scheduleDate);const productId=await resolveProduct(name);const matches=profiles.filter(row=>row.item_id===productId);return matches.length===1?matches[0]:null;};
        const resolveProduct=async name=>{const found=await allSql('SELECT id,name FROM items WHERE name=? OR name=?',[name,productionBatchItemAliases[name]||name]);return found.length===1?found[0].id:null;};
        await standardProcesses.prepareDay(incomingPayload,previousPayload,resolveProfile,scheduleDate,lineage,resolveProduct,async id=>{const row=await getSql('SELECT payload FROM production_adaptive_product_settings WHERE item_id=? ORDER BY recorded_at DESC,rowid DESC LIMIT 1',[id]);return row?JSON.parse(row.payload):null;});
      }
      return JSON.stringify(incomingPayload);
    });
    res.json({ message: "Schedule updated", ...saved });
  } catch (err) {
    const status = err.status || (/^(Duplicate calendar event ID:|Calendar event ID belongs to another schedule row:)/.test(err.message) ? 400 : 500);
    res.status(status).send(err.message);
  }
});

app.put("/schedule/batch-notes", async (req, res) => {
  const { sourceDate, base_revision } = req.body;
  if (!isIsoDate(sourceDate)) return res.status(400).send("Choose a valid schedule date.");
  try {
    const saved = await calendarStore.save(sourceDate, base_revision, previous => {
      if (!previous) throw Object.assign(new Error("Schedule day not found"), { status: 404 });
      const tasks = JSON.stringify(require("./server/batch-notes").updateBatchNotes(
        parseSchedulePayloadForCleanup(previous.tasks), req.body));
      if (tasks.length > MAX_SCHEDULE_TASKS_LENGTH) throw Object.assign(new Error("This calendar day is full. Remove old notes before adding more."), { status: 400 });
      return tasks;
    });
    res.json({ message: "Batch notes updated", ...saved });
  } catch (err) { res.status(err.status || 500).send(err.message); }
});

app.put("/schedule/batch-priority", async (req, res) => {
  const { sourceDate, base_revision } = req.body;
  if (!isIsoDate(sourceDate)) return res.status(400).send("Choose a valid schedule date.");
  try {
    const saved = await calendarStore.save(sourceDate, base_revision, previous => {
      if (!previous) throw Object.assign(new Error("Schedule day not found"), { status: 404 });
      return JSON.stringify(require("./server/batch-priority").updateBatchPriority(
        parseSchedulePayloadForCleanup(previous.tasks), req.body));
    });
    res.json({ message: "Batch priority saved", ...saved });
  } catch (err) { res.status(err.status || 500).send(err.message); }
});

app.put("/schedule/batch-metrc", async (req, res) => {
  const { sourceDate, base_revision } = req.body;
  if (!isIsoDate(sourceDate)) return res.status(400).send("Choose a valid schedule date.");
  try {
    const saved = await calendarStore.save(sourceDate, base_revision, previous => {
      if (!previous) throw Object.assign(new Error("Schedule day not found"), { status: 404 });
      return JSON.stringify(require("./server/batch-metrc").updateBatchMetrc(
        parseSchedulePayloadForCleanup(previous.tasks), req.body));
    });
    res.json({ message: "Batch Metrc # saved", ...saved });
  } catch (err) { res.status(err.status || 500).send(err.message); }
});

app.put("/schedule/batch-checklist", async (req, res) => {
  const { sourceDate, base_revision } = req.body;
  if (!isIsoDate(sourceDate)) return res.status(400).send("Choose a valid schedule date.");
  try {
    const saved = await calendarStore.save(sourceDate, base_revision, previous => {
      if (!previous) throw Object.assign(new Error("Schedule day not found"), { status: 404 });
      const payload=parseSchedulePayloadForCleanup(previous.tasks);
      if(productionIdentity.findBatch(payload,req.body).batch.processPlan)throw Object.assign(new Error('Use the standardized Production Checklist.'),{status:409});
      return JSON.stringify(require("./server/batch-checklist").updateBatchChecklist(payload, req.body));
    });
    res.json({ message: "Batch step updated", ...saved });
  } catch (err) { res.status(err.status || 500).send(err.message); }
});

app.put("/schedule/batch-completion", async (req, res) => {
  const { sourceDate, batch_id, batchType, batchIndex, item, completedDate, base_revision } = req.body;
  if (!isIsoDate(sourceDate) || !isIsoDate(completedDate) ||
      (!batch_id && (!["hijnx", "sb"].includes(batchType) || !Number.isInteger(batchIndex) || batchIndex < 0 || typeof item !== "string"))) {
    return res.status(400).send("Choose a valid batch and completion date");
  }
  try {
    const saved = await calendarStore.save(sourceDate, base_revision, previous => {
      if (!previous) throw Object.assign(new Error("Schedule day not found"), { status: 404 });
      const payload=parseSchedulePayloadForCleanup(previous.tasks);
      if(productionIdentity.findBatch(payload,{batch_id,batchType,batchIndex,item}).batch.processPlan)throw Object.assign(new Error('Confirm applicable standardized processes through the Production Checklist, including the separate METRC milestone.'),{status:409});
      return JSON.stringify(completeBatch(payload,{ batch_id, batchType, batchIndex, item, completedDate }));
    });
    res.json({ message: "All batch tasks completed", ...saved });
  } catch (err) { res.status(err.status || 500).send(err.message); }
});

app.put("/schedule/task-completion", async (req, res) => {
  const sourceDate = String(req.body.sourceDate || "");
  const activeDate = String(req.body.activeDate || "");
  const taskType = String(req.body.taskType || "");
  const taskIndex = Number.parseInt(req.body.taskIndex, 10);
  const completed = Boolean(req.body.completed);
  const fallbackTask = taskType === "processingTasks"
    ? normalizeCompletionFallbackTask(req.body.task, sourceDate)
    : null;

  if (!isIsoDate(sourceDate) || !isIsoDate(activeDate)) {
    return res.status(400).send("Valid sourceDate and activeDate are required");
  }

  if (!["tasks", "processingTasks"].includes(taskType) || !Number.isInteger(taskIndex) || taskIndex < 0) {
    return res.status(400).send("Valid taskType and taskIndex are required");
  }

  try {
    let originalTaskStructure;
    const saved = await calendarStore.update(sourceDate, previous => {
      if (!previous) throw Object.assign(new Error("Schedule day not found"), { status: 404 });
      // Do not retry an index-based operation against reordered or replaced tasks.
      const taskList = parseSchedulePayloadForCleanup(previous.tasks)[taskType];
      const structure = JSON.stringify(taskList.map(task => {
        if (!task || typeof task !== "object") return task;
        const { completedDates, ...identity } = task;
        return identity;
      }));
      if (!fallbackTask?.batch_task_id && originalTaskStructure !== undefined && originalTaskStructure !== structure) {
        throw Object.assign(new Error("These tasks changed while saving. Reload the calendar and try again."), { status: 409 });
      }
      originalTaskStructure = structure;
      const updatedTasks = setScheduleTaskCompletion(previous.tasks || "", taskType, taskIndex, activeDate, completed, fallbackTask);
      if (!updatedTasks) throw Object.assign(new Error("Task not found"), { status: 404 });
      return updatedTasks;
    });
    res.json({ message: "Task completion updated", sourceDate, activeDate, taskType, taskIndex, completed,
      ...(saved?.checklistEvidencePending ? { checklistEvidencePending:true } : {}) });
  } catch (err) {
    res.status(err.status || 500).send(err.message);
  }
});

function orderedItemsSelect(whereClause = "") {
  return `
    SELECT
      ${inventory.orderColumns()},
      id,
      date_ordered,
      expected_delivery_date,
      item_name,
      item_company,
      package_qty,
      units_per_package,
      item_supplier,
      department,
      request_id,
      requested_by,
      received_date,
      received_by,
      received_time,
      received_location,
      received_notes,
      received_image_1,
      received_image_2,
      COALESCE(import_needs_delivery_date, 0) AS import_needs_delivery_date,
      created_at,
      updated_at
    FROM ordered_items
    ${whereClause}
    ORDER BY
      CASE WHEN received_date IS NULL THEN 0 ELSE 1 END,
      expected_delivery_date ASC,
      date_ordered ASC,
      id DESC
  `;
}

function normalizeRequiredText(value) {
  return String(value || "").trim();
}

function normalizeOptionalText(value, maxLength = 2000) {
  return String(value || "").trim().slice(0, maxLength);
}

function normalizeOrderedItemImage(value) {
  const image = String(value || "").trim();
  if (!image) return null;
  if (!/^data:image\/(png|jpeg|jpg|webp|gif|heic|heif);base64,[A-Za-z0-9+/=]+$/i.test(image)) {
    const err = new Error("Images must be PNG, JPG, WebP, GIF, HEIC, or HEIF files");
    err.statusCode = 400;
    throw err;
  }
  if (image.length > 5000000) {
    const err = new Error("Each image must be under about 5 MB");
    err.statusCode = 400;
    throw err;
  }
  return image;
}

function normalizeOrderedItemImages(body) {
  return [
    normalizeOrderedItemImage(body.received_image_1),
    normalizeOrderedItemImage(body.received_image_2)
  ];
}

function decodePdfString(value) {
  let decoded = "";

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char !== "\\") {
      decoded += char;
      continue;
    }

    const next = value[index + 1];
    index += 1;

    if (next === "n") decoded += "\n";
    else if (next === "r") decoded += "\r";
    else if (next === "t") decoded += "\t";
    else if (next === "b") decoded += "\b";
    else if (next === "f") decoded += "\f";
    else if (/[0-7]/.test(next || "")) {
      let octal = next;
      while (octal.length < 3 && /[0-7]/.test(value[index + 1] || "")) {
        octal += value[index + 1];
        index += 1;
      }
      decoded += String.fromCharCode(parseInt(octal, 8));
    } else {
      decoded += next || "";
    }
  }

  return decoded;
}

function extractPdfTextLines(buffer) {
  const zlib = require("zlib");
  const binary = buffer.toString("binary");
  const streamPattern = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  const lines = [];
  let match;

  while ((match = streamPattern.exec(binary))) {
    const dictionary = binary.slice(Math.max(0, match.index - 500), match.index);
    let content;
    if (/FlateDecode/.test(dictionary)) {
      try {
        content = zlib.inflateSync(Buffer.from(match[1], "binary")).toString("latin1");
      } catch (err) {
        continue;
      }
    } else {
      content = match[1];
    }

    if (!/\bT[Jj]\b/.test(content)) continue;

    const textPattern = /\[((?:[^\[\]]|\([^()\\]*(?:\\.[^()\\]*)*\))*)\]\s*TJ|\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
    let textMatch;
    while ((textMatch = textPattern.exec(content))) {
      const text = textMatch[1]
        ? Array.from(textMatch[1].matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g))
            .map(part => decodePdfString(part[1]))
            .join("")
        : decodePdfString(textMatch[2]);

      const cleaned = text.replace(/\s+/g, " ").trim();
      if (cleaned) lines.push(cleaned);
    }
  }

  return lines;
}

function parseTaskAverageReferencePdf(buffer) {
  const lines = extractPdfTextLines(buffer);
  const rows = [];

  lines.forEach(line => {
    const trimmed = String(line || "").trim();
    if (!trimmed.startsWith("TASK_AVERAGE|")) return;

    const parts = trimmed.split("|");
    const taskName = normalizeRequiredText(parts[1]);
    const averageSecondsPerUnit = Number(parts[2]);
    const entries = Number.parseInt(parts[3], 10) || 0;
    const totalQuantity = Number(parts[4]) || 0;
    const totalDurationSeconds = Number(parts[5]) || 0;

    if (!taskName || !Number.isFinite(averageSecondsPerUnit) || averageSecondsPerUnit <= 0) return;

    rows.push({
      task_name: taskName,
      average_seconds_per_unit: averageSecondsPerUnit,
      entries,
      total_quantity: totalQuantity,
      total_duration_seconds: totalDurationSeconds
    });
  });

  return rows;
}

function parseCsvCellNumber(value) {
  const parsed = Number(String(value || "").replace(/,/g, "").trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseCsvDurationSeconds(value) {
  const text = String(value || "").trim();
  if (!text) return 0;
  if (!text.includes(":")) return parseCsvCellNumber(text);

  const parts = text.split(":").map(part => Number.parseFloat(part));
  if (parts.some(part => !Number.isFinite(part))) return 0;
  if (parts.length === 3) return (parts[0] * 3600) + (parts[1] * 60) + parts[2];
  if (parts.length === 2) return (parts[0] * 60) + parts[1];
  return 0;
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const nextChar = text[index + 1];

    if (char === "\"") {
      if (quoted && nextChar === "\"") {
        cell += "\"";
        index += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }

    if (char === "," && !quoted) {
      row.push(cell);
      cell = "";
      continue;
    }

    if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && nextChar === "\n") index += 1;
      row.push(cell);
      if (row.some(value => String(value || "").trim())) rows.push(row);
      row = [];
      cell = "";
      continue;
    }

    cell += char;
  }

  row.push(cell);
  if (row.some(value => String(value || "").trim())) rows.push(row);
  return rows;
}

function normalizeCsvHeader(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function parseTaskAverageReferenceCsv(text) {
  const csvRows = parseCsvRows(text);
  if (csvRows.length < 2) return [];

  const headers = csvRows[0].map(normalizeCsvHeader);
  const taskIndex = headers.indexOf("task");
  const quantityIndex = headers.indexOf("qty") >= 0 ? headers.indexOf("qty") : headers.indexOf("quantity");
  const totalTimeIndex = headers.indexOf("totaltime") >= 0 ? headers.indexOf("totaltime") : headers.indexOf("durationseconds");

  if (taskIndex < 0 || quantityIndex < 0 || totalTimeIndex < 0) return [];

  const totalsByTask = new Map();
  csvRows.slice(1).forEach(row => {
    const taskName = normalizeRequiredText(row[taskIndex]);
    const quantity = parseCsvCellNumber(row[quantityIndex]);
    const durationSeconds = parseCsvDurationSeconds(row[totalTimeIndex]);
    if (!taskName || quantity <= 0 || durationSeconds <= 0) return;

    const existing = totalsByTask.get(taskName) || {
      task_name: taskName,
      entries: 0,
      total_quantity: 0,
      total_duration_seconds: 0
    };
    existing.entries += 1;
    existing.total_quantity += quantity;
    existing.total_duration_seconds += durationSeconds;
    totalsByTask.set(taskName, existing);
  });

  return Array.from(totalsByTask.values())
    .filter(row => row.total_quantity > 0 && row.total_duration_seconds > 0)
    .map(row => ({
      ...row,
      average_seconds_per_unit: row.total_duration_seconds / row.total_quantity
    }));
}

function extractPdfPositionedText(buffer) {
  const zlib = require("zlib");
  const binary = buffer.toString("binary");
  const streamPattern = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  const items = [];
  let match;
  let page = 0;

  while ((match = streamPattern.exec(binary))) {
    const dictionary = binary.slice(Math.max(0, match.index - 500), match.index);
    let content;
    if (/FlateDecode/.test(dictionary)) {
      try {
        content = zlib.inflateSync(Buffer.from(match[1], "binary")).toString("latin1");
      } catch (err) {
        continue;
      }
    } else {
      content = match[1];
    }

    if (!/\bT[Jj]\b/.test(content)) continue;
    page += 1;

    let currentX = 0;
    let currentY = 0;
    content.split(/\r?\n/).forEach(line => {
      const tdMatch = line.match(/(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+Td\b/);
      if (tdMatch) {
        currentX = Number.parseFloat(tdMatch[1]);
        currentY = Number.parseFloat(tdMatch[2]);
      }

      const tjMatch = line.match(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj\b/);
      if (!tjMatch) return;

      const text = decodePdfString(tjMatch[1]).replace(/\s+/g, " ").trim();
      if (!text) return;
      items.push({ page, x: currentX, y: currentY, text });
    });
  }

  return items;
}

function parseProductionNeedNumber(value) {
  const cleaned = String(value || "").replace(/,/g, "").replace(/[^\d.-]/g, "");
  if (!cleaned) return null;

  const number = Number.parseFloat(cleaned);
  return Number.isFinite(number) ? number : null;
}

function collectProductionNeedCell(rowItems, minX, maxX) {
  return rowItems
    .filter(item => item.x >= minX && item.x < maxX)
    .sort((a, b) => a.x - b.x)
    .map(item => item.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseProductionNeedsPdf(buffer) {
  const positionedText = extractPdfPositionedText(buffer);
  const generated = positionedText.find(item => /^Generated\b/i.test(item.text));
  const statusItems = positionedText
    .filter(item =>
      item.x >= 35 &&
      item.x < 75 &&
      /^(Critical|Below Par|OK)$/i.test(item.text)
    )
    .sort((a, b) => a.page - b.page || b.y - a.y);

  const items = statusItems
    .map(statusItem => {
      const rowItems = positionedText.filter(item =>
        item.page === statusItem.page &&
        Math.abs(item.y - statusItem.y) < 1.5
      );
      const sku = collectProductionNeedCell(rowItems, 87, 213);
      const projectedText = collectProductionNeedCell(rowItems, 325, 383);
      const daysText = collectProductionNeedCell(rowItems, 484, 556);
      const batchesText = collectProductionNeedCell(rowItems, 612, 675);
      const projected = parseProductionNeedNumber(projectedText);
      const daysToStockout = parseProductionNeedNumber(daysText);
      const batchesNeeded = parseProductionNeedNumber(batchesText);

      return {
        status: statusItem.text,
        sku,
        projected,
        projected_text: projectedText,
        days_to_stockout: daysToStockout,
        days_to_stockout_text: daysText,
        batches_needed: batchesNeeded,
        batches_needed_text: batchesText
      };
    })
    .filter(item => item.sku && (item.projected !== null || item.days_to_stockout !== null || item.batches_needed !== null));

  return {
    generated_at: generated ? generated.text.replace(/^Generated\s*/i, "").trim() : "",
    items
  };
}

function parseAmazonDate(value, fallbackYear = new Date().getFullYear()) {
  const text = String(value || "").replace(/,/g, "").trim();
  const match = text.match(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:\s+(\d{4}))?/i);
  const numericMatch = text.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (!match && !numericMatch) return "";

  if (numericMatch) {
    const month = Number(numericMatch[1]) - 1;
    const day = Number(numericMatch[2]);
    const rawYear = numericMatch[3] ? Number(numericMatch[3]) : fallbackYear;
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    return isoDateFromParts(year, month, day);
  }

  const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const month = monthNames.findIndex(name => match[1].toLowerCase().startsWith(name));
  const day = Number(match[2]);
  const year = Number(match[3] || fallbackYear);
  if (month < 0 || !Number.isInteger(day) || !Number.isInteger(year)) return "";

  return isoDateFromParts(year, month, day);
}

function isoDateFromParts(year, monthIndex, day) {
  if (!Number.isInteger(year) || !Number.isInteger(monthIndex) || !Number.isInteger(day)) return "";

  const date = new Date(year, monthIndex, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== monthIndex ||
    date.getDate() !== day
  ) {
    return "";
  }

  return `${year}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function addIsoDays(isoDate, days) {
  const [year, month, day] = isoDate.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  date.setDate(date.getDate() + days);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function todayIsoDate() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function parseWeekdayDeliveryDate(line, orderDate) {
  if (!orderDate) return "";

  const weekdayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  const text = String(line || "").toLowerCase();
  const weekdayIndex = weekdayNames.findIndex(day => new RegExp(`\\b${day}\\b`).test(text));
  if (weekdayIndex < 0) return "";

  const [year, month, day] = orderDate.split("-").map(Number);
  const order = new Date(year, month - 1, day);
  const daysAhead = (weekdayIndex - order.getDay() + 7) % 7 || 7;
  return addIsoDays(orderDate, daysAhead);
}

function parseAmazonDeliveryDate(line, orderDate) {
  const text = String(line || "").toLowerCase();
  if ((text.includes("tomorrow") || text.includes("tommorow")) && orderDate) return addIsoDays(orderDate, 1);
  if (text.includes("today") && orderDate) return orderDate;

  const fallbackYear = orderDate ? Number(orderDate.slice(0, 4)) : new Date().getFullYear();
  let parsed = parseAmazonDate(line, fallbackYear);
  if (parsed && orderDate && parsed < orderDate) {
    parsed = parseAmazonDate(line, fallbackYear + 1);
  }

  return parsed || parseWeekdayDeliveryDate(line, orderDate) || orderDate || "";
}

function isDeliveryStatusLine(value) {
  return /^(Arriving|Delivered|Delivery|Expected delivery)\b/i.test(String(value || ""));
}

function isDeliveredStatusLine(value) {
  return /^Delivered\b/i.test(String(value || ""));
}

function isAmazonItemNoiseLine(line) {
  const text = String(line || "").trim();
  if (!text) return true;
  if (/^Your package\b/i.test(text)) return true;
  if (/^Return or replace items:/i.test(text)) return true;
  if (/^Supplied by:/i.test(text) || /^Other$/i.test(text)) return true;
  if (/^\$/.test(text)) return true;
  if (/^(Buy it again|View order details|Write a product review|Archive order|Problem with order)$/i.test(text)) return true;
  if (/^(Order Summary|Payment method|Ship to|Print|Back to top)$/i.test(text)) return true;
  if (/^(Item\(s\) Subtotal|Shipping & Handling|Total before tax|Estimated tax|Grand Total):?/i.test(text)) return true;
  if (parseAmazonDate(text)) return true;
  return false;
}

function isAmazonInvoiceSectionEnd(line) {
  const text = String(line || "").trim();
  return /^(Shipping Address|Shipping Speed|Item\(s\) Subtotal|Payment information|Payment Method|Billing address|Credit Card transactions|To view the status|Order Summary|Conditions of Use|Privacy Notice|Grand Total|Total before tax|Sales Tax|Estimated Tax|Total for This Shipment)\b/i.test(text);
}

function parseAmazonSupplierLine(line) {
  const match = String(line || "").trim().match(/^Sold by(?: and invoiced on behalf of)?:\s*(.+)$/i);
  return match ? normalizeRequiredText(match[1]) : "";
}

function cleanAmazonInvoiceItemName(value) {
  return String(value || "")
    .replace(/\s+([,.;:])/g, "$1")
    .replace(/\b([A-Za-z]{1,2})\s+([a-z]{2,})\b/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

function findAmazonOrderDate(lines) {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^Order Placed:?$/i.test(line)) {
      return parseAmazonDate(lines[index + 1]) || "";
    }
    if (/^Order Placed:/i.test(line)) {
      return parseAmazonDate(line) || parseAmazonDate(lines[index + 1]) || "";
    }
  }

  return "";
}

function findAmazonOrderNumber(lines) {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const detailsMatch = line.match(/\bOrder\s+#\s*([0-9-]+)/i);
    if (detailsMatch) return detailsMatch[1];

    const inlineMatch = line.match(/^Amazon\.com order number:\s*(.+)$/i) || line.match(/^Order\s*#\s*(.+)$/i);
    if (inlineMatch) return normalizeRequiredText(inlineMatch[1]);

    if (/^(Amazon\.com order number|Order #):?$/i.test(line)) {
      return normalizeRequiredText(lines[index + 1]);
    }
  }

  return "";
}

function parseAmazonItemsOrderedSections(lines, dateOrdered, orderNumber) {
  const items = [];

  for (let index = 0; index < lines.length; index += 1) {
    if (!/^Items Ordered$/i.test(lines[index])) continue;

    let cursor = index + 1;
    if (/^Price$/i.test(lines[cursor] || "")) cursor += 1;

    while (cursor < lines.length) {
      const line = lines[cursor];
      if (/^Items Ordered$/i.test(line)) {
        cursor -= 1;
        break;
      }
      if (isAmazonInvoiceSectionEnd(line)) break;

      const qtyMatch = line.match(/^(\d+)\s+of:$/i);
      if (!qtyMatch) {
        cursor += 1;
        continue;
      }

      const packageQty = Number(qtyMatch[1]);
      const itemLines = [];
      let supplier = "Amazon";
      cursor += 1;

      while (cursor < lines.length) {
        const itemLine = lines[cursor];
        if (/^Items Ordered$/i.test(itemLine) || isAmazonInvoiceSectionEnd(itemLine) || /^\d+\s+of:$/i.test(itemLine)) {
          cursor -= 1;
          break;
        }

        const parsedSupplier = parseAmazonSupplierLine(itemLine);
        if (parsedSupplier) {
          supplier = parsedSupplier;
          break;
        }

        if (
          /^Price$/i.test(itemLine) ||
          /^(Condition|Business Price|Seller Credentials):?/i.test(itemLine) ||
          /^\(seller profile$/i.test(itemLine) ||
          /^\)$/i.test(itemLine) ||
          /^,$/.test(itemLine) ||
          /^\$/.test(itemLine)
        ) {
          cursor += 1;
          continue;
        }

        itemLines.push(itemLine);
        cursor += 1;
      }

      const itemName = cleanAmazonInvoiceItemName(itemLines.join(" "));
      if (itemName) {
        items.push({
          item_name: itemName,
          package_qty: Number.isInteger(packageQty) && packageQty > 0 ? packageQty : 1,
          item_supplier: supplier,
          expected_delivery_date: "",
          received_date: "",
          received_location: "",
          import_needs_delivery_date: 1
        });
      }

      cursor += 1;
    }
  }

  return {
    date_ordered: dateOrdered || todayIsoDate(),
    order_number: orderNumber,
    item_company: orderNumber ? `Amazon Order ${orderNumber}` : "Amazon Order",
    items
  };
}

function findInlineValue(line, labelPattern) {
  const match = String(line || "").match(labelPattern);
  return match ? normalizeRequiredText(match[1]) : "";
}

function findNearbyDate(lines, index, windowSize = 3) {
  for (let offset = 0; offset <= windowSize; offset += 1) {
    const before = lines[index - offset];
    const after = lines[index + offset];
    const beforeDate = parseAmazonDate(before);
    if (beforeDate) return beforeDate;
    const afterDate = parseAmazonDate(after);
    if (afterDate) return afterDate;
  }

  return "";
}

function findInvoiceDate(lines) {
  const labelPatterns = [
    /^(Invoice Date|Order placed|Order Date|Date Ordered|Purchase Date|Transaction Date)$/i,
    /^(Invoice Date|Order Date|Date Ordered|Purchase Date|Transaction Date)\b/i
  ];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!labelPatterns.some(pattern => pattern.test(line))) continue;

    const inlineDate = parseAmazonDate(line);
    if (inlineDate) return inlineDate;

    const nearbyDate = findNearbyDate(lines, index, 2);
    if (nearbyDate) return nearbyDate;
  }

  return lines.map(line => parseAmazonDate(line)).find(Boolean) || "";
}

function findDeliveredDate(lines, orderDate = "") {
  const patterns = [
    /^Delivered\b/i,
    /^(Delivery Date|Date Delivered|Delivered Date|Received Date)$/i,
    /^(Delivery Date|Date Delivered|Delivered Date|Received Date)\b/i,
    /\bdelivered\b/i
  ];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!patterns.some(pattern => pattern.test(line))) continue;

    const parsed = parseAmazonDeliveryDate(line, orderDate);
    if (parsed) return parsed;

    const nearbyDate = findNearbyDate(lines, index, 2);
    if (nearbyDate) return nearbyDate;
  }

  return "";
}

function findInvoiceNumber(lines) {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const inlineMatch = line.match(/\b(?:Invoice|Order|PO|Receipt)\s*#?\s*[:#]\s*([A-Z0-9-]+)/i);
    if (inlineMatch) return inlineMatch[1];

    if (/^(Invoice|Order|PO|Receipt)\s*#?$/i.test(line)) {
      const value = normalizeRequiredText(lines[index + 1]);
      if (value) return value;
    }
  }

  return "";
}

function isGenericInvoiceNoiseLine(line) {
  const text = String(line || "").trim();
  if (!text) return true;
  if (text.startsWith("https://") || text.startsWith("http://")) return true;
  if (/^Page\s+\d+/i.test(text)) return true;
  if (/^(Invoice|Receipt|Order|Order #|Invoice #|PO #|Date|Invoice Date|Order Date|Delivery Date|Date Delivered|Delivered Date|Received Date)$/i.test(text)) return true;
  if (/^(Ship To|Bill To|Sold by|Sold By:|Supplied by|Payment|Subtotal|Total|Tax|Shipping|Grand Total|Amount|Balance|Terms|Qty|Quantity|Price|Unit Price|Description)$/i.test(text)) return true;
  if (/^\$?\d+(?:\.\d{2})?$/.test(text)) return true;
  if (/^\d{1,4}$/.test(text)) return true;
  if (parseAmazonDate(text)) return true;
  return false;
}

function parseGenericInvoicePdfLines(lines) {
  const dateOrdered = findInvoiceDate(lines) || todayIsoDate();
  const deliveredDate = findDeliveredDate(lines, dateOrdered);
  const invoiceNumber = findInvoiceNumber(lines);
  const itemCompany = invoiceNumber ? `Imported Invoice ${invoiceNumber}` : "Imported Invoice";
  const candidateLines = [];

  lines.forEach(line => {
    const text = normalizeRequiredText(line).replace(/\s+/g, " ");
    if (isGenericInvoiceNoiseLine(text)) return;
    if (invoiceNumber && text === invoiceNumber) return;
    if (/^\$/.test(text)) return;
    if (text.length < 4 || text.length > 180) return;
    candidateLines.push(text);
  });

  const items = candidateLines.slice(0, 60).map(line => {
    const qtyMatch = line.match(/\b(?:qty|quantity)\s*[:#]?\s*(\d+)\b/i) || line.match(/\s+x\s*(\d+)\b/i);
    const packageQty = qtyMatch ? Number(qtyMatch[1]) : 1;

    return {
      item_name: line
        .replace(/\b(?:qty|quantity)\s*[:#]?\s*\d+\b/i, "")
        .replace(/\s+x\s*\d+\b/i, "")
        .replace(/\s+\$?\d+(?:\.\d{2})?\s*$/, "")
        .replace(/\s+/g, " ")
        .trim(),
      package_qty: Number.isInteger(packageQty) && packageQty >= 0 ? packageQty : 1,
      item_supplier: "Imported PDF",
      expected_delivery_date: deliveredDate || dateOrdered,
      received_date: deliveredDate,
      received_location: deliveredDate ? "Imported PDF" : "",
      import_needs_delivery_date: deliveredDate ? 0 : 1
    };
  }).filter(item => item.item_name);

  return {
    date_ordered: dateOrdered,
    order_number: invoiceNumber,
    item_company: itemCompany,
    items
  };
}

function parseAmazonOrderPdf(buffer, extractedLines = null) {
  const lines = (extractedLines || extractPdfTextLines(buffer))
    .filter(line =>
      !line.startsWith("https://") &&
      !line.startsWith("Page ") &&
      !["Back to top", "Conditions of Use", "Privacy Notice"].includes(line)
    );

  const orderPlacedIndex = lines.findIndex(line => /^Order placed$/i.test(line));
  const orderNumberIndex = lines.findIndex(line => /^Order #$/i.test(line));
  const inlineOrderDateLine = lines.find(line => /^Order placed\b/i.test(line));
  const dateOrdered = findAmazonOrderDate(lines) || (orderPlacedIndex >= 0
    ? parseAmazonDate(lines[orderPlacedIndex + 1])
    : parseAmazonDate(inlineOrderDateLine));
  const inlineOrderNumberLine = lines.find(line => /^Order\s*#/i.test(line));
  const orderNumber = findAmazonOrderNumber(lines) || (orderNumberIndex >= 0
    ? normalizeRequiredText(lines[orderNumberIndex + 1])
    : findInlineValue(inlineOrderNumberLine, /^Order\s*#\s*(.+)$/i));
  const invoiceItems = parseAmazonItemsOrderedSections(lines, dateOrdered, orderNumber);
  if (invoiceItems.items.length) return invoiceItems;

  const items = [];

  function pushAmazonItem(itemLines, supplier, expectedDeliveryDate, deliveredDate) {
    const itemName = itemLines.join(" ").replace(/\s+/g, " ").trim();
    if (!itemName) return;

    items.push({
      item_name: itemName,
      package_qty: 1,
      item_supplier: supplier || "Amazon",
      expected_delivery_date: expectedDeliveryDate || dateOrdered || todayIsoDate(),
      received_date: deliveredDate,
      received_location: deliveredDate ? "Imported PDF" : "",
      import_needs_delivery_date: expectedDeliveryDate ? 0 : 1
    });
  }

  for (let index = 0; index < lines.length; index += 1) {
    if (!isDeliveryStatusLine(lines[index])) continue;

    const expectedDeliveryDate = parseAmazonDeliveryDate(lines[index], dateOrdered);
    const deliveredDate = isDeliveredStatusLine(lines[index]) ? expectedDeliveryDate : "";
    const itemLines = [];
    let supplier = "Amazon";
    let cursor = index + 1;

    while (cursor < lines.length) {
      const line = lines[cursor];
      if (isDeliveryStatusLine(line)) break;
      if (/^Sold by:/i.test(line)) {
        const inlineSupplier = line.replace(/^Sold by:\s*/i, "").trim();
        supplier = inlineSupplier || normalizeRequiredText(lines[cursor + 1]) || supplier;
        pushAmazonItem(itemLines, supplier, expectedDeliveryDate, deliveredDate);
        itemLines.length = 0;
        supplier = "Amazon";
        cursor += 1;
        continue;
      }
      if (isAmazonItemNoiseLine(line)) {
        cursor += 1;
        continue;
      }
      itemLines.push(line);
      cursor += 1;
    }

    pushAmazonItem(itemLines, supplier, expectedDeliveryDate, deliveredDate);
  }

  const fallbackOrderDate = dateOrdered ||
    (items[0] && (items[0].received_date || items[0].expected_delivery_date)) ||
    todayIsoDate();

  const parsed = {
    date_ordered: fallbackOrderDate,
    order_number: orderNumber,
    item_company: orderNumber ? `Amazon Order ${orderNumber}` : "Amazon Order",
    items
  };

  if (parsed.items.length) return parsed;

  return parseGenericInvoicePdfLines(lines);
}

/* ---------- ORDERED ITEMS ---------- */
app.get("/ordered-items", (req, res) => {
  db.all(orderedItemsSelect(), [], (err, rows) => {
    if (err) return res.status(500).send(err.message);
    res.json(rows);
  });
});

function orderRequestsSelect() {
  return `
    SELECT
      id,
      request_date,
      requester_name,
      department,
      item_needed,
      qty_needed,
      suggested_retailer,
      ordered_item_id,
      ordered_at,
      CASE WHEN ordered_item_id IS NULL THEN 'In Process' ELSE 'Ordered' END AS status,
      created_at,
      updated_at
    FROM order_requests
    ORDER BY
      CASE WHEN ordered_item_id IS NULL THEN 0 ELSE 1 END,
      request_date DESC,
      id DESC
  `;
}

/* ---------- ORDER REQUESTS ---------- */
app.get("/order-requests", (req, res) => {
  db.all(orderRequestsSelect(), [], (err, rows) => {
    if (err) return res.status(500).send(err.message);
    res.json(rows);
  });
});

app.post("/order-requests", (req, res) => {
  const requestDate = normalizeRequiredText(req.body.request_date);
  const requesterName = normalizeRequiredText(req.body.requester_name);
  const department = normalizeRequiredText(req.body.department);
  const itemNeeded = normalizeRequiredText(req.body.item_needed);
  const suggestedRetailer = normalizeRequiredText(req.body.suggested_retailer);
  const qtyNeeded = Number(req.body.qty_needed);

  if (!isIsoDate(requestDate)) {
    return res.status(400).send("Valid request date is required");
  }

  if (!requesterName || !itemNeeded) {
    return res.status(400).send("Name and item needed are required");
  }

  if (!Number.isInteger(qtyNeeded) || qtyNeeded <= 0) {
    return res.status(400).send("QTY needed must be a whole number greater than zero");
  }

  db.run(
    `INSERT INTO order_requests (
       request_date,
       requester_name,
       department,
       item_needed,
       qty_needed,
       suggested_retailer,
       updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`,
    [requestDate, requesterName, department, itemNeeded, qtyNeeded, suggestedRetailer],
    function (err) {
      if (err) return res.status(500).send(err.message);
      res.status(201).json({ message: "Order request added", id: this.lastID });
    }
  );
});

app.put("/admin/order-requests/:id/order", (req, res) => {
  const requestId = req.params.id;
  const dateOrdered = normalizeRequiredText(req.body.date_ordered);
  const expectedDeliveryDate = normalizeRequiredText(req.body.expected_delivery_date);
  const retailer = normalizeRequiredText(req.body.retailer);
  const packageQty = Number(req.body.package_qty);
  const unitsPerPackageRaw = normalizeRequiredText(req.body.units_per_package);
  const unitsPerPackage = unitsPerPackageRaw ? Number(unitsPerPackageRaw) : null;

  if (!isIsoDate(dateOrdered) || !isIsoDate(expectedDeliveryDate)) {
    return res.status(400).send("Valid ordered and expected delivery dates are required");
  }

  if (!Number.isInteger(packageQty) || packageQty <= 0) {
    return res.status(400).send("Unit-package QTY ordered must be a whole number greater than zero");
  }

  if (unitsPerPackage !== null && (!Number.isInteger(unitsPerPackage) || unitsPerPackage < 0)) {
    return res.status(400).send("Units per package must be a whole number zero or greater");
  }

  if (!retailer) {
    return res.status(400).send("Retailer is required");
  }

  db.get("SELECT * FROM order_requests WHERE id = ?", [requestId], (selectErr, request) => {
    if (selectErr) return res.status(500).send(selectErr.message);
    if (!request) return res.status(404).send("Order request not found");
    if (request.ordered_item_id) return res.status(400).send("Order request is already marked ordered");

    db.run(
      `INSERT INTO ordered_items (
         date_ordered,
         expected_delivery_date,
         item_name,
         item_company,
         package_qty,
         units_per_package,
         item_supplier,
         department,
         request_id,
         requested_by,
         updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
      [
        dateOrdered,
        expectedDeliveryDate,
        request.item_needed,
        request.requester_name,
        packageQty,
        unitsPerPackage,
        retailer,
        request.department || "",
        request.id,
        request.requester_name
      ],
      function (insertErr) {
        if (insertErr) return res.status(500).send(insertErr.message);

        const orderedItemId = this.lastID;
        db.run(
          `UPDATE order_requests
           SET ordered_item_id = ?,
               ordered_at = datetime('now'),
               updated_at = datetime('now')
           WHERE id = ?`,
          [orderedItemId, request.id],
          updateErr => {
            if (updateErr) return res.status(500).send(updateErr.message);
            Promise.all([
              createDeliveryAddedAlert(orderedItemId),
              createDeliveryScheduledAlert(orderedItemId)
            ])
              .catch(alertErr => console.error("Could not create request ordered delivery alerts:", alertErr.message))
              .finally(() => {
                res.json({
                  message: "Order request marked ordered",
                  ordered_item_id: orderedItemId
                });
              });
          }
        );
      }
    );
  });
});

app.post(["/admin/ordered-items", "/ordered-items"], async (req, res) => {
  const dateOrdered = normalizeRequiredText(req.body.date_ordered);
  const expectedDeliveryDate = normalizeRequiredText(req.body.expected_delivery_date);
  const itemCompany = normalizeRequiredText(req.body.item_company) || "Manual Entry";
  const itemSupplier = normalizeRequiredText(req.body.item_supplier);
  const department = normalizeRequiredText(req.body.department);
  const items = Array.isArray(req.body.items)
    ? req.body.items.map(item => ({
        itemName: normalizeRequiredText(item && item.item_name),
        packageQty: Number(item && item.package_qty)
      }))
    : [{
        itemName: normalizeRequiredText(req.body.item_name),
        packageQty: Number(req.body.package_qty)
      }];

  if (!isIsoDate(dateOrdered) || !isIsoDate(expectedDeliveryDate)) {
    return res.status(400).send("Valid ordered and expected delivery dates are required");
  }

  if (!itemSupplier || !department) {
    return res.status(400).send("Supplier and department are required");
  }

  if (!items.length || items.some(item => !item.itemName)) {
    return res.status(400).send("Item name, supplier, and department are required");
  }

  if (items.some(item => !Number.isInteger(item.packageQty) || item.packageQty < 0)) {
    return res.status(400).send("Package QTY must be a whole number zero or greater");
  }

  const insertSql =
    `INSERT INTO ordered_items (
       date_ordered,
       expected_delivery_date,
       item_name,
       item_company,
       package_qty,
       item_supplier,
       department,
       updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`;

  try {
    const ids = await withTransaction(async transaction => {
      const insertedIds = [];

      for (const item of items) {
        const result = await runSql(insertSql, [
          dateOrdered,
          expectedDeliveryDate,
          item.itemName,
          itemCompany,
          item.packageQty,
          itemSupplier,
          department
        ], transaction);
        insertedIds.push(result.lastID);
      }

      return insertedIds;
    });

    res.status(201).json({ message: "Ordered delivery added", ids });
    // The order is committed. Notification delivery must not hold up its save response.
    Promise.all(ids.map(id => Promise.all([
      createDeliveryAddedAlert(id), createDeliveryScheduledAlert(id)
    ]))).catch(err => console.error("Could not create ordered delivery alerts:", err.message));

  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.put("/ordered-items/:id", (req, res) => {
  const itemId = Number(req.params.id);
  const dateOrdered = normalizeRequiredText(req.body.date_ordered);
  const expectedDeliveryDate = normalizeRequiredText(req.body.expected_delivery_date);
  const itemName = normalizeRequiredText(req.body.item_name);
  const itemCompany = normalizeRequiredText(req.body.item_company) || "Manual Entry";
  const itemSupplier = normalizeRequiredText(req.body.item_supplier);
  const department = normalizeRequiredText(req.body.department);
  const packageQty = Number(req.body.package_qty);
  const unitsPerPackageRaw = normalizeRequiredText(req.body.units_per_package);
  const unitsPerPackage = unitsPerPackageRaw ? Number(unitsPerPackageRaw) : null;

  if (!Number.isInteger(itemId) || itemId <= 0) {
    return res.status(400).send("Valid ordered item id is required");
  }

  if (!isIsoDate(dateOrdered) || !isIsoDate(expectedDeliveryDate)) {
    return res.status(400).send("Valid ordered and expected delivery dates are required");
  }

  if (!itemName || !itemSupplier || !department) {
    return res.status(400).send("Item name, supplier, and department are required");
  }

  if (!Number.isInteger(packageQty) || packageQty < 0) {
    return res.status(400).send("Package QTY must be a whole number zero or greater");
  }

  if (unitsPerPackage !== null && (!Number.isInteger(unitsPerPackage) || unitsPerPackage < 0)) {
    return res.status(400).send("Units per package must be a whole number zero or greater");
  }

  db.run(
    `UPDATE ordered_items
     SET received_by = CASE WHEN ? THEN ? ELSE received_by END,
         date_ordered = ?,
         expected_delivery_date = ?,
         import_needs_delivery_date = 0,
         item_name = ?,
         item_company = ?,
         package_qty = ?,
         units_per_package = ?,
         item_supplier = ?,
         department = ?,
         updated_at = datetime('now')
     WHERE id = ?`,
    [
      Object.prototype.hasOwnProperty.call(req.body, "received_by") ? 1 : 0,
      normalizeOptionalText(req.body.received_by, 200) || null,
      dateOrdered,
      expectedDeliveryDate,
      itemName,
      itemCompany,
      packageQty,
      unitsPerPackage,
      itemSupplier,
      department,
      itemId
    ],
    function (err) {
      if (err) return res.status(500).send(err.message);
      if (this.changes === 0) return res.status(404).send("Ordered item not found");
      res.json({ message: "Ordered item updated" });
    }
  );
});

app.put("/ordered-items/:id/expected-date", (req, res) => {
  const itemId = Number(req.params.id);
  const expectedDeliveryDate = normalizeRequiredText(req.body.expected_delivery_date);

  if (!Number.isInteger(itemId) || itemId <= 0) {
    return res.status(400).send("Valid ordered item id is required");
  }

  if (!isIsoDate(expectedDeliveryDate)) {
    return res.status(400).send("Valid expected delivery date is required");
  }

  db.run(
    `UPDATE ordered_items
     SET expected_delivery_date = ?,
         import_needs_delivery_date = 0,
         updated_at = datetime('now')
     WHERE id = ?`,
    [expectedDeliveryDate, itemId],
    function (err) {
      if (err) return res.status(500).send(err.message);
      if (this.changes === 0) return res.status(404).send("Ordered item not found");
      createDeliveryScheduledAlert(itemId)
        .catch(alertErr => console.error("Could not create delivery scheduled alert:", alertErr.message))
        .finally(() => {
          res.json({ message: "Expected delivery date updated" });
        });
    }
  );
});

async function importOrderedItemsPdf(req, res) {
  const department = normalizeRequiredText(req.query.department || req.headers["x-order-department"]);

  if (!department) {
    return res.status(400).send("Department is required for imported order items");
  }

  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).send("Upload a PDF order details file");
  }

  let parsed;
  try {
    const { readOrderPdfLines, parseWebstaurantOrder } = require("./server/order-pdf");
    let lines = extractPdfTextLines(req.body);
    if (!lines.length || lines.some(line => /webstaurant\s*store/i.test(line))) {
      lines = await readOrderPdfLines(req.body);
    }
    parsed = parseWebstaurantOrder(lines, parseAmazonDate) || parseAmazonOrderPdf(req.body, lines);
  } catch (err) {
    return res.status(400).send("Could not read this order PDF: " + err.message);
  }
  if (!isIsoDate(parsed.date_ordered) || !parsed.items.length) {
    return res.status(400).send("Could not find ordered items in this PDF");
  }

  const insertSql =
    `INSERT INTO ordered_items (
       date_ordered,
       expected_delivery_date,
       item_name,
       item_company,
       package_qty,
       units_per_package,
       item_supplier,
       department,
       received_date,
       received_location,
       import_needs_delivery_date,
       updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`;

  try {
    const itemCompany = parsed.item_company || (parsed.order_number ? `Amazon Order ${parsed.order_number}` : "Imported PDF");
    const ids = await withTransaction(async transaction => {
      const insertedIds = [];

      for (const item of parsed.items) {
        const needsDeliveryDate = item.import_needs_delivery_date ? 1 : 0;
        const receivedDate = isIsoDate(item.received_date) ? item.received_date : null;
        const result = await runSql(insertSql, [
          parsed.date_ordered,
          item.expected_delivery_date,
          item.item_name,
          itemCompany,
          item.package_qty,
          item.units_per_package || 1,
          item.item_supplier,
          department,
          receivedDate,
          receivedDate ? item.received_location || "Imported PDF" : null,
          needsDeliveryDate
        ], transaction);
        insertedIds.push(result.lastID);
      }

      return insertedIds;
    });

    await Promise.all(ids.map((id, index) => {
      const item = parsed.items[index];
      if (!item || item.received_date) return Promise.resolve();
      const needsDeliveryDate = Boolean(item.import_needs_delivery_date);
      const alerts = [createDeliveryAddedAlert(id, { needsDeliveryDate })];
      if (!needsDeliveryDate) alerts.push(createDeliveryScheduledAlert(id));
      return Promise.all(alerts)
        .catch(alertErr => console.error("Could not create imported delivery alerts:", alertErr.message));
    }));

    res.status(201).json({
      message: "Order PDF imported",
      ids,
      date_ordered: parsed.date_ordered,
      order_number: parsed.order_number,
      needs_delivery_date: parsed.items.filter(item => item.import_needs_delivery_date).length,
      received: parsed.items.filter(item => item.received_date).length,
      items: parsed.items
    });
  } catch (err) {
    res.status(500).send(err.message);
  }
}

app.post("/ordered-items/import-pdf", express.raw({ type: "application/pdf", limit: "10mb" }), importOrderedItemsPdf);
app.post("/admin/ordered-items/import-pdf", express.raw({ type: "application/pdf", limit: "10mb" }), importOrderedItemsPdf);

app.get("/admin/production-needs/latest", async (req, res) => {
  try {
    const rows = await allSql(`
      SELECT file_name, generated_at, payload, uploaded_at
      FROM production_needs_reports
      WHERE id = 1
    `);
    const report = rows[0];
    if (!report) {
      return res.json({ items: [], file_name: "", generated_at: "", uploaded_at: "" });
    }

    let parsedPayload;
    try {
      parsedPayload = JSON.parse(report.payload || "{}");
    } catch (err) {
      parsedPayload = {};
    }

    res.json({
      ...parsedPayload,
      items: Array.isArray(parsedPayload.items) ? parsedPayload.items : [],
      file_name: report.file_name || "",
      generated_at: report.generated_at || parsedPayload.generated_at || "",
      uploaded_at: report.uploaded_at || ""
    });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.post("/admin/production-needs/import-pdf", express.raw({ type: "application/pdf", limit: "10mb" }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).send("Upload a production needs PDF");
  }

  const parsed = parseProductionNeedsPdf(req.body);
  if (!parsed.items.length) {
    return res.status(400).send("Could not find production needs rows in this PDF");
  }

  const fileName = normalizeRequiredText(req.headers["x-production-needs-file-name"]);
  const payload = JSON.stringify(parsed);

  try {
    await runSql(`
      INSERT INTO production_needs_reports (id, file_name, generated_at, payload, uploaded_at)
      VALUES (1, ?, ?, ?, datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        file_name = excluded.file_name,
        generated_at = excluded.generated_at,
        payload = excluded.payload,
        uploaded_at = excluded.uploaded_at
    `, [fileName, parsed.generated_at || "", payload]);

    res.json({
      ...parsed,
      file_name: fileName,
      uploaded_at: new Date().toISOString()
    });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.post("/ordered-items/received", async (req, res) => {
  const dateOrdered = normalizeRequiredText(req.body.date_ordered);
  const expectedDeliveryDate = normalizeRequiredText(req.body.expected_delivery_date);
  const receivedDate = normalizeRequiredText(req.body.received_date);
  const receivedTime = normalizeRequiredText(req.body.received_time);
  const itemSupplier = normalizeRequiredText(req.body.item_supplier);
  const department = normalizeRequiredText(req.body.department);
  const receivedLocation = normalizeRequiredText(req.body.received_location);
  if (!isIsoDate(dateOrdered) || !isIsoDate(expectedDeliveryDate) || !isIsoDate(receivedDate)) return res.status(400).send("Valid ordered, expected delivery, and received dates are required");
  if (receivedTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(receivedTime)) return res.status(400).send("Received time must use HH:MM format");
  if (!itemSupplier || !department || !receivedLocation) return res.status(400).send("Supplier, department, and received location are required");
  let images, items;
  try {
    images = normalizeOrderedItemImages(req.body);
    const rawItems = Array.isArray(req.body.items) ? req.body.items : [req.body];
    if (!rawItems.length || rawItems.length > 200) throw new Error("Enter between 1 and 200 items");
    items = rawItems.map(item => {
      if (!item || !normalizeRequiredText(item.item_name)) throw new Error("Every item needs a description");
      const quantity = Number(item.package_qty);
      if (item.package_qty === '' || item.package_qty == null || !Number.isInteger(quantity) || quantity < 0) throw new Error("Every item needs a whole-number package quantity of zero or greater");
      return { name: normalizeRequiredText(item.item_name), quantity, units: inventory.count(item.units_per_package, true) };
    });
  } catch (err) { return res.status(400).send(err.message); }
  try {
    const company = normalizeRequiredText(req.body.item_company) || "Manual Received Entry";
    const ids = await withTransaction(async transaction => {
      const ids = [];
      for (const item of items) {
        const result = await runSql(`INSERT INTO ordered_items (
          date_ordered, expected_delivery_date, item_name, item_company, package_qty, units_per_package,
          item_supplier, department, requested_by, received_date, received_by, received_time,
          received_location, received_notes, received_image_1, received_image_2, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
        [dateOrdered, expectedDeliveryDate, item.name, company, item.quantity, item.units,
          itemSupplier, department, company, receivedDate, normalizeOptionalText(req.body.received_by, 200) || null,
          receivedTime || null, receivedLocation, normalizeOptionalText(req.body.received_notes) || null, images[0], images[1]], transaction);
        ids.push(result.lastID);
      }
      return ids;
    });
    res.status(201).json({ message: "Received items added", id: ids[0], ids });
  } catch (err) { res.status(500).send(err.message); }
});

app.put("/ordered-items/:id/receive", (req, res) => {
  const receivedDate = normalizeRequiredText(req.body.received_date);
  const receivedTime = normalizeRequiredText(req.body.received_time);
  const receivedLocation = normalizeRequiredText(req.body.received_location);
  const receivedNotes = normalizeOptionalText(req.body.received_notes);
  let unitsPerPackage;
  try { unitsPerPackage = inventory.count(req.body.units_per_package, true); }
  catch (err) { return res.status(400).send(err.message); }
  const hasUnits = Object.prototype.hasOwnProperty.call(req.body, "units_per_package");
  let receivedImages;

  try {
    receivedImages = normalizeOrderedItemImages(req.body);
  } catch (err) {
    return res.status(err.statusCode || 400).send(err.message);
  }

  if (!isIsoDate(receivedDate)) {
    return res.status(400).send("Valid received date is required");
  }

  if (receivedTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(receivedTime)) {
    return res.status(400).send("Received time must use HH:MM format");
  }

  if (!receivedLocation) {
    return res.status(400).send("Received location is required");
  }

  db.run(
    `UPDATE ordered_items
     SET units_per_package = CASE WHEN ? THEN ? ELSE units_per_package END,
         received_by = CASE WHEN ? THEN ? ELSE received_by END,
         received_date = ?,
         received_time = ?,
         received_location = ?,
         received_notes = ?,
         received_image_1 = ?,
         received_image_2 = ?,
         import_needs_delivery_date = 0,
         updated_at = datetime('now')
     WHERE id = ?`,
    [hasUnits ? 1 : 0, unitsPerPackage, Object.prototype.hasOwnProperty.call(req.body, "received_by") ? 1 : 0, normalizeOptionalText(req.body.received_by, 200) || null, receivedDate, receivedTime || null, receivedLocation, receivedNotes || null, receivedImages[0], receivedImages[1], req.params.id],
    function (err) {
      if (err) return res.status(500).send(err.message);
      if (this.changes === 0) return res.status(404).send("Ordered item not found");
      res.json({ message: "Ordered item received" });
    }
  );
});

app.put("/ordered-items/:id/undo-receive", (req, res) => {
  db.run(
    `UPDATE ordered_items
     SET received_date = NULL,
         received_by = NULL,
         received_time = NULL,
         received_location = NULL,
         received_notes = NULL,
         received_image_1 = NULL,
         received_image_2 = NULL,
         updated_at = datetime('now')
     WHERE id = ?`,
    [req.params.id],
    function (err) {
      if (err) return res.status(500).send(err.message);
      if (this.changes === 0) return res.status(404).send("Ordered item not found");
      res.json({ message: "Ordered item moved back to expected deliveries" });
    }
  );
});

app.delete("/ordered-items/:id", async (req, res) => {
  const itemId = Number(req.params.id);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    return res.status(400).send("Valid ordered item id is required");
  }

  try {
    await withTransaction(async transaction => {
      const rows = await allSql("SELECT request_id FROM ordered_items WHERE id = ?", [itemId], transaction);
      if (!rows.length) {
        const err = new Error("Ordered item not found");
        err.statusCode = 404;
        throw err;
      }

      await runSql("DELETE FROM ordered_items WHERE id = ?", [itemId], transaction);

      const requestId = Number(rows[0].request_id);
      if (Number.isInteger(requestId) && requestId > 0) {
        await runSql(`
          UPDATE order_requests
          SET ordered_item_id = NULL,
              ordered_at = NULL,
              updated_at = datetime('now')
          WHERE id = ? AND ordered_item_id = ?
        `, [requestId, itemId], transaction);
      }
    });

    res.json({ message: "Ordered item deleted" });
  } catch (err) {
    res.status(err.statusCode || 500).send(err.message);
  }
});

/* ---------- START TIMER ---------- */
app.post("/start", async (req, res) => {
  const { item_id, task_id, employee, work_date } = req.body;
  const dispensaryName = normalizeRequiredText(req.body.dispensary_name);

  if (!employee || !work_date) {
    return res.status(400).send("Employee and date are required");
  }

  if (req.body.production_session_id) {
    try {
      res.json(await productionEvidence.startDetailed({ item_id, task_id, employee, work_date, dispensaryName,
        production_session_id: req.body.production_session_id, production_request_id: req.body.production_request_id }));
    } catch (error) {
      if (!error.status) console.error("Linked task timer:", error.message);
      res.status(error.status || 500).send(error.status ? error.message : "Could not start the linked Task Timer.");
    }
    return;
  }
  db.run(
    `INSERT INTO time_logs (item_id, task_id, employee, work_date, start_time, paused_seconds, dispensary_name)
     VALUES (?, ?, ?, ?, datetime('now'), 0, ?)`,
    [item_id || null, task_id || null, employee, work_date, dispensaryName || null],
    function (err) {
      if (err) {
        console.error(err);
        return res.status(500).send(err.message);
      }

      db.get(
        `SELECT id AS log_id,
                start_time,
                strftime('%s', start_time) AS start_epoch
         FROM time_logs
         WHERE id = ?`,
        [this.lastID],
        (selectErr, row) => {
          if (selectErr) {
            console.error(selectErr);
            return res.status(500).send(selectErr.message);
          }

          res.json(row);
        }
      );
    }
  );
});

function timerStateSelect(whereClause) {
  return `
    SELECT
      l.id AS log_id,
      l.item_id,
      l.task_id,
      l.employee,
      l.work_date,
      l.start_time,
      l.end_time,
      l.duration_seconds,
      COALESCE(l.paused_seconds, 0) AS paused_seconds,
      l.pause_started_at,
      COALESCE(l.dispensary_name, '') AS dispensary_name,
      COALESCE(l.notes, '') AS notes,
      l.quantity,
      strftime('%s', l.start_time) AS start_epoch,
      strftime('%s', l.pause_started_at) AS pause_started_epoch,
      CASE
        WHEN l.end_time IS NOT NULL THEN COALESCE(l.duration_seconds, 0)
        WHEN l.pause_started_at IS NOT NULL THEN
          strftime('%s', l.pause_started_at) - strftime('%s', l.start_time) - COALESCE(l.paused_seconds, 0)
        ELSE
          strftime('%s', 'now') - strftime('%s', l.start_time) - COALESCE(l.paused_seconds, 0)
      END AS elapsed_seconds,
      COALESCE(i.name, 'Unknown Item') AS item,
      COALESCE(t.name, 'Unknown Task') AS task
    FROM time_logs l
    LEFT JOIN items i ON i.id = l.item_id
    LEFT JOIN tasks t ON t.id = l.task_id
    ${whereClause}
  `;
}

/* ---------- TIMER STATE ---------- */
app.get("/timer-state/:id", (req, res) => {
  db.get(timerStateSelect("WHERE l.id = ?"), [req.params.id], (err, row) => {
    if (err) return res.status(500).send(err.message);
    if (!row) return res.status(404).send("Timer not found");

    res.json(row);
  });
});

app.get("/active-timer", (req, res) => {
  const { employee, work_date } = req.query;

  if (!employee || !work_date) {
    return res.status(400).send("Employee and date are required");
  }

  db.get(
    timerStateSelect(`
      WHERE l.employee = ?
      AND l.work_date = ?
      AND l.quantity IS NULL
      ORDER BY l.id DESC
      LIMIT 1
    `),
    [employee, work_date],
    (err, row) => {
      if (err) return res.status(500).send(err.message);
      if (!row) return res.status(204).end();

      res.json(row);
    }
  );
});

/* ---------- PAUSE TIMER ---------- */
app.post("/pause", (req, res) => {
  const { log_id } = req.body;

  if (!log_id) {
    return res.status(400).send("Missing log_id");
  }

  db.get(timerStateSelect("WHERE l.id = ?"), [log_id], (stateErr, current) => {
    if (stateErr) return res.status(500).send(stateErr.message);
    if (!current) return res.status(404).send("Timer not found");
    if (current.end_time) return res.status(400).send("Timer is already stopped");
    if (current.pause_started_at) return res.status(400).send("Timer is already paused");

    db.run(
      `UPDATE time_logs
       SET pause_started_at = datetime('now')
       WHERE id = ?
       AND end_time IS NULL
       AND pause_started_at IS NULL`,
      [log_id],
      err => {
        if (err) return res.status(500).send(err.message);

        db.get(timerStateSelect("WHERE l.id = ?"), [log_id], (selectErr, row) => {
          if (selectErr) return res.status(500).send(selectErr.message);
          if (!row || !row.pause_started_at) {
            return res.status(400).send("Timer could not be paused");
          }
          res.json(row);
        });
      }
    );
  });
});

function secondsSinceNowSql(columnName) {
  return `strftime('%s','now') - strftime('%s', ${columnName})`;
}

function resumeTimer(logId, res) {
  db.get(timerStateSelect("WHERE l.id = ?"), [logId], (stateErr, current) => {
    if (stateErr) return res.status(500).send(stateErr.message);
    if (!current) return res.status(404).send("Timer not found");
    if (current.end_time) return res.status(400).send("Timer is already stopped");
    if (!current.pause_started_at) return res.status(400).send("Timer is not paused");

    db.run(
      `UPDATE time_logs
       SET paused_seconds = COALESCE(paused_seconds, 0) + ${secondsSinceNowSql("pause_started_at")},
           pause_started_at = NULL
       WHERE id = ?
       AND end_time IS NULL
       AND pause_started_at IS NOT NULL`,
      [logId],
      err => {
        if (err) return res.status(500).send(err.message);

        db.get(timerStateSelect("WHERE l.id = ?"), [logId], (selectErr, row) => {
          if (selectErr) return res.status(500).send(selectErr.message);
          if (!row || row.pause_started_at) {
            return res.status(400).send("Timer could not be resumed");
          }
          res.json(row);
        });
      }
    );
  });
}

/* ---------- RESUME TIMER ---------- */
app.post("/resume", (req, res) => {
  const { log_id } = req.body;

  if (!log_id) {
    return res.status(400).send("Missing log_id");
  }

  resumeTimer(log_id, res);
});

/* ---------- LEGACY RESUME TIMER ---------- */
app.post("/restart", (req, res) => {
  const { log_id } = req.body;

  if (!log_id) {
    return res.status(400).send("Missing log_id");
  }

  resumeTimer(log_id, res);
});

/* ---------- STOP TIMER ---------- */
app.post("/stop", (req, res) => {
  const { log_id } = req.body;

  if (!log_id) {
    return res.status(400).send("Missing log_id");
  }

  db.run(
    `UPDATE time_logs
     SET end_time = datetime('now'),
         duration_seconds =
           CASE
             WHEN pause_started_at IS NOT NULL THEN
               strftime('%s', pause_started_at) - strftime('%s', start_time) - COALESCE(paused_seconds, 0)
             ELSE
               strftime('%s','now') - strftime('%s', start_time) - COALESCE(paused_seconds, 0)
           END,
         pause_started_at = NULL
     WHERE id = ?
     AND end_time IS NULL`,
    [log_id],
    function (err) {
      if (err) return res.status(500).send(err.message);

      if (this.changes === 0) {
        return res.status(400).send("Timer already stopped or invalid log_id");
      }

      db.get(
        `SELECT id AS log_id, duration_seconds
         FROM time_logs
         WHERE id = ?`,
        [log_id],
        (selectErr, row) => {
          if (selectErr) return res.status(500).send(selectErr.message);
          res.json({ message: "Stopped", ...row });
        }
      );
    }
  );
});

/* ---------- UPDATE QTY ---------- */
app.post("/update-qty", (req, res) => {
  let { log_id, item_id, task_id, quantity } = req.body;
  const dispensaryName = normalizeRequiredText(req.body.dispensary_name);
  const notes = normalizeRequiredText(req.body.notes);

  if (!log_id) {
    return res.status(400).send("Missing log_id");
  }

  item_id = Number(item_id);
  task_id = Number(task_id);

  if (!Number.isInteger(item_id) || !Number.isInteger(task_id) || item_id <= 0 || task_id <= 0) {
    return res.status(400).send("Item and task are required");
  }

  quantity = parseInt(quantity);
  if (!Number.isInteger(quantity) || quantity < 0) {
    return res.status(400).send("Invalid quantity");
  }

  db.run(
    `UPDATE time_logs
     SET item_id = ?,
         task_id = ?,
         quantity = ?,
         dispensary_name = ?,
         notes = ?
     WHERE id = ?
     AND end_time IS NOT NULL`,
    [item_id, task_id, quantity, dispensaryName || null, notes || null, log_id],
    function (err) {
      if (err) return res.status(500).send(err.message);

      if (this.changes === 0) {
        return res.status(400).send("Stop timer before setting quantity");
      }

      res.json({ message: "Quantity updated" });
    }
  );
});

app.delete("/entries/:id", (req, res) => {
  db.run(
    `DELETE FROM time_logs
     WHERE id = ?
     AND end_time IS NOT NULL`,
    [req.params.id],
    function (err) {
      if (err) return res.status(500).send(err.message);

      if (this.changes === 0) {
        return res.status(404).send("Completed entry not found");
      }

      res.json({ message: "Entry deleted" });
    }
  );
});

app.get("/admin/flagged-entries", (req, res) => {
  db.all(`
    SELECT
      l.id AS log_id,
      l.item_id,
      l.task_id,
      COALESCE(l.dispensary_name, '') AS dispensary_name,
      COALESCE(l.notes, '') AS notes,
      COALESCE(i.name, 'Unknown Item') AS item,
      COALESCE(t.name, 'Unknown Task') AS task,
      l.employee,
      l.work_date,
      COALESCE(l.quantity, 0) AS quantity,
      COALESCE(l.duration_seconds, 0) AS duration_seconds,
      COALESCE(t.seconds_per_unit_alert_level, 0) AS seconds_per_unit_alert_level,
      l.concern_dismissed_at,
      COALESCE(l.concern_notes, '') AS concern_notes,
      CASE
        WHEN COALESCE(l.quantity, 0) = 0 THEN 0
        ELSE (COALESCE(l.duration_seconds, 0) * 1.0) / COALESCE(l.quantity, 0)
      END AS sec_per_unit
    FROM time_logs l
    LEFT JOIN items i ON i.id = l.item_id
    LEFT JOIN tasks t ON t.id = l.task_id
    WHERE l.end_time IS NOT NULL
    AND l.concern_dismissed_at IS NULL
    ORDER BY l.work_date DESC, l.id DESC
  `, [], (err, rows) => {
    if (err) return res.status(500).send(err.message);
    res.json(rows
      .map(row => {
        return {
          ...row,
          flag_reason: getEntryAlertReason(row)
        };
      })
      .filter(row => row.flag_reason));
  });
});

app.get("/admin/concern-entries", (req, res) => {
  db.all(`
    SELECT
      l.id AS log_id,
      l.item_id,
      l.task_id,
      COALESCE(l.dispensary_name, '') AS dispensary_name,
      COALESCE(l.notes, '') AS notes,
      COALESCE(i.name, 'Unknown Item') AS item,
      COALESCE(t.name, 'Unknown Task') AS task,
      l.employee,
      l.work_date,
      COALESCE(l.quantity, 0) AS quantity,
      COALESCE(l.duration_seconds, 0) AS duration_seconds,
      COALESCE(t.seconds_per_unit_alert_level, 0) AS seconds_per_unit_alert_level,
      l.concern_dismissed_at,
      COALESCE(l.concern_notes, '') AS concern_notes,
      CASE
        WHEN COALESCE(task_rates.total_quantity, 0) = 0 THEN NULL
        ELSE task_rates.total_duration_seconds * 1.0 / task_rates.total_quantity
      END AS task_average_seconds_per_unit,
      CASE
        WHEN COALESCE(l.quantity, 0) = 0 THEN 0
        ELSE (COALESCE(l.duration_seconds, 0) * 1.0) / COALESCE(l.quantity, 0)
      END AS sec_per_unit
    FROM time_logs l
    LEFT JOIN items i ON i.id = l.item_id
    LEFT JOIN tasks t ON t.id = l.task_id
    LEFT JOIN (
      SELECT
        task_id,
        SUM(COALESCE(duration_seconds, 0)) AS total_duration_seconds,
        SUM(COALESCE(quantity, 0)) AS total_quantity
      FROM time_logs
      WHERE end_time IS NOT NULL
      GROUP BY task_id
    ) task_rates ON task_rates.task_id = l.task_id
    WHERE l.end_time IS NOT NULL
    AND l.concern_dismissed_at IS NOT NULL
    ORDER BY l.concern_dismissed_at DESC, l.work_date DESC, l.id DESC
  `, [], (err, rows) => {
    if (err) return res.status(500).send(err.message);
    res.json(rows.map(row => ({
      ...row,
      flag_reason: getEntryAlertReason(row)
    })));
  });
});

app.post("/admin/entries/:id/concern", (req, res) => {
  db.run(
    `UPDATE time_logs
     SET concern_dismissed_at = COALESCE(concern_dismissed_at, datetime('now')),
         concern_notes = COALESCE(concern_notes, '')
     WHERE id = ?
     AND end_time IS NOT NULL`,
    [req.params.id],
    function (err) {
      if (err) return res.status(500).send(err.message);

      if (this.changes === 0) {
        return res.status(404).send("Completed entry not found");
      }

      res.json({ message: "Entry moved to concerns" });
    }
  );
});

app.delete("/admin/entries/:id/concern", (req, res) => {
  db.run(
    `UPDATE time_logs
     SET concern_dismissed_at = NULL
     WHERE id = ?
     AND end_time IS NOT NULL
     AND concern_dismissed_at IS NOT NULL`,
    [req.params.id],
    function (err) {
      if (err) return res.status(500).send(err.message);

      if (this.changes === 0) {
        return res.status(404).send("Entry of concern not found");
      }

      res.json({ message: "Concern dismissal undone" });
    }
  );
});

app.put("/admin/entries/:id/concern-notes", (req, res) => {
  const notes = String(req.body.notes || "").trim();

  db.run(
    `UPDATE time_logs
     SET concern_notes = ?
     WHERE id = ?
     AND end_time IS NOT NULL
     AND concern_dismissed_at IS NOT NULL`,
    [notes, req.params.id],
    function (err) {
      if (err) return res.status(500).send(err.message);

      if (this.changes === 0) {
        return res.status(404).send("Entry of concern not found");
      }

      res.json({ message: "Concern notes updated" });
    }
  );
});

/* ---------- ADMIN ENTRIES ---------- */
app.get("/admin/entries", (req, res) => {
  db.all(`
    SELECT
      l.id AS log_id,
      l.item_id,
      l.task_id,
      COALESCE(l.dispensary_name, '') AS dispensary_name,
      COALESCE(l.notes, '') AS notes,
      COALESCE(i.name, 'Unknown Item') AS item,
      COALESCE(t.name, 'Unknown Task') AS task,
      l.employee,
      l.work_date,
      CASE
        WHEN l.work_date < '2026-05-21' THEN 'test data'
        ELSE 'live'
      END AS data_status,
      COALESCE(l.quantity, 0) AS quantity,
      COALESCE(l.duration_seconds, 0) AS duration_seconds,
      CASE
        WHEN COALESCE(l.quantity, 0) = 0 THEN 0
        ELSE COALESCE(l.duration_seconds, 0) / COALESCE(l.quantity, 0)
      END AS sec_per_unit
    FROM time_logs l
    LEFT JOIN items i ON i.id = l.item_id
    LEFT JOIN tasks t ON t.id = l.task_id
    WHERE l.end_time IS NOT NULL
    ORDER BY l.work_date DESC, l.id DESC
  `, [], (err, rows) => {
    if (err) return res.status(500).send(err.message);
    res.json(rows);
  });
});

function normalizeRateLookupName(value) {
  return normalizeRequiredText(value).replace(/\s+/g, " ").toLowerCase();
}

function findItemTaskRateGroup(itemName, taskName) {
  const itemKey = normalizeRateLookupName(itemName);
  const taskKey = normalizeRateLookupName(taskName);

  return itemTaskRateGroups.find(group =>
    group.itemNames.some(name => normalizeRateLookupName(name) === itemKey) &&
    group.taskNames.some(name => normalizeRateLookupName(name) === taskKey)
  ) || null;
}

function makeSqlPlaceholders(values) {
  return values.map(() => "?").join(", ");
}

app.get("/admin/item-task-rate", async (req, res) => {
  const itemName = normalizeRequiredText(req.query.item);
  const taskName = normalizeRequiredText(req.query.task);

  if (!itemName || !taskName) {
    return res.status(400).send("Item and task are required");
  }

  const rateGroup = findItemTaskRateGroup(itemName, taskName);
  const rateItemNames = rateGroup ? rateGroup.itemNames : [itemName];
  const rateTaskNames = [taskName];

  try {
    const rows = await allSql(`
      SELECT
        SUM(COALESCE(l.quantity, 0)) AS total_qty,
        SUM(COALESCE(l.duration_seconds, 0)) AS total_time
      FROM time_logs l
      LEFT JOIN items i ON i.id = l.item_id
      LEFT JOIN tasks t ON t.id = l.task_id
      WHERE l.end_time IS NOT NULL
        AND COALESCE(l.quantity, 0) > 0
        AND COALESCE(l.duration_seconds, 0) > 0
        AND i.name IN (${makeSqlPlaceholders(rateItemNames)})
        AND t.name IN (${makeSqlPlaceholders(rateTaskNames)})
    `, [...rateItemNames, ...rateTaskNames]);
    const row = rows[0];

    const totalQty = Number(row && row.total_qty) || 0;
    const totalTime = Number(row && row.total_time) || 0;
    let unitsPerHour = totalTime ? (totalQty / totalTime) * 3600 : 0;
    let rateProvenance=unitsPerHour>0?{source:'local_historical_task',origin:identity?.code,value:totalTime/totalQty,label:'Local measured'}:null;
    if(!unitsPerHour){
      const [products,tasks,rates]=await Promise.all([allSql('SELECT id FROM items WHERE name=?',[itemName]),allSql('SELECT id FROM tasks WHERE name=?',[taskName]),productionRequirements.planningTaskRates()]);
      if(products.length===1&&tasks.length===1){rateProvenance=rates.find(row=>row.itemId===products[0].id&&row.taskId===tasks[0].id)?.rate||null;
        if(rateProvenance)unitsPerHour=3600/rateProvenance.value;}
    }

    res.json({
      item: itemName,
      task: taskName,
      total_qty: totalQty,
      total_time: totalTime,
      units_per_hour: unitsPerHour,
      rate_provenance:rateProvenance,
      rate_group: rateGroup ? {
        name: rateGroup.name,
        items: rateItemNames,
        task: taskName,
        eligible_tasks: rateGroup.taskNames
      } : null
    });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.put("/admin/entries/:id", (req, res) => {
  const { employee, work_date } = req.body;
  let { item_id, task_id } = req.body;
  let { quantity, duration_seconds } = req.body;
  const dispensaryName = normalizeRequiredText(req.body.dispensary_name);
  const notes = normalizeRequiredText(req.body.notes);

  if (!employee || !work_date || !item_id || !task_id) {
    return res.status(400).send("Employee, date, item, and task are required");
  }

  item_id = Number(item_id);
  task_id = Number(task_id);
  quantity = Number(quantity);
  duration_seconds = Number(duration_seconds);

  if (!Number.isInteger(item_id) || !Number.isInteger(task_id)) {
    return res.status(400).send("Invalid item or task");
  }

  if (!Number.isInteger(quantity) || quantity < 0) {
    return res.status(400).send("Quantity must be a whole number zero or greater");
  }

  if (!Number.isInteger(duration_seconds) || duration_seconds < 0) {
    return res.status(400).send("Time must be a whole number zero or greater");
  }

  db.run(
    `UPDATE time_logs
     SET item_id = ?,
         task_id = ?,
         employee = ?,
         work_date = ?,
         quantity = ?,
         duration_seconds = ?,
         dispensary_name = ?,
         notes = ?
     WHERE id = ?
     AND end_time IS NOT NULL`,
    [item_id, task_id, employee, work_date, quantity, duration_seconds, dispensaryName || null, notes || null, req.params.id],
    function (err) {
      if (err) return res.status(500).send(err.message);

      if (this.changes === 0) {
        return res.status(404).send("Completed entry not found");
      }

      res.json({ message: "Entry updated" });
    }
  );
});

app.delete("/admin/entries/:id", (req, res) => {
  db.run(
    `DELETE FROM time_logs
     WHERE id = ?
     AND end_time IS NOT NULL`,
    [req.params.id],
    function (err) {
      if (err) return res.status(500).send(err.message);

      if (this.changes === 0) {
        return res.status(404).send("Completed entry not found");
      }

      res.json({ message: "Entry deleted" });
    }
  );
});

app.get("/admin/database-status", async (req, res) => {
  try {
    const [entryCountRows, incompleteRows] = await Promise.all([
      allSql("SELECT COUNT(*) AS count FROM time_logs"),
      allSql("SELECT COUNT(*) AS count FROM time_logs WHERE quantity IS NULL")
    ]);

    res.json({
      database: { provider: db.info?.provider || "unknown", label: db.info?.label },
      time_logs: Number(entryCountRows[0] && entryCountRows[0].count) || 0,
      incomplete_time_logs: Number(incompleteRows[0] && incompleteRows[0].count) || 0
    });
  } catch (err) {
    res.status(500).send("Could not load database status.");
  }
});

/* ---------- LOGS (DEBUG) ---------- */
app.get("/logs", (req, res) => {
  db.all("SELECT * FROM time_logs", [], (err, rows) => {
    if (err) return res.status(500).send(err.message);
    res.json(rows);
  });
});

 /* ---------- REPORT (FIXED) ---------- */
app.get("/report", (req, res) => {
  db.all(`
    SELECT 
      COALESCE(i.name, 'Unknown Item') AS item,
      COALESCE(t.name, 'Unknown Task') AS task,
      l.employee,
      l.work_date,
      CASE
        WHEN l.work_date < '2026-05-21' THEN 'test data'
        ELSE 'live'
      END AS data_status,
      SUM(COALESCE(l.quantity, 0)) AS total_qty,
      SUM(COALESCE(l.duration_seconds, 0)) AS total_time,
      CASE 
        WHEN SUM(COALESCE(l.quantity, 0)) = 0 THEN 0
        ELSE SUM(COALESCE(l.duration_seconds, 0)) / SUM(COALESCE(l.quantity, 0))
      END AS sec_per_unit
    FROM time_logs l
    LEFT JOIN items i ON i.id = l.item_id
    LEFT JOIN tasks t ON t.id = l.task_id
    GROUP BY l.employee, l.work_date, i.name, t.name
    ORDER BY l.work_date DESC
  `, [], (err, rows) => {
    if (err) {
      console.error("REPORT ERROR:", err);
      return res.status(500).send(err.message);
    }

    res.json(rows);
  });
});

inventory.register(app);
storageOrganization.register(app);
storageStock.register(app);
bulkInventory.register(app);
currentPackages.register(app, express.raw({ type: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream"], limit: "14mb" }), requireAdminAccessRoute, hasAdminAccess);

// Shared storage endpoints are available to signed-in users and administrators.
app.get("/storage-locations", async (req, res) => {
  try {
    if(req.query.view!=='current') await runSql(`INSERT OR IGNORE INTO storage_locations (name)
      SELECT DISTINCT trim(received_location) FROM ordered_items
      WHERE received_date IS NOT NULL AND trim(coalesce(received_location, '')) <> ''`);
    const locations = await allSql("SELECT * FROM storage_locations WHERE deleted = 0 ORDER BY id");
    const items = await allSql(`SELECT s.id, s.location_id, s.item_name, s.quantity, s.unit,
      s.notes, s.placed_at, 'manual' AS source, s.units_per_package, s.standard_item_id,
      standard.name AS standard_item_name, s.item_name AS original_description, '' AS original_supplier
      FROM storage_items s LEFT JOIN standard_items standard ON standard.id = s.standard_item_id
      UNION ALL
      SELECT o.id, l.id, o.item_name, coalesce(q.quantity, o.package_qty), 'packages',
      o.received_notes, o.received_date, 'delivery',
      CASE WHEN q.ordered_item_id IS NOT NULL THEN q.units_per_package ELSE o.units_per_package END,
      a.standard_item_id, standard.name, o.original_description, o.original_supplier FROM ordered_items o
      LEFT JOIN storage_delivery_placements p ON p.ordered_item_id = o.id
      LEFT JOIN storage_delivery_quantities q ON q.ordered_item_id = o.id
      LEFT JOIN item_aliases a ON a.vendor_key = lower(trim(o.original_supplier)) AND a.description_key = lower(trim(o.original_description))
      LEFT JOIN standard_items standard ON standard.id = a.standard_item_id
      JOIN storage_locations l ON (CASE WHEN p.ordered_item_id IS NOT NULL
        THEN l.id = p.location_id ELSE l.name = trim(o.received_location) COLLATE NOCASE END)
      WHERE o.received_date IS NOT NULL AND l.deleted = 0 ORDER BY placed_at DESC`);
    const organized = await storageStock.enrich(await storageOrganization.enrich(items));
    res.json(locations.map(location => ({ ...location, items: organized.filter(item => item.location_id === location.id) })));
  } catch (err) { res.status(500).json({ message: "Unable to load storage locations" }); }
});
app.post("/storage-locations", async (req, res) => {
  const name = typeof req.body.name === "string" ? req.body.name.trim() : "";
  if (!name || name.length > 120) return res.status(400).json({ message: "Location name must contain 1–120 characters" });
  try {
    await runSql("INSERT OR IGNORE INTO storage_locations (name) VALUES (?)", [name]);
    await runSql("UPDATE storage_locations SET deleted = 0 WHERE name = ? COLLATE NOCASE", [name]);
    const rows = await allSql("SELECT * FROM storage_locations WHERE name = ? COLLATE NOCASE", [name]);
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ message: "Unable to add location" }); }
});
app.post("/storage-items", async (req, res) => {
  try {
    const result = await storageOrganization.addItems(req.body);
    res.status(201).json(result);
  } catch (err) { res.status(err.status || 500).json({message:err.status ? err.message : "Unable to add items"}); }

});

// A null delivery placement removes only its current storage listing, preserving receipt history.
app.post("/storage-items/:source/:id/:action", async (req, res) => {
  const { source, action } = req.params;
  const id = Number(req.params.id);
  const destination = req.body.location_id;
  if (!["manual", "delivery"].includes(source) || !["move", "delete"].includes(action) ||
      !Number.isSafeInteger(id) || id <= 0 || (action === "move" && !Number.isSafeInteger(destination))) {
    return res.status(400).json({ message: "Invalid item or destination" });
  }
  try {
    await withTransaction(async tx => {
      if (action === "move" && !await getSql("SELECT id FROM storage_locations WHERE id = ? AND deleted = 0", [destination], tx)) {
        throw Object.assign(new Error("Destination location does not exist"), { status: 400 });
      }
      const item = await getSql(source === "manual" ? "SELECT id FROM storage_items WHERE id = ?" :
        "SELECT id FROM ordered_items WHERE id = ? AND received_date IS NOT NULL", [id], tx);
      if (!item) throw Object.assign(new Error("Item no longer exists"), { status: 404 });
      if (source === "delivery") {
        await runSql(`INSERT INTO storage_delivery_placements (ordered_item_id, location_id) VALUES (?, ?)
          ON CONFLICT(ordered_item_id) DO UPDATE SET location_id = excluded.location_id`,
          [id, action === "move" ? destination : null], tx);
      } else if (action === "move") {
        await runSql("UPDATE storage_items SET location_id = ? WHERE id = ?", [destination, id], tx);
      } else {
        await runSql("DELETE FROM storage_items WHERE id = ?", [id], tx);
      }
    });
    res.json({ message: action === "move" ? "Item moved" : "Item removed" });
  } catch (err) { res.status(err.status || 500).json({ message: err.status ? err.message : "Unable to update item" }); }
});
app.post("/storage-locations/:id/delete", async (req, res) => {
  const id = Number(req.params.id);
  const destination = req.body.location_id || null;
  if (!Number.isSafeInteger(id) || id <= 0 || (destination !== null && (!Number.isSafeInteger(destination) || destination === id))) {
    return res.status(400).json({ message: "Choose a different destination" });
  }
  try {
    await withTransaction(async tx => {
      const location = await getSql("SELECT * FROM storage_locations WHERE id = ? AND deleted = 0", [id], tx);
      if (!location) throw Object.assign(new Error("Location no longer exists"), { status: 404 });
      if (destination !== null && !await getSql("SELECT id FROM storage_locations WHERE id = ? AND deleted = 0", [destination], tx)) {
        throw Object.assign(new Error("Destination location does not exist"), { status: 400 });
      }
      const manual = await allSql("SELECT id FROM storage_items WHERE location_id = ?", [id], tx);
      const deliveries = await allSql(`SELECT o.id FROM ordered_items o
        LEFT JOIN storage_delivery_placements p ON p.ordered_item_id = o.id
        WHERE o.received_date IS NOT NULL AND
          ((p.ordered_item_id IS NULL AND trim(o.received_location) = ? COLLATE NOCASE)
          OR (p.ordered_item_id IS NOT NULL AND p.location_id = ?))`, [location.name, id], tx);
      if ((manual.length || deliveries.length) && destination === null) {
        throw Object.assign(new Error("This room contains items. Choose a destination or remove its items first."), { status: 409 });
      }
      if (destination !== null) {
        await runSql("UPDATE storage_items SET location_id = ? WHERE location_id = ?", [destination, id], tx);
        for (const item of deliveries) {
          await runSql(`INSERT INTO storage_delivery_placements (ordered_item_id, location_id) VALUES (?, ?)
            ON CONFLICT(ordered_item_id) DO UPDATE SET location_id = excluded.location_id`, [item.id, destination], tx);
        }
      }
      await runSql("UPDATE storage_locations SET deleted = 1 WHERE id = ?", [id], tx);
    });
    res.json({ message: "Location deleted" });
  } catch (err) { res.status(err.status || 500).json({ message: err.status ? err.message : "Unable to delete location" }); }
});

app.get("/admin/shared-schedule",async (req,res)=>{
  if(!requireAdminAccessRoute(req,res))return;
  try {res.set("Cache-Control","no-store").json(sharedSchedule?await sharedSchedule.status():{enabled:false});}
  catch {res.status(503).json({message:"Shared schedule status unavailable"});}
});

const dailyLaborOverview=require("./server/daily-labor-overview")({
  capacity:productionCapacity,outstanding:outstandingProduction,labor:productionLabor,location:identity?.code ?? null
});
app.get("/daily-labor-overview",async (_req,res)=>{
  res.set("Cache-Control","no-store");
  try { res.json(await dailyLaborOverview()); }
  catch(error) {
    console.error("Daily labor overview unavailable:",error.message);
    res.status(503).json({message:"Daily labor overview is temporarily unavailable."});
  }
});

app.get("/admin/operations-overview/:section", async (req, res) => {
  if (!requireAdminAccessRoute(req, res)) return;
  res.set("Cache-Control", "no-store");
  const now = new Date();
  const today = require("./server/production-labor").centralDay(now);
  let read;
  switch (req.params.section) {
    case "production": read = () => outstandingProduction.operationsSummary(today); break;
    case "activity": read = () => productionLabor.operationsActivity(today); break;
    case "capacity": read = async () => {
      const { days: [day] } = await productionCapacity.dashboard(today, today);
      const { generated, scheduled, creditedForecast, available, driving, scheduledWorking, availabilityComplete, demandComplete,
        capacity, warnings } = day;
      return { generated, scheduled, creditedForecast, available, driving, scheduledWorking, availabilityComplete, demandComplete, capacity, warnings };
    }; break;
    case "publication": read = async () => ({
      ...(sharedSchedule ? await sharedSchedule.status() : { enabled: false }),
      ...(hasSeparateCalendarDb ? { checklistAudit:await checklistConfirmations.status() } : {})
    }); break;
    default: return res.status(404).json({ message: "Unknown overview section." });
  }
  try {
    res.json({ date: today, readAt: now.toISOString(), data: await read() });
  } catch (error) {
    console.error("Operations overview source unavailable:", req.params.section, error.message);
    res.status(503).json({ date: today, message: "This section is temporarily unavailable." });
  }
});

/* ---------- START SERVER ---------- */
initializeDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log("Running on port " + PORT);
      dropboxDelivery?.start();
      let running = false;
      async function checkActivityAlerts() {
        if (running) return;
        running = true;
        try { await activityAlerts.check(); }
        catch (err) { console.warn("Could not check activity alerts:", err.message); }
        finally { running = false; }
      }
      if(sharedSchedule) {
        const publish=()=>sharedSchedule.flush().catch(error=>console.warn("Shared schedule remains pending:",error.code||"publication failed"));
        publish();
        setInterval(publish,2500).unref();
      }
      if(hasSeparateCalendarDb) {
        const synchronizeChecklist=()=>checklistConfirmations.flush().catch(error=>
          console.warn("Checklist audit synchronization remains pending:",error.code || "audit write failed"));
        synchronizeChecklist();
        setInterval(synchronizeChecklist,2500).unref();
      }
      checkActivityAlerts();
      setInterval(checkActivityAlerts, 60_000).unref();
    });
  })
  .catch(err => {
    console.error("DATABASE INITIALIZATION ERROR:", err.message);
    process.exit(1);
  });
