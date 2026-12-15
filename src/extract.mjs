// Reading a document's text and where it was downloaded from, on any OS,
// without sending anything anywhere. Every function here fails soft: if a
// file cannot be read, the answer is simply "" and sorting falls back to the
// file name.

import fsp from "node:fs/promises";
import zlib from "node:zlib";
import { execFile } from "node:child_process";
import { Worker } from "node:worker_threads";

const MAX_BYTES = 40 * 1024 * 1024; // do not load giant files just to peek at them

// Paragraph and cell ends become spaces; every other tag vanishes, so a word or an
// e-mail address split across formatting runs is put back together.
const stripTags = (xml) => xml.replace(/<\/(w:p|a:p|text:p|text:h|si|t|p|div|td|li|h[1-6])>|<(w:tab|w:br|w:cr|a:br|text:tab|text:line-break|br)\b[^>]*>/g, " ").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#?\w+;/g, " ");

// ---------- zip (docx / pptx / xlsx / odt are zip files of XML) ----------

/** Minimal zip reader: returns the text of entries whose name passes `want`, up to `limit` chars. */
export function readZipEntries(buf, want, limit = 200_000) {
  // Find the "end of central directory" record, scanning back from the end.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66_000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return "";
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    if (want(name)) entries.push({ name, method, csize, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  let out = "";
  for (const e of entries) {
    if (out.length >= limit) break;
    if (e.offset + 30 > buf.length || buf.readUInt32LE(e.offset) !== 0x04034b50) continue;
    const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
    const raw = buf.subarray(start, start + e.csize);
    try {
      const data = e.method === 0 ? raw : e.method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: 8 * 1024 * 1024 }) : null;
      if (data) out += data.toString("utf8").slice(0, limit - out.length) + " ";
    } catch {
      /* damaged entry: skip it */
    }
  }
  return out;
}

const ZIP_PARTS = {
  docx: (n) => n === "word/document.xml",
  pptx: (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n),
  xlsx: (n) => n === "xl/sharedStrings.xml",
  odt: (n) => n === "content.xml",
  ods: (n) => n === "content.xml",
  odp: (n) => n === "content.xml",
};

// ---------- pdf ----------

const PDF_MAX_BYTES = 20 * 1024 * 1024;
const PDF_TIMEOUT_MS = 12_000;

/** Runs in a worker thread with a time limit and a memory cap; any failure just means "no text". */
function pdfText(file, chars) {
  return new Promise((resolve) => {
    let done = false;
    let worker;
    const finish = (text) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker?.terminate().catch(() => {});
      resolve(typeof text === "string" ? text : "");
    };
    const timer = setTimeout(() => finish(""), PDF_TIMEOUT_MS);
    try {
      worker = new Worker(new URL("./pdf-worker.mjs", import.meta.url), {
        workerData: { file, chars },
        resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
      });
      worker.once("message", finish);
      worker.once("error", () => finish(""));
      worker.once("exit", () => finish(""));
    } catch {
      finish("");
    }
  });
}

/** Text files made on Windows are often UTF-16 or Windows-1252 rather than UTF-8. */
function decode(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("windows-1252").decode(buf);
    } catch {
      return buf.toString("latin1");
    }
  }
}

// ---------- public: text ----------

/**
 * The first `chars` characters of a document's text, or "". Long digit runs
 * (account numbers, IDs, phone numbers) are masked so they never reach the
 * learner's word table or, if the user enabled it, the AI step.
 */
export async function extractText(file, ext, chars = 4000) {
  let text = "";
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_BYTES) return "";
    if (["txt", "md", "csv", "tsv", "ics", "json", "xml", "html", "rtf"].includes(ext)) {
      const fh = await fsp.open(file, "r");
      try {
        const buf = Buffer.alloc(Math.min(stat.size, 16_000));
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        text = decode(buf.subarray(0, bytesRead));
      } finally {
        await fh.close();
      }
      if (ext === "html" || ext === "xml") text = stripTags(text);
      if (ext === "rtf") text = text.replace(/\\[a-z]+-?\d* ?/gi, " ").replace(/[{}]/g, " ");
    } else if (ZIP_PARTS[ext]) {
      text = stripTags(readZipEntries(await fsp.readFile(file), ZIP_PARTS[ext]));
    } else if (ext === "pdf") {
      if (stat.size <= PDF_MAX_BYTES) text = await pdfText(file, chars);
    }
  } catch {
    text = "";
  }
  return maskNumbers(text).replace(/\s+/g, " ").trim().slice(0, chars);
}

export function maskNumbers(text) {
  // Digits never help decide which folder a document belongs in, so none are kept,
  // in any script (ASCII, fullwidth, Arabic-Indic...). E-mail addresses go too,
  // including ones with accented letters or stray spaces around the "@".
  return String(text)
    .normalize("NFKC")
    .replace(/[\p{L}\p{N}._%+-]+\s?@\s?[\p{L}\p{N}-]+(\.[\p{L}\p{N}-]+)+/gu, "(email)")
    .replace(/\p{Nd}[\p{Nd}\s\-./()]*\p{Nd}|\p{Nd}/gu, "#");
}

// ---------- public: where a file was downloaded from ----------

function run(cmd, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    try {
      const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: "buffer", windowsHide: true }, (err, stdout) =>
        resolve(err ? Buffer.alloc(0) : stdout),
      );
      child.on("error", () => resolve(Buffer.alloc(0)));
    } catch {
      resolve(Buffer.alloc(0));
    }
  });
}

function hosts(text) {
  const out = new Set();
  for (const m of String(text).matchAll(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi)) out.add(m[1].toLowerCase().replace(/^www\./, ""));
  return [...out].slice(0, 4);
}

/** Site names (hosts only, never full URLs) the browser recorded for this download. */
export async function sourceSites(file) {
  try {
    if (process.platform === "darwin") {
      // Stored by browsers as a binary plist in an extended attribute; the URLs are plain ASCII inside it.
      const hex = (await run("/usr/bin/xattr", ["-px", "com.apple.metadata:kMDItemWhereFroms", file])).toString("latin1");
      return hosts(Buffer.from(hex.replace(/[^0-9a-f]/gi, ""), "hex").toString("latin1"));
    }
    if (process.platform === "win32") {
      // NTFS "alternate data stream" written by browsers: lines like HostUrl=https://...
      return hosts(await fsp.readFile(file + ":Zone.Identifier", "utf8"));
    }
    return hosts((await run("getfattr", ["--only-values", "-n", "user.xdg.origin.url", file])).toString("utf8"));
  } catch {
    return [];
  }
}
