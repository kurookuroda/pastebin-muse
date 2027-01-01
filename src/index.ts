// pastebin: Cloudflare Workers + KV
// 仕様は ../SPEC.md（決定 P1〜P13）による。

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
  "5m": "5分",
  "10m": "10分",
  "30m": "30分",
  "1h": "1時間",
  "1d": "1日",
  "7d": "7日",
  "30d": "30日",
};
const DEFAULT_TTL = "7d";

const MAX_CONTENT_BYTES = 256 * 1024;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_TITLE_CHARS = 100;
const ID_PATTERN = /^[A-Za-z0-9]{10}$/;

// highlight.js 11.11.1（cdnjs）。SRI は実ファイルから計算した値。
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
// 標準配布版（common）に入っていない言語は追加ファイルを読む（P8）。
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
// 仕様の言語名 -> highlight.js のクラス名
const HLJS_CLASS: Record<string, string> = {
  text: "plaintext",
  html: "xml",
};

// ---------- 小道具 ----------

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
      if (b >= 248) continue; // 62*4。剰余の偏りを避ける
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

// 合言葉の比較は、長さの違いも含めて一定の手順で行う。
async function secretEquals(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) {
    diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  }
  return diff === 0;
}

// 閲覧の印（クッキー）。署名の鍵はパスワードから作るので、
// パスワードを変えると既存の印はすべて無効になる（P13）。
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

// サイト全体の閲覧パスワード（VIEW_TOKEN）が設定されている場合だけ門を閉じる。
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

function formatJst(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return (
    new Intl.DateTimeFormat("ja-JP", {
      timeZone: "Asia/Tokyo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d) + " JST"
  );
}

// ---------- 応答 ----------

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
<html lang="ja">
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
      "エラー",
      `<h1>${status}</h1>
<p>${escapeHtml(message)}</p>
<p><a href="/">投稿フォームへ戻る</a></p>`,
    ),
    status,
  );
}

function notFoundPage(): Response {
  return htmlResponse(
    page(
      "見つかりません",
      `<h1>見つかりません</h1>
<p>この貼り付けは存在しないか、期限切れか、反映待ちの可能性があります。
少し待ってから再読み込みしてみてください。</p>
<p><a href="/">投稿フォームへ</a></p>`,
    ),
    404,
  );
}

function unlockPage(action: string, next: string, message: string): Response {
  return htmlResponse(
    page(
      "パスワードが必要です",
      `<h1>パスワードが必要です</h1>
<p>${escapeHtml(message)}</p>
<form method="post" action="${escapeHtml(action)}">
<input type="hidden" name="next" value="${escapeHtml(next)}">
<p><label>閲覧パスワード<br>
<input type="password" name="view_password" autocomplete="current-password" required></label></p>
<p><button type="submit">開く</button></p>
</form>`,
    ),
    401,
  );
}

// ---------- 入力 ----------

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// 本体全体の上限（P7）。Content-Length で先に判定し、無ければ読んでから判定する。
async function readBodyText(
  request: Request,
  options: { preserveBom?: boolean } = {},
): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > MAX_BODY_BYTES) {
      throw new HttpError(413, "リクエストが大きすぎます。");
    }
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_BODY_BYTES) {
    throw new HttpError(413, "リクエストが大きすぎます。");
  }
  try {
    return new TextDecoder("utf-8", {
      fatal: true,
      // text/plain 投稿では先頭の BOM を保ち、raw を元のファイルと一致させる。
      ignoreBOM: options.preserveBom === true,
    }).decode(buf);
  } catch {
    throw new HttpError(400, "UTF-8 として読めませんでした。");
  }
}

// 合言葉が未設定・空のまま配置されても、公開の貼り付け場にならないようにする。
function requirePostToken(env: Env): string {
  if (!env.POST_TOKEN) {
    throw new HttpError(503, "投稿は停止中です（設定不足）。");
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
    throw new HttpError(400, "本文が空です。");
  }
  if (new TextEncoder().encode(input.content).byteLength > MAX_CONTENT_BYTES) {
    throw new HttpError(413, "本文が大きすぎます（上限 256 KiB）。");
  }
  if ([...input.title].length > MAX_TITLE_CHARS) {
    throw new HttpError(400, "題名が長すぎます（上限 100 文字）。");
  }
  if (!(LANGUAGES as readonly string[]).includes(input.language)) {
    throw new HttpError(400, "言語の指定が正しくありません。");
  }
  if (!(input.ttl in TTL_SECONDS)) {
    throw new HttpError(400, "期限の指定が正しくありません。");
  }
  if ([...input.viewPassword].length > 200) {
    throw new HttpError(400, "閲覧パスワードが長すぎます（上限 200 文字）。");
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
    // パスワードそのものは保存せず、塩つきハッシュだけを置く（P13）。
    const salt = randomToken();
    record.view_password_hash = `${salt}:${await sha256Hex(`${salt}:${input.viewPassword}`)}`;
  }
  try {
    // 保存前の存在確認はしない（P4。「無い」のキャッシュを残さないため）。
    await env.PASTES.put(`paste:${id}`, JSON.stringify(record), {
      expirationTtl: TTL_SECONDS[input.ttl],
    });
  } catch {
    throw new HttpError(
      503,
      "保存できませんでした。本日の上限に達した可能性があります。",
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
  // KV の消去が遅れても期限切れを見せない（P5）。
  if (Date.parse(record.expires_at) <= Date.now()) return null;
  return record;
}

// ---------- 画面 ----------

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
<p><label>題名（任意）<br>
<input type="text" name="title" maxlength="100" size="60"></label></p>
<p><label>本文<br>
<textarea name="content" rows="20" cols="80" required></textarea></label></p>
<p>
<label>言語
<select name="language">
${languageOptions}
</select></label>
<label>期限
<select name="ttl">
${ttlOptions}
</select></label>
</p>
<p><label>閲覧パスワード（任意。この貼り付けだけに付けます）<br>
<input type="password" name="view_password" autocomplete="new-password"></label></p>
<p><label>合言葉<br>
<input type="password" name="post_token" autocomplete="current-password" required></label></p>
<p><button type="submit">貼り付ける</button></p>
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
      "貼り付けました",
      `<h1>貼り付けました</h1>
<p>URL<br>
<input type="text" id="paste-url" readonly size="60" value="${escapeHtml(result.url)}">
<button type="button" data-copy="paste-url">コピー</button></p>
<p>raw: <a href="${escapeHtml(result.rawUrl)}">${escapeHtml(result.rawUrl)}</a></p>
<p>期限: ${escapeHtml(formatJst(result.expiresAt))}</p>
<p>削除トークン（この画面でだけ表示されます。消したいときのために控えてください）<br>
<input type="text" id="delete-token" readonly size="60" value="${escapeHtml(result.deleteToken)}">
<button type="button" data-copy="delete-token">コピー</button></p>
<p><a href="${escapeHtml(result.url)}">表示画面を開く</a> ／ <a href="/">新しく貼り付ける</a></p>
<p class="note">この画面を再読み込みすると、同じ内容がもう1件貼り付けられます。</p>`,
    ),
    201,
  );
}

function viewPage(id: string, record: PasteRecord, origin: string): Response {
  const title = record.title || "(無題)";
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
<p class="meta">言語: ${escapeHtml(record.language)} ／
作成: ${escapeHtml(formatJst(record.created_at))} ／
期限: ${escapeHtml(formatJst(record.expires_at))} ／
<a href="/raw/${id}">raw</a></p>
<p><input type="text" id="paste-url" readonly size="60" value="${escapeHtml(url)}">
<button type="button" data-copy="paste-url">URLをコピー</button></p>
<pre><code class="language-${escapeHtml(hljsClass)}">${escapeHtml(record.content)}</code></pre>
<hr>
<form method="post" action="/p/${id}/delete">
<p><label>削除トークン
<input type="password" name="delete_token" autocomplete="off"></label>
<button type="submit">この貼り付けを削除</button></p>
</form>
<p><a href="/">新しく貼り付ける</a></p>
${scripts}`,
      extraHead,
    ),
  );
}

// ---------- 経路 ----------

async function handleFormPost(
  request: Request,
  env: Env,
  origin: string,
): Promise<Response> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.startsWith("application/x-www-form-urlencoded")) {
    return errorPage(415, "フォーム形式で送ってください。");
  }
  const expected = requirePostToken(env);
  const body = await readBodyText(request);
  const form = new URLSearchParams(body);
  const token = form.get("post_token") ?? "";
  if (!(await secretEquals(token, expected))) {
    return errorPage(401, "合言葉が違います。");
  }
  const input: PasteInput = {
    title: (form.get("title") ?? "").replace(/[\r\n]+/g, " ").trim(),
    language: form.get("language") ?? "text",
    // フォーム送信の改行（CRLF）を LF へ揃える（P7）。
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
      { error: "Content-Type は application/json か text/plain にしてください。" },
      415,
    );
  }
  const expected = requirePostToken(env);
  const body = await readBodyText(request, {
    preserveBom: contentType === "text/plain",
  });
  const token = request.headers.get("x-post-token") ?? "";
  if (!(await secretEquals(token, expected))) {
    return jsonResponse({ error: "合言葉が違います。" }, 401);
  }
  let input: PasteInput;
  if (contentType === "text/plain") {
    input = { title: "", language: "text", content: body, ttl: DEFAULT_TTL, viewPassword: "" };
  } else {
    let data: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return jsonResponse({ error: "JSON のオブジェクトで送ってください。" }, 400);
      }
      data = parsed as Record<string, unknown>;
    } catch {
      return jsonResponse({ error: "JSON として読めませんでした。" }, 400);
    }
    if (typeof data.content !== "string") {
      return jsonResponse({ error: "content が必要です。" }, 400);
    }
    for (const key of ["title", "language", "ttl", "view_password"] as const) {
      if (data[key] !== undefined && typeof data[key] !== "string") {
        return jsonResponse({ error: `${key} は文字列にしてください。` }, 400);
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
    return unlockPage("/unlock", next, "パスワードが違います。");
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
      "この貼り付けのパスワードが違います。",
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
    return errorPage(403, "削除トークンが違います。");
  }
  try {
    await env.PASTES.delete(`paste:${id}`);
  } catch {
    throw new HttpError(
      503,
      "削除できませんでした。本日の上限に達した可能性があります。",
    );
  }
  return htmlResponse(
    page(
      "削除しました",
      `<h1>削除しました</h1>
<p>反映には少し時間がかかることがあります。別の場所では、しばらく見える場合があります。</p>
<p><a href="/">投稿フォームへ</a></p>`,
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
      button.textContent = "コピーしました";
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
      if (request.method !== "POST") return errorPage(405, "この方法は使えません。");
      return await handleSiteUnlock(request, env);
    }
    if (path === "/") {
      if (request.method === "GET") {
        if (!(await siteUnlocked(request, env))) {
          return unlockPage("/unlock", "/", "このサイトは閲覧パスワードで守られています。");
        }
        return formPage();
      }
      if (request.method === "POST") return await handleFormPost(request, env, origin);
      return errorPage(405, "この方法は使えません。");
    }
    if (path === "/api/pastes") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "POST で送ってください。" }, 405);
      }
      return await handleApiPost(request, env, origin);
    }
    const viewMatch = path.match(/^\/p\/([^/]+)$/);
    if (viewMatch) {
      if (request.method !== "GET") return errorPage(405, "この方法は使えません。");
      if (!(await siteUnlocked(request, env))) {
        return unlockPage("/unlock", path, "このサイトは閲覧パスワードで守られています。");
      }
      const record = await loadPaste(env, viewMatch[1]);
      if (record === null) return notFoundPage();
      if (!(await pasteUnlocked(request, viewMatch[1], record))) {
        return unlockPage(
          `/p/${viewMatch[1]}/unlock`,
          path,
          "この貼り付けにはパスワードが付いています。",
        );
      }
      return viewPage(viewMatch[1], record, origin);
    }
    const rawMatch = path.match(/^\/raw\/([^/]+)$/);
    if (rawMatch) {
      if (request.method !== "GET") return errorPage(405, "この方法は使えません。");
      const record = await loadPaste(env, rawMatch[1]);
      if (
        record !== null &&
        (!(await siteUnlocked(request, env)) ||
          !(await pasteUnlocked(request, rawMatch[1], record)))
      ) {
        return new Response("パスワードが必要です\n", {
          status: 401,
          headers: {
            ...SECURITY_HEADERS,
            "Content-Type": "text/plain; charset=utf-8",
          },
        });
      }
      if (record === null) {
        return new Response("見つかりません\n", {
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
      if (request.method !== "POST") return errorPage(405, "この方法は使えません。");
      if (!(await siteUnlocked(request, env))) {
        return unlockPage("/unlock", `/p/${unlockMatch[1]}`, "このサイトは閲覧パスワードで守られています。");
      }
      return await handlePasteUnlock(request, env, unlockMatch[1]);
    }
    const deleteMatch = path.match(/^\/p\/([^/]+)\/delete$/);
    if (deleteMatch) {
      if (request.method !== "POST") return errorPage(405, "この方法は使えません。");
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
      return jsonResponse({ error: "内部で問題が起きました。" }, 500);
    }
    return errorPage(500, "内部で問題が起きました。");
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};
