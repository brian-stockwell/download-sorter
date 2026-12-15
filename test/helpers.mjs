import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { createEngine } from "../src/engine.mjs";

/** A throwaway downloads folder, sorted folder and app-data folder, plus an engine with a controllable clock. */
export function sandbox(configPatch = {}, engineOpts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dlsorter-test-"));
  const src = path.join(root, "Downloads");
  const dst = path.join(root, "Sorted");
  const home = path.join(root, "appdata");
  fs.mkdirSync(src);
  let clock = Date.now();
  const engine = createEngine({ home, userHome: root, now: () => clock, stableMs: 1000, scanMs: 60_000, ...engineOpts });
  const saved = engine.saveConfig({ setupDone: true, source: src, dest: dst, delayMinutes: 0, ...configPatch });
  if (saved.error) throw new Error(saved.error);
  const box = {
    root, src, dst, home, engine,
    advance: (ms) => (clock += ms),
    put: (name, content = "x") => {
      const p = path.join(src, name);
      fs.writeFileSync(p, content);
      return p;
    },
    /** Run enough scans for a finished download to be filed. */
    settle: async () => {
      await engine.tick();
      clock += 5000;
      await engine.tick();
    },
    tree: (dir = dst) => {
      const out = [];
      const walk = (d) => {
        if (!fs.existsSync(d)) return;
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else out.push(path.relative(dir, p).split(path.sep).join("/"));
        }
      };
      walk(dir);
      return out.sort();
    },
    inDownloads: () => fs.readdirSync(src).sort(),
    cleanup: () => {
      engine.stop();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
  return box;
}

/** A stand-in for the Anthropic API that records every request it receives. */
export async function mockAnthropic(reply = () => ({ text: "NONE" })) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = body ? JSON.parse(body) : null;
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });
      const r = reply(parsed, req);
      res.writeHead(r.status || 200, { "content-type": "application/json" });
      if (r.status && r.status >= 400) {
        res.end(JSON.stringify({ type: "error", error: { type: r.errorType || "authentication_error", message: "nope" } }));
      } else {
        res.end(JSON.stringify({
          id: "msg_test", type: "message", role: "assistant", model: parsed?.model || "m",
          content: [{ type: "text", text: r.text }], stop_reason: r.stop_reason || "end_turn", stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }));
      }
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  return { requests, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((ok) => server.close(ok)) };
}

/** Build a small .zip (which is what .docx/.pptx/.xlsx are) from { "inner/name.xml": "text" }. */
export function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name);
    const raw = Buffer.from(text);
    const data = zlib.deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** A one-page PDF containing the given line of text. */
export function makePdf(text) {
  const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, "")}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
