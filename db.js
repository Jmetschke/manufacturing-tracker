const fs = require("fs");
const path = require("path");

function loadEnvFile() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;

  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  lines.forEach(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;

    const equalsIndex = trimmed.indexOf("=");
    if (equalsIndex === -1) return;

    const key = trimmed.slice(0, equalsIndex).trim();
    let value = trimmed.slice(equalsIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (!process.env[key]) {
      process.env[key] = value;
    }
  });
}

function normalizeValue(value) {
  if (typeof value !== "bigint") return value;

  if (
    value <= BigInt(Number.MAX_SAFE_INTEGER) &&
    value >= BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    return Number(value);
  }

  return value.toString();
}

function normalizeRow(row) {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, normalizeValue(value)])
  );
}

function createTursoDatabase(url, authToken, label = "Turso") {
  const { createClient } = require("@libsql/client");
  const client = createClient({ url, authToken });
  const info = {
    provider: "turso",
    label,
    url
  };

  console.log(`Connected to ${label} database:`, url);

  return {
    info,

    async transaction(mode = "write") {
      const transaction = await client.transaction(mode);

      return {
        info,

        run(sql, params = [], callback = () => {}) {
          transaction.execute({ sql, args: params })
            .then(result => {
              const context = {
                lastID: normalizeValue(result.lastInsertRowid),
                changes: Number(result.rowsAffected || 0)
              };

              callback.call(context, null);
            })
            .catch(err => callback(err));
        },

        all(sql, params = [], callback = () => {}) {
          transaction.execute({ sql, args: params })
            .then(result => callback(null, result.rows.map(normalizeRow)))
            .catch(err => callback(err));
        },

        get(sql, params = [], callback = () => {}) {
          transaction.execute({ sql, args: params })
            .then(result => {
              const row = result.rows[0] ? normalizeRow(result.rows[0]) : undefined;
              callback(null, row);
            })
            .catch(err => callback(err));
        },

        commit() {
          return transaction.commit();
        },

        rollback() {
          return transaction.rollback();
        }
      };
    },

    run(sql, params = [], callback = () => {}) {
      client.execute({ sql, args: params })
        .then(result => {
          const context = {
            lastID: normalizeValue(result.lastInsertRowid),
            changes: Number(result.rowsAffected || 0)
          };

          callback.call(context, null);
        })
        .catch(err => callback(err));
    },

    all(sql, params = [], callback = () => {}) {
      client.execute({ sql, args: params })
        .then(result => callback(null, result.rows.map(normalizeRow)))
        .catch(err => callback(err));
    },

    get(sql, params = [], callback = () => {}) {
      client.execute({ sql, args: params })
        .then(result => {
          const row = result.rows[0] ? normalizeRow(result.rows[0]) : undefined;
          callback(null, row);
        })
        .catch(err => callback(err));
    }
  };
}

function createLocalDatabase(fileName = "database.sqlite", label = "local SQLite") {
  const sqlite3 = require("sqlite3").verbose();
  const dataDir = path.join(__dirname, "data");

  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir);
  }

  const dbPath = path.join(dataDir, fileName);
  const info = {
    provider: "sqlite",
    label,
    path: dbPath
  };

  const database = new sqlite3.Database(dbPath, err => {
    if (err) {
      console.error("DATABASE OPEN ERROR:", err.message);
    } else {
      console.log(`Connected to ${label} database:`, dbPath);
    }
  });

  database.info = info;
  return database;
}

loadEnvFile();

// Validate the deployment before creating either database client.
const deploymentIdentity = require("./server/deployment-identity").resolveDeployment(process.env);

const tursoUrl = process.env.TURSO_DATABASE_URL;
const tursoToken = process.env.TURSO_DATABASE_TOKEN;
const tursoCalendarUrl = process.env.TURSO_CALENDAR_URL;
const tursoCalendarToken = process.env.TURSO_CALENDAR_TOKEN;
const isProductionRuntime = process.env.NODE_ENV === "production" || Boolean(process.env.RENDER);
const allowLocalSqlite = process.env.ALLOW_LOCAL_SQLITE === "true";

if (isProductionRuntime && (!tursoUrl || !tursoToken)) {
  throw new Error(
    "TURSO_DATABASE_URL and TURSO_DATABASE_TOKEN are required in production. " +
    "Refusing to start with local SQLite so production entry data is not lost."
  );
}

if ((!tursoUrl || !tursoToken) && !allowLocalSqlite) {
  throw new Error(
    "TURSO_DATABASE_URL and TURSO_DATABASE_TOKEN are required. " +
    "Set ALLOW_LOCAL_SQLITE=true only for local/offline development."
  );
}

if (Boolean(tursoCalendarUrl) !== Boolean(tursoCalendarToken)) {
  throw new Error("Set both TURSO_CALENDAR_URL and TURSO_CALENDAR_TOKEN, or leave both unset.");
}

const mainDb = tursoUrl && tursoToken
  ? createTursoDatabase(tursoUrl, tursoToken, "Turso primary")
  : createLocalDatabase("database.sqlite", "local SQLite primary");

const calendarDb = tursoCalendarUrl && tursoCalendarToken
  ? createTursoDatabase(tursoCalendarUrl, tursoCalendarToken, "Turso calendar")
  : mainDb;

if (!tursoCalendarUrl || !tursoCalendarToken) {
  console.log("TURSO_CALENDAR_URL/TURSO_CALENDAR_TOKEN not set; calendar data uses the primary database.");
}

module.exports = mainDb;
module.exports.main = mainDb;
module.exports.calendar = calendarDb;
module.exports.deploymentIdentity = deploymentIdentity;
