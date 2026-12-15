import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { sandbox } from "./helpers.mjs";

const lecture = (i) => `lecture notes chapter ${i} capital budgeting net present value cash flows discount rate professor`;
const receipt = (i) => `invoice number total amount due payment received thank you for your purchase order ${i} subtotal`;

test("files already in Downloads on first run are left alone; new ones are filed by type", async () => {
  const box = sandbox();
  try {
    box.put("old-photo.png");
    await box.engine.tick(); // first look takes the "older files" snapshot
    box.put("new-photo.png");
    box.put("song.mp3");
    box.put("setup.dmg");
    await box.settle();
    assert.deepEqual(box.inDownloads(), ["old-photo.png"]);
    assert.deepEqual(box.tree(), ["Apps and Installers/setup.dmg", "Music and Audio/song.mp3", "Pictures/new-photo.png"]);
    assert.equal(box.engine.status().backlog, 1);
  } finally {
    box.cleanup();
  }
});

test("keywords match whole words only", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    box.put("2025_TaxReturn.pdf");
    box.put("Python syntax guide.pdf"); // "tax" is inside "syntax"
    box.put("Example sheet.docx"); // "exam" is inside "example"
    box.put("Final exam review.docx");
    box.put("Invoices March.pdf"); // plural of a keyword
    await box.settle();
    assert.deepEqual(box.tree(), [
      "Documents/Example sheet.docx",
      "Documents/Python syntax guide.pdf",
      "Finance/2025_TaxReturn.pdf",
      "Finance/Invoices March.pdf",
      "School/Final exam review.docx",
    ]);
  } finally {
    box.cleanup();
  }
});

test("a file is never overwritten: a second file with the same name gets a number", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    fs.mkdirSync(path.join(box.dst, "Pictures"), { recursive: true });
    fs.writeFileSync(path.join(box.dst, "Pictures", "cat.png"), "ORIGINAL");
    box.put("cat.png", "NEWER");
    await box.settle();
    assert.equal(fs.readFileSync(path.join(box.dst, "Pictures", "cat.png"), "utf8"), "ORIGINAL");
    assert.equal(fs.readFileSync(path.join(box.dst, "Pictures", "cat (2).png"), "utf8"), "NEWER");
  } finally {
    box.cleanup();
  }
});

test("downloads still in progress are not touched", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    box.put("movie.mp4.crdownload");
    box.put("Unconfirmed 12345.crdownload");
    box.put("report.pdf", ""); // Firefox-style empty placeholder
    box.put("report.pdf.part", "partial data");
    box.put("empty.png", "");
    box.put("linux.iso.!qB");
    box.put("~$budget.xlsx");
    box.put("desktop.ini");
    box.put("thesis.odt", "being edited");
    box.put(".~lock.thesis.odt#", "libreoffice lock");
    box.put("budget.xlsx", "open in Excel");
    box.put("~$udget.xlsx", "word-style lock, one letter dropped");
    await box.settle();
    await box.settle();
    assert.deepEqual(box.tree(), []);
    assert.equal(box.inDownloads().length, 12);
  } finally {
    box.cleanup();
  }
});

test("a file that is still changing waits until it stops", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    const p = box.put("big.zip", "part1");
    await box.engine.tick();
    box.advance(5000);
    fs.appendFileSync(p, "part2"); // still being written
    await box.engine.tick();
    assert.deepEqual(box.tree(), []);
    box.advance(5000);
    await box.engine.tick();
    assert.deepEqual(box.tree(), ["Archives/big.zip"]);
    assert.equal(fs.readFileSync(path.join(box.dst, "Archives", "big.zip"), "utf8"), "part1part2");
  } finally {
    box.cleanup();
  }
});

test("the waiting period holds a finished download in place", async () => {
  const box = sandbox({ delayMinutes: 10 });
  try {
    await box.engine.tick();
    box.put("photo.png");
    await box.settle();
    assert.deepEqual(box.tree(), []);
    for (let i = 0; i < 23; i++) { box.advance(30_000); await box.engine.tick(); } // 11.5 minutes of normal scanning
    assert.deepEqual(box.tree(), ["Pictures/photo.png"]);
  } finally {
    box.cleanup();
  }
});

test("undo puts the file back, keeps it there, and removes the folder it emptied", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    box.put("song.mp3", "la");
    await box.settle();
    const [move] = box.engine.history().items;
    assert.equal(move.folder, "Music and Audio");
    const res = await box.engine.undo([move.id]);
    assert.deepEqual(res, { done: 1, missing: 0, failed: 0 });
    assert.deepEqual(box.inDownloads(), ["song.mp3"]);
    assert.equal(fs.existsSync(path.join(box.dst, "Music and Audio")), false);
    await box.settle();
    await box.settle();
    assert.deepEqual(box.inDownloads(), ["song.mp3"], "an undone file must not be filed again");
    assert.equal(box.engine.history().total, 0);
    assert.equal(box.engine.status().backlog, 0, "a file the user put back is not nagged about as an older file");
  } finally {
    box.cleanup();
  }
});

test("a new download that reuses an undone file's name is still filed", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    box.put("document.pdf", "first");
    await box.settle();
    await box.engine.undo([box.engine.history().items[0].id]);
    fs.unlinkSync(path.join(box.src, "document.pdf")); // user deletes it
    await box.engine.tick();
    box.put("document.pdf", "a different, later download");
    await box.settle();
    assert.deepEqual(box.tree(), ["Documents/document.pdf"]);
  } finally {
    box.cleanup();
  }
});

test("sorting older files: one file that cannot be moved does not stop the rest, and the batch can be undone", async () => {
  const box = sandbox();
  try {
    box.put("a.png");
    box.put("b.mp3");
    box.put("c.zip");
    await box.engine.tick();
    // Make "Pictures" impossible to create: a file is sitting where the folder should be.
    fs.mkdirSync(box.dst, { recursive: true });
    fs.writeFileSync(path.join(box.dst, "Pictures"), "in the way");
    const preview = await box.engine.previewBacklog();
    assert.deepEqual(preview.map((p) => [p.name, p.folder]), [["a.png", "Pictures"], ["b.mp3", "Music and Audio"], ["c.zip", "Archives"]]);
    const res = await box.engine.sortBacklog(preview.map((p) => p.name));
    assert.equal(res.moved, 2);
    assert.deepEqual(res.failed.map((f) => f.name), ["a.png"]);
    assert.deepEqual(box.inDownloads(), ["a.png"]);
    const undone = await box.engine.undoBatch(res.batch);
    assert.equal(undone.done, 2);
    assert.deepEqual(box.inDownloads(), ["a.png", "b.mp3", "c.zip"]);
  } finally {
    box.cleanup();
  }
});

test("only the older files the user ticked are sorted", async () => {
  const box = sandbox();
  try {
    box.put("keep-me.png");
    box.put("sort-me.png");
    await box.engine.tick();
    await box.engine.sortBacklog(["sort-me.png"]);
    assert.deepEqual(box.inDownloads(), ["keep-me.png"]);
    assert.deepEqual(box.tree(), ["Pictures/sort-me.png"]);
  } finally {
    box.cleanup();
  }
});

test("the learner: starts silent, learns from rule-placed files and corrections, then places by content", async () => {
  const box = sandbox({ learn: { minExamples: 6 } });
  try {
    await box.engine.tick();
    box.put("mystery-1.txt", lecture(0));
    await box.settle();
    assert.equal(box.engine.history().items[0].why.kind, "unsure", "with nothing learned yet it must not guess");

    for (let i = 1; i <= 6; i++) box.put(`Lecture ${i}.txt`, lecture(i));
    await box.settle();
    box.put("mystery-2.txt", lecture(9));
    await box.settle();
    assert.equal(
      box.engine.history({ query: "mystery-2" }).items[0].why.kind, "unsure",
      "one known folder is not enough: it would send everything there",
    );
    assert.equal(box.engine.status().learned.ready, false);

    for (let i = 1; i <= 6; i++) box.put(`Invoice ${i}.txt`, receipt(i));
    await box.settle();
    assert.equal(box.engine.status().learned.ready, true);

    box.put("scan0001.txt", receipt(77)); // name says nothing; contents look like the invoices
    box.put("notes-untitled.txt", lecture(42));
    box.put("shopping.txt", "eggs milk bread butter apples");
    await box.settle();
    const by = (q) => box.engine.history({ query: q }).items[0];
    assert.deepEqual([by("scan0001").folder, by("scan0001").why.kind], ["Finance", "learned"]);
    assert.deepEqual([by("notes-untitled").folder, by("notes-untitled").why.kind], ["School", "learned"]);
    assert.equal(by("shopping").why.kind, "unsure", "unrelated text stays unsure instead of being forced into a folder");

    // Correcting a file teaches the learner and moves the file.
    const fixed = await box.engine.recategorize(by("shopping").id, "Work");
    assert.equal(fixed.folder, "Work");
    assert.ok(fs.existsSync(path.join(box.dst, "Work", "shopping.txt")));
    assert.equal(box.engine.status().learned.corrections, 1);

    // "Look again" re-files the earlier unsure documents now that it knows more.
    const again = await box.engine.refileUnsure();
    assert.equal(again.moved, 2);
    assert.ok(fs.existsSync(path.join(box.dst, "School", "mystery-1.txt")));
  } finally {
    box.cleanup();
  }
});

test("recategorize refuses folders that are not in the settings", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    box.put("a.pdf");
    await box.settle();
    const id = box.engine.history().items[0].id;
    assert.equal(await box.engine.recategorize(id, "../../outside"), null);
    assert.equal(await box.engine.recategorize(id, "Not A Folder"), null);
    assert.deepEqual(box.tree(), ["Documents/a.pdf"]);
  } finally {
    box.cleanup();
  }
});

test("a file the user dragged to another sorted folder by hand is found again and learned from", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    box.put("letter.pdf", "some content");
    await box.settle();
    fs.mkdirSync(path.join(box.dst, "Work"), { recursive: true });
    fs.renameSync(path.join(box.dst, "Documents", "letter.pdf"), path.join(box.dst, "Work", "letter.pdf"));
    assert.equal(box.engine.history().items[0].exists, false);
    assert.equal(await box.engine.reconcile(), 1);
    const [row] = box.engine.history().items;
    assert.deepEqual([row.folder, row.exists, row.why.kind], ["Work", true, "you"]);
    await box.engine.undo([row.id]);
    assert.deepEqual(box.inDownloads(), ["letter.pdf"]);
  } finally {
    box.cleanup();
  }
});

test("if Downloads cannot be read, nothing is assumed; when it becomes readable the existing files are older files", async () => {
  const box = sandbox();
  try {
    const real = box.src;
    const hidden = real + "-hidden";
    box.put("important-old.pdf");
    fs.renameSync(real, hidden); // simulates "permission denied / folder unavailable"
    await box.engine.tick();
    assert.equal(box.engine.status().canRead, false);
    fs.renameSync(hidden, real);
    await box.settle();
    await box.settle();
    assert.equal(box.engine.status().canRead, true);
    assert.deepEqual(box.inDownloads(), ["important-old.pdf"], "the backlog must not be swept the moment access appears");
    assert.equal(box.engine.status().backlog, 1);
  } finally {
    box.cleanup();
  }
});

test("never-move rules, and leaving unrecognised file types in place", async () => {
  const box = sandbox({ neverMove: ["*.torrent", "keep-*"], leaveUnknown: true });
  try {
    await box.engine.tick();
    box.put("ubuntu.torrent");
    box.put("keep-this.pdf");
    box.put("strange.xyz");
    box.put("normal.pdf");
    await box.settle();
    await box.settle();
    assert.deepEqual(box.inDownloads(), ["keep-this.pdf", "strange.xyz", "ubuntu.torrent"]);
    assert.deepEqual(box.tree(), ["Documents/normal.pdf"]);
  } finally {
    box.cleanup();
  }
});

test("unrecognised file types go to the Other folder by default", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    box.put("strange.xyz");
    await box.settle();
    assert.deepEqual(box.tree(), ["Other files/strange.xyz"]);
  } finally {
    box.cleanup();
  }
});

test("dated subfolders", async () => {
  const box = sandbox({ dateFolders: "month" });
  try {
    await box.engine.tick();
    box.put("pic.png");
    await box.settle();
    const d = new Date();
    assert.deepEqual(box.tree(), [`Pictures/${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}/pic.png`]);
  } finally {
    box.cleanup();
  }
});

test("pausing stops filing; resuming continues", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    box.engine.setPaused(true);
    box.put("pic.png");
    await box.settle();
    assert.deepEqual(box.tree(), []);
    box.engine.setPaused(false);
    await box.settle();
    assert.deepEqual(box.tree(), ["Pictures/pic.png"]);
  } finally {
    box.cleanup();
  }
});

test("folders and shortcuts in Downloads are never moved", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    fs.mkdirSync(path.join(box.src, "Project folder"));
    fs.writeFileSync(path.join(box.src, "Project folder", "inside.png"), "x");
    fs.mkdirSync(path.join(box.src, "Fake.app"));
    const target = path.join(box.root, "elsewhere.pdf");
    fs.writeFileSync(target, "x");
    try {
      fs.symlinkSync(target, path.join(box.src, "link.pdf"));
    } catch {
      /* symlinks may need privileges on Windows */
    }
    await box.settle();
    await box.settle();
    assert.deepEqual(box.tree(), []);
    assert.ok(fs.existsSync(target));
  } finally {
    box.cleanup();
  }
});

test("a damaged history file does not break the app, and history from the first version still works", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    fs.mkdirSync(path.join(box.dst, "School"), { recursive: true });
    const to = path.join(box.dst, "School", "old.pdf");
    fs.writeFileSync(to, "x");
    const from = path.join(box.src, "old.pdf");
    fs.writeFileSync(box.engine.files.log,
      JSON.stringify({ ts: "2026-12-14T22:36:42.114Z", from, to, category: "School", reason: 'keyword "lecture"' }) + "\n" +
      '{"ts":"2026-12-14T22:40:00.000Z","from":"/x","to":"/y","categ' + "\n"); // torn line from a crash
    const { items, total } = box.engine.history();
    assert.equal(total, 1);
    assert.deepEqual([items[0].folder, items[0].why.kind, items[0].why.detail], ["School", "keyword", "lecture"]);
    assert.deepEqual(await box.engine.undo([items[0].id]), { done: 1, missing: 0, failed: 0 });
    assert.deepEqual(box.inDownloads(), ["old.pdf"]);
  } finally {
    box.cleanup();
  }
});

test("many operations at once leave the files and the history consistent", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    for (let i = 0; i < 12; i++) box.put(`doc-${i}.pdf`, `content ${i}`);
    await box.settle();
    const ids = box.engine.history().items.map((m) => m.id);
    await Promise.all([
      box.engine.undo(ids.slice(0, 4)),
      box.engine.recategorize(ids[5], "Work"),
      box.engine.recategorize(ids[6], "School"),
      box.engine.undo(ids.slice(2, 6)), // overlaps both of the above
      box.engine.tick(),
      box.engine.reconcile(),
    ]);
    const all = [...box.inDownloads(), ...box.tree().map((p) => path.basename(p))].sort();
    assert.deepEqual(all, Array.from({ length: 12 }, (_, i) => `doc-${i}.pdf`).sort(), "every file exists exactly once");
    for (const m of box.engine.history().items) assert.ok(m.exists, `${m.name} is where the history says it is`);
    assert.equal(box.engine.history().total, box.tree().length);
  } finally {
    box.cleanup();
  }
});

test("search finds files by name or folder across the whole history", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    for (let i = 0; i < 60; i++) box.put(`pic-${i}.png`);
    box.put("Lease agreement.pdf");
    await box.settle();
    assert.equal(box.engine.history({ limit: 10 }).items.length, 10);
    assert.equal(box.engine.history().total, 61);
    assert.equal(box.engine.history({ query: "lease" }).items[0].name, "Lease agreement.pdf");
    assert.equal(box.engine.history({ query: "pictures", limit: 100 }).total, 60);
  } finally {
    box.cleanup();
  }
});

test("put everything back", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    box.put("a.png");
    box.put("b.pdf");
    box.put("c.zip");
    await box.settle();
    assert.equal(box.tree().length, 3);
    const res = await box.engine.undoEverything();
    assert.equal(res.done, 3);
    assert.deepEqual(box.inDownloads(), ["a.png", "b.pdf", "c.zip"]);
    assert.deepEqual(box.tree(), []);
  } finally {
    box.cleanup();
  }
});

test("upgrading: the learner can be taught from documents that were already filed", async () => {
  const box = sandbox({ learn: { minExamples: 6 } });
  try {
    await box.engine.tick();
    for (let i = 1; i <= 6; i++) box.put(`Lecture ${i}.txt`, lecture(i));
    for (let i = 1; i <= 6; i++) box.put(`Invoice ${i}.txt`, receipt(i));
    await box.settle();
    box.engine.resetLearning();
    assert.equal(box.engine.status().learned.examples, 0);
    assert.equal(await box.engine.relearnFromHistory(), 12);
    assert.equal(box.engine.status().learned.ready, true);
    box.put("scan0002.txt", receipt(5));
    await box.settle();
    assert.equal(box.engine.history({ query: "scan0002" }).items[0].folder, "Finance");
  } finally {
    box.cleanup();
  }
});

test("running for real: start() picks up a new download on its own and stop() ends it", async () => {
  const box = sandbox({}, { stableMs: 300, scanMs: 150, now: () => Date.now() });
  try {
    const filed = [];
    await box.engine.start((e) => e.type === "filed" && filed.push(e.entry.folder));
    box.put("pic.png");
    for (let i = 0; i < 40 && !filed.length; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(filed, ["Pictures"]);
    box.engine.stop();
    box.put("later.png");
    await new Promise((r) => setTimeout(r, 900));
    assert.deepEqual(box.inDownloads(), ["later.png"], "nothing is filed after stop()");
  } finally {
    box.cleanup();
  }
});

test("changing one nested setting never resets or re-enables its siblings", async () => {
  const box = sandbox({ ai: { enabled: true, sendContents: true }, learn: { confidence: 0.9 } });
  try {
    box.engine.saveConfig({ ai: { enabled: false } });
    box.engine.saveConfig({ ai: { sendContents: false } }); // a stale window sending only what changed
    box.engine.saveConfig({ learn: { minExamples: 30 } });
    const c = box.engine.getConfig();
    assert.deepEqual([c.ai.enabled, c.ai.sendContents], [false, false], "AI stays off");
    assert.deepEqual([c.learn.confidence, c.learn.minExamples, c.learn.enabled], [0.9, 30, true]);
  } finally {
    box.cleanup();
  }
});

test("saving folders reports names that were changed or dropped, and a rename keeps what was learned", async () => {
  const box = sandbox({ learn: { minExamples: 3 } });
  try {
    await box.engine.tick();
    for (let i = 1; i <= 6; i++) box.put(`Invoice ${i}.txt`, receipt(i));
    await box.settle();
    const folders = box.engine.getConfig().folders.map((f) => (f.name === "Finance" ? { ...f, name: "Money: bills" } : f));
    folders.push({ name: "", types: ["xyz"] }, { name: "SCHOOL", keywords: ["dup"] });
    const res = box.engine.saveConfig({ folders, renames: { Finance: "Money: bills" } });
    assert.equal(res.notes.dropped, 2, "the empty name and the duplicate are reported");
    assert.deepEqual(res.notes.renamed, [{ from: "Money: bills", to: "Money bills" }]);
    assert.ok(box.engine.getConfig().folders.some((f) => f.name === "Money bills"));
    assert.equal(box.engine.status().learned.examples, 6);
    const model = JSON.parse(fs.readFileSync(box.engine.files.model, "utf8"));
    assert.deepEqual(Object.keys(model.classes), ["Money bills"], "learned data followed the cleaned name");
  } finally {
    box.cleanup();
  }
});

test("older files the settings say to leave alone are not counted or offered for sorting", async () => {
  const box = sandbox({ neverMove: ["*.torrent"], leaveUnknown: true });
  try {
    box.put("a.torrent");
    box.put("strange.xyz");
    box.put("photo.png");
    await box.engine.tick();
    assert.equal(box.engine.status().backlog, 1);
    assert.deepEqual((await box.engine.previewBacklog()).map((p) => p.name), ["photo.png"]);
  } finally {
    box.cleanup();
  }
});

test("nothing is written to disk before setup is finished, and a timed pause survives a restart", async () => {
  const fsx = await import("node:fs");
  const os = await import("node:os");
  const { createEngine } = await import("../src/engine.mjs");
  const home = fsx.mkdtempSync(path.join(os.tmpdir(), "dlsorter-h-"));
  try {
    const a = createEngine({ home, defaults: { source: "/custom/Downloads" } });
    assert.equal(a.getConfig().source, path.normalize("/custom/Downloads"));
    assert.equal(a.getConfig().setupDone, false);
    assert.equal(fsx.existsSync(a.files.config), false, "no settings file until the user finishes setup");
    a.saveConfig({ setupDone: true, source: path.join(home, "D"), dest: path.join(home, "S") });
    a.setPaused(true, 1234567890123);
    const b = createEngine({ home });
    assert.deepEqual([b.getConfig().paused, b.getConfig().pausedUntil], [true, 1234567890123]);
    b.setPaused(false);
    assert.equal(createEngine({ home }).getConfig().pausedUntil, null);
  } finally {
    fsx.rmSync(home, { recursive: true, force: true });
  }
});

test("a move interrupted after linking is completed on retry instead of creating a second copy", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    const from = box.put("report.pdf", "the only copy");
    // Simulate Windows: the original was linked into place but could not be removed (open in another program).
    fs.mkdirSync(path.join(box.dst, "Documents"), { recursive: true });
    fs.linkSync(from, path.join(box.dst, "Documents", "report.pdf"));
    await box.settle();
    assert.deepEqual(box.tree(), ["Documents/report.pdf"], "no report (2).pdf");
    assert.deepEqual(box.inDownloads(), []);
    assert.equal(box.engine.history().total, 1, "and the move is in the history so it can be undone");
  } finally {
    box.cleanup();
  }
});

test("when hard links are unavailable (exFAT, network share, another drive) the copy path is still exclusive and complete", async () => {
  const realLink = fs.promises.link;
  fs.promises.link = async () => { const e = new Error("no hard links here"); e.code = "ENOTSUP"; throw e; };
  const box = sandbox();
  try {
    await box.engine.tick();
    fs.mkdirSync(path.join(box.dst, "Pictures"), { recursive: true });
    fs.writeFileSync(path.join(box.dst, "Pictures", "cat.png"), "ORIGINAL");
    box.put("cat.png", "NEWER");
    box.put("song.mp3", "music");
    await box.settle();
    assert.equal(fs.readFileSync(path.join(box.dst, "Pictures", "cat.png"), "utf8"), "ORIGINAL");
    assert.equal(fs.readFileSync(path.join(box.dst, "Pictures", "cat (2).png"), "utf8"), "NEWER");
    assert.equal(fs.readFileSync(path.join(box.dst, "Music and Audio", "song.mp3"), "utf8"), "music");
    assert.deepEqual(box.inDownloads(), []);
    assert.ok(!box.tree().some((p) => p.includes(".dlsorter-")), "no temporary copies left behind");
    const r = await box.engine.undoEverything();
    assert.equal(r.done, 2);
    assert.deepEqual(box.inDownloads(), ["cat.png", "song.mp3"]);
  } finally {
    fs.promises.link = realLink;
    box.cleanup();
  }
});

test("the app never files away its own program file", async () => {
  const fsx = await import("node:fs");
  const os = await import("node:os");
  const { createEngine } = await import("../src/engine.mjs");
  const root = fsx.mkdtempSync(path.join(os.tmpdir(), "dlsorter-own-"));
  try {
    const src = path.join(root, "Downloads");
    fsx.mkdirSync(src);
    const self = path.join(src, "Download Sorter-1.0.0.AppImage");
    let clock = Date.now();
    const e = createEngine({ home: path.join(root, "h"), userHome: root, now: () => clock, stableMs: 1000, neverTouch: [self, undefined] });
    e.saveConfig({ setupDone: true, source: src, dest: path.join(root, "Sorted"), delayMinutes: 0 });
    await e.tick();
    fsx.writeFileSync(self, "program");
    fsx.writeFileSync(path.join(src, "other.AppImage"), "x");
    await e.tick(); clock += 5000; await e.tick();
    assert.deepEqual(fsx.readdirSync(src), ["Download Sorter-1.0.0.AppImage"]);
    assert.equal(e.status().backlog, 0);
  } finally {
    fsx.rmSync(root, { recursive: true, force: true });
  }
});

test("moving a file 'into' the folder it is already in never deletes it", async () => {
  const box = sandbox({ dateFolders: "year" });
  try {
    await box.engine.tick();
    box.put("Invoice 7.pdf", "the only copy");
    await box.settle();
    const year = String(new Date().getFullYear());
    assert.deepEqual(box.tree(), [`Finance/${year}/Invoice 7.pdf`]);
    // Dated folders off, and a real folder now has the name the dated one had.
    const folders = [...box.engine.getConfig().folders, { name: `Finance/${year}`, keywords: ["zzz"] }];
    box.engine.saveConfig({ dateFolders: "none", folders });
    const id = box.engine.history().items[0].id;
    await box.engine.recategorize(id, `Finance/${year}`);
    assert.equal(fs.readFileSync(path.join(box.dst, "Finance", year, "Invoice 7.pdf"), "utf8"), "the only copy");
    assert.deepEqual(await box.engine.undo([box.engine.history().items[0].id]), { done: 1, missing: 0, failed: 0 });
    assert.equal(fs.readFileSync(path.join(box.src, "Invoice 7.pdf"), "utf8"), "the only copy");
  } finally {
    box.cleanup();
  }
});

test("the catch-all folder cannot be a second spelling of a listed folder", async () => {
  const box = sandbox({ otherFolder: "documents" });
  try {
    assert.equal(box.engine.getConfig().otherFolder, "Documents");
  } finally {
    box.cleanup();
  }
});

test("after the computer sleeps, a download that looked finished must prove it again", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    const p = box.put("big.zip", "first half");
    await box.engine.tick(); // seen once, mid-download
    box.advance(8 * 3600_000); // lid closed for eight hours
    await box.engine.tick();
    assert.deepEqual(box.tree(), [], "not filed on the first look after waking");
    fs.appendFileSync(p, " second half"); // the download resumes and finishes
    await box.settle();
    assert.equal(fs.readFileSync(path.join(box.dst, "Archives", "big.zip"), "utf8"), "first half second half");
  } finally {
    box.cleanup();
  }
});

test("if the history cannot be written, the file goes back and sorting stops until it can", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    box.put("a.png");
    await box.settle();
    fs.chmodSync(box.engine.files.log, 0o444); // history becomes read-only (stands in for a full disk)
    box.put("b.png");
    box.put("c.png");
    await box.settle();
    await box.settle();
    assert.deepEqual(box.inDownloads(), ["b.png", "c.png"], "nothing is left moved without a record");
    assert.deepEqual(box.tree(), ["Pictures/a.png"]);
    assert.equal(box.engine.status().historyProblem, true);
    fs.chmodSync(box.engine.files.log, 0o644);
    box.advance(40_000); // past the retry back-off
    await box.settle();
    await box.settle();
    assert.equal(box.engine.status().historyProblem, false);
    assert.deepEqual(box.tree(), ["Pictures/a.png", "Pictures/b.png", "Pictures/c.png"]);
    assert.equal(box.engine.history().total, 3);
  } finally {
    box.cleanup();
  }
});

test("damaged state or learner files never stop the app or move the backlog", async () => {
  const box = sandbox();
  try {
    box.put("old.png");
    await box.engine.tick();
    fs.writeFileSync(box.engine.files.state, JSON.stringify({ snapshotTaken: true, backlog: null, kept: [] }));
    fs.writeFileSync(box.engine.files.model, JSON.stringify({ n: 50, classes: { Finance: { docs: 9 } }, vocab: null }));
    await box.settle();
    assert.equal(box.engine.status().canRead, true);
    assert.deepEqual(box.inDownloads(), ["old.png"], "the older file is still left alone");
    box.put("new.pdf");
    await box.settle();
    assert.deepEqual(box.tree(), ["Documents/new.pdf"]);
  } finally {
    box.cleanup();
  }
});

test("a file edited after it was filed can still be undone", async () => {
  const box = sandbox();
  try {
    await box.engine.tick();
    box.put("notes.txt", "v1");
    await box.settle();
    const [m] = box.engine.history().items;
    fs.appendFileSync(m.to, " plus more written later");
    assert.equal(box.engine.history().items[0].exists, true);
    assert.equal((await box.engine.undo([m.id])).done, 1);
  } finally {
    box.cleanup();
  }
});
