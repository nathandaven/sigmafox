(() => {
  const { classes: Cc, interfaces: Ci } = Components;
  const { Services, IOUtils, PathUtils } = globalThis;

  const CHROME_DIR = `${PathUtils.profileDir}/chrome`;
  const MAIN_SHEET = `${CHROME_DIR}/userChrome.css`;
  const POLL_MS = 400;
  const SCAN_DEPTH = 3;
  const SETTLE_MS = 90;
  const DESCRIPTOR_AT_RULES = new Set([
    "font-face",
    "font-palette-values",
    "counter-style",
    "property",
    "page",
    "viewport",
    "-moz-viewport",
    "keyframes",
    "-moz-keyframes",
    "position-try",
    "view-transition",
    "color-profile",
  ]);

  const sheets = Cc["@mozilla.org/content/style-sheet-service;1"].getService(
    Ci.nsIStyleSheetService
  );

  globalThis.__fxThemeStop?.();

  const watcher = { stopped: false, snapshot: "", registered: [], copies: [] };

  function fileAt(path) {
    const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    file.initWithPath(path);
    return file;
  }

  function uriAt(path) {
    return Services.io.newFileURI(fileAt(path));
  }

  function skipString(css, index) {
    const quote = css[index];
    let cursor = index + 1;
    while (cursor < css.length) {
      if (css[cursor] === "\\") {
        cursor += 2;
        continue;
      }
      if (css[cursor] === quote) return cursor + 1;
      cursor += 1;
    }
    return css.length;
  }

  function skipComment(css, index) {
    const end = css.indexOf("*/", index + 2);
    return end < 0 ? css.length : end + 2;
  }

  function matchingBrace(css, open) {
    let depth = 0;
    let cursor = open;
    while (cursor < css.length) {
      const char = css[cursor];
      if (char === "/" && css[cursor + 1] === "*") {
        cursor = skipComment(css, cursor);
        continue;
      }
      if (char === '"' || char === "'") {
        cursor = skipString(css, cursor);
        continue;
      }
      if (char === "{") depth += 1;
      if (char === "}") {
        depth -= 1;
        if (depth === 0) return cursor;
      }
      cursor += 1;
    }
    return css.length;
  }

  function splitDeclarations(text) {
    const parts = [];
    let depth = 0;
    let current = "";
    let cursor = 0;
    while (cursor < text.length) {
      const char = text[cursor];
      if (char === "/" && text[cursor + 1] === "*") {
        const end = skipComment(text, cursor);
        current += text.slice(cursor, end);
        cursor = end;
        continue;
      }
      if (char === '"' || char === "'") {
        const end = skipString(text, cursor);
        current += text.slice(cursor, end);
        cursor = end;
        continue;
      }
      if (char === "(") depth += 1;
      if (char === ")") depth = Math.max(0, depth - 1);
      if (char === ";" && depth === 0) {
        parts.push(current);
        current = "";
        cursor += 1;
        continue;
      }
      current += char;
      cursor += 1;
    }
    parts.push(current);
    return parts;
  }

  function forceImportant(text) {
    const parts = splitDeclarations(text);
    const rewritten = parts.map(part => {
      const trimmed = part.trim();
      if (!trimmed || trimmed.startsWith("@")) return trimmed;
      const colon = trimmed.indexOf(":");
      if (colon <= 0) return trimmed;
      const name = trimmed.slice(0, colon).trim();
      const value = trimmed.slice(colon + 1).trim();
      if (!name || !value) return trimmed;
      if (/!\s*important\s*$/i.test(value)) return `${name}: ${value}`;
      return `${name}: ${value} !important`;
    });
    return rewritten.filter(Boolean).map(part => `${part};`).join("\n  ");
  }

  function importantify(css) {
    let result = "";
    let segment = "";
    let cursor = 0;
    while (cursor < css.length) {
      const char = css[cursor];
      if (char === "/" && css[cursor + 1] === "*") {
        const end = skipComment(css, cursor);
        segment += css.slice(cursor, end);
        cursor = end;
        continue;
      }
      if (char === '"' || char === "'") {
        const end = skipString(css, cursor);
        segment += css.slice(cursor, end);
        cursor = end;
        continue;
      }
      if (char === "{") {
        const end = matchingBrace(css, cursor);
        const prelude = segment;
        const name = prelude.trim().match(/^@([\w-]+)/)?.[1]?.toLowerCase() ?? "";
        const body = css.slice(cursor + 1, end);
        segment = "";
        result +=
          prelude +
          "{" +
          (DESCRIPTOR_AT_RULES.has(name) ? body : importantify(body)) +
          "}";
        cursor = end + 1;
        continue;
      }
      segment += char;
      cursor += 1;
    }
    return result + forceImportant(segment);
  }

  async function cssFilesIn(dir, depth) {
    const found = [];
    let names;
    try {
      names = await IOUtils.getChildren(dir);
    } catch {
      return found;
    }
    for (const path of names) {
      const base = path.slice(path.lastIndexOf("/") + 1);
      if (base.startsWith(".")) continue;
      if (base.endsWith(".css")) {
        found.push(path);
        continue;
      }
      if (depth <= 0) continue;
      try {
        const { type } = await IOUtils.stat(path);
        if (type === "directory") {
          found.push(...(await cssFilesIn(path, depth - 1)));
        }
      } catch {}
    }
    return found;
  }

  async function snapshot() {
    const parts = [];
    for (const path of await cssFilesIn(CHROME_DIR, SCAN_DEPTH)) {
      try {
        const { lastModified, size } = await IOUtils.stat(path);
        parts.push(`${path}@${lastModified}:${size}`);
      } catch {}
    }
    return parts.sort().join("|");
  }

  function unregisterPrevious() {
    for (const uri of watcher.registered) {
      try {
        sheets.unregisterSheet(uri, sheets.AGENT_SHEET);
      } catch {}
    }
    watcher.registered = [];
  }

  async function removeCopies() {
    for (const path of watcher.copies) {
      try {
        await IOUtils.remove(path);
      } catch {}
    }
    watcher.copies = [];
  }

  async function apply({ reason = "manual" } = {}) {
    const started = Date.now();
    let source;
    try {
      source = await IOUtils.readUTF8(MAIN_SHEET);
    } catch (error) {
      console.error("[theme] cannot read userChrome.css", error);
      return false;
    }

    const copy = `${CHROME_DIR}/.live-${Date.now()}.css`;
    try {
      await IOUtils.writeUTF8(copy, importantify(source));
    } catch (error) {
      console.error("[theme] cannot stage the reload copy", error);
      return false;
    }

    unregisterPrevious();
    await removeCopies();
    watcher.copies = [copy];

    try {
      const uri = uriAt(copy);
      sheets.loadAndRegisterSheet(uri, sheets.AGENT_SHEET);
      watcher.registered = [uri];
      console.log(
        `[theme] userChrome.css applied (${reason}) in ${Date.now() - started}ms`
      );
      return true;
    } catch (error) {
      console.error("[theme] stylesheet service rejected the reload", error);
      return false;
    }
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function poll() {
    if (watcher.stopped) return;
    let next = "";
    try {
      next = await snapshot();
    } catch {}
    if (!watcher.snapshot) {
      watcher.snapshot = next;
    } else if (next && next !== watcher.snapshot) {
      await sleep(SETTLE_MS);
      watcher.snapshot = await snapshot().catch(() => next);
      await apply({ reason: "file changed" });
    }
    setTimeout(poll, POLL_MS);
  }

  globalThis.__fxThemeReload = options => apply(options);
  globalThis.__fxThemeState = () => ({
    stopped: watcher.stopped,
    applied: watcher.registered.map(uri => uri.spec),
    files: watcher.snapshot ? watcher.snapshot.split("|") : [],
  });
  globalThis.__fxThemeStop = () => {
    watcher.stopped = true;
    console.log("[theme] watcher stopped, the last reload stays applied");
  };

  console.log(
    `[theme] watching ${CHROME_DIR} every ${POLL_MS}ms\n` +
      "[theme] force a reload with __fxThemeReload(), stop with __fxThemeStop()"
  );
  poll();
})();
