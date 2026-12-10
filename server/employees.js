const defaults = require("./default-employees.json");
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const cleanName = value => typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
function employeeId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw fail("Invalid employee choice.");
  return id;
}
module.exports = function createEmployees({ runSql, allSql, withTransaction }) {
  return {
    async initialize() {
      await runSql(`CREATE TABLE IF NOT EXISTS employee_choices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        active INTEGER NOT NULL DEFAULT 1
      )`);
      await runSql(`CREATE TABLE IF NOT EXISTS employee_name_aliases (
        name TEXT PRIMARY KEY COLLATE NOCASE, employee_id INTEGER NOT NULL REFERENCES employee_choices(id)
      )`);
      for (const name of defaults) {
        await runSql(`INSERT OR IGNORE INTO employee_choices (name) SELECT ?
          WHERE NOT EXISTS (SELECT 1 FROM employee_name_aliases WHERE name = ?)`, [name, name]);
      }
    },
    list(includeRetired = false) {
      return allSql(`SELECT id, name, active FROM employee_choices
        ${includeRetired ? "" : "WHERE active = 1"} ORDER BY active DESC, name COLLATE NOCASE`);
    },
    async add(value) {
      const name = cleanName(value);
      if (!name || name.length > 100) throw fail("Enter an employee name of 1–100 characters.");
      await runSql(`INSERT OR IGNORE INTO employee_choices (name) SELECT ?
        WHERE NOT EXISTS (SELECT 1 FROM employee_name_aliases WHERE name = ?)`, [name, name]);
      const [current] = await allSql("SELECT active FROM employee_choices WHERE name = ?", [name]);
      if (!current?.active) throw fail("This name belongs to a retired employee or is reserved as a former name. Review the roster before reusing it.", 409);
    },
    async rename(value, rawName) {
      const id = employeeId(value);
      const name = cleanName(rawName);
      if (!name || name.length > 100) throw fail("Enter a valid employee name of 1–100 characters.");
      await withTransaction(async tx => {
        const [current] = await allSql("SELECT id, name FROM employee_choices WHERE id = ? AND active = 1", [id], tx);
        if (!current) throw fail("Employee choice no longer exists. Refresh the list.", 404);
        const owners = await allSql(`SELECT id AS employee_id FROM employee_choices WHERE name = ?
          UNION SELECT employee_id FROM employee_name_aliases WHERE name = ?`, [name, name], tx);
        if (owners.some(owner => owner.employee_id !== id)) throw fail("That name is already associated with another employee record.", 409);
        if (current.name.toLowerCase() !== name.toLowerCase()) {
          await runSql("INSERT OR IGNORE INTO employee_name_aliases(name, employee_id) VALUES (?, ?)", [current.name, id], tx);
        }
        await runSql("UPDATE employee_choices SET name = ? WHERE id = ?", [name, id], tx);
      });
    },
    async remove(value) {
      await runSql("UPDATE employee_choices SET active = 0 WHERE id = ?", [employeeId(value)]);
    },
    async reactivate(value) {
      const result = await runSql("UPDATE employee_choices SET active = 1 WHERE id = ?", [employeeId(value)]);
      if (!result.changes) throw fail("Employee choice no longer exists.", 404);
    }
  };
};
