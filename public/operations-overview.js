const OperationsOverview = (() => {
  const panel = document.getElementById("operationsOverviewPanel");
  const dateLabel = panel.querySelector("[data-operations-date]");
  const refresh = panel.querySelector("[data-operations-refresh]");
  const sections = Object.fromEntries([...panel.querySelectorAll("[data-operations]")].map(node => [node.dataset.operations, node]));
  const units = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
  const hours = value => value == null ? "Unknown" : units.format(value) + " h";
  const percent = value => value == null ? "Unavailable" : units.format(value * 100) + "%";
  const display = value => String(value).replaceAll("_", " ");
  let generation = 0;

  function node(tag, text) {
    const el = document.createElement(tag);
    el.textContent = text;
    return el;
  }
  function values(rows) {
    const el = document.createElement("dl");
    el.className = "operations-values";
    for (const [label, value] of rows) el.append(node("dt", label), node("dd", value));
    return el;
  }
  function list(items) {
    const el = document.createElement("ul");
    for (const item of items) {
      const row = document.createElement("li");
      row.append(item);
      el.append(row);
    }
    return el;
  }
  function destination(label, section, context) {
    const link = node("a", label);
    link.href = "#section=" + section;
    if (context) link.addEventListener("click", event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      showAdminTab(section, context);
    });
    return link;
  }
  function limited(total, shown) {
    if (total > shown) return node("p", "Showing " + shown + " of " + total + ".");
    return document.createDocumentFragment();
  }

  function production(data) {
    const rows = data.cooks.map(cook => {
      const item = document.createDocumentFragment();
      const designation = cook.number ? " · " + cook.brand.toUpperCase() + " batch " + cook.number : "";
      const link = destination(cook.name + designation, "daily", cook.id ? { batchId: cook.id } : undefined);
      item.append(link);
      const quantity = cook.quantity == null ? "Quantity unavailable" : cook.quantity + (cook.basis?.unit ? " " + cook.basis.unit : " scheduled units");
      const confirmed = cook.confirmed?.eligibleCount > 0
        ? cook.confirmed.count + " of " + cook.confirmed.eligibleCount + " requirements confirmed" : "Confirmed progress unavailable";
      item.append(node("p", quantity + " · " + (cook.status === "active" ? "Open work" : display(cook.status)) + " · " + cook.forecast + " forecast"),
        node("p", confirmed + (cook.expectedFraction == null ? "" : " · Expected pace " + percent(cook.expectedFraction))));
      if (cook.warning) item.append(node("p", cook.warning));
      return item;
    });
    sections.production.replaceChildren(node("p", data.scheduledCount + " scheduled cooks"),
      rows.length ? list(rows) : node("p", "No production scheduled today."), limited(data.scheduledCount, rows.length));
    const work = data.outstanding;
    sections.outstanding.replaceChildren(values([
      ["Earlier batches with open requirements", work.confirmedBatches],
      ["Earlier batches needing review", work.unresolvedBatches],
      ["Historical batches with insufficient evidence", work.historicalUncertain],
      ["Requirements with overdue allocations", work.overdue],
      ["Requirements with known unscheduled work", work.withUnscheduledWork],
      ["Earlier batches with forecast issues", work.forecastIssues]
    ]));
    if (work.examples.length) sections.outstanding.append(list(work.examples.map(batch =>
      destination(batch.name + " · " + batch.date + " · " + batch.forecast + " forecast",
        "outstandingProduction", { batchId: batch.id }))), limited(work.confirmedBatches, work.examples.length));
    const reviews = [];
    if (work.historicalUncertain) reviews.push(destination("Review uncertain historical work", "outstandingProduction", { scope: "historical" }));
    if (work.overdue) reviews.push(destination("Review overdue allocations", "outstandingProduction", { allocation: "overdue" }));
    if (reviews.length) sections.outstanding.append(list(reviews));
  }

  function capacity(data) {
    const shortfall = data.capacity.shortage == null ? "Unknown" : hours(data.capacity.shortage);
    sections.capacity.replaceChildren(values([
      ["Scheduled demand" + (data.demandComplete ? "" : " (known subtotal)"), hours(data.scheduled)],
      ["Forecast allocations included in demand", hours(data.creditedForecast)],
      ["Forecast labor for today’s cooks (all work dates)", hours(data.generated)],
      ["Scheduled employee hours", hours(data.gross)],
      ["Driving deductions", hours(data.driving)],
      ["Vault hours", hours(data.vault)],
      ["Other unavailable hours (including breaks and driving)", hours(data.otherUnavailable)],
      ["Available employee hours" + (!data.availabilityComplete && data.available != null ? " (known subtotal)" : ""), hours(data.available)],
      [data.capacity.complete ? "Capacity shortfall" : "Minimum known shortfall", shortfall]
    ]));
    if (!data.capacity.complete) sections.capacity.append(node("p", "Demand or availability is incomplete."));
    sections.issues.replaceChildren();
    if (data.capacity.shortage > 0) {
      sections.issues.append(node("p", "Scheduled demand exceeds available capacity. "), destination("Review capacity", "productionCapacity"));
    }
    if (data.warnings.length) sections.issues.append(list(data.warnings.map(warning => node("span", warning))));
  }

  function activity(data) {
    const rows = data.sessions.map(session => destination([
      session.employee, session.item, session.batch && "Batch " + session.batch, display(session.status),
      hours(session.activeMs / 3600000) + " active (provisional)"
    ].filter(Boolean).join(" · "), "productionLabor&status=" + session.status));
    sections.activity.replaceChildren(values([["Running or paused sessions", data.activeCount], ["Finalized labor today", hours(data.finalizedMs)]]),
      rows.length ? list(rows) : node("p", "No active production sessions."), limited(data.activeCount, rows.length));
    sections.review.replaceChildren();
    if (data.reviewCount) sections.review.append(node("p", data.reviewCount + " sessions require review. "), destination("Review batch sessions", "productionLabor&status=review"));
  }

  function publication(data) {
    const message = data.enabled === false ? "Legacy calendar sharing"
      : data.stale ? "Shared calendar publication pending for " + data.pendingDates.length + " dates." : "Shared calendar publication is current.";
    sections.publication.replaceChildren(node("p", message));
    if(data.checklistAudit?.pending) {
      sections.publication.append(node("p",data.checklistAudit.pending+" checklist audit receipts awaiting synchronization"+
        (data.checklistAudit.failed?" · "+data.checklistAudit.failed+" have retried.":".")));
    }
  }

  async function load() {
    const attempt = ++generation;
    refresh.disabled = true;
    const sources = [
      ["production", production, ["production", "outstanding"]],
      ["capacity", capacity, ["capacity", "issues"]],
      ["activity", activity, ["activity", "review"]],
      ["publication", publication, ["publication"]]
    ];
    let operationalDate = null;
    dateLabel.textContent = "Loading operational date…";
    await Promise.all(sources.map(async ([section, render, destinations]) => {
      for (const id of destinations) sections[id].replaceChildren(node("p", "Loading…"));
      try {
        const response = await adminFetch("/admin/operations-overview/" + section, { cache: "no-store" });
        const result = await response.json();
        if (!response.ok) throw new Error();
        if (attempt !== generation) return;
        operationalDate ||= result.date;
        if (result.date !== operationalDate) throw new Error();
        dateLabel.textContent = "Operational date " + operationalDate;
        render(result.data);
        sections[section].append(node("small", "Read " + new Date(result.readAt).toLocaleTimeString(undefined, {timeZone: "America/Chicago", timeZoneName: "short"})));
      } catch {
        if (attempt !== generation) return;
        for (const id of destinations) sections[id].replaceChildren(node("p", id === "publication" ? "Publication status unavailable. Refresh to retry." : "Unavailable. Refresh to retry."));
      }
    }));
    if (attempt === generation) {
      if (!operationalDate) dateLabel.textContent = "Operational date unavailable";
      refresh.disabled = false;
    }
  }

  const rosterShortcut=destination("Daily Labor Roster", "productionCapacity", {roster:true});
  refresh.after(rosterShortcut);
  refresh.addEventListener("click", load);
  panel.querySelector('[data-operations-link="invoice"]').addEventListener("click", () =>
    showAdminTab("ordered", { focus: "ordered_import_pdf" }));
  panel.querySelector('[data-operations-link="receiving"]').addEventListener("click", () =>
    showAdminTab("ordered", { receiving: true }));
  return { load };
})();
