/**
 * SIDE PANEL - the UI. It cannot read the page itself; it asks the content
 * script (content.js) with chrome.tabs.sendMessage and gets plain JSON back.
 * CSV building and the download happen here because this page has a real DOM.
 *
 * Flow:  Detect -> pick list -> Preview -> Export (CSV)
 */
const $ = (id) => document.getElementById(id);

// State
let target = null; // { tabId, host } - the tab we detected on
let candidates = [];
let chosen = 0;
let busy = false;
let stopRequested = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SEMANTIC_ORDER = ["title", "price", "list_price", "rating", "review_count", "url", "image"];

// ---------------------------------------------------------------------
// Talking to the page
// ---------------------------------------------------------------------
async function call(message) {
  try {
    const res = await chrome.tabs.sendMessage(target.tabId, message);
    if (!res) throw new Error("No response from the page.");
    if (res.error) throw new Error(res.error);
    return res;
  } catch (e) {
    if (/Receiving end|Could not establish|No tab/i.test(e.message)) {
      throw new Error("Can't read this page. Refresh the tab and try again (browser pages like chrome:// can't be read).");
    }
    throw e;
  }
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

// ---------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------
function setStatus(html) { $("status").innerHTML = html; $("status").hidden = !html; }
function showError(msg) { $("error").textContent = msg || ""; $("error").hidden = !msg; }
function showNotice(msg) { $("notice").textContent = msg || ""; $("notice").hidden = !msg; }

function setBusy(value) {
  busy = value;
  $("detect").disabled = value;
  $("export").disabled = value;
  $("pages").disabled = value;
  $("scroll").disabled = value;
  $("stop").disabled = false;
  $("candidates").disabled = value;
}

function label(c) {
  const fields = c.fields.slice(0, 3).join(", ");
  const sample = c.sample ? ` · e.g. "${c.sample.slice(0, 40)}"` : "";
  return `#${c.index + 1} — ${c.count} items · ${fields}${sample}`;
}

function renderTable(table) {
  const el = $("table");
  el.replaceChildren(); // safe clear; we only ever use textContent below (no innerHTML)
  const head = document.createElement("tr");
  for (const col of table.columns) {
    const th = document.createElement("th");
    th.textContent = col;
    head.appendChild(th);
  }
  el.appendChild(head);
  for (const row of table.rows) {
    const tr = document.createElement("tr");
    for (const col of table.columns) {
      const td = document.createElement("td");
      td.textContent = row[col] ?? "";
      td.title = row[col] ?? "";
      tr.appendChild(td);
    }
    el.appendChild(tr);
  }
  $("preview-title").textContent = `Preview (first ${table.rows.length} row${table.rows.length === 1 ? "" : "s"})`;
}

function renderPicker() {
  const select = $("candidates");
  select.replaceChildren();
  for (const c of candidates) {
    const opt = document.createElement("option");
    opt.value = String(c.index);
    opt.textContent = label(c);
    select.appendChild(opt);
  }
  select.value = String(chosen);
  $("picker-count").textContent = `${candidates.length} candidate${candidates.length === 1 ? "" : "s"} found`;
  $("picker").hidden = false;
}

// ---------------------------------------------------------------------
// CSV (RFC 4180) + download
// ---------------------------------------------------------------------
function csvEscape(value) {
  let s = value == null ? "" : String(value);
  if (s === "") return "";
  // Formula-injection guard: a cell starting with = + - @ would run as a formula in Excel/Sheets.
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(columns, rows) {
  const lines = [columns.map(csvEscape).join(",")];
  for (const row of rows) lines.push(columns.map((c) => csvEscape(row[c])).join(","));
  return lines.join("\r\n") + "\r\n";
}

function download(text, filename) {
  // "\uFEFF" (BOM) makes Excel read the file as UTF-8 so accents/₹/€ show correctly.
  const blob = new Blob(["\uFEFF", text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function filename() {
  const date = new Date().toISOString().slice(0, 10);
  const host = (target?.host || "page").replace(/[^a-z0-9.-]/gi, "_");
  return `tabulate_${host}_${date}.csv`;
}

// ---------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------
async function loadPreview() {
  await call({ type: "HIGHLIGHT", index: chosen });
  const { table } = await call({ type: "PREVIEW", index: chosen });
  renderTable(table);
  $("preview").hidden = false;
}

async function detect() {
  showError(""); showNotice("");
  setBusy(true);
  try {
    // Clear any highlight left on the previous tab before switching
    if (target) await call({ type: "CLEAR_HIGHLIGHT" }).catch(() => {});

    const tab = await activeTab();
    if (!tab?.id) throw new Error("No active tab found.");
    target = { tabId: tab.id, host: "page" };

    setStatus("Detecting…");
    const res = await call({ type: "DETECT" });
    target.host = res.host;

    if (res.candidates.length === 0) {
      candidates = [];
      $("picker").hidden = true; $("preview").hidden = true; $("export-area").hidden = true;
      setStatus("No repeating list found on this page. Scroll down to load more items, then click Re-detect.");
      $("redetect").hidden = false; $("reset").hidden = false; $("detect").hidden = true;
      return;
    }

    candidates = res.candidates;
    chosen = res.chosen;
    renderPicker();
    await loadPreview();
    setStatus("");
    $("detect").hidden = true;
    $("export-area").hidden = false;
    $("redetect").hidden = false;
    $("reset").hidden = false;
    $("export").textContent = `Export ${candidates[chosen].count} rows as CSV`;
  } catch (e) {
    setStatus("Open a page with a list or grid, then click <strong>Detect list</strong>.");
    showError(e.message);
  } finally {
    setBusy(false);
  }
}

// ---------------------------------------------------------------------
// Multi-page helpers
// ---------------------------------------------------------------------
async function goToUrl(url) {
  await chrome.tabs.update(target.tabId, { url });
  await sleep(800); // let the tab actually start loading before we poll its status
  for (let i = 0; i < 60; i++) { // up to ~18s
    const tab = await chrome.tabs.get(target.tabId);
    if (tab.status === "complete") return;
    await sleep(300);
  }
}

/** Run DETECT on the (new) page and pick the list that looks like the previous one. */
async function redetect(signature) {
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const res = await call({ type: "DETECT" });
      if (res.candidates.length) {
        const same = res.candidates.filter((c) => c.signature === signature).sort((a, b) => b.count - a.count)[0];
        candidates = res.candidates;
        chosen = (same || res.candidates[0]).index;
        return true;
      }
    } catch { /* content script not ready yet on the new page */ }
    await sleep(700);
  }
  return false;
}

/** Union of columns, in a stable order (semantic columns first). */
function mergeColumns(lists) {
  const seen = [];
  for (const list of lists) for (const c of list) if (!seen.includes(c)) seen.push(c);
  const semantic = SEMANTIC_ORDER.filter((c) => seen.includes(c));
  return [...semantic, ...seen.filter((c) => !SEMANTIC_ORDER.includes(c))];
}

const rowKey = (row) => row.url || (row.title ? `${row.title}|${row.price || ""}` : JSON.stringify(row));

async function exportCsv() {
  showError(""); showNotice("");
  const scroll = $("scroll").checked;
  const maxPages = Math.min(50, Math.max(1, Math.floor(Number($("pages").value)) || 1));
  stopRequested = false;
  setBusy(true);
  $("stop").hidden = false;
  $("progress").hidden = false;
  $("bar-fill").style.width = "0";

  const rows = [];
  const seen = new Set();
  const columnLists = [];
  const notes = [];
  const signature = candidates[chosen].signature;
  let pagesDone = 0;

  try {
    for (let page = 1; page <= maxPages; page++) {
      $("progress-text").textContent = `Page ${page} / ${maxPages} · ${rows.length} rows so far…`;
      $("bar-fill").style.width = `${Math.round(((page - 1) / maxPages) * 100)}%`;

      const res = await call({ type: "EXTRACT", index: chosen, scroll });
      pagesDone = page;
      let added = 0;
      for (const row of res.table.rows) {
        const key = rowKey(row);
        if (seen.has(key)) continue;
        seen.add(key); rows.push(row); added++;
      }
      columnLists.push(res.table.columns);
      if (scroll && !res.reachedEnd) notes.push(`Page ${page}: stopped before the bottom.`);
      if (added === 0) { notes.push(`Page ${page} had no new rows, so I stopped.`); break; }
      if (page === maxPages || stopRequested) break;

      // Go to the next page
      const next = await call({ type: "NEXT", index: chosen });
      if (next.mode === "none") { notes.push(`No "next page" found after page ${page}.`); break; }
      if (next.mode === "navigate") await goToUrl(next.url);
      if (!(await redetect(signature))) { notes.push(`Couldn't find the list on page ${page + 1}.`); break; }
    }

    if (!rows.length) throw new Error("Extraction returned no rows. Try Re-detect.");
    const columns = mergeColumns(columnLists);
    download(toCsv(columns, rows), filename());
    renderTable({ columns, rows: rows.slice(0, 10) });
    $("preview-title").textContent = `Exported ${rows.length} rows from ${pagesDone} page${pagesDone === 1 ? "" : "s"} (showing first 10)`;
    if (stopRequested) notes.unshift("Stopped early. Saved what was collected.");
    showNotice(notes.join(" "));
  } catch (e) {
    // If we already have rows (e.g. the tab was closed mid-run), still save them.
    if (rows.length) {
      download(toCsv(mergeColumns(columnLists), rows), filename());
      showNotice(`Something interrupted the run (${e.message}) but ${rows.length} rows were saved.`);
    } else {
      showError(e.message);
    }
  } finally {
    $("progress").hidden = true;
    $("stop").hidden = true;
    setBusy(false);
  }
}

async function reset() {
  if (target) await call({ type: "CLEAR_HIGHLIGHT" }).catch(() => {});
  candidates = []; chosen = 0; target = null;
  showError(""); showNotice("");
  $("picker").hidden = true; $("preview").hidden = true; $("export-area").hidden = true;
  $("redetect").hidden = true; $("reset").hidden = true; $("detect").hidden = false;
  setStatus("Open a page with a list or grid, then click <strong>Detect list</strong>.");
}

// ---------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------
$("detect").addEventListener("click", detect);
$("redetect").addEventListener("click", detect);
$("reset").addEventListener("click", reset);
$("export").addEventListener("click", exportCsv);
$("stop").addEventListener("click", () => {
  stopRequested = true;
  $("stop").disabled = true;
  call({ type: "STOP" }).catch(() => {}); // also ends an in-progress scroll on the page
});
$("candidates").addEventListener("change", async (e) => {
  chosen = Number(e.target.value);
  $("export").textContent = `Export ${candidates[chosen].count} rows as CSV`;
  try { await loadPreview(); } catch (err) { showError(err.message); }
});

// Progress events broadcast by the content script during scroll-harvest
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== "PROGRESS") return;
  const base = $("progress-text").textContent.split(" · scroll")[0];
  $("progress-text").textContent = `${base} · scroll ${msg.done}/${msg.total}`;
});

// Remember the scroll checkbox and page count between sessions
const SETTINGS_KEY = "tabulate-settings";

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    if (typeof saved.scroll === "boolean") $("scroll").checked = saved.scroll;
    if (saved.pages) $("pages").value = saved.pages;
  } catch { /* ignore broken saved data */ }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ scroll: $("scroll").checked, pages: $("pages").value }));
  } catch { /* storage unavailable */ }
}

$("scroll").addEventListener("change", saveSettings);
$("pages").addEventListener("change", saveSettings);
loadSettings();

// Remove the on-page highlight when the panel closes
window.addEventListener("pagehide", () => {
  if (target) chrome.tabs.sendMessage(target.tabId, { type: "CLEAR_HIGHLIGHT" }).catch(() => {});
});
