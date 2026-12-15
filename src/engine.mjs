// The sorting engine. Plain Node, no Electron: the desktop app and the test
// suite both drive it through createEngine(). It owns four small files in its
// home directory (settings, state, the move log, the learner's word table)
// and never touches anything outside the user's chosen downloads folder and
// sorted folder.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { sanitizeConfig, folderProblem, cleanFolderName, extOf, readableName, hasKeyword, matchesPattern, READABLE } from "./config.mjs";
import { extractText, sourceSites, maskNumbers } from "./extract.mjs";
import { features, emptyModel, learn, predict } from "./learn.mjs";
import { chooseFolder } from "./ai.mjs";

// Names browsers and tools use while a download is still in progress.
const TEMP_EXT = new Set(["crdownload", "download", "part", "partial", "tmp", "opdownload", "filepart", "!ut", "aria2", "downloading"]);
const SYSTEM_FILES = new Set(["desktop.ini", "thumbs.db", "ehthumbs.db", ".ds_store"]);
const PARTIAL_SUFFIXES = [".part", ".crdownload", ".aria2", ".download"];
const STABLE_MS = 10_000; // a file must be unchanged this long before we consider it finished
const SCAN_MS = 5_000;

const uid = () => crypto.randomBytes(8).toString("hex");

export function createEngine({ home, getApiKey = async () => null, aiBaseURL, userHome, defaults = {}, neverTouch = [], now = () => Date.now(), stableMs = STABLE_MS, scanMs = SCAN_MS }) {
  const FILES = {
    config: path.join(home, "config.json"),
    state: path.join(home, "state.json"),
    log: path.join(home, "moves.jsonl"),
    model: path.join(home, "model.json"),
  };
  fs.mkdirSync(home, { recursive: true });

  // ---------- tiny persistence helpers ----------

  const readJson = (p, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      return fallback;
    }
  };
  const writeJson = (p, value) => {
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    // Atomic: a crash never leaves a half-written file. On Windows the rename
    // can briefly fail while antivirus or the indexer has the old file open.
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, p);
        return;
      } catch (err) {
        if (attempt >= 8 || !["EPERM", "EBUSY", "EACCES"].includes(err.code)) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
      }
    }
  };

  // A settings file that exists but cannot be parsed is kept as a backup, and
  // the app drops back to first-run setup (which moves nothing) instead of
  // quietly running with defaults against the user's real folders.
  let rawConfig = readJson(FILES.config, null);
  if (!rawConfig && fs.existsSync(FILES.config)) {
    try {
      fs.copyFileSync(FILES.config, FILES.config + ".damaged");
    } catch {
      /* best effort */
    }
    rawConfig = null;
  }
  // Nothing is written to disk until the user finishes setup; `defaults` (for
  // example the real, possibly relocated, Downloads folder) only pre-fill it.
  let config = sanitizeConfig(rawConfig || defaults, userHome);

  // The learner's word table stores salted hashes, not readable words, so the
  // file does not reveal what the user's documents say.
  const saltFile = path.join(home, "salt");
  let salt;
  try {
    salt = fs.readFileSync(saltFile, "utf8");
  } catch {
    salt = crypto.randomBytes(16).toString("hex");
    fs.writeFileSync(saltFile, salt);
  }
  const hashed = (feats) => feats.map((t) => crypto.createHash("sha256").update(salt + t).digest("base64url").slice(0, 10));
  const isMap = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  // State describes one particular downloads folder. If it was written for a
  // different folder, or is damaged, it is discarded: a fresh snapshot is then
  // taken, which treats everything present as "older files" and moves nothing.
  const loadState = () => {
    const fresh = { source: config.source, snapshotTaken: false, backlog: {}, kept: {} };
    const s = readJson(FILES.state, null);
    if (!isMap(s) || !isMap(s.backlog) || !isMap(s.kept)) return fresh;
    if (typeof s.source === "string" ? !samePath(s.source, config.source) : false) return fresh;
    return { ...fresh, ...s, source: s.source || config.source };
  };
  const saveState = (s) => writeJson(FILES.state, s);
  // A damaged word table is simply forgotten; it never stops sorting.
  const loadModel = () => {
    const m = readJson(FILES.model, null);
    const ok = isMap(m) && Number.isFinite(m.n) && isMap(m.vocab) && isMap(m.classes) &&
      Object.values(m.classes).every((c) => isMap(c) && Number.isFinite(c.docs) && Number.isFinite(c.total) && isMap(c.tokens));
    return ok ? m : emptyModel();
  };

  // One mutating operation at a time: the watcher, a bulk sort, undo and
  // corrections all move files and append to the same log.
  let chain = Promise.resolve();
  const lock = (fn) => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };

  let listener = () => {};
  const emit = (event) => {
    try {
      listener(event);
    } catch {
      /* a UI error must never stop sorting */
    }
  };

  // ---------- the move log ----------

  function appendLog(record, second) {
    let lead = "";
    try {
      const size = fs.statSync(FILES.log).size;
      if (size > 0) {
        const fd = fs.openSync(FILES.log, "r");
        const last = Buffer.alloc(1);
        fs.readSync(fd, last, 0, 1, size - 1);
        fs.closeSync(fd);
        if (last[0] !== 0x0a) lead = "\n"; // a crash left a torn last line: start a fresh one
      }
    } catch {
      /* no log yet */
    }
    fs.appendFileSync(FILES.log, lead + JSON.stringify(record) + "\n" + (second ? JSON.stringify(second) + "\n" : ""));
    logCache = null;
  }
  let logCache = null; // { key, entries }

  /** Every line that parses; a torn last line after a crash is simply skipped. */
  function readLog() {
    let raw;
    try {
      const st = fs.statSync(FILES.log);
      const key = `${st.size}:${st.mtimeMs}`;
      if (logCache && logCache.key === key) return logCache.entries;
      raw = fs.readFileSync(FILES.log, "utf8");
      logCache = { key, entries: null };
    } catch {
      return [];
    }
    const out = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(upgrade(JSON.parse(line)));
      } catch {
        /* skip */
      }
    }
    if (logCache) logCache.entries = out;
    return out;
  }

  // Log lines written by the first version of the app.
  function upgrade(e) {
    if (e.id || e.undo) return e;
    if (e.undoOf) return { ts: e.ts, undo: e.undoOf };
    const r = String(e.reason || "");
    const kind = r.startsWith("keyword") ? "keyword" : r.startsWith("file type") ? "type" : r.startsWith("learned") ? "learned"
      : r === "AI" ? "ai" : r.startsWith("you moved") ? "you" : r.startsWith("unrecognized") ? "other" : "unsure";
    return { id: e.ts + e.to, ts: e.ts, from: e.from, to: e.to, folder: e.category, why: { kind, detail: (/"(.+)"/.exec(r) || [])[1] || "" } };
  }

  /** Files that were filed and not since put back, newest first. */
  function activeMoves() {
    const entries = readLog();
    const gone = new Set(entries.filter((e) => e.undo).map((e) => e.undo));
    return entries.filter((e) => e.id && !gone.has(e.id)).reverse();
  }

  // ---------- folders and paths ----------

  const folderNames = () => [...new Set([...config.folders.map((f) => f.name), config.otherFolder])];
  const topicFolders = () => config.folders.filter((f) => f.keywords.length || f.hint);
  const isTopic = (name) => topicFolders().some((f) => f.name === name);

  function targetDir(folder, date = new Date(now())) {
    const parts = folder.split("/");
    if (config.dateFolders === "year") parts.push(String(date.getFullYear()));
    if (config.dateFolders === "month") parts.push(`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`);
    const dir = path.join(config.dest, ...parts);
    // Belt and braces: folder names are cleaned when settings are saved, but a
    // path that escapes the sorted folder must never be used.
    const rel = path.relative(config.dest, dir);
    if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) throw new Error("unsafe folder name");
    return dir;
  }

  function candidateName(name, i) {
    if (i === 1) return name;
    const p = path.parse(name);
    return `${p.name} (${i})${p.ext}`;
  }

  /**
   * Move a file into `dir` without ever overwriting something already there.
   * The hard-link step either creates the new name or fails because it exists,
   * in one atomic operation, so two files racing for one name cannot clobber
   * each other. Returns the final path.
   */
  const realDir = (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };

  async function moveExclusive(from, dir, name, expect) {
    await fsp.mkdir(dir, { recursive: true });
    // Already in that folder? The same folder can be reached under another
    // spelling (capitals, accents, a shortcut, a dated subfolder named like a
    // real one). Moving a file onto itself must be a no-op, never a delete.
    if (samePath(realDir(path.dirname(from)), realDir(dir))) return from;
    // Windows tools choke on paths over 260 characters: shorten the name rather than create one.
    if (process.platform === "win32" && path.join(dir, name).length > 250) {
      const p = path.parse(name);
      name = p.name.slice(0, Math.max(8, 250 - dir.length - p.ext.length - 8)) + p.ext;
    }
    for (let i = 1; i < 1000; i++) {
      const to = path.join(dir, candidateName(name, i));
      try {
        await fsp.link(from, to);
      } catch (err) {
        if (err.code === "EEXIST") {
          // Is that name already a second link to THIS file? That happens when an
          // earlier attempt linked it but could not remove the original (open in
          // another program, or a shutdown mid-move). Finish that move instead of
          // making "name (2)". nlink >= 2 proves there really are two names.
          const [s, d] = await Promise.all([fsp.lstat(from, { bigint: true }), fsp.lstat(to, { bigint: true }).catch(() => null)]);
          if (d && s.isFile() && s.nlink >= 2n && s.ino !== 0n && s.ino === d.ino && s.dev === d.dev) {
            await fsp.unlink(from);
            return to;
          }
          continue;
        }
        // Different drive, or a file system without hard links (exFAT, FAT32,
        // network shares). Copy to a hidden temporary name first so a
        // half-finished copy is never visible under the real name, claim the
        // real name exclusively, swap the finished copy in, then remove the original.
        if (fs.existsSync(to)) continue;
        const part = path.join(dir, `.dlsorter-${uid()}.part`);
        let claimed = false;
        try {
          await fsp.copyFile(from, part);
          const [a, b] = await Promise.all([fsp.stat(from), fsp.stat(part)]);
          if (a.size !== b.size || (expect && (a.size !== expect.size || Math.round(a.mtimeMs) !== expect.mtimeMs))) {
            throw new Error("file changed while it was being copied");
          }
          await fsp.utimes(part, a.atime, a.mtime).catch(() => {});
          try {
            await (await fsp.open(to, "wx")).close(); // fails if the name was taken meanwhile
            claimed = true;
          } catch (err2) {
            if (err2.code === "EEXIST") {
              await fsp.unlink(part).catch(() => {});
              continue;
            }
            throw err2;
          }
          await fsp.rename(part, to); // replaces only our own empty placeholder
          // Last look before the original goes: if anything wrote to it, or replaced
          // it, since we copied, our copy is stale and the original must stay.
          const now2 = await fsp.stat(from);
          if (now2.size !== a.size || now2.mtimeMs !== a.mtimeMs || now2.ino !== a.ino) throw new Error("file changed while it was being copied");
          await fsp.unlink(from);
        } catch (err3) {
          await fsp.unlink(part).catch(() => {});
          if (claimed) await fsp.unlink(to).catch(() => {}); // take the copy back; the original is untouched
          // The drive the sorted folder is on does not allow this name (":" or "?" on FAT/exFAT/NTFS, or too long).
          const portable = name.replace(/[<>:"|?*\\\u0000-\u001f]/g, "_").replace(/[. ]+$/, "").slice(0, 200) || "file";
          if (["EINVAL", "ENAMETOOLONG", "EILSEQ"].includes(err3.code) && portable !== name) {
            name = portable;
            i = 0;
            continue;
          }
          throw err3;
        }
        return to;
      }
      // Linked: the file now has both names. Remove the old one, but only if it
      // is still the file we linked. If a newer file took that name in the
      // meantime, it is a different download and stays where it is.
      try {
        const [s, d] = await Promise.all([fsp.lstat(from, { bigint: true }), fsp.lstat(to, { bigint: true })]);
        if (s.ino === d.ino && s.dev === d.dev) await fsp.unlink(from);
      } catch (err) {
        if (err.code === "ENOENT") return to; // the original is already gone
        // In use or locked: take the new name back so nothing is left half-moved.
        // (If even that fails, the retry recognises the leftover link above.)
        await fsp.unlink(to).catch(() => {});
        throw err;
      }
      return to;
    }
    throw new Error("too many files with the same name");
  }

  // ---------- reading the downloads folder ----------

  /** { ok, files: [{ name, size, mtimeMs, birthtimeMs }] }. ok=false means "could not look", never "empty". */
  function listSource() {
    let dirents;
    try {
      dirents = fs.readdirSync(config.source, { withFileTypes: true });
    } catch (err) {
      return { ok: false, error: err.code || "UNREADABLE", files: [] };
    }
    const files = [];
    // Linux file names are case-sensitive: "Report.pdf" and "report.pdf.part" are unrelated there.
    const fold = process.platform === "linux" ? (n) => n : (n) => n.toLowerCase();
    const names = new Set(dirents.map((d) => fold(d.name)));
    const own = neverTouch.filter(Boolean).map((p) => path.resolve(p));
    for (const d of dirents) {
      // Regular files only: no folders, no app bundles, no shortcuts/symlinks.
      // On Windows, files in a OneDrive-backed folder are reported as links by the
      // directory listing; lstat below is what decides whether it is a regular file.
      if (!(d.isFile() || d.isSymbolicLink()) || d.name.startsWith(".") || d.name.startsWith("~$") || SYSTEM_FILES.has(d.name.toLowerCase())) continue;
      if (TEMP_EXT.has(extOf(d.name)) || /\.(!qb|!ut|bc!)$/i.test(d.name)) continue;
      // Firefox and others keep a placeholder under the final name while "name.part" fills up.
      if (PARTIAL_SUFFIXES.some((sfx) => names.has(fold(d.name + sfx)))) continue;
      // The app's own program file (an AppImage or portable .exe run from Downloads) must stay put.
      if (own.includes(path.resolve(config.source, d.name))) continue;
      // Open in Word/Excel/PowerPoint right now ("~$name" or, for long names, "~$" + name minus its first two letters).
      const lower = fold(d.name);
      if (names.has("~$" + lower) || names.has("~$" + lower.slice(1)) || names.has("~$" + lower.slice(2))) continue;
      if (names.has(fold(`.~lock.${d.name}#`))) continue; // open in LibreOffice
      try {
        const st = fs.lstatSync(path.join(config.source, d.name));
        if (!st.isFile()) continue; // a real shortcut/symlink, junction, or folder
        files.push({ name: d.name, size: st.size, mtimeMs: Math.round(st.mtimeMs), birthtimeMs: Math.round(st.birthtimeMs || 0) });
      } catch {
        /* vanished between listing and stat */
      }
    }
    return { ok: true, files };
  }

  const samePath = (a, b) => {
    const [x, y] = [path.resolve(a), path.resolve(b)];
    return process.platform === "linux" ? x === y : x.toLowerCase() === y.toLowerCase();
  };
  const sameFile = (mark, f) => !!mark && mark.size === f.size && mark.mtimeMs === f.mtimeMs;
  const markOf = (f) => ({ size: f.size, mtimeMs: f.mtimeMs });

  /** Forget marks for files that are no longer there, so a later file with the same name is treated as new. */
  function pruneMarks(state, files) {
    const byName = new Map(files.map((f) => [f.name, f]));
    let changed = false;
    for (const key of ["backlog", "kept"]) {
      for (const name of Object.keys(state[key])) {
        if (!sameFile(state[key][name], byName.get(name) || {})) {
          delete state[key][name];
          changed = true;
        }
      }
    }
    return changed;
  }

  // ---------- deciding where a file goes ----------

  function learnerReady(model) {
    const names = new Set(folderNames());
    const solid = Object.entries(model.classes).filter(([n, c]) => names.has(n) && c.docs >= 5);
    return config.learn.enabled && model.n >= config.learn.minExamples && solid.length >= 2;
  }

  /** Returns null (leave it alone) or { folder, why, feats?, teach?, aiError? }. */
  async function classify(name, file, { useAi = true } = {}) {
    if (config.neverMove.some((p) => matchesPattern(name, p))) return null;
    const ext = extOf(name);
    const readable = READABLE.includes(ext);
    const typed = (f) => !f.types.length || f.types.includes(ext);
    const needSites = config.folders.some((f) => f.keywords.length);
    const sites = needSites ? await sourceSites(file) : [];
    const hay = `${readableName(name)} ${sites.join(" ")}`;

    // 1. A folder whose words appear in the file name (and whose file types match, if it lists any).
    for (const f of config.folders) {
      if (!f.keywords.length || !typed(f) || (!f.types.length && !readable)) continue;
      const hit = f.keywords.find((k) => hasKeyword(hay, k));
      if (hit) {
        const feats = readable && config.learn.enabled ? features({ name, ext, sites, text: await extractText(file, ext) }) : null;
        return { folder: f.name, why: { kind: "keyword", detail: hit }, feats, teach: true };
      }
    }

    const byType = config.folders.find((f) => !f.keywords.length && f.types.includes(ext));
    if (!readable) {
      return byType ? { folder: byType.name, why: { kind: "type", detail: ext } } : { folder: config.otherFolder, why: { kind: "other", detail: ext } };
    }

    // 2. The on-device learner. Reads the document locally; nothing leaves this computer.
    let text = null;
    let feats = null;
    const model = loadModel();
    if (learnerReady(model)) {
      text = await extractText(file, ext);
      feats = features({ name, ext, sites, text });
      const allowed = new Set(folderNames());
      const [best] = predict(model, hashed(feats)).filter((p) => allowed.has(p.label));
      if (best && best.p >= config.learn.confidence && model.classes[best.label].docs >= 5) {
        return { folder: best.label, why: { kind: "learned" }, feats };
      }
    }

    // 3. Cloud AI: only when switched on and a key is saved.
    let aiError;
    const topics = topicFolders();
    if (useAi && config.ai.enabled && topics.length) {
      const apiKey = await getApiKey();
      if (apiKey) {
        if (config.ai.sendContents && text === null) text = await extractText(file, ext);
        const res = await chooseFolder({
          apiKey,
          model: config.ai.model,
          baseURL: aiBaseURL,
          folders: topics.map((f) => ({ name: f.name, hint: f.hint })),
          name: maskNumbers(name), // digits and e-mail addresses in a file name are often personal
          sites,
          text: config.ai.sendContents ? (text || "").slice(0, config.ai.excerptChars) : "",
        });
        if (res.folder) {
          return { folder: res.folder, why: { kind: "ai" }, feats };
        }
        aiError = res.error;
      } else {
        aiError = "key";
      }
    }

    // 4. Nothing recognised it: file by type, flagged as "not sure" when topic folders exist it might belong in.
    const folder = byType ? byType.name : config.otherFolder;
    return { folder, why: { kind: topics.length ? "unsure" : byType ? "type" : "other", detail: ext }, feats, aiError };
  }

  function teach(folder, feats, weight = 1) {
    if (!feats || !feats.length || !config.learn.enabled) return;
    const model = loadModel();
    learn(model, folder, hashed(feats), weight);
    if (weight > 1) model.corrections = (model.corrections || 0) + 1;
    writeJson(FILES.model, model);
  }

  async function featuresOf(file) {
    const name = path.basename(file);
    const ext = extOf(name);
    if (!READABLE.includes(ext) || !config.learn.enabled) return null;
    return features({ name, ext, sites: await sourceSites(file), text: await extractText(file, ext) });
  }

  const inodeOf = (p) => {
    try {
      const st = fs.statSync(p, { bigint: true });
      return st.ino ? String(st.ino) : undefined;
    } catch {
      return undefined;
    }
  };
  let historyBroken = false;

  // ---------- filing one file ----------

  async function fileOne(f, { useAi = true, batch } = {}) {
    const from = path.join(config.source, f.name);
    const decision = await classify(f.name, from, { useAi });
    if (!decision) return { skipped: true };
    if (decision.why.kind === "other" && config.leaveUnknown) return { skipped: true };
    // The file may have changed or gone while we were reading it.
    let st;
    try {
      st = await fsp.lstat(from);
    } catch {
      return { skipped: true };
    }
    if (!st.isFile() || st.size === 0 || st.size !== f.size || Math.round(st.mtimeMs) !== f.mtimeMs) return { skipped: true, changed: true };
    const to = await moveExclusive(from, targetDir(decision.folder), f.name, f);
    if (to === from) return { skipped: true }; // it was already in that folder
    const entry = { id: uid(), ts: new Date(now()).toISOString(), from, to, size: f.size, ino: inodeOf(to), folder: decision.folder, why: decision.why };
    if (batch) entry.batch = batch;
    try {
      appendLog(entry);
    } catch (err) {
      // No history means no Undo. Put the file back and stop sorting until the history can be written again.
      await moveExclusive(to, path.dirname(from), path.basename(from)).catch(() => {});
      historyBroken = true;
      emit({ type: "changed" });
      throw err;
    }
    try {
      if (decision.teach) teach(decision.folder, decision.feats);
    } catch {
      /* a learner problem never turns a finished, recorded move into a failure */
    }
    return { entry, aiError: decision.aiError };
  }

  // ---------- watching ----------

  const seen = new Map(); // name -> { size, mtimeMs, since }
  const failures = new Map(); // name -> { count, retryAt, code }
  let timer = null;
  let watcher = null;
  let running = false;
  let soon = () => {};
  let lastRead = { ok: true };
  let busy = null; // { label, done, total }
  let aiProblem = null;

  let lastTickAt = 0;
  async function tick() {
    if (!config.setupDone || config.paused || busy) return;
    if (historyBroken) {
      try {
        fs.appendFileSync(FILES.log, ""); // writable again?
        historyBroken = false;
      } catch {
        return emit({ type: "changed" });
      }
    }
    const listing = listSource();
    lastRead = listing;
    if (!listing.ok) return emit({ type: "changed" });
    const state = loadState();
    let dirty = pruneMarks(state, listing.files);
    if (!state.snapshotTaken) {
      state.source = config.source;
      // First successful look: everything already here is "older files". They
      // are left alone until the user asks for them to be sorted.
      for (const f of listing.files) state.backlog[f.name] = markOf(f);
      state.snapshotTaken = true;
      dirty = true;
    }
    if (dirty) saveState(state);

    const present = new Set(listing.files.map((f) => f.name));
    for (const name of seen.keys()) if (!present.has(name)) seen.delete(name);
    for (const name of failures.keys()) if (!present.has(name)) failures.delete(name);

    const t = now();
    // A gap far longer than any scan interval means the computer slept (or the
    // clock jumped). "Unchanged since before the gap" proves nothing about a
    // download that was mid-flight, so the stability wait starts over.
    if (lastTickAt && (t - lastTickAt > 120_000 || t < lastTickAt)) for (const v of seen.values()) v.since = t;
    lastTickAt = t;
    for (const f of listing.files) {
      if (historyBroken) break;
      if (sameFile(state.backlog[f.name], f) || sameFile(state.kept[f.name], f)) continue;
      const prev = seen.get(f.name);
      if (!prev || prev.size !== f.size || prev.mtimeMs !== f.mtimeMs) {
        seen.set(f.name, { ...markOf(f), since: t });
        continue;
      }
      if (f.size === 0) continue; // placeholder a browser or cloud drive has not filled in
      if (t - prev.since < stableMs) continue;
      if (t - Math.max(f.birthtimeMs, f.mtimeMs, 0) < config.delayMinutes * 60_000 && t - prev.since < config.delayMinutes * 60_000) continue;
      const fail = failures.get(f.name);
      if (fail && t < fail.retryAt) continue;
      try {
        const res = await fileOne(f);
        if (res.entry) {
          seen.delete(f.name);
          failures.delete(f.name);
          aiProblem = res.aiError || (res.entry.why.kind === "ai" ? null : aiProblem);
          emit({ type: "filed", entry: res.entry });
        } else if (res.changed) {
          seen.delete(f.name); // still being written after all: start the wait again
        } else {
          // A "never move" rule matched: remember it so we do not re-check every scan.
          state.kept[f.name] = markOf(f);
          saveState(state);
        }
      } catch (err) {
        // In use, locked, or no permission. Leave it where it is and try again later, backing off.
        const count = (fail?.count || 0) + 1;
        failures.set(f.name, { count, code: err.code || "ERROR", retryAt: t + Math.min(3_600_000, 30_000 * 2 ** (count - 1)) });
        emit({ type: "changed" });
      }
    }
  }

  function start(onEvent = () => {}) {
    listener = onEvent;
    stop();
    running = true;
    const watch = () => {
      if (watcher || !running) return;
      try {
        watcher = fs.watch(config.source, () => soon(500));
        // The folder was deleted, renamed or unmounted: drop the watcher and let the timer try again later.
        watcher.on("error", () => {
          watcher?.close();
          watcher = null;
        });
      } catch {
        watcher = null;
      }
    };
    // Scan often only while something is waiting to be filed. When the folder
    // is quiet and the OS is watching it for us, a slow heartbeat is enough.
    const loop = async () => {
      if (!running) return;
      await lock(tick).catch(() => {});
      watch();
      const waiting = seen.size > 0 || failures.size > 0 || !watcher || !lastRead.ok;
      soon(waiting ? scanMs : scanMs * 6);
    };
    let dueAt = Infinity;
    soon = (ms) => {
      if (!running) return;
      const at = Date.now() + ms;
      if (timer && dueAt <= at) return; // an earlier scan is already scheduled
      clearTimeout(timer);
      dueAt = at;
      timer = setTimeout(() => {
        timer = null;
        dueAt = Infinity;
        loop();
      }, ms);
      timer.unref?.();
    };
    watch();
    sweepPartials();
    return loop();
  }

  /** Remove temporary copies left behind by a crash mid-move (only our own, only when a day old). */
  function sweepPartials() {
    const walk = (dir, depth) => {
      if (depth > 5) return;
      let ds;
      try {
        ds = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of ds) {
        const p = path.join(dir, d.name);
        if (d.isDirectory()) walk(p, depth + 1);
        else if (/^\.dlsorter-[0-9a-f]{16}\.part$/.test(d.name)) {
          try {
            if (Date.now() - fs.statSync(p).mtimeMs > 86_400_000) fs.unlinkSync(p);
          } catch {
            /* leave it */
          }
        }
      }
    };
    setTimeout(() => walk(config.dest, 0), 30_000).unref?.();
  }

  function stop() {
    running = false;
    clearTimeout(timer);
    if (watcher) watcher.close();
    timer = watcher = null;
  }

  // ---------- history, undo, corrections ----------

  const stillThere = (e) => {
    try {
      const st = fs.statSync(e.to, { bigint: true });
      if (!st.isFile()) return false;
      // The same file (even if edited since), or, for history without a recorded
      // identity, a file of the same size. Anything else at that path is not ours.
      if (e.ino && String(st.ino) === e.ino) return true;
      return e.size == null || Number(st.size) === e.size;
    } catch {
      return false;
    }
  };
  const present = (e) => ({ ...e, name: path.basename(e.to), exists: stillThere(e) });

  function history({ query = "", limit = 50 } = {}) {
    const q = query.trim().toLowerCase();
    let moves = activeMoves();
    if (q) moves = moves.filter((e) => path.basename(e.to).toLowerCase().includes(q) || e.folder.toLowerCase().includes(q));
    return { total: moves.length, items: moves.slice(0, limit).map(present) };
  }

  async function putBack(entries) {
    const state = loadState();
    let done = 0;
    let missing = 0;
    let failed = 0;
    for (const e of entries) {
      if (!stillThere(e)) {
        missing++;
        continue;
      }
      try {
        // Back to where it was downloaded if that folder is still there; otherwise the current downloads folder.
        // (Never recreate a folder the user has since removed.)
        const home = fs.existsSync(path.dirname(e.from)) ? path.dirname(e.from) : config.source;
        const back = await moveExclusive(e.to, home, path.basename(e.from));
        if (back === e.to) {
          missing++;
          continue;
        }
        appendLog({ ts: new Date(now()).toISOString(), undo: e.id });
        // The user wants this one in Downloads: do not sort it again.
        if (samePath(path.dirname(back), config.source)) {
          const st = fs.statSync(back);
          state.kept[path.basename(back)] = { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
        }
        done++;
        // Tidy up: remove the sorted folder if this emptied it (rmdir refuses when anything is left).
        let dir = path.dirname(e.to);
        for (let i = 0; i < 5; i++) {
          // Only ever inside the current sorted folder (a path on another drive is "absolute" here, not "..").
          const rel = path.relative(config.dest, dir);
          if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) break;
          try {
            await fsp.rmdir(dir);
          } catch {
            break;
          }
          dir = path.dirname(dir);
        }
      } catch {
        failed++; // still there, but locked or not permitted
      }
    }
    saveState(state);
    emit({ type: "changed" });
    return { done, missing, failed };
  }

  const undo = (ids) => lock(() => putBack(activeMoves().filter((e) => ids.includes(e.id))));
  const undoBatch = (batch) => lock(() => putBack(activeMoves().filter((e) => e.batch === batch)));
  const undoEverything = () => lock(() => putBack(activeMoves()));

  async function relocate(e, folder, why) {
    const to = await moveExclusive(e.to, targetDir(folder, new Date(e.ts)), path.basename(e.to));
    const ts = new Date(now()).toISOString();
    const entry = { id: uid(), ts, from: e.from, to, size: e.size, ino: e.ino, folder, why };
    try {
      // One write for both records, so the history can never hold half of a correction.
      appendLog({ ts, undo: e.id }, entry);
    } catch (err) {
      if (to !== e.to) await moveExclusive(to, path.dirname(e.to), path.basename(e.to)).catch(() => {});
      throw err;
    }
    return entry;
  }

  /** The user picked a different folder: move it and learn from it (weighted heavily). */
  const recategorize = (id, folder) =>
    lock(async () => {
      const e = activeMoves().find((m) => m.id === id);
      if (!e || e.folder === folder || !folderNames().includes(folder) || !stillThere(e)) return null;
      const feats = await featuresOf(e.to);
      const entry = await relocate(e, folder, { kind: "you" });
      teach(folder, feats, config.learn.correctionWeight);
      emit({ type: "changed" });
      return entry;
    });

  const unsureMoves = () => activeMoves().filter((e) => e.why?.kind === "unsure").slice(0, 500).filter(stillThere);

  /** Let the learner look again at documents it could not place earlier. */
  const refileUnsure = () =>
    lock(async () => {
      const model = loadModel();
      const list = unsureMoves();
      if (!learnerReady(model)) return { moved: 0, left: list.length, notReady: true };
      const allowed = new Set(folderNames());
      let moved = 0;
      busy = { label: "Looking again at unsure files", done: 0, total: list.length };
      try {
        for (const e of list) {
          try {
            const feats = await featuresOf(e.to);
            const [best] = feats ? predict(model, hashed(feats)).filter((p) => allowed.has(p.label)) : [];
            if (best && best.p >= config.learn.confidence && best.label !== e.folder && model.classes[best.label].docs >= 5) {
              await relocate(e, best.label, { kind: "learned" });
              moved++;
            }
          } catch {
            /* locked or unreadable: leave this one for next time */
          }
          busy.done++;
          emit({ type: "changed" });
        }
      } finally {
        busy = null;
      }
      emit({ type: "changed" });
      return { moved, left: list.length - moved };
    });

  /**
   * The user tidied by hand: a filed document was dragged to a different
   * sorted folder in the file manager. Find it, fix the history, and treat it
   * as a correction instead of showing a dead row.
   */
  const reconcile = () =>
    lock(async () => {
      const lost = activeMoves().slice(0, 300).filter((e) => !stillThere(e));
      if (!lost.length) return 0;
      const index = new Map(); // "name|size" -> path
      const walk = (dir, depth) => {
        if (depth > 5 || index.size > 50_000) return;
        let ds;
        try {
          ds = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const d of ds) {
          const p = path.join(dir, d.name);
          if (d.isDirectory()) walk(p, depth + 1);
          else if (d.isFile() || d.isSymbolicLink()) {
            try {
              const st = fs.lstatSync(p);
              if (st.isFile()) index.set(`${d.name}|${st.size}`, p);
            } catch {
              /* skip */
            }
          }
        }
      };
      walk(config.dest, 0);
      const byLength = [...folderNames()].sort((a, b) => b.length - a.length);
      let fixed = 0;
      for (const e of lost) {
        if (e.size == null) continue;
        const found = index.get(`${path.basename(e.to)}|${e.size}`);
        if (!found) continue;
        // Only the very same file counts. Without a recorded identity (history
        // from the first version), a same-named, same-sized file that some other
        // history row already points at is not ours to adopt.
        if (e.ino ? inodeOf(found) !== e.ino : activeMoves().some((m) => m.to === found)) continue;
        const rel = path.relative(config.dest, path.dirname(found)).split(path.sep).join("/");
        const folder = byLength.find((n) => rel === n || rel.startsWith(n + "/"));
        if (!folder) continue;
        const ts = new Date(now()).toISOString();
        appendLog({ ts, undo: e.id });
        appendLog({ id: uid(), ts, from: e.from, to: found, size: e.size, ino: e.ino, folder, why: { kind: "you" } });
        if (folder !== e.folder) teach(folder, await featuresOf(found), config.learn.correctionWeight);
        fixed++;
      }
      if (fixed) emit({ type: "changed" });
      return fixed;
    });

  /**
   * Teach the learner from documents that are already filed (by a rule or by
   * the user). Used once when upgrading from a version that had no learner.
   */
  const relearnFromHistory = () =>
    lock(async () => {
      if (!config.learn.enabled) return 0;
      const model = emptyModel();
      const allowed = new Set(folderNames());
      for (const e of activeMoves()) {
        const kind = e.why?.kind;
        if ((kind !== "keyword" && kind !== "you") || !allowed.has(e.folder) || !stillThere(e)) continue;
        const feats = await featuresOf(e.to);
        if (!feats) continue;
        learn(model, e.folder, hashed(feats), kind === "you" ? config.learn.correctionWeight : 1);
        if (kind === "you") model.corrections++;
      }
      writeJson(FILES.model, model);
      emit({ type: "changed" });
      return model.n;
    });

  // ---------- older files (the backlog) ----------

  function backlogFiles() {
    const listing = listSource();
    if (!listing.ok) return [];
    const state = loadState();
    return listing.files.filter((f) => sameFile(state.backlog[f.name], f) && !wouldSkip(f.name));
  }

  /** Files the settings say to leave where they are. Cheap: looks at the name only. */
  function wouldSkip(name) {
    if (config.neverMove.some((p) => matchesPattern(name, p))) return true;
    if (!config.leaveUnknown) return false;
    const ext = extOf(name);
    return !READABLE.includes(ext) && !config.folders.some((f) => f.types.includes(ext));
  }

  /** Where each older file would go. Rules and the on-device learner only: a preview never calls AI. */
  async function previewBacklog() {
    const items = [];
    for (const f of backlogFiles()) {
      const d = await classify(f.name, path.join(config.source, f.name), { useAi: false });
      if (d) items.push({ name: f.name, folder: d.folder, why: d.why });
    }
    return items;
  }

  /** Sort the chosen older files. Files it cannot move are reported, never fatal. */
  const sortBacklog = (names) =>
    lock(async () => {
      const want = new Set(names);
      const files = backlogFiles().filter((f) => want.has(f.name));
      const batch = uid();
      const state = loadState();
      const failed = [];
      let moved = 0;
      let skipped = 0;
      busy = { label: "Sorting older files", done: 0, total: files.length };
      emit({ type: "changed" });
      try {
        for (const f of files) {
          if (historyBroken) break;
          try {
            const res = await fileOne(f, { batch });
            if (res.entry) {
              moved++;
              delete state.backlog[f.name];
            } else {
              skipped++;
            }
          } catch (err) {
            failed.push({ name: f.name, code: err.code || "ERROR" });
          }
          busy.done++;
          emit({ type: "changed" });
        }
      } finally {
        busy = null;
        saveState(state);
      }
      emit({ type: "changed" });
      return { moved, failed, skipped, batch };
    });

  // ---------- settings ----------

  function saveConfig(next) {
    next = next && typeof next === "object" ? next : {};
    // A partial patch like { ai: { sendContents: true } } changes only that one
    // field. It must never reset (or re-enable) its siblings.
    const merged = { ...config, ...next };
    for (const key of ["learn", "ai"]) {
      if (next[key] && typeof next[key] === "object") merged[key] = { ...config[key], ...next[key] };
      else merged[key] = config[key];
    }
    const clean = sanitizeConfig(merged, userHome);
    const problem = folderProblem(clean.source, clean.dest);
    if (problem) return { error: problem };
    // Tell the caller what cleaning did, so the window can say so instead of claiming everything saved as typed.
    const notes = { dropped: 0, renamed: [] };
    if (Array.isArray(next.folders)) {
      const kept = new Set(clean.folders.map((f) => f.name.toLowerCase()));
      const seenIn = new Set();
      for (const f of next.folders) {
        const raw = String(f?.name ?? "").trim();
        const cleaned = cleanFolderName(raw);
        if (!cleaned || seenIn.has(cleaned.toLowerCase()) || !kept.has(cleaned.toLowerCase())) notes.dropped++;
        else if (cleaned !== raw) notes.renamed.push({ from: raw, to: cleaned });
        if (cleaned) seenIn.add(cleaned.toLowerCase());
      }
    }
    if (next.ai) aiProblem = null;
    const sourceChanged = clean.source !== config.source;
    // Renamed folders keep what the learner knows about them.
    if (next.renames && typeof next.renames === "object") {
      const model = loadModel();
      for (const [from, rawTo] of Object.entries(next.renames)) {
        const to = cleanFolderName(rawTo); // the name the folder was actually saved under
        if (to && Object.hasOwn(model.classes, from) && !Object.hasOwn(model.classes, to) && clean.folders.some((f) => f.name === to)) {
          model.classes[to] = model.classes[from];
          delete model.classes[from];
        }
      }
      writeJson(FILES.model, model);
    }
    config = clean;
    writeJson(FILES.config, config);
    if (sourceChanged) {
      // A different folder to watch: its existing contents are a fresh "older files" set.
      saveState({ source: config.source, snapshotTaken: false, backlog: {}, kept: {} });
      seen.clear();
      failures.clear();
      if (running) start(listener);
    }
    emit({ type: "changed" });
    return { config, notes };
  }

  /** `until` (a timestamp) is saved, so "pause for an hour" survives a restart. */
  function setPaused(paused, until = null) {
    config.paused = !!paused;
    config.pausedUntil = paused && until ? until : null;
    if (config.setupDone) writeJson(FILES.config, config);
    emit({ type: "changed" });
  }

  function clearAiProblem() {
    aiProblem = null;
    emit({ type: "changed" });
  }

  function resetLearning() {
    writeJson(FILES.model, emptyModel());
    emit({ type: "changed" });
  }

  function status() {
    const model = loadModel();
    return {
      config,
      canRead: lastRead.ok,
      readError: lastRead.ok ? null : lastRead.error,
      paused: !!config.paused,
      busy,
      backlog: config.setupDone && lastRead.ok ? backlogFiles().length : 0,
      unsure: unsureMoves().length,
      stuck: [...failures.entries()].map(([name, f]) => ({ name, code: f.code })),
      filed: activeMoves().length,
      aiProblem: config.ai.enabled ? aiProblem : null,
      historyProblem: historyBroken,
      learned: { examples: model.n, corrections: model.corrections || 0, ready: learnerReady(model) },
      folders: folderNames(),
    };
  }

  return {
    files: FILES,
    getConfig: () => config,
    saveConfig,
    setPaused,
    clearAiProblem,
    resetLearning,
    status,
    start,
    stop,
    tick: () => lock(tick),
    history,
    undo,
    undoBatch,
    undoEverything,
    recategorize,
    refileUnsure,
    reconcile,
    relearnFromHistory,
    previewBacklog,
    sortBacklog,
    classify,
  };
}
