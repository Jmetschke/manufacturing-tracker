const locations = Object.freeze({
  IL: Object.freeze({ code: "IL", name: "Illinois", accent: "#1D4ED8", label: "Tracker IL", origin: "https://manufacturing-tracker.onrender.com" }),
  NY: Object.freeze({ code: "NY", name: "New York", accent: "#047857", label: "Tracker NY", origin: "https://manufacturing-tracker-ny.onrender.com" })
});

function databaseHost(value) {
  try {
    const url = new URL(value);
    if (!["libsql:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.port || url.search || url.hash || !["", "/"].includes(url.pathname)) return null;
    return url.hostname;
  } catch {
    return null;
  }
}

function resolveDeployment(env) {
  const location = Object.hasOwn(locations, env.APP_LOCATION) ? locations[env.APP_LOCATION] : null;
  const production = env.NODE_ENV === "production" || Boolean(env.RENDER);
  if (!production) {
    if (env.APP_LOCATION !== undefined && !location) throw new Error("APP_LOCATION must be IL or NY.");
    return location;
  }

  if (!location) throw new Error("Production requires APP_LOCATION=IL or NY.");
  let binding;
  try { binding = JSON.parse(env.APP_DEPLOYMENT_BINDING); } catch {}
  if (!binding || binding.location !== location.code || binding.origin !== location.origin ||
      typeof binding.serviceId !== "string" || !/^srv-[a-z0-9]+$/.test(binding.serviceId) ||
      binding.serviceId !== env.RENDER_SERVICE_ID || env.RENDER_EXTERNAL_URL !== location.origin) {
    throw new Error("Render service does not match the approved deployment binding.");
  }
  const primaryHost = databaseHost(env.TURSO_DATABASE_URL);
  const sharedHost = env.TURSO_CALENDAR_URL ? databaseHost(env.TURSO_CALENDAR_URL) : null;
  if (!primaryHost || primaryHost !== binding.primaryHost ||
      !Object.hasOwn(binding, "calendarHost") || sharedHost !== binding.calendarHost ||
      Boolean(env.TURSO_CALENDAR_URL) !== Boolean(binding.calendarHost) ||
      (sharedHost && sharedHost === primaryHost) ||
      (env.CALENDAR_AUTHORITY === "primary" && !sharedHost)) {
    throw new Error("Database destinations do not match the approved deployment binding.");
  }
  return location;
}

module.exports = { locations, resolveDeployment };
