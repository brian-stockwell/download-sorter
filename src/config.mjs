// Settings: defaults, the three folder presets, and validation. Everything a
// user can change lives in one JSON file; anything read from that file is
// treated as untrusted and cleaned before use, because folder names become
// real paths on disk.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONFIG_VERSION = 2;

const DOCS = ["pdf", "doc", "docx", "odt", "rtf", "txt", "md", "pages"];
const SHEETS = ["xls", "xlsx", "ods", "csv", "tsv", "numbers"];
const SLIDES = ["ppt", "pptx", "odp", "key"];
const IMAGES = ["png", "jpg", "jpeg", "gif", "heic", "webp", "svg", "tiff", "tif", "bmp", "raw", "avif"];
const VIDEO = ["mp4", "mov", "mkv", "avi", "webm", "m4v", "wmv"];
const AUDIO = ["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "aiff"];
const APPS = ["dmg", "pkg", "exe", "msi", "msix", "msixbundle", "appx", "deb", "rpm", "appimage", "flatpakref", "snap", "apk"];
const ARCHIVES = ["zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "xz", "zst"];
const BOOKS = ["epub", "mobi", "azw3"];
const CODE = ["js", "ts", "py", "java", "c", "cpp", "cs", "go", "rs", "rb", "php", "sh", "html", "css", "json", "xml", "yml", "yaml", "sql", "ipynb"];
const DESIGN = ["psd", "ai", "fig", "sketch", "xd", "indd"];
const FONTS = ["ttf", "otf", "woff", "woff2"];

/** File types whose contents are worth reading to decide where they go. */
export const READABLE = [...DOCS, ...SHEETS, ...SLIDES, "html", "ics"];

const SCREENSHOT_WORDS = ["screenshot", "screen shot", "screen recording", "screencast"];
const FINANCE = ["invoice", "receipt", "statement", "tax", "bill", "payslip", "paystub", "pay stub", "1099", "w2", "w-2", "refund", "quote"];
const SCHOOL = ["syllabus", "homework", "assignment", "lecture", "exam", "quiz", "midterm", "coursework", "worksheet", "essay"];
const WORK = ["contract", "proposal", "agenda", "minutes", "memo", "onboarding", "timesheet"];
const CAREER = ["resume", "cv", "cover letter", "offer letter", "transcript"];
const TRAVEL = ["boarding pass", "itinerary", "ticket", "reservation", "booking", "visa"];
const MANUALS = ["manual", "user guide", "instructions", "warranty"];

/**
 * A folder is { name, types, keywords, hint }.
 *  - types only:      every file of that type goes there.
 *  - keywords only:   any readable document whose name (or download site) has the word.
 *  - both:            must match both (e.g. an image named "Screenshot ...").
 * "name" may contain "/" to nest (Documents/Finance). "hint" describes the
 * folder for the optional AI step.
 */
export const PRESETS = {
  simple: {
    label: "Simple",
    blurb: "A handful of broad folders. Best if you just want Downloads to stay empty.",
    folders: [
      { name: "Documents", types: [...DOCS, ...SHEETS, ...SLIDES, ...BOOKS] },
      { name: "Pictures", types: IMAGES },
      { name: "Video and Audio", types: [...VIDEO, ...AUDIO] },
      { name: "Apps and Installers", types: APPS },
      { name: "Archives", types: ARCHIVES },
    ],
  },
  standard: {
    label: "Standard",
    blurb: "Broad folders by type, plus a few topic folders for documents (Finance, School, Work, Career).",
    folders: [
      { name: "Finance", keywords: FINANCE, hint: "bills, invoices, receipts, taxes, bank and card statements" },
      { name: "School", keywords: SCHOOL, hint: "coursework, lecture notes, assignments, exams" },
      { name: "Work", keywords: WORK, hint: "job documents: contracts, proposals, meeting notes" },
      { name: "Career", keywords: CAREER, hint: "resumes, cover letters, job applications" },
      { name: "Screenshots", types: IMAGES, keywords: SCREENSHOT_WORDS },
      { name: "Documents", types: [...DOCS, ...SHEETS, ...SLIDES] },
      { name: "Pictures", types: IMAGES },
      { name: "Videos", types: VIDEO },
      { name: "Music and Audio", types: AUDIO },
      { name: "Books", types: BOOKS },
      { name: "Apps and Installers", types: APPS },
      { name: "Archives", types: ARCHIVES },
    ],
  },
  detailed: {
    label: "Detailed",
    blurb: "Many specific folders, nested inside the broad ones. Best if you like everything in its exact place.",
    folders: [
      { name: "Documents/Finance", keywords: FINANCE, hint: "bills, invoices, receipts, taxes, bank and card statements" },
      { name: "Documents/School", keywords: SCHOOL, hint: "coursework, lecture notes, assignments, exams" },
      { name: "Documents/Work", keywords: WORK, hint: "job documents: contracts, proposals, meeting notes" },
      { name: "Documents/Career", keywords: CAREER, hint: "resumes, cover letters, job applications" },
      { name: "Documents/Travel", keywords: TRAVEL, hint: "tickets, itineraries, bookings, visas" },
      { name: "Documents/Manuals", keywords: MANUALS, hint: "product manuals, guides, warranties" },
      { name: "Documents/Personal", keywords: [], hint: "personal life: health, housing, family, hobbies" },
      { name: "Pictures/Screenshots", types: IMAGES, keywords: SCREENSHOT_WORDS },
      { name: "Documents/Spreadsheets", types: SHEETS },
      { name: "Documents/Presentations", types: SLIDES },
      { name: "Documents", types: DOCS },
      { name: "Pictures", types: IMAGES },
      { name: "Videos", types: VIDEO },
      { name: "Music and Audio", types: AUDIO },
      { name: "Books", types: BOOKS },
      { name: "Design", types: DESIGN },
      { name: "Fonts", types: FONTS },
      { name: "Code", types: CODE },
      { name: "Apps and Installers", types: APPS },
      { name: "Archives", types: ARCHIVES },
    ],
  },
};

export const AI_MODELS = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5 (most accurate)" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5 (balanced)" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5 (lowest cost)" },
];

export function defaultConfig(home = os.homedir()) {
  return {
    version: CONFIG_VERSION,
    setupDone: false,
    source: path.join(home, "Downloads"),
    dest: path.join(home, "Sorted"),
    preset: "standard",
    folders: structuredClone(PRESETS.standard.folders),
    // Where files go when no folder claims them.
    otherFolder: "Other files",
    // Minutes to leave a finished download alone before filing it. Gives time
    // to open it, attach it to an email, or run an installer first.
    delayMinutes: 10,
    // "none" | "year" | "month": add a dated subfolder (Finance/2026 or Finance/2026-03).
    dateFolders: "none",
    // Names never touched. "*" matches anything. Checked against the whole file name.
    neverMove: [],
    // true: file types no folder claims stay in Downloads instead of going to otherFolder.
    leaveUnknown: false,
    notify: true,
    // false: notifications say "Filed 1 file" without the file name (shared computers, lock screens).
    notifyNames: true,
    learn: { enabled: true, confidence: 0.75, minExamples: 20, correctionWeight: 5 },
    ai: {
      // Off unless the user turns it on AND saves their own API key.
      enabled: false,
      model: AI_MODELS[0].id,
      // false: only the file name and download site are sent.
      // true: also the first excerptChars characters, with long numbers masked.
      sendContents: false,
      excerptChars: 500,
    },
  };
}

// ---------- validation ----------

const RESERVED = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\..*)?$/i;

/** One path segment that is safe as a folder name on Windows, macOS and Linux. */
export function cleanSegment(s) {
  let out = String(s ?? "")
    .normalize("NFC")
    .replace(/[<>:"|?*\\/\u0000-\u001f]/g, " ")
    .replace(/^[.\s]+/, "") // no hidden folders, and nothing that could read as ".."
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "") // Windows drops trailing dots and spaces
    .slice(0, 60);
  if (!out || out === "." || out === "..") return "";
  if (RESERVED.test(out) || ["__proto__", "constructor", "prototype"].includes(out)) out += " folder";
  return out;
}

/** "Documents/Finance" -> cleaned, or "" if nothing usable is left. Never escapes the destination. */
export function cleanFolderName(name) {
  return String(name ?? "")
    .split(/[\\/]+/)
    .map(cleanSegment)
    .filter(Boolean)
    .slice(0, 4)
    .join("/");
}

const cleanList = (v, max = 200) =>
  [...new Set((Array.isArray(v) ? v : []).map((x) => String(x ?? "").trim().toLowerCase()).filter(Boolean))].slice(0, max);

const cleanExt = (e) => e.replace(/^\./, "").replace(/[^a-z0-9]/g, "").slice(0, 12);

const clamp = (v, lo, hi, dflt) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : dflt);

/** Take anything (a saved file, a settings form) and return a config that is safe to run. */
export function sanitizeConfig(raw, home = os.homedir()) {
  const d = defaultConfig(home);
  const r = raw && typeof raw === "object" ? raw : {};
  const c = { ...d };
  c.setupDone = !!r.setupDone;
  // A path that is present but unusable must never quietly become the real
  // Downloads folder: drop back to setup, which moves nothing.
  for (const key of ["source", "dest"]) {
    if (r[key] === undefined) continue;
    if (typeof r[key] === "string" && path.isAbsolute(r[key])) c[key] = path.normalize(r[key]);
    else c.setupDone = false;
  }
  if (r.folders !== undefined && !Array.isArray(r.folders)) c.setupDone = false;
  c.preset = ["simple", "standard", "detailed", "custom"].includes(r.preset) ? r.preset : d.preset;

  const seen = new Set();
  const folders = [];
  for (const f of Array.isArray(r.folders) ? r.folders : d.folders) {
    const name = cleanFolderName(f?.name);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    folders.push({
      name,
      types: [...new Set(cleanList(f.types).map(cleanExt).filter(Boolean))],
      keywords: cleanList(f.keywords, 100).map((k) => k.slice(0, 40)),
      hint: String(f.hint ?? "").slice(0, 200),
    });
    if (folders.length >= 60) break;
  }
  c.folders = folders;
  c.otherFolder = cleanFolderName(r.otherFolder) || d.otherFolder;
  // The catch-all must not be a second spelling (different capitals) of a listed folder.
  const twin = folders.find((f) => f.name.toLowerCase() === c.otherFolder.toLowerCase());
  if (twin) c.otherFolder = twin.name;
  c.delayMinutes = clamp(r.delayMinutes, 0, 60 * 24 * 7, d.delayMinutes);
  c.dateFolders = ["none", "year", "month"].includes(r.dateFolders) ? r.dateFolders : "none";
  c.neverMove = cleanList(r.neverMove, 100).map((p) => p.slice(0, 120));
  c.notify = r.notify !== false;
  c.notifyNames = r.notifyNames !== false;
  c.leaveUnknown = !!r.leaveUnknown;
  c.paused = !!r.paused;
  c.pausedUntil = c.paused && Number.isFinite(+r.pausedUntil) && +r.pausedUntil > 0 ? +r.pausedUntil : null;
  c.learn = {
    enabled: r.learn?.enabled !== false,
    confidence: clamp(r.learn?.confidence, 0.5, 0.99, d.learn.confidence),
    minExamples: clamp(r.learn?.minExamples, 3, 500, d.learn.minExamples),
    correctionWeight: clamp(r.learn?.correctionWeight, 1, 20, d.learn.correctionWeight),
  };
  c.ai = {
    enabled: !!r.ai?.enabled,
    model: AI_MODELS.some((m) => m.id === r.ai?.model) ? r.ai.model : d.ai.model,
    sendContents: !!r.ai?.sendContents,
    excerptChars: clamp(r.ai?.excerptChars, 100, 2000, d.ai.excerptChars),
  };
  return c;
}

/** Reasons a pair of folders cannot be used, or null if they are fine. */
export function folderProblem(source, dest) {
  const norm = (p) => {
    // Compare where the folders really are: a shortcut (symlink) to one must not hide that they overlap.
    let r = path.resolve(p);
    try {
      r = fs.realpathSync.native(r);
    } catch {
      /* does not exist yet: the plain path is all there is */
    }
    return r === path.parse(r).root ? r : r.replace(/[\\/]+$/, ""); // "C:\\" must stay a root, not become "C:"
  };
  const s = norm(source);
  const t = norm(dest);
  const same = process.platform === "linux" ? s === t : s.toLowerCase() === t.toLowerCase();
  if (same) return "The sorted folder cannot be the same as the downloads folder.";
  const rel = path.relative(t, s);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return "The downloads folder cannot be inside the sorted folder.";
  return null;
}

// ---------- matching helpers shared by the engine and the settings preview ----------

export function extOf(name) {
  const m = /\.([A-Za-z0-9]{1,12})$/.exec(name);
  return m ? m[1].toLowerCase() : "";
}

/** "2025_TaxReturn-final.pdf" -> "2025 tax return final pdf": words a person would see. */
export function readableName(name) {
  return String(name)
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_\-.+()[\]{}]+/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Whole-word keyword match (so "exam" does not hit "example"), with an optional plural "s". */
export function hasKeyword(haystack, keyword) {
  const k = readableName(keyword).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!k) return false;
  return new RegExp(`(?<![a-z0-9])${k}s?(?![a-z0-9])`).test(haystack);
}

/** "*.torrent", "keep-*", "notes.txt": simple wildcard against the whole file name (no regular expressions, so no pattern can hang it). */
export function matchesPattern(name, pattern) {
  const n = String(name).toLowerCase();
  const p = String(pattern).toLowerCase();
  let ni = 0, pi = 0, star = -1, mark = 0;
  while (ni < n.length) {
    if (pi < p.length && p[pi] !== "*" && p[pi] === n[ni]) { ni++; pi++; }
    else if (pi < p.length && p[pi] === "*") { star = pi++; mark = ni; }
    else if (star !== -1) { pi = star + 1; ni = ++mark; }
    else return false;
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}
