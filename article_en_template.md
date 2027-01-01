---
title: "Build Your Own Pastebin — A Very Detailed Tutorial with TypeScript and Cloudflare Workers + KV"
date: 2027-01-01T23:03:00+09:00
tags:
  - Cloudflare Workers
  - TypeScript
  - tutorial
  - pastebin
  - English
description: Build a personal pastebin for sharing code and text by URL, using
  TypeScript and Cloudflare Workers + KV. Design decisions, the full code,
  local checks, choosing the public URL name, deployment, and operating notes,
  step by step.
draft: false
---

A small tool for pasting code or text and handing someone a URL is called a **pastebin**. In this article we build a pastebin for your own use with **TypeScript** and **Cloudflare Workers + KV**. There is no rented server running all the time; the program runs on Cloudflare only when a URL is opened. There is no monthly fee, and it fits in the free tier.

This article aims to let a reader build the whole thing as written. The full code is in the appendix. It also covers what was decided in the design, why, and where people tend to get stuck.

A Japanese edition of this article is also available: [自分専用pastebinを作る](https://muse-blog-a5h.pages.dev/post/2027-01-01-pastebin-workers-kv-tutorial/).

> **What this article assumes**
>
> - It records the version that was actually built and deployed on 1 January 2027, with posting, viewing, syntax highlighting, copying, and deletion all checked. The view password was added on 2 January 2027
> - You need a Cloudflare account (free). Chapter 3 explains how to create one
> - Your computer needs Node.js 22.19.0 or later (a Wrangler requirement)
> - When finished, it runs at a URL like `https://pastebin.<your-account-subdomain>.workers.dev/`. Chapter 10 explains in detail how that URL name is decided

## Chapter 1: What we are building

The finished tool behaves like this.

1. Opening the top page shows a paste form. You enter the content, a title (optional), a language, a lifetime, a view password (optional), and the post token, then submit
2. After posting, a success page shows the URL and a delete token
3. Opening the URL shows the content with syntax highlighting. The raw link returns the content alone as plain text
4. When the lifetime runs out, the paste disappears automatically. Before that, only someone with the delete token can delete it
5. Programs can post too. Send the post token to the API and the URL comes back as JSON

One boundary is decided up front. **This is a tool for you and people close to you.** Anyone who knows a URL can read that paste, except pastes with a view password; posting requires the post token. There is no index page, so there is no entrance for browsing other people's pastes.

Why is a post token needed? If anyone could post, it would become a dumping ground. The KV storage free tier allows 1,000 writes a day, so heavy posting by strangers would use up the day's allowance. The post token is not a password a human memorizes; it is a long random string made from 32 or more random bytes. Instead of rate limiting, the design makes the token itself too long to guess.

## Chapter 2: What the parts mean — Workers and KV

Before building, let us explain what each part is for. Once this clicks, the later steps stop being memorization.

**Cloudflare Workers** is where the program runs. An ordinary server keeps a program running continuously on a rented machine. Workers is different. The moment a URL is accessed, the program runs briefly at one of Cloudflare's locations around the world, returns a response, and ends. There is no machine to manage and no worrying whether it is still up. In exchange, the program is written in the shape "when an access arrives, respond". That is why this code is centered on a function called `fetch`.

**Workers KV** is the storage. It is a warehouse for key-value pairs, and the paste content goes here. The program itself (the Worker) starts fresh on each access, so it cannot remember content inside itself. That is why a separate warehouse is needed.

KV has one important property. **Written content can take 60 seconds or more to become visible elsewhere.** Copies spread to locations around the world, so opening a paste from a different location right after posting may not show it yet. Several later design decisions come from this property.

**Wrangler** is the tool that sends commands from your computer to Cloudflare. Deploying the program, creating storage, and registering the post token are all done as commands.

**The post token (a secret)** is a secret string registered on the Cloudflare side, separately from the code. Written into the code, it would leak whenever the code is shown to someone. So code and secrets live in different places.

## Chapter 3: Accounts and tools

### A Cloudflare account

The Cloudflare account is where this pastebin lives. The program, the storage, and the post token all go inside this account. It is free to create. Register with an email address and password, and complete the email confirmation.

While creating the account, you will be asked to choose a subdomain for Workers. It becomes part of the public URL. Chapter 10 explains how to choose the name in detail, so for now just remember "it can be changed later" and move on.

### Node.js and Wrangler

Install Node.js **22.19.0 or later** on your computer. This is a requirement of Wrangler (the deployment tool); older versions will not start Wrangler at all. The tests also use a Node feature that reads TypeScript files directly, so they fail on old versions too. Check with `node --version`. Wrangler is installed per project by `npm install`, so no global install is needed.

### GitHub is not required

Using GitHub as a code store keeps a history of changes, which is convenient. But deployment itself is done directly from your computer with Wrangler, so you can build this without GitHub. If you do use it, never put the post token or `.dev.vars` (the local secrets file) in the repository. The `.gitignore` in the appendix is the setting for that.

## Chapter 4: Deciding the design

Before writing code, fix the specification in words, so you do not wonder later "what did we decide about that?" Here is what was decided this time.

**Routes (the shape of the URLs)**

- `GET /` — the paste form
- `POST /` — form post; returns the success page as-is
- `POST /api/pastes` — API post; returns JSON
- `GET /p/<id>` — the view page
- `GET /raw/<id>` — the content alone, as text
- `POST /p/<id>/unlock` — view-password entry; on success it sets a pass for that paste only
- `POST /p/<id>/delete` — deletion; delete token required
- Malformed, missing, and expired IDs are all 404, with no distinction

**The ID** is a random string of 10 alphanumeric characters, about 8.4e17 combinations. Before saving, we do not check whether the ID is already used. The reason is the KV property from Chapter 2. A "key not found" read result is also cached at that location, so reading to check could make the paste 404 right after posting. The collision probability is negligibly small, so not checking is safer.

**The lifetime** is chosen from 5 minutes, 10 minutes, 30 minutes, 1 hour, 1 day, 7 days, and 30 days, with 7 days as the default. There is no permanent option, so pastes do not stay forever. Removal is left to KV's own expiry (`expirationTtl`). The stored expiry is also checked when viewing, and an expired paste is 404.

**Input limits**

- Content is required, at most 256 KiB (UTF-8 bytes). Over that, 413
- The whole request body is also capped at 1 MiB. Over that, 413
- The title is optional, at most 100 characters. Line breaks become spaces
- The language must be one of a fixed list of 20. Anything else is 400
- A wrong post token is 401. The token is checked before validating the content
- If the post token is not configured, every post is refused with 503

That last one, "503 when not configured", matters. Deploy before registering the token and anyone could post. When configuration is missing, fall to the side that stops posting. That is the safe default.

**Line endings** have a rule too. Browser forms send line breaks as CRLF. Saved as-is, the raw output would not match the original content. So form posts normalize line endings to LF before saving. API posts save the content exactly as received. A BOM (a marker byte sequence) at the start of a file is also kept for API text posts, so raw matches the original file byte for byte.

**The success page** is returned in place after posting, without redirecting to the view page. This avoids the accident where KV propagation delay makes the redirect target 404. The delete token is shown once, on the success page and in the API response. Only its SHA-256 hash is stored, never the token itself.

**Display** escapes the title and content as HTML, and syntax highlighting is done in the browser by highlight.js (version pinned, with an SRI tamper-check value). With JavaScript disabled it still reads as plain text. Every page carries `noindex` (keep out of search engines) and headers that leave no copy in caches.

**A view password** can be set per paste, optionally, when posting. Only a salted hash is stored, and the view page and raw open only in a browser holding that paste's own pass (a signed cookie, until the paste expires, at most 7 days). Without one, anyone with the URL can read, as before. There is no site-wide shared password: the more people it is handed to, the more easily it leaks, and a leak means changing it for everyone. A wrong password entry waits 0.5 seconds, and attempts on the same paste are limited to 2 per minute (Cloudflare rate limiting, approximate per location); beyond that the response is 429.

**A per-IP rate limit** also applies. Routes that read KV (view, raw, password entry, deletion) are limited to 10 per minute per source IP, checked before KV is read, so hammering wrong URLs cannot easily exhaust the KV read allowance. The limit is approximate per Cloudflare location.

**What is left out** is decided too: accounts, editing, history, search, Markdown rendering, "delete after one read", and binary data such as images. If you want any of these later, revisit the design then. "Delete after one read" in particular fits badly with KV propagation delay, so needing it means reconsidering the storage itself.

## Chapter 5: The files

These are all the files to create.

```text
pastebin-workers-kv/
├── package.json          parts and commands
├── tsconfig.json         TypeScript settings
├── wrangler.toml         deployment settings (name, storage binding)
├── .dev.vars.example     example local token file
├── .gitignore            what stays out of the repository
├── src/
│   └── index.ts          the program itself (about 900 lines)
└── test/
    └── pastebin.test.mjs 14 tests
```

There are no static files. HTML, CSS, and JavaScript are all returned by the program as strings. Fewer files make deployment and moving house easier.

Every file is given in full in the appendix. Here, just take in their roles.

## Chapter 6: Reading the code

The program `src/index.ts` is about 900 lines, made of these parts.

**Constants and types** — the language list, lifetime choices, limits, and the stored record's type. The specification's numbers are gathered here; scattered around, they get missed when changed later.

**Small helpers** — HTML escaping, random ID and token generation, SHA-256 hashing, secret comparison. In ID generation, taking a random byte modulo 62 introduces bias, so bytes of 248 or more are discarded first. A quiet detail, but it decides the quality of the randomness.

**Page building** — the paste form, success page, view page, deletion confirmation, 404, and error pages are built by assembling strings. The title and content always pass through escaping. Forget that, and pasted content becomes a hole that runs as HTML.

**Route dispatch** — the `fetch` handler looks at the URL shape and splits the work. `/assets/style.css` and `/assets/app.js` are also returned here.

**Posting** — size check, token check, input validation, saving, success page, in that order. The order means something. Size first, so huge requests do no wasted work. The token before content validation, so validation results leak no information to someone who does not know the token.

**Viewing and raw** — read from storage, check the expiry, return. Missing, expired, and malformed are all the same 404. Distinguishing them would give clues for probing IDs.

**Deletion** — compare the delete token's hash, and delete if it matches. If deletion fails, say so with 503 and "the daily limit may have been reached", rather than making failure look like success.

**The API** — accepts JSON posts and text posts. A JSON body that is not an object (`null`, an array, and so on) is 400, and every `/api/` error response, including 500, is JSON, so a program using the API never receives an HTML error page.

Syntax highlighting loads highlight.js from a CDN. `nim`, `crystal`, and `elixir`, which are not in the standard bundle, also load extra language files. Language names map as `text` to `plaintext` and `html` to `xml`. The theme is `default`, and its colors are quite muted. For stronger colors, swap the theme CSS location and its SRI value.

The copy button tries the clipboard API and falls back to the older method on failure. The clipboard API only works over https or on localhost, so the fallback is needed.

Times on the view and success pages are shown in UTC.

## Chapter 7: Tests

There are 14 tests, matching the specification's verification plan: 401 for a missing or wrong token, 503 when the token is not configured, 400 for empty content, 413 over the limit, 400 for a language outside the list, line endings becoming LF, BOM kept, JSON shape checks, 403 for a wrong delete token, 200 for a correct deletion and 404 after it, 404 for an expired paste, the view-password gates opening and closing, and so on.

The tests use only Node's standard features. KV storage is replaced inside the tests with a stand-in (an in-memory store). How propagation delay behaves in real KV cannot be checked by tests; that part is checked in the field after deployment.

```sh
npm test
npm run typecheck
```

Make these two passing the gate before deployment.

## Chapter 8: Running it locally

With the appendix files in place, run it on your computer.

```sh
npm install
cp .dev.vars.example .dev.vars
```

Open `.dev.vars` and replace the `POST_TOKEN` value with a long random string. Generate one with:

```sh
openssl rand -base64 32
```

Use different tokens for local checks and for production. The local one lives only in `.dev.vars` and stays out of the repository (covered by `.gitignore`).

```sh
npm run dev
```

Open the URL it prints (usually `http://localhost:8787`) and try the following.

1. Choose `python` as the language, paste some sample code, enter the token, and post
2. Check that the URL and delete token can be copied on the success page
3. Check that the view page is colored and raw returns only the content
4. Post with a wrong token and check for 401
5. Delete with the delete token, reopen, and check for 404

Local `wrangler dev` uses a local KV, so it never touches production storage. Experiment freely.

## Chapter 9: Deploying

Deployment has four stages: log in, create the storage, send the program, register the post token. The order has a reason. While the token is unregistered, posting stops with 503, so even if the site becomes public midway, nobody can post.

### Stage 1: Log in

```sh
npx wrangler login
```

A browser opens and asks you to authorize Cloudflare. In an environment where a browser cannot open automatically (a terminal-only environment, for example), use this form.

```sh
npx wrangler login --device
```

A URL and code appear in the terminal; open them in a browser on another screen and authorize.

Confirm the login with:

```sh
npx wrangler whoami
```

### Stage 2: Create the storage

```sh
npx wrangler kv namespace create PASTES
```

The output includes an id. Copy that id into the `id = "<...>"` part of `wrangler.toml`. Forget this and deployment fails, or points at storage you did not intend.

### Stage 3: Send the program

```sh
npm run deploy
```

On success, a URL is printed. At this point the token is not yet registered, so the top page opens but posting is 503. That is by design.

### Stage 4: Register the post token

Generate a fresh production token, a different string from the local one.

```sh
openssl rand -base64 32
```

Save the generated string somewhere safe outside Cloudflare, such as a password manager. A registered token cannot be read back later. Forget it and you will generate a new one and register that.

```sh
npx wrangler secret put POST_TOKEN
```

It prompts for input; paste the token there. Do not put it in a command argument, where it would remain in your history.

### Checks after deployment

Verify the following from outside.

- The top page opens with 200
- Posting without the token is 401 (if it changed from 503 to 401, the token is in effect). Check like this:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -H "Content-Type: text/plain" \
  --data-binary 'test' https://pastebin.<your-account-subdomain>.workers.dev/api/pastes
# 401 means it is working
```

- Post from a browser and go through highlighting on the view page, the copy button, raw, and deletion

One caution. The raw page returns only the content, so it has no colors. Colors are on the view page (`/p/<id>`). Mix these up and you will think "there are no colors".

## Chapter 10: Choosing the public URL name

The URL is something users see every day, so here is how its name is decided, in detail. The default URL has this shape.

```text
https://<worker-name>.<account-subdomain>.workers.dev/
```

Each of the two parts has its own way of being decided.

**The Worker name** is `name = "pastebin"` at the top of `wrangler.toml`. Change it and redeploy, and the start of the URL changes. Lowercase letters, digits, and hyphens are allowed; for example `name = "my-paste"` gives `https://my-paste.<...>.workers.dev/`. Changing the name deploys a different Worker, so delete the old one in the Cloudflare dashboard. The storage (the KV namespace) belongs to the account, not to the Worker name. As long as the `id` in `wrangler.toml` is the same, pastes carry over when the name changes. What must be redone is registering the post token, because tokens are registered per Worker.

**The account subdomain** is one name attached to your Cloudflare account, shared by every Worker's URL. You may be asked to choose it while creating the account. It represents the account, so pick a short, easy-to-type name you will not be embarrassed by later.

The account subdomain can be changed afterwards. The procedure is:

1. Open the Cloudflare dashboard (`https://dash.cloudflare.com/`) and log in with the same account you deployed with.
2. Open **Workers & Pages** in the left menu. A list of Workers and Pages sites appears.
3. Near the bottom of the list page, **Account details** contains a **Subdomain** field. Press the pencil icon next to the current subdomain (`<name>.workers.dev`).
4. Enter the new name and save. A name someone else is using cannot be taken.

Cautions when changing it:

- What changes is not just this pastebin but the URLs of every Worker in the account. The old URLs stop working. If you have already handed URLs out, they must be handed out again.
- Pages sites (`pages.dev` URLs) are not affected. Only the `workers.dev` side changes.
- The pastes themselves stay in storage (KV) and open under the same ID at the new URL. The post token keeps working too. There is no need to delete the Worker or redeploy.
- Right after the change, both the new and old URLs may not respond for a few minutes. Do not panic and delete or redeploy; wait a little and open the new URL again.
- If programs or tools that post via the API have the old URL written in them, update those URLs too. The token itself does not change.

**A custom domain**, if you have one, can also be assigned, such as `paste.example.com`. Set it from the Worker's "Custom domains" in the Cloudflare dashboard, provided the domain's DNS is managed by Cloudflare. For a URL you will use for a long time, this is the most stable option. Changing the account subdomain later does not change a custom-domain URL.

The recommended order: first get it working at the default URL, change the Worker name if you dislike it, and add a custom domain once you decide to keep it long-term.

## Chapter 11: Posting through the API

Programs post through the API, sending the token in the `X-Post-Token` header.

Posting a text file as-is:

```sh
curl -H "X-Post-Token: $TOKEN" -H "Content-Type: text/plain" \
  --data-binary @file.txt https://pastebin.<your-account-subdomain>.workers.dev/api/pastes
```

`$TOKEN` is the token held in an environment variable. Written directly in a command it remains in your history, so read it from an environment variable or a file. In this form the language is `text` and the lifetime is the default 7 days. The content is saved exactly as sent, including a leading BOM.

To specify language and lifetime, send JSON.

```sh
curl -H "X-Post-Token: $TOKEN" -H "Content-Type: application/json" \
  -d '{"content": "print(1)", "language": "python", "title": "sample", "ttl": "1d"}' \
  https://pastebin.<your-account-subdomain>.workers.dev/api/pastes
```

The JSON may also carry `view_password`; with one, only people who know the password can read that paste. On success the response is 201 with the ID, URL, raw URL, expiry, and delete token as JSON. A password-protected paste returns 401 to a plain `curl` of its raw URL; it is meant to be opened in a browser, where the password is entered. The delete token is shown only once, so keep it if deletion is a possibility.

If you want an agent-style AI to use the token, do not paste the token into the chat; it stays in the conversation history. If there is a mechanism that puts secrets in a vault the AI can use without seeing the value, use that.

## Chapter 12: Cost and limits

The free-tier assumptions are as follows (checked as of 1 January 2027).

- KV reads: 100,000 per day
- KV writes: 1,000 per day
- KV deletes: 1,000 per day (separate from writes)
- KV storage: 1 GB
- One value: at most 25 MiB (this pastebin limits content to 256 KiB)
- Worker executions also have a free tier

For personal and close-circle use, the free tier is plenty. Limits are separate per operation kind: hitting the write limit fails posting, hitting the delete limit fails deletion. The code reports the reason with 503 in those cases.

## Chapter 13: Where people get stuck

Problems met while actually building and deploying this, or likely to be met.

**Posting returns 503** — the token is not registered. Finish stage 4 of Chapter 9. Conversely, 503 right after deployment is normal.

**Posting returns 401** — the token is wrong. Check whether local and production tokens got mixed up, and whether stray spaces or line breaks came along when pasting.

**It looks uncolored** — are you looking at the raw page? Colors are on the view page. If it still looks pale there, the theme is muted; Chapter 6 explains swapping the theme for stronger colors.

**404 right after posting** — possibly KV propagation delay. Wait a little and reopen. The 404 page says so too.

**Posting from a program returns 403** — Cloudflare's entrance can stop requests based on the tool's self-identification (User-Agent). A standard library's default identification may be rejected, so configure your tool to identify itself by its own name. This is not a token problem.

**Deployment fails with a storage error** — the KV id in `wrangler.toml` was not copied over. Go back to stage 2 of Chapter 9.

**Login cannot open a browser** — use `npx wrangler login --device`, the form in stage 1 of Chapter 9.

## Chapter 14: Safety notes

- A paste without a view password can be read by anyone who knows its URL. Do not paste secrets. A short lifetime still allows reading within that lifetime
- View-password attempts are limited to 2 per minute. Still avoid short or guessable patterns; use a long random string. The limit is per paste, so if someone keeps entering wrong passwords, even the right password cannot open it during that minute
- Make the token a long random string, and never write it in code, a repository, or a chat
- If the token may have leaked, generate a new one and register it again with `wrangler secret put POST_TOKEN`. The old token stops working immediately
- The delete token is shown once per paste. Fail to keep it and the paste cannot be deleted until it expires
- If you want public posting, this design is not enough. Reconsider from abuse prevention and cost limits

## Chapter 15: Summary

The core of a pastebin is "accept content and a language, save it under a random ID, and show it at that ID's URL". The parts are Workers (where it runs), KV (where it is stored), and the post token (where the secret lives), and the program is one TypeScript file of about 900 lines.

The design decisions that paid off: token required with 503 when unconfigured, no existence check before saving, no redirect from the success page, and a mandatory lifetime. All of them came from KV's propagation delay and from the personal-use purpose.

Run it locally first, then deploy, then tidy the URL name. In that order, trouble is easy to isolate when it comes.

## Appendix A: Every file in full

The `SPEC.md` mentioned in a comment at the top of the code is the memo from when the design was decided. Its content is summarized in Chapter 4, so the file itself is not included. Its absence does not affect operation.

### package.json

```json
{
  "name": "pastebin-workers-kv",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "engines": { "node": ">=22.19.0" },
  "scripts": {
    "dev": "wrangler dev",
    "deploy": "wrangler deploy",
    "test": "node --test test/pastebin.test.mjs",
    "typecheck": "tsc --noEmit"
  },
  "devDependencies": {
    "@cloudflare/workers-types": "^4.20251201.0",
    "typescript": "^5.7.0",
    "wrangler": "^4.0.0"
  }
}
```

### tsconfig.json

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2022"],
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "types": ["@cloudflare/workers-types"],
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true
  },
  "include": ["src"]
}
```

### wrangler.toml

```toml
name = "pastebin"
main = "src/index.ts"
compatibility_date = "2026-12-01"

# Before deploying, create the KV namespace and replace the id (see Chapter 9).
# Local `wrangler dev` works as-is with a local KV.
[[kv_namespaces]]
binding = "PASTES"
id = "<the id printed when you create the KV namespace>"

# Never write the post token here.
# Deployed: `wrangler secret put POST_TOKEN`.
# Locally: .dev.vars (see Chapter 8).

# View-password attempt limit: at most 2 entries per minute for the same paste
# (approximate per Cloudflare location). namespace_id is an integer string,
# unique within your account.
[[ratelimits]]
name = "UNLOCK_LIMITER"
namespace_id = "1001"
simple = { limit = 2, period = 60 }

# Per-IP rate limit: routes that read KV, at most 10 per minute.
[[ratelimits]]
name = "IP_LIMITER"
namespace_id = "1002"
simple = { limit = 10, period = 60 }
```

### .dev.vars.example

```text
# Only for running wrangler dev locally.
# Copy this file to .dev.vars and replace the value with a long random string.
# Example: openssl rand -base64 32
POST_TOKEN=write-a-long-random-string-here
```

### .gitignore

```text
node_modules/
.wrangler/
.dev.vars
```

### src/index.ts

```typescript
@@INDEX_TS@@
```

## Appendix B: The tests in full

### test/pastebin.test.mjs

```javascript
@@TEST_MJS@@
```

## Appendix C: A request text for having an AI build it

To have an agent-style AI build this for you, hand it the following request.

```text
Build a personal pastebin with TypeScript and Cloudflare Workers + KV.

Specification:
- For personal and close-circle use. Anyone with a URL can read
  (except password-protected pastes); posting requires a long random post token
- Routes: GET / (form), POST / (form post, success page returned as-is),
  POST /api/pastes (API post, JSON response), GET /p/<id> (view),
  GET /raw/<id> (content only), POST /p/<id>/unlock (view-password entry),
  POST /p/<id>/delete (delete token required)
- IDs are 10 alphanumeric characters. No existence check before saving
  (KV caching countermeasure)
- Lifetimes 5m/10m/30m/1h/1d/7d/30d, default 7d, no permanent option
- Content at most 256 KiB, whole body 1 MiB, title 100 characters,
  languages from a fixed list of 20
- Unconfigured post token: every post is 503. Wrong token: 401
- Per-paste view password, optional (salted hash only;
  no site-wide shared password). Attempts limited to 2 per minute.
  Routes that read KV limited to 10 per minute per source IP (checked before KV)
- Form posts normalize line endings to LF. API posts save as-is, BOM kept
- Delete token shown once; only its SHA-256 hash is stored
- Highlighting by highlight.js (pinned version + SRI);
  nim/crystal/elixir load extra language files
- noindex on every page, no-cache headers, CSP set

How to proceed:
- Fix the specification in words first, then implement;
  write tests, make them pass, then hand it over
- Deployment happens on my account, so show the steps stage by stage
- Never write the post token in code or in chat
```
