window.newProductionRequestId = () => {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
};

(() => {
  const body = document.body;
  const nav = document.getElementById("appNavigation");
  const home = document.getElementById("appNavigationHome");
  const drawer = document.querySelector(".app-nav-dialog");
  const menu = document.querySelector(".app-menu-button");
  const close = nav.querySelector(".app-close-navigation");
  const sectionLabel = document.querySelector("[data-current-section]");
  const mobile = matchMedia("(max-width: 820px)");
  if (body.dataset.appLocation === "IL") {
    const tools = nav.querySelector("[data-tools-group]");
    if (tools) {
      nav.querySelector(".app-nav-single-tool .tabs").append(tools.querySelector('[data-section="phCalculator"]'));
      tools.hidden = true;
    }
  }
  const buttons = [...nav.querySelectorAll("[data-section]")];
  const activeKey = () => buttons.find(button => button.hasAttribute("aria-current"))?.dataset.section;
  const defaultKey = body.dataset.appShell === "admin" ? "overview" : "tracker";
  const previousOrigin = { IL: "https://manufacturing-tracker.onrender.com", NY: "https://manufacturing-tracker-ny.onrender.com" };
  let restoring = false;
  let activeRoute;

  function sectionRoute(key, context) {
    const params = new URLSearchParams({ section: key });
    if (key === "productionLabor" && ["review", "running", "paused", "today"].includes(context?.status)) params.set("status", context.status);
    if (key === "review" && context?.queue === "attribution") params.set("queue", context.queue);
    if (["productionRequirements","itemTasks","historicalLaborCalculator","productionReadiness"].includes(key)) {
      for(const name of ["itemId","product"])if(context?.[name])params.set(name,context[name]);
    }
    if (key === "batches" && context?.batchId)params.set("batchId",context.batchId);
    if (key === "laborEstimateHistory") {
      for(const name of ['recordId','itemId','product','batchId'])if(context?.[name])params.set(name,context[name]);
      if(context?.pendingOnly)params.set('pending','true');
    }
    return "#" + params;
  }

  function setActive(key, context) {
    for (const button of buttons) {
      const active = button.dataset.section === key;
      button.classList.toggle("active", active);
      if (active) {
        button.setAttribute("aria-current", "page");
        for (let group = button.closest("details"); group; group = group.parentElement.closest("details")) {
          group.open = true;
        }
        sectionLabel.textContent = button.textContent.trim();
      } else {
        button.removeAttribute("aria-current");
      }
    }
    activeRoute = sectionRoute(key, context);
    if (!restoring && activeKey() === key && location.hash !== activeRoute) {
      history.pushState(null, "", activeRoute);
    }
  }
  window.ApplicationShell = { setActive, restoreSection };

  function syncMenu() {
    menu.setAttribute("aria-expanded", String(mobile.matches ? drawer.open : !body.classList.contains("app-nav-collapsed")));
  }

  function openSection(key, context) {
    if (!buttons.some(button => button.dataset.section === key)) return;
    if (body.dataset.appShell === "admin") return window.showAdminTab(key, context);
    else window.showTab(key);
  }

  function restoreSection() {
    const hash = location.hash;
    const legacyPackageLink = body.dataset.appShell === "admin" &&
      new URLSearchParams(location.search).get("tab") === "current-packages";
    const params = new URLSearchParams(hash.slice(1));
    const section = params.get("section") || hash.slice(1);
    const candidate = body.dataset.appShell === "admin" && section === "labor" ? "productionLabor" : section;
    const context = { status: params.get("status"), queue: params.get("queue"),recordId:params.get('recordId'),itemId:params.get('itemId'),product:params.get('product'),batchId:params.get('batchId'),pendingOnly:params.get('pending')==='true' };
    const key = buttons.some(button => button.dataset.section === candidate) ? candidate : legacyPackageLink ? "activeSkus" : defaultKey;
    restoring = true;
    try {
      if (sectionRoute(key, context) !== activeRoute) return openSection(key, context);
    } finally {
      restoring = false;
    }
  }

  for (const button of buttons) button.addEventListener("click", () => {
    if (sectionRoute(button.dataset.section) !== activeRoute) openSection(button.dataset.section);
    if (drawer.open) drawer.close();
  });
  window.addEventListener("popstate", restoreSection);
  window.addEventListener("hashchange", restoreSection);
  menu.addEventListener("click", () => {
    if (mobile.matches) {
      drawer.append(nav);
      drawer.showModal();
      close.focus();
    } else {
      body.classList.toggle("app-nav-collapsed");
    }
    syncMenu();
  });
  close.addEventListener("click", () => drawer.close());
  drawer.addEventListener("click", event => { if (event.target === drawer) drawer.close(); });
  drawer.addEventListener("close", () => {
    home.append(nav);
    syncMenu();
    menu.focus();
  });
  mobile.addEventListener("change", () => {
    if (drawer.open) drawer.close();
    syncMenu();
  });

  const regionButtons = [...nav.querySelectorAll("[data-connected-region]")];
  function showRegion(region) {
    for (const button of regionButtons) button.setAttribute("aria-pressed", String(button.dataset.connectedRegion === region));
    for (const group of nav.querySelectorAll("[data-connected-links]")) group.hidden = group.dataset.connectedLinks !== region;
  }
  for (const button of regionButtons) button.addEventListener("click", () => showRegion(button.dataset.connectedRegion));
  showRegion(body.dataset.appLocation);

  const switchLink = document.querySelector("[data-app-switch]");
  const code = body.dataset.appLocation;
  const destination = code === "IL" ? "NY" : code === "NY" ? "IL" : null;
  if (destination) {
    switchLink.href = previousOrigin[destination];
    switchLink.textContent = "Switch to " + (destination === "NY" ? "New York" : "Illinois") + " Manufacturing Tracker";
    switchLink.hidden = false;
  }
  const touched = new WeakSet();
  function recordEdit(event) {
    if (event.target.closest("input,select,textarea,[contenteditable]")) touched.add(event.target);
  }
  document.addEventListener("input", recordEdit);
  document.addEventListener("change", recordEdit);
  function confirmDeparture(event) {
    const link = event.currentTarget;
    if (new URL(link.href).origin === location.origin) return;
    const timer = typeof ProductionTracking !== "undefined" ? ProductionTracking.departureStatus?.() : null;
    const detailed = typeof loadPendingTimer === "function" ? loadPendingTimer() : null;
    const edited = [...document.querySelectorAll("input,select,textarea,[contenteditable]")].some(element => touched.has(element));
    const detailMayExist = detailed || (typeof currentLogId !== "undefined" && currentLogId);
    const message = timer === "active" || detailMayExist
      ? "A production session or detailed timer is active or awaiting confirmation. It will stay in this Manufacturing Tracker."
      : "This page cannot confirm that every timer is stopped. Any running timer will stay in this Manufacturing Tracker.";
    if (!window.confirm(message + (edited ? " Recent changes on this page may be unsaved." : "") + " Switch applications?")) {
      event.preventDefault();
    }
  }
  switchLink.addEventListener("click", confirmDeparture);
  for (const link of nav.querySelectorAll(".app-connected a")) {
    if (Object.values(previousOrigin).includes(new URL(link.href).origin)) link.addEventListener("click", confirmDeparture);
  }
  if (!code) document.querySelectorAll(".pwa-install-button").forEach(button => { button.hidden = true; });

  if (body.dataset.appShell !== "admin") {
    restoring = true;
    setActive(defaultKey);
    restoring = false;
    restoreSection();
  }
  syncMenu();
})();
