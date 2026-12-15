import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeConfig, cleanFolderName, folderProblem, hasKeyword, readableName, matchesPattern, extOf, PRESETS, defaultConfig } from "../src/config.mjs";
import { extractText, maskNumbers, readZipEntries } from "../src/extract.mjs";
import { features, emptyModel, learn, predict, words } from "../src/learn.mjs";
import { makeZip, makePdf } from "./helpers.mjs";

test("folder names from settings can never escape the sorted folder or break Windows", () => {
  assert.equal(cleanFolderName("../../etc/passwd"), "etc/passwd");
  assert.equal(cleanFolderName(".."), "");
  assert.equal(cleanFolderName("/absolute/path"), "absolute/path");
  assert.equal(cleanFolderName("C:\\Windows\\System32"), "C/Windows/System32");
  assert.equal(cleanFolderName('Bad<>:"|?*name'), "Bad name");
  assert.equal(cleanFolderName("Trailing dot. "), "Trailing dot");
  assert.equal(cleanFolderName("CON"), "CON folder");
  assert.equal(cleanFolderName("Documents/aux/Taxes"), "Documents/aux folder/Taxes");
  assert.equal(cleanFolderName("a/b/c/d/e/f"), "a/b/c/d");
});

test("damaged or hostile settings are repaired into something safe", () => {
  const c = sanitizeConfig({
    source: "relative/path",
    dest: 42,
    folders: [
      { name: "../../Library", types: [".PDF", "p d f", 7], keywords: ["Tax", "tax", ""] },
      { name: "library", types: [] }, // duplicate after cleaning (case-insensitive)
      { name: "", types: ["png"] },
      "not an object",
    ],
    delayMinutes: -5,
    dateFolders: "weekly",
    learn: { confidence: 5 },
    ai: { enabled: "yes", model: "some-other-model", excerptChars: 999999 },
  }, "/home/u");
  assert.equal(c.source, path.join("/home/u", "Downloads"));
  assert.equal(c.dest, path.join("/home/u", "Sorted"));
  assert.deepEqual(c.folders, [{ name: "Library", types: ["pdf", "pdf", "7"].filter((v, i, a) => a.indexOf(v) === i), keywords: ["tax"], hint: "" }]);
  assert.equal(c.delayMinutes, 0);
  assert.equal(c.dateFolders, "none");
  assert.equal(c.learn.confidence, 0.99);
  assert.equal(c.ai.model, defaultConfig().ai.model);
  assert.equal(c.ai.excerptChars, 2000);
  assert.equal(sanitizeConfig(null).ai.enabled, false, "AI is off unless explicitly turned on");
  assert.equal(sanitizeConfig("garbage").folders.length, PRESETS.standard.folders.length);
});

test("the downloads folder and sorted folder must be a sensible pair", () => {
  assert.match(folderProblem("/u/Downloads", "/u/Downloads"), /same/);
  assert.match(folderProblem("/u/Sorted/Downloads", "/u/Sorted"), /inside/);
  assert.equal(folderProblem("/u/Downloads", "/u/Sorted"), null);
  assert.equal(folderProblem("/u/Downloads", "/u/Downloads/Sorted"), null, "sorting into a subfolder of Downloads is allowed");
  assert.match(folderProblem("/u/Downloads", "/"), /inside/, "a drive root as the sorted folder is caught");
  assert.equal(cleanFolderName("con.files"), "con.files folder");
  assert.equal(cleanFolderName("LPT0"), "LPT0 folder");
});

test("every preset has unique, clean folder names", () => {
  for (const [key, preset] of Object.entries(PRESETS)) {
    const names = preset.folders.map((f) => f.name);
    assert.equal(new Set(names.map((n) => n.toLowerCase())).size, names.length, `${key} has duplicate folders`);
    for (const n of names) assert.equal(cleanFolderName(n), n, `${key}: "${n}" is not a clean folder name`);
  }
});

test("keyword matching", () => {
  const hit = (name, kw) => hasKeyword(readableName(name), kw);
  assert.ok(hit("2025_TaxReturn.pdf", "tax"));
  assert.ok(hit("Invoices-March.pdf", "invoice"));
  assert.ok(hit("Cover Letter - Acme.docx", "cover letter"));
  assert.ok(hit("my_W-2_form.pdf", "w-2"));
  assert.ok(hit("Screen Shot 2026-01-02 at 3.png", "screen shot"));
  assert.ok(!hit("Python syntax.pdf", "tax"));
  assert.ok(!hit("Please sign.pdf", "lease"));
  assert.ok(!hit("Example.pdf", "exam"));
  assert.ok(!hit("discover.pdf", "cv"));
  assert.ok(!hit("anything.pdf", ""));
  assert.ok(!hit("a.pdf", ".*"), "keywords are plain text, never patterns");
});

test("wildcard never-move patterns", () => {
  assert.ok(matchesPattern("ubuntu.torrent", "*.torrent"));
  assert.ok(matchesPattern("KEEP-this.pdf", "keep-*"));
  assert.ok(!matchesPattern("notes.txt", "*.torrent"));
  assert.ok(!matchesPattern("a+b.txt", "a.b.txt"), "dots are literal");
  const t0 = Date.now();
  assert.equal(matchesPattern("a".repeat(250) + "b", "*a*a*a*a*a*a*c"), false);
  assert.ok(Date.now() - t0 < 200, "no pattern can hang the app");
  assert.equal(cleanFolderName("__proto__"), "__proto__ folder");
  assert.equal(cleanFolderName("..Archive"), "Archive");
  assert.equal(cleanFolderName(".hidden/.ssh"), "hidden/ssh");
  assert.equal(extOf("archive.tar.GZ"), "gz");
  assert.equal(extOf("no extension"), "");
});

test("numbers and email addresses are masked before text is learned from or shared", () => {
  const masked = maskNumbers("Card 4111 1111 1111 1111, SSN 123-45-6789, tel (850) 555-0142, acct 123 456 789, born 03/14/1999, jo.smith@example.com, 3 items");
  assert.doesNotMatch(masked, /\d/, "no digit survives");
  assert.doesNotMatch(masked, /example\.com|jo\.smith/);
  assert.match(masked, /Card .* SSN .* items/);
  const tricky = maskNumbers("john.doe@ acme-corp.com j\u00fcrgen@m\u00fcller.de \uff11\uff12\uff13\uff14\uff15 \u0661\u0662\u0663 John Smith 123-45-6789 (850) 555-0142.pdf");
  assert.doesNotMatch(tricky, /\p{Nd}/u, "digits in any script are removed");
  assert.doesNotMatch(tricky, /acme|m\u00fcller|doe/, "addresses with spaces or accents are removed");
  assert.match(tricky, /John Smith/);
});

test("reading text out of Word, PowerPoint and Excel files (zip of XML)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlsorter-x-"));
  try {
    const docx = path.join(dir, "a.docx");
    fs.writeFileSync(docx, makeZip({ "[Content_Types].xml": "<x/>", "word/document.xml": "<w:p><w:t>Quarterly budget &amp; forecast</w:t></w:p>" }));
    assert.equal(await extractText(docx, "docx"), "Quarterly budget & forecast");
    const pptx = path.join(dir, "a.pptx");
    fs.writeFileSync(pptx, makeZip({ "ppt/slides/slide2.xml": "<a:t>Second</a:t>", "ppt/slides/slide1.xml": "<a:t>First</a:t>", "ppt/notes/x.xml": "<a:t>ignored</a:t>" }));
    assert.equal(await extractText(pptx, "pptx"), "First Second");
    const xlsx = path.join(dir, "a.xlsx");
    fs.writeFileSync(xlsx, makeZip({ "xl/sharedStrings.xml": "<si><t>Revenue</t></si><si><t>Costs</t></si>" }));
    assert.equal(await extractText(xlsx, "xlsx"), "Revenue Costs");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reading text out of a PDF", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlsorter-x-"));
  try {
    const pdf = path.join(dir, "a.pdf");
    fs.writeFileSync(pdf, makePdf("Rental agreement for the apartment"));
    assert.match(await extractText(pdf, "pdf"), /Rental agreement for the apartment/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unreadable, damaged, empty and oversized inputs give an empty string instead of an error", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlsorter-x-"));
  try {
    const bad = path.join(dir, "bad.docx");
    fs.writeFileSync(bad, "this is not a zip file at all");
    assert.equal(await extractText(bad, "docx"), "");
    const badPdf = path.join(dir, "bad.pdf");
    fs.writeFileSync(badPdf, "%PDF-1.4 garbage garbage");
    assert.equal(await extractText(badPdf, "pdf"), "");
    const empty = path.join(dir, "empty.txt");
    fs.writeFileSync(empty, "");
    assert.equal(await extractText(empty, "txt"), "");
    assert.equal(await extractText(path.join(dir, "missing.txt"), "txt"), "");
    assert.equal(await extractText(dir, "txt"), "");
    assert.equal(readZipEntries(Buffer.from("PK\u0005\u0006 truncated"), () => true), "");
    const utf16 = path.join(dir, "win.txt");
    fs.writeFileSync(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Windows notepad file", "utf16le")]));
    assert.equal(await extractText(utf16, "txt"), "Windows notepad file");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the learner ranks the right folder first and is not falsely certain about unrelated text", () => {
  const model = emptyModel();
  const school = "lecture chapter homework professor assignment semester exam";
  const money = "invoice payment amount due total receipt balance";
  for (let i = 0; i < 8; i++) {
    learn(model, "School", features({ name: `s${i}.pdf`, ext: "pdf", text: school }));
    learn(model, "Finance", features({ name: `f${i}.pdf`, ext: "pdf", text: money }));
  }
  const top = (text) => predict(model, features({ name: "unknown.pdf", ext: "pdf", text }))[0];
  assert.equal(top("professor posted the homework for chapter three").label, "School");
  assert.equal(top("payment receipt total amount").label, "Finance");
  assert.ok(top("payment receipt total amount").p > 0.75);
  assert.ok(top("banana smoothie recipe with oats").p < 0.75, "unrelated text must not look certain");
  assert.deepEqual(predict(emptyModel(), ["c:anything"]), []);
  assert.deepEqual(words("The QUICK brown-fox 12345 and"), ["quick", "brown", "fox"]);
});
