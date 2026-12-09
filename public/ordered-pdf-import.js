async function importOrderedPdfs({ button, fileInput, departmentInput, result, post, endpoint, showItems = false, onImported }) {
  if (button.disabled) return;
  const files = Array.from(fileInput.files);
  const department = departmentInput.value.trim();
  if (!files.length || !department) {
    result.textContent = files.length ? "Enter a department for these PDFs." : "Choose one or more order PDFs.";
    (files.length ? departmentInput : fileInput).focus();
    return;
  }

  const url = `${endpoint}?department=${encodeURIComponent(department)}`;
  const items = [], errors = [];
  let succeeded = 0, received = 0, needsDate = 0;
  button.disabled = fileInput.disabled = departmentInput.disabled = true;
  try {
    for (const [index, file] of files.entries()) {
      result.textContent = `Importing PDF ${index + 1} of ${files.length}…`;
      try {
        const response = await post(url, { method: "POST", headers: { "Content-Type": "application/pdf" }, body: file });
        if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);
        const imported = await response.json();
        items.push(...imported.items);
        received += imported.received || 0;
        needsDate += imported.needs_delivery_date || 0;
        succeeded++;
      } catch (error) {
        errors.push(`${file.name}: ${error.message}`);
      }
    }

    const messages = [
      `Imported ${succeeded} of ${files.length} PDFs, with ${items.length} order items.`,
      `${received} delivered, ${needsDate} need a delivery date.`
    ];
    if (showItems) {
      for (const item of items) {
        const status = item.received_date ? `delivered ${item.received_date}`
          : item.import_needs_delivery_date ? "needs delivery date" : `expected ${item.expected_delivery_date}`;
        messages.push(`${status}: ${item.item_name} - QTY ${item.package_qty}`);
      }
    }
    if (errors.length) messages.push("PDFs that could not be confirmed:", ...errors);
    fileInput.value = "";
    result.textContent = messages.join("\n");
    if (succeeded) {
      try { await onImported(); }
      catch { result.textContent += "\nThe import saved. Reopen Ordered Items to refresh the list."; }
    }
  } finally {
    button.disabled = fileInput.disabled = departmentInput.disabled = false;
  }
}
