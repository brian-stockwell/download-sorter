// Reads the first pages of a PDF in a separate thread. A hostile or broken PDF
// (one that decompresses to gigabytes, or never finishes parsing) can then be
// cut off by the caller without freezing or crashing the app.
import { parentPort, workerData } from "node:worker_threads";
import fs from "node:fs";

try {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const data = new Uint8Array(fs.readFileSync(workerData.file));
  const task = pdfjs.getDocument({ data, verbosity: 0, useSystemFonts: true, isEvalSupported: false, disableFontFace: true });
  const doc = await task.promise;
  let out = "";
  for (let i = 1; i <= Math.min(doc.numPages, 3) && out.length < workerData.chars; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    out += content.items.map((it) => it.str || "").join(" ") + " ";
  }
  parentPort.postMessage(out.slice(0, workerData.chars * 2));
} catch {
  parentPort.postMessage("");
}
