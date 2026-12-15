"use strict";
// The window. It only ever talks to the engine through window.api (preload.cjs).

const root = document.getElementById("app");
const overlay = document.getElementById("overlay");
const sheet = document.getElementById("sheet");
const toastEl = document.getElementById("toast");

let state = null;
let meta = null;
let view = "main"; // main | settings
let query = "";
let limit = 50;
let setupDraft = null;
let folderDraft = null; // folder editor working copy

// ---------- small helpers ----------

function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (k === "checked" || k === "disabled" || k === "value" || k === "selected" || k === "open" || k === "hidden") n[k] = v;
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) n.append(kid);
  return n;
}

let toastTimer;
function toast(message) {
  toastEl.textContent = message;
  toastEl.className = "on";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.className = ""), 3500);
}

function short(p) {
  if (!p || !state) return p || "";
  const home = state.homeDir;
  return home && p.toLowerCase().startsWith(home.toLowerCase()) ? "~" + p.slice(home.length) : p;
}

function when(ts) {
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

function reason(why) {
  switch (why && why.kind) {
    case "keyword": return `Name mentions "${why.detail}"`;
    case "type": return "By file type";
    case "learned": return "Guessed from similar files";
    case "ai": return "Suggested by AI";
    case "you": return "You chose this";
    case "unsure": return "Not sure, pick a folder";
    default: return "Unrecognized file type";
  }
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const fileManager = () => (state.platform === "darwin" ? "Finder" : state.platform === "win32" ? "File Explorer" : "your file manager");

let sheetOpener = null;
let onSheetClose = null;
function closeSheet() {
  if (overlay.hidden) return;
  overlay.hidden = true;
  sheet.replaceChildren();
  const cb = onSheetClose;
  onSheetClose = null;
  if (cb) cb();
  if (sheetOpener && document.contains(sheetOpener)) sheetOpener.focus();
  sheetOpener = null;
}
function openSheet(...kids) {
  if (overlay.hidden) sheetOpener = document.activeElement;
  sheet.replaceChildren(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
  const title = sheet.querySelector("h3");
  if (title) {
    title.id = "sheet-title";
    sheet.setAttribute("aria-labelledby", "sheet-title");
  }
  overlay.hidden = false;
  const first = sheet.querySelector("button, input, select");
  if (first) first.focus();
}
// Keep Tab inside an open sheet.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Tab" || overlay.hidden) return;
  const items = [...sheet.querySelectorAll("button, input, select, summary")].filter((n) => !n.disabled);
  if (!items.length) return;
  const [first, last] = [items[0], items[items.length - 1]];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});

/** Run an action from a control: never leave it disabled, always say when something went wrong. */
async function act(control, fn) {
  if (control) control.disabled = true;
  try {
    return await fn();
  } catch {
    toast("Something went wrong. Nothing was changed.");
    return undefined;
  } finally {
    if (control && document.contains(control)) control.disabled = false;
    render();
  }
}
overlay.addEventListener("click", (e) => e.target === overlay && closeSheet());
document.addEventListener("keydown", (e) => e.key === "Escape" && !overlay.hidden && closeSheet());

async function confirmSheet(title, body, okLabel, danger) {
  return new Promise((resolve) => {
    let answer = false;
    const done = (v) => {
      answer = v;
      closeSheet();
    };
    onSheetClose = () => resolve(answer); // Escape or clicking outside counts as Cancel
    openSheet(
      el("h3", { text: title }),
      el("p", { class: "muted", text: body }),
      el("div", { class: "actions" }, el("button", { text: "Cancel", onclick: () => done(false) }), el("button", { class: danger ? "danger" : "primary", text: okLabel, onclick: () => done(true) })),
    );
  });
}

// ---------- first-run setup ----------

function renderSetup() {
  setupDraft ||= { source: state.config.source, dest: state.config.dest, preset: "standard", delayMinutes: 10, login: true };
  const d = setupDraft;
  const folderField = (label, key, help) =>
    el("label", { class: "field" },
      el("span", { text: label }),
      el("div", { class: "row" },
        el("div", { class: "path grow", text: short(d[key]) }),
        el("button", { text: "Change", "aria-label": `Change ${label}`, onclick: async () => {
          const picked = await api.pickFolder(d[key]);
          if (picked) { d[key] = picked; render(); }
        } }),
      ),
      el("span", { class: "muted small", text: help }),
    );
  const error = el("p", { class: "small", role: "alert" });
  root.replaceChildren(
    el("div", { class: "scroll pad stack" },
      el("h1", { text: "Welcome to Download Sorter" }),
      el("p", { class: "muted", text: "It watches your downloads folder and files each new download into a tidy folder for you. Every move can be undone, and nothing is ever deleted." }),
      el("div", { class: "card stack" },
        el("h3", { text: "Private by default" }),
        el("p", { class: "muted small", text: "Sorting happens on this computer. Your files, their names and their contents are not uploaded anywhere. There is an optional AI helper you can turn on later in Settings; it stays off unless you add your own key." }),
      ),
      el("h2", { text: "Folders" }),
      folderField("Downloads folder to watch", "source", "Files already in it are left alone until you choose to sort them."),
      folderField("Where sorted files go", "dest", "New folders are created inside this one."),
      el("h2", { text: "How detailed?" }),
      ...Object.entries(meta.presets).map(([key, p]) =>
        el("label", { class: "choice" + (d.preset === key ? " on" : "") },
          el("input", { type: "radio", name: "preset", checked: d.preset === key, onchange: () => { d.preset = key; render(); } }),
          el("div", {}, el("strong", { text: p.label }), el("div", { class: "muted small", text: p.blurb }),
            el("div", { class: "muted small", text: p.folders.map((f) => f.name).join(" · ") })),
        ),
      ),
      el("h2", { text: "When to file a new download" }),
      delaySelect(d.delayMinutes, (v) => (d.delayMinutes = v)),
      el("p", { class: "muted small", text: "A short wait keeps a file where your browser put it while you open it or attach it to an email." }),
      state.canAutostart ? el("label", { class: "check" }, el("input", { type: "checkbox", checked: d.login, onchange: (e) => (d.login = e.target.checked) }),
        el("span", {}, "Start Download Sorter when I log in", el("div", { class: "muted small", text: "It runs quietly in the background. Without this, it only sorts while you have it open." }))) : null,
      error,
    ),
    el("footer", { class: "bar" },
      el("span", { class: "grow muted small", text: "You can change all of this later in Settings." }),
      el("button", { class: "primary", text: "Start sorting", onclick: async () => {
        const res = await api.saveConfig({ source: d.source, dest: d.dest, preset: d.preset, folders: meta.presets[d.preset].folders, delayMinutes: d.delayMinutes, setupDone: true });
        if (res.error) return (error.textContent = res.error);
        if (state.canAutostart) await api.setLogin(d.login);
        setupDraft = null;
        render();
      } }),
    ),
  );
}

function delaySelect(value, onChange) {
  const options = [[0, "As soon as it finishes downloading"], [2, "After 2 minutes"], [10, "After 10 minutes"], [60, "After 1 hour"], [1440, "After 1 day"], [4320, "After 3 days"]];
  return el("select", { "aria-label": "When to file a new download", onchange: (e) => onChange(Number(e.target.value)) },
    options.map(([v, label]) => el("option", { value: v, text: label, selected: Number(value) === v })));
}

// ---------- main view ----------

async function renderMain() {
  const oldSearch = root.querySelector("input[type=search]");
  const searchFocus = oldSearch && document.activeElement === oldSearch && overlay.hidden ? [oldSearch.selectionStart, oldSearch.selectionEnd] : null;
  const hist = await api.history(query, limit);
  const s = state;
  const busy = s.busy;
  const statusText = !s.canRead ? "Can't see your downloads folder"
    : busy ? `${busy.label}: ${busy.done} of ${busy.total}`
    : s.paused ? (s.pausedUntil ? `Paused until ${when(s.pausedUntil)}` : "Paused. New downloads stay where they are.")
    : `Watching ${short(s.config.source)}`;

  const banners = [];
  if (!s.canRead) {
    banners.push(el("div", { class: "banner bad", role: "alert" },
      el("span", { text: s.platform === "darwin"
        ? "Download Sorter is not allowed to see your downloads folder, so nothing is being sorted. Allow it under Files and Folders in Privacy settings."
        : `The downloads folder (${short(s.config.source)}) can't be opened. Check that it exists, or choose another in Settings.` }),
      s.platform === "darwin" ? el("button", { text: "Open Privacy settings", onclick: () => api.openPrivacy() }) : el("button", { text: "Settings", onclick: () => go("settings") }),
    ));
  }
  if (s.historyProblem) {
    banners.push(el("div", { class: "banner bad", role: "alert" },
      el("span", { text: "Sorting has stopped because the history of moves can't be saved (the disk may be full). Nothing is moved without a record, so that every move can be undone. It will resume by itself once the history can be written." })));
  }
  if (s.lastBatch && !busy) {
    banners.push(el("div", { class: "banner" },
      el("span", { text: `Sorted ${plural(s.lastBatch.moved, "older file")}.` + (s.lastBatch.failed ? ` ${plural(s.lastBatch.failed, "file")} could not be moved and stayed put.` : "") }),
      el("button", { text: "Undo this sort", onclick: (e) => act(e.target, async () => {
        const r = await api.undoBatch(s.lastBatch.batch);
        toast(putBackMessage(r));
      }) }),
    ));
  }
  if (s.backlog && !busy && s.canRead) {
    banners.push(el("div", { class: "banner" },
      el("span", { text: `${plural(s.backlog, "older file")} in your downloads folder ${s.backlog === 1 ? "has" : "have"} been left alone.` }),
      el("button", { text: "Review and sort", onclick: openPreview }),
    ));
  }
  if (s.unsure && !busy) {
    banners.push(el("div", { class: "banner" },
      el("span", { text: `${plural(s.unsure, "document")} could not be matched to a topic folder. Choose the right folder for a few and it will learn.` }),
      el("button", { text: "Look again", title: "Let the on-device learner retry these", onclick: (e) => act(e.target, async () => {
        const r = await api.refile();
        toast(r.notReady ? "It needs a few more filed documents in at least two folders before it can guess." : `Moved ${r.moved}, ${r.left} still unsure.`);
      }) }),
    ));
  }
  if (s.stuck.length) {
    banners.push(el("div", { class: "banner warn" },
      el("span", { text: `${plural(s.stuck.length, "file")} could not be moved yet (in use or locked): ${s.stuck.slice(0, 3).map((f) => f.name).join(", ")}${s.stuck.length > 3 ? "…" : ""}. It will keep trying.` })));
  }
  if (s.aiProblem) {
    const msg = { key: "The AI helper is on but has no working key. Add or fix it in Settings.", offline: "The AI helper could not be reached (no internet?).", busy: "The AI helper is being rate limited.", api: "The AI helper returned an error." }[s.aiProblem] || "The AI helper had a problem.";
    banners.push(el("div", { class: "banner warn" }, el("span", { text: msg + " Files are still being sorted without it." }), el("button", { text: "Settings", onclick: () => go("settings") })));
  }

  const rows = hist.items.map((m) => {
    const sel = el("select", { class: "folder", disabled: !m.exists, "aria-label": `Folder for ${m.name}`, title: "Wrong folder? Pick the right one and it learns from it.",
      onchange: (e) => { const to = e.target.value; if (to !== m.folder) act(e.target, async () => { const r = await api.recat(m.id, to); toast(r ? `Moved to ${r.folder}.` : "Could not move that file. It may be open or no longer there."); }); } },
      [...new Set([m.folder, ...s.folders])].map((f) => el("option", { value: f, text: f, selected: f === m.folder })));
    return el("div", { class: "item" + (m.exists ? "" : " gone") },
      el("div", { class: "grow" },
        el("div", { class: "name", text: m.name, title: m.exists ? short(m.to) : `No longer at ${short(m.to)}` }),
        el("div", { class: "meta" }, sel, el("span", { text: `${when(m.ts)} · ${m.exists ? reason(m.why) : "moved or deleted since"}` })),
      ),
      el("button", { text: "Show", disabled: !m.exists, "aria-label": `Show ${m.name} in ${fileManager()}`, onclick: () => api.reveal(m.id) }),
      el("button", { text: "Undo", disabled: !m.exists, "aria-label": `Undo filing of ${m.name}`, title: "Put it back in the downloads folder and leave it there",
        onclick: (e) => act(e.target, async () => { const r = await api.undo(m.id); toast(r.done ? `Put back in ${short(m.from.slice(0, Math.max(m.from.lastIndexOf("/"), m.from.lastIndexOf("\\"))))}. It will be left alone.` : putBackMessage(r)); }) }),
    );
  });

  const search = el("input", { type: "search", placeholder: "Search filed files", value: query, "aria-label": "Search filed files",
    oninput: (e) => { query = e.target.value; limit = 50; clearTimeout(search._t); search._t = setTimeout(() => render(true), 200); } });

  root.replaceChildren(
    el("header", { class: "top" },
      el("div", { class: "dot" + (!s.canRead ? " bad" : s.paused ? " off" : "") }),
      el("div", { class: "grow" }, el("h1", { text: "Download Sorter" }), el("div", { class: "muted small", role: "status", "aria-live": "polite", text: statusText })),
      s.paused
        ? el("button", { text: "Resume", onclick: () => api.pause(false) })
        : el("button", { text: "Pause…", "aria-haspopup": "dialog", onclick: openPause }),
    ),
    el("div", { class: "scroll" },
      banners,
      el("div", { class: "row", style: null }, el("h2", { class: "grow", text: query ? `Results (${hist.total})` : "Recently filed" })),
      el("div", { class: "pad-x" }, search),
      rows.length
        ? el("div", { class: "list" }, rows)
        : el("div", { class: "empty", text: query ? "Nothing filed matches that." : "Nothing filed yet. New downloads will show up here once they are sorted." }),
      hist.total > hist.items.length
        ? el("div", { class: "empty" }, limit >= 5000
            ? el("span", { text: "Showing the 5,000 most recent. Use search to find older files." })
            : el("button", { text: `Show more (${hist.total - hist.items.length} more)`, onclick: () => { limit = Math.min(5000, limit + 100); render(); } }))
        : null,
    ),
    el("footer", { class: "bar" },
      el("span", { class: "grow muted small", text: s.learned.ready ? "Learning from your corrections, on this computer only." : "Sorting by your folder rules. Nothing is uploaded." }),
      el("button", { text: "Open sorted folder", onclick: () => api.openDest() }),
      el("button", { text: "Settings", onclick: () => go("settings") }),
    ),
  );
  // Give the search box its cursor back only if the user was typing in it.
  if (searchFocus) { search.focus(); search.setSelectionRange(searchFocus[0], searchFocus[1]); }
}

function putBackMessage(r) {
  const parts = [];
  if (r.done) parts.push(`Put ${plural(r.done, "file")} back.`);
  if (r.failed) parts.push(`${plural(r.failed, "file")} could not be moved (in use or locked).`);
  if (r.missing) parts.push(`${plural(r.missing, "file")} ${r.missing === 1 ? "was" : "were"} no longer there.`);
  return parts.join(" ") || "Nothing to put back.";
}

function openPause() {
  const choose = (minutes) => { closeSheet(); api.pause(true, minutes); };
  const next7am = new Date();
  next7am.setHours(7, 0, 0, 0);
  if (next7am <= new Date()) next7am.setDate(next7am.getDate() + 1);
  openSheet(
    el("h3", { text: "Pause sorting" }),
    el("p", { class: "muted", text: "New downloads stay where they are while paused." }),
    el("div", { class: "stack" },
      el("button", { text: "For 1 hour", onclick: () => choose(60) }),
      el("button", { text: `Until ${next7am.toLocaleString([], { weekday: "long", hour: "numeric", minute: "2-digit" })}`, onclick: () => choose(Math.ceil((next7am - Date.now()) / 60000)) }),
      el("button", { text: "Until I resume", onclick: () => choose(0) }),
    ),
    el("div", { class: "actions" }, el("button", { text: "Cancel", onclick: closeSheet })),
  );
}

async function openPreview() {
  let cancelled = false;
  openSheet(el("h3", { text: "Checking your older files…" }));
  onSheetClose = () => (cancelled = true);
  const items = await api.preview();
  if (cancelled) return;
  onSheetClose = null;
  if (!items.length) { closeSheet(); return toast("There are no older files to sort."); }
  const chosen = new Set(items.map((i) => i.name));
  const groups = {};
  for (const i of items) (groups[i.folder] ||= []).push(i);
  const go = el("button", { class: "primary" });
  const groupBoxes = [];
  const sync = () => { go.textContent = `Sort ${plural(chosen.size, "file")}`; go.disabled = !chosen.size; for (const f of groupBoxes) f(); };
  const body = Object.entries(groups).sort((a, b) => b[1].length - a[1].length).map(([folder, list]) => {
    const boxes = list.map((i) => el("label", { class: "check" },
      el("input", { type: "checkbox", checked: true, onchange: (e) => { e.target.checked ? chosen.add(i.name) : chosen.delete(i.name); sync(); } }),
      el("span", { class: "name", text: i.name }, el("span", { class: "muted", text: `  (${reason(i.why).toLowerCase()})` }))));
    const all = el("input", { type: "checkbox", checked: true, "aria-label": `All ${list.length} files for ${folder}`, onclick: (e) => e.stopPropagation(),
      onchange: (e) => { for (const [n, box] of list.map((i, k) => [i.name, boxes[k].querySelector("input")])) { box.checked = e.target.checked; e.target.checked ? chosen.add(n) : chosen.delete(n); } sync(); } });
    groupBoxes.push(() => { const n = list.filter((i) => chosen.has(i.name)).length; all.checked = n === list.length; all.indeterminate = n > 0 && n < list.length; });
    return el("details", { class: "group" }, el("summary", {}, all, ` ${folder} (${list.length})`), boxes);
  });
  go.onclick = () => { closeSheet(); act(null, async () => { const r = await api.sortBacklog([...chosen]); toast(`Sorted ${plural(r.moved, "file")}.` + (r.failed.length ? ` ${r.failed.length} could not be moved.` : "") + (r.skipped ? ` ${r.skipped} had changed and ${r.skipped === 1 ? "was" : "were"} left alone.` : "")); }); };
  sync();
  openSheet(
    el("h3", { text: `Sort ${plural(items.length, "older file")}?` }),
    el("p", { class: "muted small", text: `This is where each file would go, inside ${short(state.config.dest)}. Untick anything you want left in Downloads. You can undo the whole sort afterwards.` }),
    state.config.ai.enabled && state.hasKey ? el("p", { class: "muted small", text: "This preview uses only your rules and the on-device learner. Because the AI helper is on, documents marked \"not sure\" will be sent to it when you sort." }) : null,
    body,
    el("div", { class: "actions" }, el("button", { text: "Cancel", onclick: closeSheet }), go),
  );
}

// ---------- settings ----------

const csv = (list) => (list || []).join(", ");
const parseCsv = (text) => text.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
const parseTypes = (text) => text.split(/[,\s]+/).map((s) => s.trim().replace(/^\./, "").toLowerCase()).filter(Boolean);
const foldersChanged = () => folderDraft && JSON.stringify(folderDraft.map((f) => [f.name, f.types, f.keywords])) !== JSON.stringify(state.config.folders.map((f) => [f.name, f.types, f.keywords]));

function renderSettings() {
  const c = state.config;
  const save = async (patch, message) => {
    try {
      const res = await api.saveConfig(patch);
      if (res.error) toast(res.error);
      else if (message) toast(message);
      return res;
    } catch {
      toast("That setting could not be saved.");
      return { error: true };
    } finally {
      render();
    }
  };
  folderDraft ||= c.folders.map((f) => ({ ...f, was: f.name }));

  const folderRows = folderDraft.map((f, i) =>
    el("div", { class: "folderrow" },
      el("div", { class: "row" },
        el("input", { type: "text", value: f.name, "aria-label": "Folder name", placeholder: "Folder name (use / for a folder inside a folder)", oninput: (e) => (f.name = e.target.value) }),
        el("button", { text: "↑", "aria-label": `Move ${f.name} up`, disabled: i === 0, title: "Earlier folders win when two could match", onclick: () => { folderDraft.splice(i - 1, 0, folderDraft.splice(i, 1)[0]); render(); } }),
        el("button", { class: "danger", text: "Remove", "aria-label": `Remove folder ${f.name}`, onclick: () => { folderDraft.splice(i, 1); render(); } }),
      ),
      el("div", { class: "two" },
        el("label", { class: "field small" }, el("span", { text: "Words in the file name or website" }),
          el("input", { type: "text", value: csv(f.keywords), placeholder: "invoice, receipt, mybank.com", oninput: (e) => (f.keywords = parseCsv(e.target.value)) })),
        el("label", { class: "field small" }, el("span", { text: "File types" }),
          el("input", { type: "text", value: csv(f.types), placeholder: f.keywords.length ? "documents (pdf, docx…)" : "pdf, docx, png", oninput: (e) => (f.types = parseTypes(e.target.value)) })),
      ),
    ));

  const keyInput = el("input", { type: "password", placeholder: state.hasKey ? "A key is saved. Paste a new one to replace it." : "Paste your Anthropic API key", "aria-label": "Anthropic API key", autocomplete: "off" });
  const eagerness = Math.round((1 - (c.learn.confidence - 0.55) / 0.4) * 100);

  root.replaceChildren(
    el("header", { class: "top" }, el("button", { text: "← Back", onclick: async () => {
      if (foldersChanged() && !(await confirmSheet("Leave without saving your folder changes?", "The changes you made to the folder list have not been saved.", "Discard changes", true))) return;
      folderDraft = null;
      go("main");
    } }), el("h1", { class: "grow", text: "Settings" })),
    el("div", { class: "scroll pad stack" },

      el("h2", { text: "Folders" }),
      el("p", { class: "muted small", text: "A file goes to the first folder it matches. A folder with words catches documents whose name (or the website they came from) contains one of them. A folder with only file types catches everything of that type." }),
      el("div", { class: "row wrap" },
        el("span", { class: "muted small", text: "Start from:" }),
        Object.entries(meta.presets).map(([key, p]) => el("button", { text: p.label, title: p.blurb, onclick: async () => {
          if (!(await confirmSheet(`Switch to the ${p.label} folders?`, "This replaces the folder list below. Files that are already sorted stay where they are.", `Use ${p.label}`))) return;
          folderDraft = p.folders.map((f) => ({ name: f.name, types: f.types || [], keywords: f.keywords || [], hint: f.hint || "", was: null }));
          await save({ preset: key, folders: folderDraft }, `Now using the ${p.label} folders.`);
          folderDraft = null;
        } })),
      ),
      folderRows,
      el("div", { class: "row" },
        el("button", { text: "Add a folder", onclick: () => { folderDraft.push({ name: "", types: [], keywords: [], hint: "", was: null }); render(); } }),
        el("span", { class: "grow" }),
        el("button", { class: "primary", text: "Save folders", onclick: async () => {
          const renames = {};
          for (const f of folderDraft) if (f.was && f.name.trim() && f.was !== f.name.trim()) renames[f.was] = f.name.trim();
          const idle = folderDraft.filter((f) => f.name.trim() && !f.keywords.length && !f.types.length).map((f) => f.name.trim());
          const res = await save({ preset: "custom", folders: folderDraft, renames });
          if (res.error) return;
          const notes = [];
          if (res.notes && res.notes.dropped) notes.push(`${plural(res.notes.dropped, "folder")} with an empty or repeated name ${res.notes.dropped === 1 ? "was" : "were"} left out.`);
          if (res.notes) for (const r of res.notes.renamed) notes.push(`"${r.from}" was saved as "${r.to}".`);
          if (idle.length) notes.push(`${idle.join(", ")} ${idle.length === 1 ? "has" : "have"} no words or file types, so only you (or the learner) will put files there.`);
          toast(["Folders saved.", ...notes].join(" "));
          folderDraft = null;
          render();
        } }),
      ),
      el("label", { class: "check" }, el("input", { type: "checkbox", checked: c.leaveUnknown, onchange: (e) => save({ leaveUnknown: e.target.checked }) }),
        el("span", {}, "Leave file types no folder claims in Downloads", el("div", { class: "muted small", text: `Otherwise they go to "${c.otherFolder}".` }))),
      el("label", { class: "field" }, el("span", { text: "Add a dated folder inside each folder" }),
        el("select", { onchange: (e) => save({ dateFolders: e.target.value }) },
          [["none", "No"], ["year", "By year (Finance/2026)"], ["month", "By month (Finance/2026-03)"]].map(([v, t]) => el("option", { value: v, text: t, selected: c.dateFolders === v })))),

      el("h2", { text: "Behavior" }),
      el("label", { class: "field" }, el("span", { text: "When to file a new download" }), delaySelect(c.delayMinutes, (v) => save({ delayMinutes: v }))),
      el("label", { class: "field" }, el("span", { text: "Never move files named" }),
        el("textarea", { placeholder: "One per line. Use * for anything, for example  *.torrent  or  keep-*", onchange: (e) => save({ neverMove: parseCsv(e.target.value) }, "Saved.") , text: c.neverMove.join("\n") })),
      ...[["source", "Downloads folder to watch"], ["dest", "Where sorted files go"]].map(([key, label]) =>
        el("div", { class: "field" }, el("strong", { text: label }),
          el("div", { class: "row" }, el("div", { class: "path grow", text: short(c[key]) }),
            el("button", { text: "Change", "aria-label": `Change ${label}`, onclick: async () => {
              const picked = await api.pickFolder(c[key]);
              if (picked) save({ [key]: picked }, key === "dest" ? "New files will be sorted there. Files already sorted stay where they are." : "Now watching that folder. Files already in it are left alone.");
            } })))),
      el("label", { class: "check" }, el("input", { type: "checkbox", checked: state.openAtLogin, disabled: !state.canAutostart, onchange: async (e) => { await api.setLogin(e.target.checked); render(); } }),
        el("span", { text: "Start when I log in to this computer" })),

      el("h2", { text: "Notifications" }),
      el("label", { class: "check" }, el("input", { type: "checkbox", checked: c.notify, onchange: (e) => save({ notify: e.target.checked }) }), el("span", { text: "Tell me when files are filed" })),
      el("label", { class: "check" }, el("input", { type: "checkbox", checked: c.notifyNames, disabled: !c.notify, onchange: (e) => save({ notifyNames: e.target.checked }) }),
        el("span", {}, "Show file names in notifications", el("div", { class: "muted small", text: "Turn off on a shared computer, or if notifications show on your lock screen." }))),

      el("h2", { text: "Learning on this computer" }),
      el("p", { class: "muted small", text: "When you move a filed document to a different folder, the app learns from it and starts recognizing similar documents by their contents. This happens entirely on this computer. What it learns is stored as scrambled codes, not readable words." }),
      el("label", { class: "check" }, el("input", { type: "checkbox", checked: c.learn.enabled, onchange: (e) => save({ learn: { enabled: e.target.checked } }) }), el("span", { text: "Learn from my corrections" })),
      el("label", { class: "field" }, el("span", { text: "How readily it should guess" }),
        el("div", { class: "row" }, el("span", { class: "muted small", text: "Cautious" }),
          el("input", { type: "range", min: 0, max: 100, value: eagerness, "aria-label": "How readily it should guess", "aria-valuetext": eagerness < 34 ? "Cautious" : eagerness < 67 ? "Balanced" : "Eager", class: "grow",
            onchange: (e) => save({ learn: { confidence: 0.95 - (Number(e.target.value) / 100) * 0.4 } }) }),
          el("span", { class: "muted small", text: "Eager" }))),
      el("div", { class: "row" },
        el("span", { class: "grow muted small", text: `Learned from ${plural(state.learned.examples, "document")}, including ${plural(state.learned.corrections, "correction")} from you.` + (state.learned.ready ? "" : " Not guessing yet: it needs documents in at least two folders.") }),
        el("button", { text: "Forget what it learned", onclick: async () => { if (await confirmSheet("Forget everything it learned?", "Your files and folders are not affected. It will start learning again from scratch.", "Forget", true)) { await api.resetLearning(); toast("Forgotten."); } } })),

      el("h2", { text: "Optional AI helper" }),
      el("div", { class: "card stack" },
        el("p", { class: "small", text: "Off by default. If you turn it on, documents that your rules and the on-device learner cannot place are sent to Anthropic's Claude to pick one of your folders. It uses your own Anthropic API key and you pay Anthropic directly for what you use. Pictures, videos, installers and anything a rule already handles are never sent." }),
        el("label", { class: "check" }, el("input", { type: "checkbox", checked: c.ai.enabled && state.canStoreKey, disabled: !state.canStoreKey, onchange: (e) => save({ ai: { enabled: e.target.checked } }, e.target.checked ? (state.hasKey ? "AI helper on." : "AI helper on. Add your key below for it to work.") : "AI helper off. Nothing will be sent.") }),
          el("span", { text: "Use the AI helper for documents it is not sure about" })),
        el("div", { class: "stack", hidden: !c.ai.enabled },
          el("div", { class: "field" }, el("strong", { text: "What is sent" }),
            el("label", { class: "check" }, el("input", { type: "radio", name: "send", checked: !c.ai.sendContents, onchange: () => save({ ai: { sendContents: false } }) }),
              el("span", {}, "Only the file name and the website it came from", el("div", { class: "muted small", text: "Long numbers in the name are hidden." }))),
            el("label", { class: "check" }, el("input", { type: "radio", name: "send", checked: c.ai.sendContents, onchange: () => save({ ai: { sendContents: true } }) }),
              el("span", {}, `Also the first ${c.ai.excerptChars} characters of the document`, el("div", { class: "muted small", text: "More accurate. All digits and email addresses are removed first, but names and other words are sent as written." })))),
          el("label", { class: "field" }, el("span", { text: "Model" }),
            el("select", { onchange: (e) => save({ ai: { model: e.target.value } }) }, meta.models.map((m) => el("option", { value: m.id, text: m.label, selected: c.ai.model === m.id })))),
          state.canStoreKey
            ? el("div", { class: "field" }, el("strong", { text: "Your Anthropic API key" }),
                el("div", { class: "row" }, keyInput,
                  el("button", { text: "Save", onclick: (e) => act(e.target, async () => {
                    const ok = await api.setKey(keyInput.value);
                    keyInput.value = "";
                    if (!ok) return toast("That does not look like an API key.");
                    toast("Key saved, encrypted on this computer. Checking it…");
                    toast(keyMessage(await api.testKey()));
                  }) })),
                el("div", { class: "row" },
                  el("span", { class: "grow muted small", text: state.hasKey ? "A key is saved. It is encrypted by your computer's keychain and is never shown again." : "No key saved. Get one at console.anthropic.com." }),
                  el("button", { text: "Test", disabled: !state.hasKey, onclick: (e) => act(e.target, async () => toast(keyMessage(await api.testKey()))) }),
                  el("button", { class: "danger", text: "Remove", disabled: !state.hasKey, onclick: async () => { await api.clearKey(); toast("Key removed."); render(); } })))
            : el("p", { class: "small", role: "alert", text: "This computer has no secure place to store a key, so the AI helper cannot be used here." }),
        ),
      ),

      el("h2", { text: "Your files and data" }),
      el("div", { class: "card stack" },
        el("div", { class: "row" }, el("span", { class: "grow", text: `${plural(state.filed, "file")} filed so far.` }),
          el("button", { text: "Put everything back…", disabled: !state.filed, onclick: async () => {
            if (!(await confirmSheet("Put every filed file back in Downloads?", `This moves ${plural(state.filed, "file")} out of your sorted folders and back to where each one was downloaded. Files you have since moved or deleted yourself are skipped.`, "Put everything back", true))) return;
            await act(null, async () => toast(putBackMessage(await api.undoAll())));
          } })),
        el("p", { class: "muted small", text: `Removing the app never deletes your files: everything it filed stays in ${short(c.dest)}. To go back to how things were, use "Put everything back" first, then turn off "Start when I log in" and delete the app.` }),
      ),
      el("p", { class: "muted small", text: `Download Sorter ${state.version}` }),
    ),
    el("footer", { class: "bar" }, el("span", { class: "grow" }), el("button", { text: "Quit Download Sorter", title: "Stops sorting until you open the app again", onclick: () => api.quit() })),
  );
}

// ---------- plumbing ----------

function go(next) {
  view = next;
  render();
}

let rendering = false;
let again = false;
let pendingRender = false;
let canStoreKey = null; // unknown until Settings is opened
// A redraw that was held back while the user typed happens as soon as they leave the field.
root.addEventListener("focusout", () => setTimeout(() => pendingRender && render(), 0));

function keyMessage(r) {
  return r === null ? "The key works."
    : r === "key" ? "Anthropic rejected that key."
    : r === "unreadable" ? "The saved key can no longer be read on this computer. Please paste it again."
    : r === "offline" ? "Could not reach Anthropic. Check your internet."
    : "Anthropic returned an error. Try again later.";
}
async function render(keepScroll) {
  if (rendering) return (again = true);
  rendering = true;
  try {
    const scroller = root.querySelector(".scroll");
    const top = scroller ? scroller.scrollTop : 0;
    const active = document.activeElement;
    const typing = active && root.contains(active) && (active.tagName === "TEXTAREA" || (active.tagName === "INPUT" && ["text", "password"].includes(active.type)));
    state = await api.state();
    meta ||= await api.meta();
    // Only the Settings screen needs to know whether a key can be stored securely.
    if (view === "settings" && state.config.setupDone && canStoreKey === null) canStoreKey = await api.canStoreKey().catch(() => false);
    state.canStoreKey = canStoreKey !== false;
    // Do not redraw the settings form under someone who is typing in it.
    if (view === "settings" && typing && state.config.setupDone) return (pendingRender = true);
    pendingRender = false;
    if (!state.config.setupDone) renderSetup();
    else if (view === "settings") renderSettings();
    else await renderMain();
    const after = root.querySelector(".scroll");
    if (after && (keepScroll !== false)) after.scrollTop = top;
  } finally {
    rendering = false;
    if (again) { again = false; render(); }
  }
}

// Used by the automated screenshot check.
window.__show = async (name) => {
  if (name === "settings") go("settings");
  if (name === "preview") await openPreview();
  if (name === "settings-ai") { go("settings"); setTimeout(() => { const s = root.querySelector(".scroll"); s.scrollTop = s.scrollHeight * 0.62; }, 300); }
};

api.onChanged(() => render());
render();
