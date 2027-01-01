// pastebin: Cloudflare Workers + KV
// Follows the specification in ../SPEC.md (decisions P1-P13).

export interface Env {
  PASTES: KVNamespace;
  POST_TOKEN?: string;
  VIEW_TOKEN?: string;
}

interface PasteRecord {
  v: 1;
  title: string;
  language: string;
  content: string;
  created_at: string;
  expires_at: string;
  delete_token_hash: string;
  view_password_hash?: string;
}

const LANGUAGES = [
  "text", "python", "javascript", "typescript", "go", "nim", "crystal",
  "elixir", "rust", "c", "cpp", "java", "ruby", "php", "html", "css",
  "json", "bash", "sql", "markdown",
] as const;

const TTL_SECONDS: Record<string, number> = {
  "5m": 5 * 60,
  "10m": 10 * 60,
  "30m": 30 * 60,
  "1h": 60 * 60,
  "1d": 24 * 60 * 60,
  "7d": 7 * 24 * 60 * 60,
  "30d": 30 * 24 * 60 * 60,
};
const TTL_LABELS: Record<string, string> = {
  "5m": "5 minutes",
  "10m": "10 minutes",
  "30m": "30 minutes",
  "1h": "1 hour",
  "1d": "1 day",
  "7d": "7 days",
  "30d": "30 days",
};
const DEFAULT_TTL = "7d";

const MAX_CONTENT_BYTES = 256 * 1024;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_TITLE_CHARS = 100;
const ID_PATTERN = /^[A-Za-z0-9]{10}$/;

// highlight.js 11.11.1 (cdnjs). SRI values computed from the real files.
const HLJS_BASE =
  "https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.11.1";
const HLJS_MAIN = {
  url: `${HLJS_BASE}/highlight.min.js`,
  integrity:
    "sha384-RH2xi4eIQ/gjtbs9fUXM68sLSi99C7ZWBRX1vDrVv6GQXRibxXLbwO2NGZB74MbU",
};
const HLJS_CSS = {
  url: `${HLJS_BASE}/styles/default.min.css`,
  integrity:
    "sha384-4Y0nObtF3CbKnh+lpzmAVdAMtQXl+ganWiiv73RcGVdRdfVIya8Cao1C8ZsVRRDz",
};
// Languages not in the standard (common) bundle load an extra file (P8).
const HLJS_EXTRA: Record<string, { url: string; integrity: string }> = {
  nim: {
    url: `${HLJS_BASE}/languages/nim.min.js`,
    integrity:
      "sha384-iPuHpT7TWALf59gGZeBuWFAHeSHgsQYvRSH+J5IZIQYFbUC/6t1L6Vco/++o4V5V",
  },
  crystal: {
    url: `${HLJS_BASE}/languages/crystal.min.js`,
    integrity:
      "sha384-6tcHV8CgHkKMa5S21y+g9KLl9NcNtLLZWQh5dEXJLE0XTvyjWqNr/AHwcWYgb2b3",
  },
  elixir: {
    url: `${HLJS_BASE}/languages/elixir.min.js`,
    integrity:
      "sha384-MQHNkCaYRX2k6cd21j3k/t+rRxhTX1gZsd1ZqCVnfN9XePT+6gN6C5m01hPN0+0n",
  },
};
// Language name in this spec -> highlight.js class name
const HLJS_CLASS: Record<string, string> = {
  text: "plaintext",
  html: "xml",
};

// ---------- helpers ----------

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function randomId(): string {
  const alphabet =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let id = "";
  while (id.length < 10) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    for (const b of bytes) {
      if (b >= 248) continue; // 62*4; avoids modulo bias
      id += alphabet[b % 62];
      if (id.length === 10) break;
    }
  }
  return id;
}

function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(s),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Compare the post token in a fixed procedure, including length.
async function secretEquals(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) {
    diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  }
  return diff === 0;
}

// Viewing pass (cookie). The signing key derives from the password,
// so changing the password invalidates every existing pass (P13).
const VIEW_COOKIE = "pb_view";
const VIEW_SESSION_SECONDS = 7 * 24 * 60 * 60;

async function hmacHex(key: string, message: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    new TextEncoder().encode(message),
  );
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function makeViewCookie(
  name: string,
  key: string,
  scope: string,
  seconds: number,
): Promise<string> {
  const expiry = Math.floor(Date.now() / 1000) + seconds;
  const sig = await hmacHex(key, `${scope}:${expiry}`);
  return `${name}=${expiry}.${sig}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`;
}

async function hasViewCookie(
  request: Request,
  name: string,
  key: string,
  scope: string,
): Promise<boolean> {
  const cookie = request.headers.get("cookie") ?? "";
  for (const part of cookie.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k !== name) continue;
    const [expiryText, sig] = rest.join("=").split(".");
    const expiry = Number(expiryText);
    if (!Number.isFinite(expiry) || expiry <= Date.now() / 1000 || !sig) {
      return false;
    }
    return secretEquals(sig, await hmacHex(key, `${scope}:${expiry}`));
  }
  return false;
}

// The gate closes only when a site-wide view password (VIEW_TOKEN) is set.
async function siteUnlocked(request: Request, env: Env): Promise<boolean> {
  if (!env.VIEW_TOKEN) return true;
  return hasViewCookie(request, VIEW_COOKIE, env.VIEW_TOKEN, "site");
}

async function pasteUnlocked(
  request: Request,
  id: string,
  record: PasteRecord,
): Promise<boolean> {
  if (!record.view_password_hash) return true;
  return hasViewCookie(
    request,
    `pb_p_${id}`,
    record.view_password_hash,
    `paste:${id}`,
  );
}

function formatUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return (
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d) + " UTC"
  );
}

// ---------- responses ----------

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self' https://cdnjs.cloudflare.com; " +
    "style-src 'self' https://cdnjs.cloudflare.com; base-uri 'none'; " +
    "form-action 'self'; frame-ancestors 'none'",
};

function htmlResponse(
  body: string,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function page(title: string, inner: string, extraHead = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/assets/style.css">
${extraHead}
</head>
<body>
<main>
${inner}
</main>
<script src="/assets/app.js"></script>
</body>
</html>
`;
}

function errorPage(status: number, message: string): Response {
  return htmlResponse(
    page(
      "Error",
      `<h1>${status}</h1>
<p>${escapeHtml(message)}</p>
<p><a href="/">Back to the paste form</a></p>`,
    ),
    status,
  );
}

function notFoundPage(): Response {
  return htmlResponse(
    page(
      "Not found",
      `<h1>Not found</h1>
<p>This paste does not exist, has expired, or may not have propagated yet.
Wait a moment and reload.</p>
<p><a href="/">Paste form</a></p>`,
    ),
    404,
  );
}

function unlockPage(action: string, next: string, message: string): Response {
  return htmlResponse(
    page(
      "Password required",
      `<h1>Password required</h1>
<p>${escapeHtml(message)}</p>
<form method="post" action="${escapeHtml(action)}">
<input type="hidden" name="next" value="${escapeHtml(next)}">
<p><label>View password<br>
<input type="password" name="view_password" autocomplete="current-password" required></label></p>
<p><button type="submit">Open</button></p>
</form>`,
    ),
    401,
  );
}

// ---------- input ----------

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Cap on the whole request body (P7). Check Content-Length first; if absent, check after reading.
async function readBodyText(
  request: Request,
  options: { preserveBom?: boolean } = {},
): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > MAX_BODY_BYTES) {
      throw new HttpError(413, "The request is too large.");
    }
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_BODY_BYTES) {
    throw new HttpError(413, "The request is too large.");
  }
  try {
    return new TextDecoder("utf-8", {
      fatal: true,
      // For text/plain posts, keep a leading BOM so raw matches the original file.
      ignoreBOM: options.preserveBom === true,
    }).decode(buf);
  } catch {
    throw new HttpError(400, "Could not be read as UTF-8.");
  }
}

// Even if deployed with the post token unset or empty, never become a public pastebin.
function requirePostToken(env: Env): string {
  if (!env.POST_TOKEN) {
    throw new HttpError(503, "Posting is disabled (missing configuration).");
  }
  return env.POST_TOKEN;
}

interface PasteInput {
  title: string;
  language: string;
  content: string;
  ttl: string;
  viewPassword: string;
}

function validateInput(input: PasteInput): void {
  if (input.content.length === 0) {
    throw new HttpError(400, "The content is empty.");
  }
  if (new TextEncoder().encode(input.content).byteLength > MAX_CONTENT_BYTES) {
    throw new HttpError(413, "The content is too large (limit 256 KiB).");
  }
  if ([...input.title].length > MAX_TITLE_CHARS) {
    throw new HttpError(400, "The title is too long (limit 100 characters).");
  }
  if (!(LANGUAGES as readonly string[]).includes(input.language)) {
    throw new HttpError(400, "The language is not valid.");
  }
  if (!(input.ttl in TTL_SECONDS)) {
    throw new HttpError(400, "The lifetime is not valid.");
  }
  if ([...input.viewPassword].length > 200) {
    throw new HttpError(400, "The view password is too long (limit 200 characters).");
  }
}

async function createPaste(
  env: Env,
  origin: string,
  input: PasteInput,
): Promise<{ id: string; url: string; rawUrl: string; expiresAt: string; deleteToken: string }> {
  validateInput(input);
  const id = randomId();
  const deleteToken = randomToken();
  const now = new Date();
  const expires = new Date(now.getTime() + TTL_SECONDS[input.ttl] * 1000);
  const record: PasteRecord = {
    v: 1,
    title: input.title,
    language: input.language,
    content: input.content,
    created_at: now.toISOString(),
    expires_at: expires.toISOString(),
    delete_token_hash: await sha256Hex(deleteToken),
  };
  if (input.viewPassword) {
    // Store only a salted hash, never the password itself (P13).
    const salt = randomToken();
    record.view_password_hash = `${salt}:${await sha256Hex(`${salt}:${input.viewPassword}`)}`;
  }
  try {
    // No existence check before saving (P4: do not leave a cached "missing" result).
    await env.PASTES.put(`paste:${id}`, JSON.stringify(record), {
      expirationTtl: TTL_SECONDS[input.ttl],
    });
  } catch {
    throw new HttpError(
      503,
      "Could not save. The daily limit may have been reached.",
    );
  }
  return {
    id,
    url: `${origin}/p/${id}`,
    rawUrl: `${origin}/raw/${id}`,
    expiresAt: record.expires_at,
    deleteToken,
  };
}

async function loadPaste(env: Env, id: string): Promise<PasteRecord | null> {
  if (!ID_PATTERN.test(id)) return null;
  const raw = await env.PASTES.get(`paste:${id}`);
  if (raw === null) return null;
  let record: PasteRecord;
  try {
    record = JSON.parse(raw) as PasteRecord;
  } catch {
    return null;
  }
  if (
    record.v !== 1 ||
    typeof record.content !== "string" ||
    typeof record.language !== "string"
  ) {
    return null;
  }
  // Even if KV deletion lags, never show an expired paste (P5).
  if (Date.parse(record.expires_at) <= Date.now()) return null;
  return record;
}

// ---------- pages ----------

function formPage(): Response {
  const languageOptions = LANGUAGES.map(
    (lang) => `<option value="${lang}">${lang}</option>`,
  ).join("\n");
  const ttlOptions = Object.keys(TTL_SECONDS)
    .map(
      (ttl) =>
        `<option value="${ttl}"${ttl === DEFAULT_TTL ? " selected" : ""}>${TTL_LABELS[ttl]}</option>`,
    )
    .join("\n");
  return htmlResponse(
    page(
      "pastebin",
      `<h1>pastebin</h1>
<form method="post" action="/">
<p><label>Title (optional)<br>
<input type="text" name="title" maxlength="100" size="60"></label></p>
<p><label>Content<br>
<textarea name="content" rows="20" cols="80" required></textarea></label></p>
<p>
<label>Language
<select name="language">
${languageOptions}
</select></label>
<label>Lifetime
<select name="ttl">
${ttlOptions}
</select></label>
</p>
<p><label>View password (optional; applies to this paste only)<br>
<input type="password" name="view_password" autocomplete="new-password"></label></p>
<p><label>Post token<br>
<input type="password" name="post_token" autocomplete="current-password" required></label></p>
<p><button type="submit">Create paste</button></p>
</form>`,
    ),
  );
}

function successPage(result: {
  url: string;
  rawUrl: string;
  expiresAt: string;
  deleteToken: string;
}): Response {
  return htmlResponse(
    page(
      "Paste created",
      `<h1>Paste created</h1>
<p>URL<br>
<input type="text" id="paste-url" readonly size="60" value="${escapeHtml(result.url)}">
<button type="button" data-copy="paste-url">Copy</button></p>
<p>raw: <a href="${escapeHtml(result.rawUrl)}">${escapeHtml(result.rawUrl)}</a></p>
<p>Expires: ${escapeHtml(formatUtc(result.expiresAt))}</p>
<p>Delete token (shown only on this page; keep it if you may want to delete this paste)<br>
<input type="text" id="delete-token" readonly size="60" value="${escapeHtml(result.deleteToken)}">
<button type="button" data-copy="delete-token">Copy</button></p>
<p><a href="${escapeHtml(result.url)}">Open the paste</a> / <a href="/">New paste</a></p>
<p class="note">Reloading this page creates another paste with the same content.</p>`,
    ),
    201,
  );
}

function viewPage(id: string, record: PasteRecord, origin: string): Response {
  const title = record.title || "(untitled)";
  const hljsClass = HLJS_CLASS[record.language] ?? record.language;
  let extraHead = "";
  let scripts = "";
  if (record.language !== "text") {
    extraHead = `<link rel="stylesheet" href="${HLJS_CSS.url}" integrity="${HLJS_CSS.integrity}" crossorigin="anonymous">`;
    scripts = `<script src="${HLJS_MAIN.url}" integrity="${HLJS_MAIN.integrity}" crossorigin="anonymous"></script>`;
    const extra = HLJS_EXTRA[record.language];
    if (extra) {
      scripts += `\n<script src="${extra.url}" integrity="${extra.integrity}" crossorigin="anonymous"></script>`;
    }
  }
  const url = `${origin}/p/${id}`;
  return htmlResponse(
    page(
      title,
      `<h1>${escapeHtml(title)}</h1>
<p class="meta">Language: ${escapeHtml(record.language)} /
Created: ${escapeHtml(formatUtc(record.created_at))} /
Expires: ${escapeHtml(formatUtc(record.expires_at))} /
<a href="/raw/${id}">raw</a></p>
<p><input type="text" id="paste-url" readonly size="60" value="${escapeHtml(url)}">
<button type="button" data-copy="paste-url">Copy URL</button></p>
<pre><code class="language-${escapeHtml(hljsClass)}">${escapeHtml(record.content)}</code></pre>
<hr>
<form method="post" action="/p/${id}/delete">
<p><label>Delete token
<input type="password" name="delete_token" autocomplete="off"></label>
<button type="submit">Delete this paste</button></p>
</form>
<p><a href="/">New paste</a></p>
${scripts}`,
      extraHead,
    ),
  );
}

// ---------- routes ----------

async function handleFormPost(
  request: Request,
  env: Env,
  origin: string,
): Promise<Response> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.startsWith("application/x-www-form-urlencoded")) {
    return errorPage(415, "Please send this as a form.");
  }
  const expected = requirePostToken(env);
  const body = await readBodyText(request);
  const form = new URLSearchParams(body);
  const token = form.get("post_token") ?? "";
  if (!(await secretEquals(token, expected))) {
    return errorPage(401, "The post token is wrong.");
  }
  const input: PasteInput = {
    title: (form.get("title") ?? "").replace(/[\r\n]+/g, " ").trim(),
    language: form.get("language") ?? "text",
    // Normalize form line endings (CRLF) to LF (P7).
    content: (form.get("content") ?? "").replace(/\r\n?/g, "\n"),
    ttl: form.get("ttl") ?? DEFAULT_TTL,
    viewPassword: form.get("view_password") ?? "",
  };
  const result = await createPaste(env, origin, input);
  return successPage(result);
}

async function handleApiPost(
  request: Request,
  env: Env,
  origin: string,
): Promise<Response> {
  const contentType = (request.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (contentType !== "application/json" && contentType !== "text/plain") {
    return jsonResponse(
      { error: "Content-Type must be application/json or text/plain." },
      415,
    );
  }
  const expected = requirePostToken(env);
  const body = await readBodyText(request, {
    preserveBom: contentType === "text/plain",
  });
  const token = request.headers.get("x-post-token") ?? "";
  if (!(await secretEquals(token, expected))) {
    return jsonResponse({ error: "The post token is wrong." }, 401);
  }
  let input: PasteInput;
  if (contentType === "text/plain") {
    input = { title: "", language: "text", content: body, ttl: DEFAULT_TTL, viewPassword: "" };
  } else {
    let data: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return jsonResponse({ error: "Please send a JSON object." }, 400);
      }
      data = parsed as Record<string, unknown>;
    } catch {
      return jsonResponse({ error: "Could not be read as JSON." }, 400);
    }
    if (typeof data.content !== "string") {
      return jsonResponse({ error: "content is required." }, 400);
    }
    for (const key of ["title", "language", "ttl", "view_password"] as const) {
      if (data[key] !== undefined && typeof data[key] !== "string") {
        return jsonResponse({ error: `${key} must be a string.` }, 400);
      }
    }
    input = {
      title: ((data.title as string) ?? "").replace(/[\r\n]+/g, " ").trim(),
      language: (data.language as string) ?? "text",
      content: data.content,
      ttl: (data.ttl as string) ?? DEFAULT_TTL,
      viewPassword: (data.view_password as string) ?? "",
    };
  }
  const result = await createPaste(env, origin, input);
  return jsonResponse(
    {
      id: result.id,
      url: result.url,
      raw_url: result.rawUrl,
      expires_at: result.expiresAt,
      delete_token: result.deleteToken,
    },
    201,
  );
}

function safeNext(next: string): string {
  return next.startsWith("/") && !next.startsWith("//") ? next : "/";
}

async function handleSiteUnlock(
  request: Request,
  env: Env,
): Promise<Response> {
  const form = new URLSearchParams(await readBodyText(request));
  const next = safeNext(form.get("next") ?? "/");
  if (!env.VIEW_TOKEN) {
    return new Response(null, { status: 303, headers: { Location: next } });
  }
  const password = form.get("view_password") ?? "";
  if (!(await secretEquals(password, env.VIEW_TOKEN))) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return unlockPage("/unlock", next, "The password is wrong.");
  }
  const cookie = await makeViewCookie(
    VIEW_COOKIE,
    env.VIEW_TOKEN,
    "site",
    VIEW_SESSION_SECONDS,
  );
  return new Response(null, {
    status: 303,
    headers: { Location: next, "Set-Cookie": cookie },
  });
}

async function handlePasteUnlock(
  request: Request,
  env: Env,
  id: string,
): Promise<Response> {
  const form = new URLSearchParams(await readBodyText(request));
  const next = safeNext(form.get("next") ?? `/p/${id}`);
  const record = await loadPaste(env, id);
  if (record === null) return notFoundPage();
  if (!record.view_password_hash) {
    return new Response(null, { status: 303, headers: { Location: next } });
  }
  const [salt, hash] = record.view_password_hash.split(":");
  const password = form.get("view_password") ?? "";
  const candidate = await sha256Hex(`${salt}:${password}`);
  if (!(await secretEquals(candidate, hash ?? ""))) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return unlockPage(
      `/p/${id}/unlock`,
      next,
      "The password for this paste is wrong.",
    );
  }
  const seconds = Math.max(
    60,
    Math.min(
      VIEW_SESSION_SECONDS,
      Math.floor((Date.parse(record.expires_at) - Date.now()) / 1000),
    ),
  );
  const cookie = await makeViewCookie(
    `pb_p_${id}`,
    record.view_password_hash,
    `paste:${id}`,
    seconds,
  );
  return new Response(null, {
    status: 303,
    headers: { Location: next, "Set-Cookie": cookie },
  });
}

async function handleDelete(
  request: Request,
  env: Env,
  id: string,
): Promise<Response> {
  const body = await readBodyText(request);
  const form = new URLSearchParams(body);
  const record = await loadPaste(env, id);
  if (record === null) return notFoundPage();
  const token = form.get("delete_token") ?? "";
  const hash = await sha256Hex(token);
  if (!(await secretEquals(hash, record.delete_token_hash))) {
    return errorPage(403, "The delete token is wrong.");
  }
  try {
    await env.PASTES.delete(`paste:${id}`);
  } catch {
    throw new HttpError(
      503,
      "Could not delete. The daily limit may have been reached.",
    );
  }
  return htmlResponse(
    page(
      "Deleted",
      `<h1>Deleted</h1>
<p>Propagation can take a little while; the paste may still be visible from other locations for a short time.</p>
<p><a href="/">Paste form</a></p>`,
    ),
  );
}

const STYLE_CSS = `body { font-family: sans-serif; margin: 2em auto; max-width: 60em; padding: 0 1em; line-height: 1.6; }
textarea { width: 100%; box-sizing: border-box; font-family: monospace; }
input[type="text"], input[type="password"] { max-width: 100%; box-sizing: border-box; }
pre { background: #f6f8fa; padding: 1em; overflow-x: auto; }
pre code { font-family: monospace; }
.meta, .note { color: #555; font-size: 0.9em; }
button { cursor: pointer; }
`;

const APP_JS = `document.querySelectorAll("[data-copy]").forEach((button) => {
  button.addEventListener("click", async () => {
    const input = document.getElementById(button.dataset.copy);
    if (!input) return;
    input.select();
    try {
      await navigator.clipboard.writeText(input.value);
      button.textContent = "Copied";
    } catch {
      document.execCommand("copy");
    }
  });
});
if (window.hljs) {
  window.hljs.highlightAll();
}
`;

export async function handleRequest(
  request: Request,
  env: Env,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const origin = url.origin;
  try {
    if (path === "/assets/style.css" && request.method === "GET") {
      return new Response(STYLE_CSS, {
        headers: { ...SECURITY_HEADERS, "Content-Type": "text/css; charset=utf-8" },
      });
    }
    if (path === "/assets/app.js" && request.method === "GET") {
      return new Response(APP_JS, {
        headers: {
          ...SECURITY_HEADERS,
          "Content-Type": "text/javascript; charset=utf-8",
        },
      });
    }
    if (path === "/unlock") {
      if (request.method !== "POST") return errorPage(405, "This method is not allowed.");
      return await handleSiteUnlock(request, env);
    }
    if (path === "/") {
      if (request.method === "GET") {
        if (!(await siteUnlocked(request, env))) {
          return unlockPage("/unlock", "/", "This site is protected by a view password.");
        }
        return formPage();
      }
      if (request.method === "POST") return await handleFormPost(request, env, origin);
      return errorPage(405, "This method is not allowed.");
    }
    if (path === "/api/pastes") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "Please use POST." }, 405);
      }
      return await handleApiPost(request, env, origin);
    }
    const viewMatch = path.match(/^\/p\/([^/]+)$/);
    if (viewMatch) {
      if (request.method !== "GET") return errorPage(405, "This method is not allowed.");
      if (!(await siteUnlocked(request, env))) {
        return unlockPage("/unlock", path, "This site is protected by a view password.");
      }
      const record = await loadPaste(env, viewMatch[1]);
      if (record === null) return notFoundPage();
      if (!(await pasteUnlocked(request, viewMatch[1], record))) {
        return unlockPage(
          `/p/${viewMatch[1]}/unlock`,
          path,
          "This paste has a password.",
        );
      }
      return viewPage(viewMatch[1], record, origin);
    }
    const rawMatch = path.match(/^\/raw\/([^/]+)$/);
    if (rawMatch) {
      if (request.method !== "GET") return errorPage(405, "This method is not allowed.");
      const record = await loadPaste(env, rawMatch[1]);
      if (
        record !== null &&
        (!(await siteUnlocked(request, env)) ||
          !(await pasteUnlocked(request, rawMatch[1], record)))
      ) {
        return new Response("Password required\n", {
          status: 401,
          headers: {
            ...SECURITY_HEADERS,
            "Content-Type": "text/plain; charset=utf-8",
          },
        });
      }
      if (record === null) {
        return new Response("Not found\n", {
          status: 404,
          headers: {
            ...SECURITY_HEADERS,
            "Content-Type": "text/plain; charset=utf-8",
          },
        });
      }
      return new Response(record.content, {
        headers: {
          ...SECURITY_HEADERS,
          "Content-Type": "text/plain; charset=utf-8",
        },
      });
    }
    const unlockMatch = path.match(/^\/p\/([^/]+)\/unlock$/);
    if (unlockMatch) {
      if (request.method !== "POST") return errorPage(405, "This method is not allowed.");
      if (!(await siteUnlocked(request, env))) {
        return unlockPage("/unlock", `/p/${unlockMatch[1]}`, "This site is protected by a view password.");
      }
      return await handlePasteUnlock(request, env, unlockMatch[1]);
    }
    const deleteMatch = path.match(/^\/p\/([^/]+)\/delete$/);
    if (deleteMatch) {
      if (request.method !== "POST") return errorPage(405, "This method is not allowed.");
      return await handleDelete(request, env, deleteMatch[1]);
    }
    return notFoundPage();
  } catch (e) {
    if (e instanceof HttpError) {
      if (path.startsWith("/api/")) {
        return jsonResponse({ error: e.message }, e.status);
      }
      return errorPage(e.status, e.message);
    }
    if (path.startsWith("/api/")) {
      return jsonResponse({ error: "Something went wrong internally." }, 500);
    }
    return errorPage(500, "Something went wrong internally.");
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};
