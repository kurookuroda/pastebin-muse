# pastebin（Cloudflare Workers + KV）

テキストを貼り付けて URL で共有する、小さな pastebin です。
サーバーを持たず、Cloudflare Workers（プログラム）と Workers KV（保存先）で動きます。

仕様は [SPEC.md](SPEC.md)（決定 P1〜P13）です。要点は次のとおりです。

- 閲覧は URL を知る人なら誰でもできます。投稿には合言葉が要ります。
- 閲覧にも鍵を付けられます。サイト全体の閲覧パスワード（シークレット `VIEW_TOKEN`、
  変更は `npx wrangler secret put VIEW_TOKEN` だけで再配置不要。変更すると全員の印が無効）と、
  貼り付けごとの閲覧パスワード（投稿時に任意）の両方があります。
- 期限は 5分 / 10分 / 30分 / 1時間 / 1日 / 7日 / 30日 から選びます（既定7日、無期限なし）。
  期限が来ると KV が自動で消します。
- 本文は 256 KiB まで。言語を選ぶとブラウザ側で色付けされます。
- 投稿時に削除トークンが一度だけ表示され、表示画面から消せます。
- 一覧ページはありません。

## 手元で動かす

必要なもの: Node.js 22.19.0 以上（Wrangler の要件。テストは TypeScript の型の読み取りにも使います）

```sh
npm install
cp .dev.vars.example .dev.vars
# .dev.vars の POST_TOKEN を長いランダム文字列に差し替える
# 例: openssl rand -base64 32
npm run dev
```

表示された URL（既定は http://localhost:8787）を開くと投稿フォームが出ます。
手元では KV の代わりがローカルに作られるので、Cloudflare のアカウントは要りません。

## テスト

```sh
npm test          # SPEC.md の検証計画 1〜14 に対応する14件
npm run typecheck # TypeScript の型検査
```

## API で投稿する

```sh
TOKEN='（合言葉）'
curl -H "X-Post-Token: $TOKEN" -H "Content-Type: text/plain" \
  --data-binary @file.txt https://example.workers.dev/api/pastes
```

`--data-binary` の既定の `Content-Type` はフォーム形式なので、
`text/plain` の指定と合言葉の両方が要ります。
JSON 形式（`{"content": "...", "language": "python", "ttl": "7d"}`）も受け付けます。
貼り付けごとの閲覧パスワードは JSON の `"view_password"` で付けられます。
応答には URL と削除トークンが入ります。

## 配置（デプロイ）

URL はまず `workers.dev` を使います。次の順で進めます。

1. KV 名前空間を作る: `npx wrangler kv namespace create PASTES`
2. 出力された id を `wrangler.toml` の `id` に書く
   （`preview_id` は手元でリモート KV を使う場合だけ足します）
3. `npm run deploy`
4. 合言葉をシークレットとして登録する:
   `openssl rand -base64 32` で作った文字列を
   `npx wrangler secret put POST_TOKEN` に渡す
   （登録が済むまで、投稿はすべて503で拒否されます）

合言葉はコードや `wrangler.toml` には書きません。
登録を忘れて配置しても投稿はすべて拒否されます（公開の貼り付け場にはなりません）。
手元用の `.dev.vars` も、リポジトリや zip に入れないでください（`.gitignore` 済みです）。

## 注意

- KV は、書いた内容が別の場所で見えるまで60秒以上かかることがあります。
  投稿直後の URL を遠くの人に送ると、一時的に「見つかりません」になる場合があります。
- 無料枠では KV の書き込みが1日1,000回までです。上限に達した日は投稿が
  エラーになります。
- 成功画面を再読み込みすると、同じ内容がもう1件貼り付けられます（v1 では許容）。

## ファイル

- `src/index.ts` ― Worker 本体（経路、画面、保存、削除）
- `test/pastebin.test.mjs` ― テスト14件
- `wrangler.toml` ― KV の接続設定
- `SPEC.md` ― 仕様（決定 P1〜P13）
