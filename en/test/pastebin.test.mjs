// Tests for verification items 1-14 in SPEC.md.
// KV is replaced with a mock; the Worker (src/index.ts) is called directly.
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
  assert.ok(m, "success page contains the URL");
  return m[1];
}

test("1. form post through to viewing", async () => {
  const env = makeEnv();
  const res = await postForm(env, {
    post_token: TOKEN,
    title: "Title test",
    language: "python",
    ttl: "7d",
    content: "print('hello')\n",
  });
  assert.equal(res.status, 201);
  const html = await res.text();
  const id = extractId(html);
  assert.match(html, /Delete token/);

  const view = await handleRequest(req(`/p/${id}`), env);
  assert.equal(view.status, 200);
  const viewHtml = await view.text();
  assert.match(viewHtml, /Title test/);
  assert.match(viewHtml, /language-python/);
  assert.match(viewHtml, /print\(&#39;hello&#39;\)/);
  assert.match(viewHtml, /Delete token/); // delete field on the view page (P8)

  // No existence check before saving (P4)
  assert.equal(env.PASTES.putOptions.length, 1);
  assert.equal(env.PASTES.putOptions[0].options.expirationTtl, 7 * 24 * 3600);
});

test("2. raw is the content as-is; form line endings become LF", async () => {
  const env = makeEnv();
  // Include CRLF / CR, as a browser form submission would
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

test("3. API posts (JSON and plain text)", async () => {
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

  // Short lifetimes (5, 10, 30 minutes) are selectable too
  for (const [ttl, seconds] of [["5m", 300], ["10m", 600], ["30m", 1800]]) {
    const r = await postApiJson(env, { content: "x", ttl });
    assert.equal(r.status, 201);
    assert.equal(env.PASTES.putOptions.at(-1).options.expirationTtl, seconds);
  }

  // Same shape as the curl example (P9): token header and text/plain
  const res2 = await handleRequest(
    req("/api/pastes", {
      method: "POST",
      headers: { "content-type": "text/plain", "x-post-token": TOKEN },
      body: "content as-is\r\nline endings kept\n",
    }),
    env,
  );
  assert.equal(res2.status, 201);
  const data2 = await res2.json();
  const raw = await handleRequest(req(`/raw/${data2.id}`), env);
  assert.equal(await raw.text(), "content as-is\r\nline endings kept\n");
});

test("4. token, emptiness, language and size checks", async () => {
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

  assert.equal(env.PASTES.map.size, 0, "failed posts are not saved");
});

test("5. script in content is shown as text, not run", async () => {
  const env = makeEnv();
  const res = await postApiJson(env, {
    content: "<script>alert(1)</script>",
    language: "html",
    title: "<b>title</b>",
  });
  const data = await res.json();
  const view = await handleRequest(req(`/p/${data.id}`), env);
  const html = await view.text();
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;b&gt;title&lt;\/b&gt;/);
  assert.match(html, /language-xml/);
});

test("6. missing ID and expired paste are 404", async () => {
  const env = makeEnv();
  const missing = await handleRequest(req("/p/AAAAAAAAAA"), env);
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /propagated/);

  const badFormat = await handleRequest(req("/p/short"), env);
  assert.equal(badFormat.status, 404);

  // Insert a record whose expires_at is in the past (P5)
  env.PASTES.map.set(
    "paste:BBBBBBBBBB",
    JSON.stringify({
      v: 1,
      title: "expired",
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

test("7. delete token deletes; wrong token is 403", async () => {
  const env = makeEnv();
  const res = await postApiJson(env, { content: "secret" });
  const data = await res.json();

  // KV holds the hash, not the token itself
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

test("8. Japanese text, emoji, and the byte limit", async () => {
  const env = makeEnv();
  const content = "こんにちは、世界。🍣🍵\n日本語の本文です。\n";
  const res = await postApiJson(env, { content, language: "text" });
  assert.equal(res.status, 201);
  const data = await res.json();
  const raw = await handleRequest(req(`/raw/${data.id}`), env);
  assert.equal(await raw.text(), content);

  // One such character is 3 bytes in UTF-8; 90,000 of them is 270,000 bytes, over the limit
  const tooBig = await postApiJson(env, { content: "あ".repeat(90000) });
  assert.equal(tooBig.status, 413);
  // 80,000 characters is 240,000 bytes, within the limit
  const fits = await postApiJson(env, { content: "あ".repeat(80000) });
  assert.equal(fits.status, 201);
});

test("9. nim / crystal / elixir load extra language files", async () => {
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
  // Languages in the common bundle need no extra file
  const res = await postApiJson(env, { content: "x", language: "python" });
  const data = await res.json();
  const view = await handleRequest(req(`/p/${data.id}`), env);
  const html = await view.text();
  assert.match(html, /highlight\.min\.js/);
  assert.ok(!html.includes("/languages/"));

  // text does not load highlight.js at all
  const res2 = await postApiJson(env, { content: "x", language: "text" });
  const data2 = await res2.json();
  const view2 = await handleRequest(req(`/p/${data2.id}`), env);
  const html2 = await view2.text();
  assert.ok(!html2.includes("highlight.min.js"));
  assert.match(html2, /language-plaintext/);
});

test("10. unset or empty POST_TOKEN rejects every post", async () => {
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
    assert.equal(env.PASTES.map.size, 0, "nothing is saved");
  }
});

test("11. non-object JSON is 400; API 500s are JSON", async () => {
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

  // Even if reading the body throws, /api/ returns a JSON 500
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

test("12. BOM kept, delete-failure wording, frame-ancestors", async () => {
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
    "raw matches the original file",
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
  assert.match(await del.text(), /daily limit may have been reached/);
});

test("13. site-wide view password (VIEW_TOKEN)", async () => {
  const env = { ...makeEnv(), VIEW_TOKEN: "view-secret" };
  const created = await postApiJson(env, { content: "secret body" });
  assert.equal(created.status, 201);
  const { id } = await created.json();

  // Without the pass, view, raw and top page are all closed
  assert.equal((await handleRequest(req(`/p/${id}`), env)).status, 401);
  assert.equal((await handleRequest(req(`/raw/${id}`), env)).status, 401);
  assert.equal((await handleRequest(req("/"), env)).status, 401);

  // A wrong password does not open it
  const wrong = await handleRequest(
    req("/unlock", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ view_password: "wrong", next: `/p/${id}` }),
    }),
    env,
  );
  assert.equal(wrong.status, 401);

  // The right password sets the pass; view and raw open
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

  // Changing the password invalidates existing passes
  const changed = { ...env, VIEW_TOKEN: "new-view-secret" };
  assert.equal(
    (await handleRequest(req(`/p/${id}`, { headers: { cookie } }), changed))
      .status,
    401,
  );
});

test("14. per-paste view password", async () => {
  const env = makeEnv();
  const created = await postApiJson(env, {
    content: "locked body",
    view_password: "paste-secret",
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();

  // The password itself is not stored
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

  // A paste without a password opens as before
  const open = await postApiJson(env, { content: "open body" });
  const { id: openId } = await open.json();
  assert.equal((await handleRequest(req(`/p/${openId}`), env)).status, 200);
});
