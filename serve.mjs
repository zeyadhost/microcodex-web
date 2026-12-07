// tiny static server with range support (erofs images need http ranges)
import { createServer } from "node:http";
import wisp from "wisp-server-node";
import { stat, open } from "node:fs/promises";
import { join, normalize, extname } from "node:path";

const root = process.argv[2] ?? ".";
const port = Number(process.argv[3] ?? 8734);

const types = {
  ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json",
  ".erofs": "application/octet-stream", "": "application/octet-stream",
};

createServer(async (req, res) => {
  try {
    let path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (path.endsWith("/")) path += "index.html";
    const file = normalize(join(root, path));
    if (!file.startsWith(normalize(root))) { res.writeHead(403); res.end(); return; }
    const st = await stat(file);
    if (st.isDirectory()) { res.writeHead(404); res.end(); return; }
    const type = types[extname(file)] ?? types[""];
    const range = req.headers.range?.match(/bytes=(\d+)-(\d*)/);
    const fh = await open(file, "r");
    try {
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
        const len = end - start + 1;
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, start);
        res.writeHead(206, {
          "content-type": type, "content-length": len,
          "content-range": `bytes ${start}-${end}/${st.size}`,
          "accept-ranges": "bytes", "access-control-allow-origin": "*",
        });
        res.end(buf);
      } else {
        const buf = await fh.readFile();
        res.writeHead(200, {
          "content-type": type, "content-length": st.size,
          "accept-ranges": "bytes", "access-control-allow-origin": "*",
        });
        res.end(buf);
      }
    } finally { await fh.close(); }
  } catch {
    res.writeHead(404); res.end("not found");
  }
}).on("upgrade", (req, socket, head) => wisp.routeRequest(req, socket, head)).listen(port, () => console.log(`serving ${root} on http://localhost:${port}`));
