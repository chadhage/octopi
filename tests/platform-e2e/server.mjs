import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, extname, sep } from "node:path";

const root = resolve("dist", "client");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const server = createServer(async (req, res) => {
  const path = resolve(root, `.${new URL(req.url, "http://localhost").pathname}`);
  if (path !== root && !path.startsWith(root + sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const file = path === root ? resolve(root, "index.html") : path;
    res.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" });
    res.end(await readFile(file));
  } catch (error) {
    if (error.code !== "ENOENT") console.error(error);
    res.writeHead(error.code === "ENOENT" ? 404 : 500).end();
  }
});
server.listen(Number(process.env.OCTOPI_E2E_PORT ?? 43191), "127.0.0.1");
process.once("SIGTERM", () => server.close());
