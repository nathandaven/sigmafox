#!/usr/bin/env node
import { createReadStream, existsSync, readFileSync, readdirSync, watch } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PORT = Number(process.env.PORT ?? 8788);
const OPEN = !process.argv.includes("--no-open");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

function readCss(file) {
  try {
    return readFileSync(join(ROOT, file), "utf8");
  } catch {
    return "";
  }
}

function rootBlock(css) {
  const match = css.match(/:root\s*\{([\s\S]*?)\n\}/);
  return match ? match[1] : "";
}

function splitTopLevel(value) {
  const parts = [];
  let depth = 0;
  let quote = "";
  let current = "";
  for (const char of value) {
    if (quote) {
      current += char;
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current.trim());
  return parts;
}

function declarations(block) {
  const found = new Map();
  for (const match of block.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) {
    found.set(match[1], match[2].trim().replace(/\s*!important$/, ""));
  }
  return found;
}

function paletteFrom(css) {
  const light = {};
  const dark = {};
  let font = "";
  for (const [name, value] of declarations(rootBlock(css))) {
    if (name === "tinter-font") {
      font = value;
      continue;
    }
    const pair = value.match(/^light-dark\(([\s\S]*)\)$/);
    const sides = pair ? splitTopLevel(pair[1]) : [value, value];
    if (sides.length !== 2) continue;
    const key = name.startsWith("tinter-")
      ? name.slice("tinter-".length).replace("accent-soft", "soft")
      : name === "control-bg"
        ? "control"
        : "";
    if (!key) continue;
    light[key] = sides[0];
    dark[key] = sides[1];
  }
  return { light, dark, font };
}

const PROFILE_KEYS = [
  "bg",
  "panel",
  "raised",
  "hover",
  "selected",
  "border",
  "text",
  "muted",
  "faint",
  "accent",
  "soft",
  "control",
];

function tokenScript() {
  const { light, dark, font } = paletteFrom(readCss("userChrome.css"));
  const pick = palette =>
    Object.fromEntries(PROFILE_KEYS.filter(key => palette[key]).map(key => [key, palette[key]]));
  const payload = { light: pick(light), dark: pick(dark), font };
  return `<script>
(() => {
  const profile = ${JSON.stringify(payload)};
  try {
    Object.assign(palettes.light, profile.light);
    Object.assign(palettes.dark, profile.dark);
    applyPalette(document.documentElement.dataset.theme === "light" ? "light" : "dark");
    if (profile.font) document.documentElement.style.setProperty("--tinter-font", profile.font);
    document.documentElement.dataset.profileTokens = Object.keys(profile.dark).length;
  } catch (error) {
    console.warn("profile tokens not applied", error);
  }
})();
</script>`;
}

function tokenStyle() {
  const { light, dark, font } = paletteFrom(readCss("userChrome.css"));
  const block = palette =>
    Object.entries(palette)
      .map(([key, value]) => `  --tinter-${key === "soft" ? "accent-soft" : key === "control" ? "control-bg" : key}: ${value};`)
      .join("\n");
  return `<style id="profile-tokens">
:root {
${block(light)}${font ? `\n  --tinter-font: ${font};` : ""}
}
@media (prefers-color-scheme: dark) {
:root {
${block(dark)}${font ? `\n  --tinter-font: ${font};` : ""}
}
}
</style>`;
}

function htmlFiles() {
  return readdirSync(ROOT)
    .filter(name => name.endsWith(".html"))
    .sort();
}

function indexPage() {
  const pages = htmlFiles();
  const css = readdirSync(ROOT).filter(name => name.endsWith(".css")).sort();
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>profile chrome</title>
<style>
  body { font: 13px/1.6 ui-monospace, monospace; background: #191914; color: #bdbd97; padding: 24px; }
  h1 { font-size: 15px; color: #e7ff99; }
  a { color: #e7ff99; }
  li { margin: 2px 0; }
</style></head><body>
<h1>${ROOT}</h1>
<p>No demo page here, so this is the folder index. Add an HTML file such as theme-demo.html and it becomes the landing page.</p>
<h2>pages</h2>
<ul>${pages.map(name => `<li><a href="/${encodeURI(name)}">${name}</a></li>`).join("") || "<li>none</li>"}</ul>
<h2>stylesheets</h2>
<ul>${css.map(name => `<li><a href="/${encodeURI(name)}">${name}</a></li>`).join("") || "<li>none</li>"}</ul>
</body></html>`;
}

const RELOAD_SCRIPT = `<script>
(() => {
  const source = new EventSource("/__events");
  source.addEventListener("change", () => location.reload());
  source.addEventListener("error", () => console.warn("preview server disconnected"));
})();
</script>`;

const clients = new Set();

function broadcast(file) {
  for (const response of clients) {
    response.write(`event: change\ndata: ${file}\n\n`);
  }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host}`);
  const pathname = decodeURIComponent(url.pathname);

  if (pathname === "/__events") {
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    response.write("retry: 500\n\n");
    clients.add(response);
    request.on("close", () => clients.delete(response));
    return;
  }

  if (pathname === "/") {
    const landing = existsSync(join(ROOT, "theme-demo.html"))
      ? "theme-demo.html"
      : htmlFiles()[0];
    const html = landing
      ? readFileSync(join(ROOT, landing), "utf8").replace(
          "</body>",
          `${tokenStyle()}\n${tokenScript()}\n${RELOAD_SCRIPT}\n</body>`
        )
      : indexPage().replace("</body>", `${tokenStyle()}\n${RELOAD_SCRIPT}\n</body>`);
    response.writeHead(200, { "Content-Type": MIME[".html"], "Cache-Control": "no-store" });
    response.end(html);
    return;
  }

  const relative = pathname.replace(/^\/+/, "");
  const target = join(ROOT, normalize(relative));
  if (!target.startsWith(ROOT + sep) && target !== ROOT) {
    response.writeHead(403).end("outside the profile chrome folder");
    return;
  }

  const info = await stat(target).catch(() => null);
  if (!info?.isFile()) {
    response.writeHead(404, { "Content-Type": "text/plain" }).end("not found");
    return;
  }

  const type = MIME[extname(target)] ?? "application/octet-stream";
  if (type.startsWith("text/html")) {
    const html = readFileSync(target, "utf8")
      .replace("</body>", `${tokenStyle()}\n${tokenScript()}\n${RELOAD_SCRIPT}\n</body>`);
    response.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
    response.end(html);
    return;
  }

  response.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
  createReadStream(target).pipe(response);
});

let pending = null;
watch(ROOT, { recursive: true }, (_event, file) => {
  if (!file || file.startsWith("dev/") || file.includes(`${sep}.git`)) return;
  if (!/\.(html|css|mjs|js)$/.test(file)) return;
  clearTimeout(pending);
  pending = setTimeout(() => broadcast(file), 120);
});

server.listen(PORT, "127.0.0.1", () => {
  const address = `http://127.0.0.1:${PORT}/`;
  console.log(`preview  ${address}`);
  console.log(`root     ${ROOT}`);
  console.log("watching userChrome.css tokens plus every html and css file in the folder");
  if (!OPEN) return;
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  try {
    spawn(opener, [address], { stdio: "ignore", detached: true }).unref();
  } catch {}
});
