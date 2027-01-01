// SPEC.md の検証計画 1〜14 に対応するテスト。
// KV はモックに差し替え、Worker 本体（src/index.ts）を直接呼ぶ。
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../src/index.ts";

const TOKEN = "test-token-0123456789abcdef0123456789abcdef";

class MockKV {
  constructor() {
    this.map = new Map();
    this.getCount = 0;
    this.putOptions = [];
  }
  async get(key) {
    this.getCount++;
    return this.map.has(key) ? this.map.get(key) : null;
  }
  async put(key, value, options) {
    this.map.set(key, value);
    this.putOptions.push({ key, options });
  }
  async delete(key) {
    this.map.delete(key);
  }
}

function makeEnv() {
  return { PASTES: new MockKV(), POST_TOKEN: TOKEN };
}

function req(path, options = {}) {
  return new Request(`http://localhost${path}`, options);
}

function formBody(fields) {
  return new URLSearchParams(fields).toString();
}

async function postForm(env, fields) {
  return handleRequest(
    req("/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody(fields),
    }),
    env,
  );
}

async function postApiJson(env, data, token = TOKEN) {
  return handleRequest(
    req("/api/pastes", {
      method: "POST",
      headers: { "content-type": "application/json", "x-post-token": token },
      body: JSON.stringify(data),
    }),
    env,
  );
}

function extractId(html) {
  const m = html.match(/\/p\/([A-Za-z0-9]{10})/);
  assert.ok(m, "成功画面に URL がある");
  return m[1];
}

test("1. フォーム投稿から表示まで", async () => {
  const env = makeEnv();
  const res = await postForm(env, {
    post_token: TOKEN,
    title: "題名テスト",
    language: "python",
    ttl: "7d",
    content: "print('hello')\n",
  });
  assert.equal(res.status, 201);
  const html = await res.text();
  const id = extractId(html);
  assert.match(html, /削除トークン/);

  const view = await handleRequest(req(`/p/${id}`), env);
  assert.equal(view.status, 200);
  const viewHtml = await view.text();
  assert.match(viewHtml, /題名テスト/);
  assert.match(viewHtml, /language-python/);
  assert.match(viewHtml, /print\(&#39;hello&#39;\)/);
  assert.match(viewHtml, /削除トークン/); // 表示画面に削除欄（P8）

  // 保存前の存在確認をしていないこと（P4）
  assert.equal(env.PASTES.putOptions.length, 1);
  assert.equal(env.PASTES.putOptions[0].options.expirationTtl, 7 * 24 * 3600);
});

test("2. raw は本文そのまま、フォームの改行は LF に揃う", async () => {
  const env = makeEnv();
  // ブラウザのフォーム送信を模して CRLF / CR を含める
  const res = await handleRequest(
    req("/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body:
        `post_token=${TOKEN}&language=text&ttl=1d&title=` +
        `&content=line1%0D%0Aline2%0Dline3`,
    }),
    env,
  );
  assert.equal(res.status, 201);
  const id = extractId(await res.text());
  const raw = await handleRequest(req(`/raw/${id}`), env);
  assert.equal(raw.status, 200);
  assert.match(raw.headers.get("content-type"), /^text\/plain/);
  assert.equal(await raw.text(), "line1\nline2\nline3");
});

test("3. API 投稿（JSON とテキストそのまま）", async () => {
  const env = makeEnv();
  const res = await postApiJson(env, {
    content: "const x = 1;\n",
    language: "javascript",
    title: "api",
    ttl: "1h",
  });
  assert.equal(res.status, 201);
  const data = await res.json();
  assert.match(data.id, /^[A-Za-z0-9]{10}$/);
  assert.equal(data.url, `http://localhost/p/${data.id}`);
  assert.equal(data.raw_url, `http://localhost/raw/${data.id}`);
  assert.ok(data.delete_token.length >= 40);
  assert.equal(env.PASTES.putOptions[0].options.expirationTtl, 3600);

  // 短い期限（5分・10分・30分）も選べる
  for (const [ttl, seconds] of [["5m", 300], ["10m", 600], ["30m", 1800]]) {
    const r = await postApiJson(env, { content: "x", ttl });
    assert.equal(r.status, 201);
    assert.equal(env.PASTES.putOptions.at(-1).options.expirationTtl, seconds);
  }

  // curl の例（P9）と同じ形: 合言葉と text/plain の両方を指定する
  const res2 = await handleRequest(
    req("/api/pastes", {
      method: "POST",
      headers: { "content-type": "text/plain", "x-post-token": TOKEN },
      body: "そのままの本文\r\n改行は保たれる\n",
    }),
    env,
  );
  assert.equal(res2.status, 201);
  const data2 = await res2.json();
  const raw = await handleRequest(req(`/raw/${data2.id}`), env);
  assert.equal(await raw.text(), "そのままの本文\r\n改行は保たれる\n");
});

test("4. 合言葉・空・言語・大きさの判定", async () => {
  const env = makeEnv();
  const wrongForm = await postForm(env, {
    post_token: "wrong",
    language: "text",
    ttl: "7d",
    content: "x",
  });
  assert.equal(wrongForm.status, 401);

  const wrongApi = await postApiJson(env, { content: "x" }, "wrong");
  assert.equal(wrongApi.status, 401);

  const empty = await postApiJson(env, { content: "" });
  assert.equal(empty.status, 400);

  const badLang = await postApiJson(env, { content: "x", language: "cobol" });
  assert.equal(badLang.status, 400);

  const badTtl = await postApiJson(env, { content: "x", ttl: "forever" });
  assert.equal(badTtl.status, 400);

  const longTitle = await postApiJson(env, {
    content: "x",
    title: "あ".repeat(101),
  });
  assert.equal(longTitle.status, 400);

  const bigContent = await postApiJson(env, {
    content: "a".repeat(256 * 1024 + 1),
  });
  assert.equal(bigContent.status, 413);

  const bigBody = await handleRequest(
    req("/api/pastes", {
      method: "POST",
      headers: { "content-type": "text/plain", "x-post-token": TOKEN },
      body: "a".repeat(1024 * 1024 + 1),
    }),
    env,
  );
  assert.equal(bigBody.status, 413);

  assert.equal(env.PASTES.map.size, 0, "失敗した投稿は保存されない");
});

test("5. 本文の script は実行されず文字として見える", async () => {
  const env = makeEnv();
  const res = await postApiJson(env, {
    content: "<script>alert(1)</script>",
    language: "html",
    title: "<b>題名</b>",
  });
  const data = await res.json();
  const view = await handleRequest(req(`/p/${data.id}`), env);
  const html = await view.text();
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;b&gt;題名&lt;\/b&gt;/);
  assert.match(html, /language-xml/);
});

test("6. 存在しない ID と期限切れは 404", async () => {
  const env = makeEnv();
  const missing = await handleRequest(req("/p/AAAAAAAAAA"), env);
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /反映待ち/);

  const badFormat = await handleRequest(req("/p/short"), env);
  assert.equal(badFormat.status, 404);

  // expires_at が過去のデータを直接入れて期限切れを確かめる（P5）
  env.PASTES.map.set(
    "paste:BBBBBBBBBB",
    JSON.stringify({
      v: 1,
      title: "期限切れ",
      language: "text",
      content: "old",
      created_at: "2020-01-01T00:00:00Z",
      expires_at: "2020-01-08T00:00:00Z",
      delete_token_hash: "0".repeat(64),
    }),
  );
  const expired = await handleRequest(req("/p/BBBBBBBBBB"), env);
  assert.equal(expired.status, 404);
  const expiredRaw = await handleRequest(req("/raw/BBBBBBBBBB"), env);
  assert.equal(expiredRaw.status, 404);
});

test("7. 削除トークンで消せる、違うトークンは 403", async () => {
  const env = makeEnv();
  const res = await postApiJson(env, { content: "secret" });
  const data = await res.json();

  // KV にはトークンそのものではなくハッシュが入っている
  const stored = JSON.parse(env.PASTES.map.get(`paste:${data.id}`));
  assert.notEqual(stored.delete_token_hash, data.delete_token);
  assert.match(stored.delete_token_hash, /^[0-9a-f]{64}$/);

  const wrong = await handleRequest(
    req(`/p/${data.id}/delete`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ delete_token: "wrong" }),
    }),
    env,
  );
  assert.equal(wrong.status, 403);

  const ok = await handleRequest(
    req(`/p/${data.id}/delete`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ delete_token: data.delete_token }),
    }),
    env,
  );
  assert.equal(ok.status, 200);
  const after = await handleRequest(req(`/p/${data.id}`), env);
  assert.equal(after.status, 404);
});

test("8. 日本語と絵文字、バイト数制限", async () => {
  const env = makeEnv();
  const content = "こんにちは、世界。🍣🍵\n日本語の本文です。\n";
  const res = await postApiJson(env, { content, language: "text" });
  assert.equal(res.status, 201);
  const data = await res.json();
  const raw = await handleRequest(req(`/raw/${data.id}`), env);
  assert.equal(await raw.text(), content);

  // 「あ」は UTF-8 で3バイト。90,000文字は 270,000 バイトで上限超え
  const tooBig = await postApiJson(env, { content: "あ".repeat(90000) });
  assert.equal(tooBig.status, 413);
  // 80,000文字は 240,000 バイトで上限内
  const fits = await postApiJson(env, { content: "あ".repeat(80000) });
  assert.equal(fits.status, 201);
});

test("9. nim / crystal / elixir は追加の言語ファイルを読む", async () => {
  const env = makeEnv();
  for (const lang of ["nim", "crystal", "elixir"]) {
    const res = await postApiJson(env, { content: "code", language: lang });
    const data = await res.json();
    const view = await handleRequest(req(`/p/${data.id}`), env);
    const html = await view.text();
    assert.match(html, new RegExp(`languages/${lang}\\.min\\.js`));
    assert.match(html, /integrity="sha384-/);
    assert.match(html, new RegExp(`language-${lang}`));
  }
  // common に入っている言語は追加ファイルなし
  const res = await postApiJson(env, { content: "x", language: "python" });
  const data = await res.json();
  const view = await handleRequest(req(`/p/${data.id}`), env);
  const html = await view.text();
  assert.match(html, /highlight\.min\.js/);
  assert.ok(!html.includes("/languages/"));

  // text は highlight.js 自体を読まない
  const res2 = await postApiJson(env, { content: "x", language: "text" });
  const data2 = await res2.json();
  const view2 = await handleRequest(req(`/p/${data2.id}`), env);
  const html2 = await view2.text();
  assert.ok(!html2.includes("highlight.min.js"));
  assert.match(html2, /language-plaintext/);
});

test("10. POST_TOKEN が未設定・空なら投稿をすべて拒否する", async () => {
  for (const postToken of [undefined, ""]) {
    const env = { PASTES: new MockKV(), POST_TOKEN: postToken };
    const api = await handleRequest(
      req("/api/pastes", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "hello",
      }),
      env,
    );
    assert.equal(api.status, 503);
    const form = await postForm(env, {
      post_token: "",
      language: "text",
      ttl: "7d",
      content: "hello",
    });
    assert.equal(form.status, 503);
    assert.equal(env.PASTES.map.size, 0, "保存されない");
  }
});

test("11. JSON がオブジェクトでない本文は 400、API の 500 は JSON", async () => {
  const env = makeEnv();
  for (const body of ["null", "[]", '"text"', "123", "true"]) {
    const res = await handleRequest(
      req("/api/pastes", {
        method: "POST",
        headers: { "content-type": "application/json", "x-post-token": TOKEN },
        body,
      }),
      env,
    );
    assert.equal(res.status, 400, body);
    assert.match(res.headers.get("content-type"), /^application\/json/);
  }

  // 本体の読み取りで例外が起きても、/api/ は JSON で 500 を返す
  const broken = new ReadableStream({
    start(controller) {
      controller.error(new Error("broken"));
    },
  });
  const res = await handleRequest(
    new Request("http://localhost/api/pastes", {
      method: "POST",
      headers: { "content-type": "text/plain", "x-post-token": TOKEN },
      body: broken,
      duplex: "half",
    }),
    env,
  );
  assert.equal(res.status, 500);
  assert.match(res.headers.get("content-type"), /^application\/json/);
});

test("12. BOM の保持、削除失敗の文言、frame-ancestors", async () => {
  const env = makeEnv();
  const res = await handleRequest(
    req("/api/pastes", {
      method: "POST",
      headers: { "content-type": "text/plain", "x-post-token": TOKEN },
      body: new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0a]),
    }),
    env,
  );
  assert.equal(res.status, 201);
  const data = await res.json();
  const raw = await handleRequest(req(`/raw/${data.id}`), env);
  assert.deepEqual(
    [...new Uint8Array(await raw.arrayBuffer())],
    [0xef, 0xbb, 0xbf, 0x61, 0x0a],
    "raw が元のファイルと一致する",
  );

  const view = await handleRequest(req(`/p/${data.id}`), env);
  assert.match(
    view.headers.get("content-security-policy"),
    /frame-ancestors 'none'/,
  );

  env.PASTES.delete = async () => {
    throw new Error("limit");
  };
  const del = await handleRequest(
    req(`/p/${data.id}/delete`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ delete_token: data.delete_token }),
    }),
    env,
  );
  assert.equal(del.status, 503);
  assert.match(await del.text(), /本日の上限に達した可能性/);
});

test("13. サイト全体の閲覧パスワード（VIEW_TOKEN）", async () => {
  const env = { ...makeEnv(), VIEW_TOKEN: "view-secret" };
  const created = await postApiJson(env, { content: "secret body" });
  assert.equal(created.status, 201);
  const { id } = await created.json();

  // 印が無ければ表示も raw もトップも開けない
  assert.equal((await handleRequest(req(`/p/${id}`), env)).status, 401);
  assert.equal((await handleRequest(req(`/raw/${id}`), env)).status, 401);
  assert.equal((await handleRequest(req("/"), env)).status, 401);

  // 間違ったパスワードでは開けない
  const wrong = await handleRequest(
    req("/unlock", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ view_password: "wrong", next: `/p/${id}` }),
    }),
    env,
  );
  assert.equal(wrong.status, 401);

  // 正しいパスワードで印が付き、表示と raw が開ける
  const unlock = await handleRequest(
    req("/unlock", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ view_password: "view-secret", next: `/p/${id}` }),
    }),
    env,
  );
  assert.equal(unlock.status, 303);
  const cookie = unlock.headers.get("set-cookie").split(";")[0];
  const view = await handleRequest(
    req(`/p/${id}`, { headers: { cookie } }),
    env,
  );
  assert.equal(view.status, 200);
  assert.match(await view.text(), /secret body/);
  const raw = await handleRequest(
    req(`/raw/${id}`, { headers: { cookie } }),
    env,
  );
  assert.equal(await raw.text(), "secret body");

  // パスワードを変えると既存の印は無効になる
  const changed = { ...env, VIEW_TOKEN: "new-view-secret" };
  assert.equal(
    (await handleRequest(req(`/p/${id}`, { headers: { cookie } }), changed))
      .status,
    401,
  );
});

test("14. 貼り付けごとの閲覧パスワード", async () => {
  const env = makeEnv();
  const created = await postApiJson(env, {
    content: "locked body",
    view_password: "paste-secret",
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();

  // パスワードそのものは保存されていない
  const stored = [...env.PASTES.map.values()].join("");
  assert.ok(!stored.includes("paste-secret"));

  assert.equal((await handleRequest(req(`/p/${id}`), env)).status, 401);
  assert.equal((await handleRequest(req(`/raw/${id}`), env)).status, 401);

  const wrong = await handleRequest(
    req(`/p/${id}/unlock`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ view_password: "wrong", next: `/p/${id}` }),
    }),
    env,
  );
  assert.equal(wrong.status, 401);

  const unlock = await handleRequest(
    req(`/p/${id}/unlock`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ view_password: "paste-secret", next: `/p/${id}` }),
    }),
    env,
  );
  assert.equal(unlock.status, 303);
  const cookie = unlock.headers.get("set-cookie").split(";")[0];
  const view = await handleRequest(
    req(`/p/${id}`, { headers: { cookie } }),
    env,
  );
  assert.equal(view.status, 200);
  assert.match(await view.text(), /locked body/);

  // パスワード無しの貼り付けは今までどおり開ける
  const open = await postApiJson(env, { content: "open body" });
  const { id: openId } = await open.json();
  assert.equal((await handleRequest(req(`/p/${openId}`), env)).status, 200);
});
