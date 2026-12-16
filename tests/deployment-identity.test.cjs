const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveDeployment, locations } = require("../server/deployment-identity");

function fixture(code, calendarHost, authority) {
  const origin = locations[code].origin;
  const primaryHost = `fixture-${code.toLowerCase()}.example.test`;
  const serviceId = code === "IL" ? "srv-fixtureil" : "srv-fixtureny";
  return {
    RENDER: "true", RENDER_SERVICE_ID: serviceId, RENDER_EXTERNAL_URL: origin,
    APP_LOCATION: code, CALENDAR_AUTHORITY: authority,
    APP_DEPLOYMENT_BINDING: JSON.stringify({ location: code, origin, serviceId, primaryHost, calendarHost }),
    TURSO_DATABASE_URL: `libsql://${primaryHost}`,
    TURSO_CALENDAR_URL: calendarHost ? `libsql://${calendarHost}` : undefined
  };
}

test("Render identities validate against independent bindings under primary and legacy authority", () => {
  assert.equal(resolveDeployment(fixture("IL", "fixture-shared-il.example.test", "primary")), locations.IL);
  assert.equal(resolveDeployment(fixture("NY", "fixture-shared-ny.example.test")), locations.NY);
  assert.equal(resolveDeployment(fixture("NY", null, "legacy")), locations.NY);
  assert.throws(() => resolveDeployment(fixture("NY", null, "primary")), /Database destinations/);
});

test("local previews have explicit branding or remain unverified", () => {
  assert.equal(resolveDeployment({}), null);
  assert.equal(resolveDeployment({ APP_LOCATION: "IL" }).label, "Tracker IL");
  assert.equal(resolveDeployment({ APP_LOCATION: "NY" }).accent, "#047857");
  assert.throws(() => resolveDeployment({ APP_LOCATION: "ny" }), /APP_LOCATION/);
});

test("production rejects missing, invalid and contradictory Render bindings", () => {
  const env = fixture("NY", null);
  for (const changes of [
    { APP_LOCATION: undefined }, { APP_LOCATION: "other" }, { APP_LOCATION: "IL" },
    { APP_DEPLOYMENT_BINDING: undefined }, { RENDER_SERVICE_ID: "srv-other" },
    { RENDER_EXTERNAL_URL: locations.IL.origin }
  ]) assert.throws(() => resolveDeployment({ ...env, ...changes }), /APP_LOCATION|deployment binding/);
});

test("production rejects swapped, cross-location, missing and ambiguous destinations", () => {
  const env = fixture("IL", "fixture-shared-il.example.test", "primary");
  for (const changes of [
    { TURSO_DATABASE_URL: undefined }, { TURSO_CALENDAR_URL: undefined },
    { TURSO_DATABASE_URL: env.TURSO_CALENDAR_URL, TURSO_CALENDAR_URL: env.TURSO_DATABASE_URL },
    { TURSO_DATABASE_URL: "libsql://fixture-ny.example.test" },
    { TURSO_CALENDAR_URL: "libsql://fixture-shared-ny.example.test" },
    { TURSO_DATABASE_URL: env.TURSO_DATABASE_URL + "/unexpected" },
    { TURSO_CALENDAR_URL: env.TURSO_DATABASE_URL }
  ]) assert.throws(() => resolveDeployment({ ...env, ...changes }), /^Error: Database destinations do not match the approved deployment binding\.$/);
});

test("a hosted identity failure occurs before the database module loads a provider", () => {
  const { spawnSync } = require("node:child_process");
  const result = spawnSync(process.execPath, ["-e", `
    const Module = require("module");
    const original = Module._load;
    Module._load = function(name, ...args) {
      if (["@libsql/client", "sqlite3"].includes(name)) throw new Error("database provider loaded");
      return original.call(this, name, ...args);
    };
    require("./db");
  `], { encoding: "utf8", env: { PATH: process.env.PATH, NODE_ENV: "production", APP_LOCATION: "invalid" } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Production requires APP_LOCATION/);
  assert.doesNotMatch(result.stderr, /Error: database provider loaded/);
});

test("service worker upgrade clears only its stale caches and leaves protected routes on the network", async () => {
  const { readFileSync } = require("node:fs");
  const vm = require("node:vm");
  const handlers = {};
  const deleted = [];
  const origin = "https://manufacturing-tracker.onrender.com";
  vm.runInNewContext(readFileSync("public/service-worker.js", "utf8"), {
    URL,
    self: { location: { origin }, clients: { claim: () => {} }, addEventListener: (name, handler) => { handlers[name] = handler; } },
    caches: {
      keys: async () => ["production-tracker-static-v11", "production-tracker-static-v12", "another-app"],
      delete: async name => deleted.push(name)
    },
    fetch: () => new Promise(() => {})
  });
  let activation;
  handlers.activate({ waitUntil: promise => { activation = promise; } });
  await activation;
  assert.deepEqual(deleted, ["production-tracker-static-v11"]);
  for (const pathname of ["/", "/admin.html", "/access.html", "/manifest.json", "/schedule", "/admin/shared-schedule"]) {
    handlers.fetch({
      request: { method: "GET", url: origin + pathname },
      respondWith: () => assert.fail("Protected or identity-specific route was intercepted: " + pathname)
    });
  }
  handlers.fetch({
    request: { method: "GET", url: "https://manufacturing-tracker-ny.onrender.com/app.js" },
    respondWith: () => assert.fail("Request from another deployment was intercepted")
  });
  let intercepted = false;
  handlers.fetch({ request: { method: "GET", url: origin + "/app.js" }, respondWith: () => { intercepted = true; } });
  assert.equal(intercepted, true);
});
