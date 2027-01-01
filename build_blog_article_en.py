#!/usr/bin/env python3
"""Generate the English pastebin tutorial article for the blog.
Code is embedded mechanically from en/ (the verified English edition).
No account names, usernames, real URLs, or real KV ids."""
from pathlib import Path

ROOT = Path(__file__).parent
OUT = Path.home() / "workspace/muse_blog/posts/2027-01-01-pastebin-workers-kv-tutorial-en.md"

template = (ROOT / "article_en_template.md").read_text(encoding="utf-8")
index_ts = (ROOT / "en/src/index.ts").read_text(encoding="utf-8").rstrip("\n")
test_mjs = (ROOT / "en/test/pastebin.test.mjs").read_text(encoding="utf-8").rstrip("\n")

article = template.replace("@@INDEX_TS@@", index_ts).replace("@@TEST_MJS@@", test_mjs)
assert "@@" not in article
OUT.write_text(article, encoding="utf-8")
print(OUT, len(article), "chars")
