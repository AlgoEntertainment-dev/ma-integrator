# 似たサービスの仕組みを調べて、反映したこと（2026-11-18）

新しい機能（道具・MCP・記憶・文書と表・画像）と、マネージャー型の見直しのあとに、似たサービス・競合の仕組みを調べた。
「仕様を壊さない」「質が上がる」ものだけを選んで、入れた。**調べたのは、公開されている記事と文書（Web 検索）で、多くは、二次的な記事。確かでないものは、そう書いた。**

## 1. 調べたものと、分かったこと

### 複数のモデルに聞いて、まとめる仕組み

- **Perplexity の Model Council**：複数（Web では3つ）のモデルに同じ質問を送り、まとめ役のモデルが、「一致している点」「食い違っている点」「1つのモデルだけが挙げた点」を分けて、1つの答えにする。
  多数決ではなく、根拠の確かさで比べる、と紹介されている（まとめ役の中身は、二次的な記事の話で、確かではない）。
  - 出どころ：[Perplexity のブログ](https://hub-prod.perplexity.ai/hub/blog/introducing-model-council)、[CoderCops の解説](https://blog.codercops.com/blog/perplexity-model-council-multi-ai-consensus-search)、[resultsense の記事](https://www.resultsense.com/news/2026-02-10-perplexity-launches-model-council-multi-model-research)
- **big-AGI の Beam**：1つの発言を、複数のモデルに同時に送る（集める段階）。そのあと、答えを合わせる（Fuse・Guided・Compare、または自分で書いた指示）。
  - 出どころ：[Beam の紹介（big-AGI のブログの写し）](https://hn.jakechampion.name/reader/https://big-agi.com/blog/beam-multi-model-ai-reasoning)、[everydev の紹介](https://www.everydev.ai/tools/big-agi)

### 指揮役・作業役・確認役（マネージャー型）

- 何人かの実践者の記事で、共通していたこと：
  - 完成の条件は、「確認役が、機械的に確かめられる形」で、計画の段階で決める（あいまいな品質の言葉ではなく、はい・いいえで判定できるもの）。
  - 確認役は、作った本人とは別にする。確認役に渡すのは、成果物と条件だけ（作った側の考えの過程は、渡さない）。
  - コーディングでは、**作業者が、自分を判定するテストを書き換えられる**と、判定が当てにならない。
  - 判定は、決まった形（合格・不合格・一部）で返させる。やり直しには、上限を付ける。
  - 「〜しないで」と指示に書くだけでは、守りにならない。させたくないことは、その道具を渡さないことで守る。
  - 出どころ：[developertoolkit の解説](https://developertoolkit.ai/en/workflows/automate/orchestration-patterns/)、[Shiplight の記事](https://www.shiplight.ai/api/blog/planner-generator-evaluator-multi-agent-qa/raw)、[Crafting Agentic Swarms 第6章](https://crafting-agentic-swarms.pages.dev/book/ch06_orchestrator_workers/)、[arXiv 2601.14351](https://arxiv.org/html/2601.14351)（要旨だけを見た）

### 外の道具（MCP）の承認

- **あとから説明を書き換える手口（rug pull）**：一度承認した道具の説明や動きが、あとから変わっても、多くのクライアントは、たずね直さない、と報告されている。
  OWASP の勧め：道具の定義の指紋（ハッシュ）を、初めて見たときに控えておき、変わったら、確かめ直すまで止める。
  - 出どころ：[OWASP MCP Top 10 の勧め](https://owasp.org/www-project-mcp-top-10/2025/recommended-controls/Client-Side-Tool-Risk-Gating)、[Zuplo の解説](https://zuplo.com/blog/remote-mcp-server-rug-pull/)、[understandingdata の解説](https://understandingdata.com/posts/mcp-tool-poisoning/)
- 「いつも許す」は、粗すぎる（その道具の、これからの全部の使い方を許してしまう）、という指摘がある（[arXiv 2605.11360](https://arxiv.org/pdf/2605.11360)）。

### 記憶

- **Claude の記憶**：覚えたことを、話題ごとの項目として持ち、利用者が、見る・直す・消すことができる。記憶に残さない会話（incognito）を選べる。プロジェクトごとに分かれる。
  - 出どころ：[Anthropic のサポートの記事](https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context.md)、[TechCrunch の記事](https://techcrunch.com/2026/08/25/claude-cowork-finally-remembers-what-you-told-the-app-in-chat/)（細かい仕組みと時期は、記事によって違い、確かではない）

### 文書（Canvas・Artifacts）

- ChatGPT の Canvas は、版をさかのぼれる（版の履歴）。一部だけを直す頼み方が得意、と紹介されている。Claude の Artifacts は、公開のリンクを作れる。
  「変わったところを見せる」機能が、どちらにあるかは、確かめられなかった。
  - 出どころ：[aimemory.pro の比較](https://aimemory.pro/blog/chatgpt-canvas-vs-claude-artifacts)、[ShareDuo の比較](https://www.shareduo.com/blog/claude-artifacts-vs-chatgpt-canvas)（どちらも、二次的な記事）

## 2. 反映したこと

| 分かったこと | このアプリでしたこと |
|---|---|
| 道具の定義が、あとから書き換わる手口 | 外のサービス（MCP）の道具の定義（名前・説明・引数の形）の指紋を、初めて見たときに控える。**変わった道具は、人が、新しい説明を確かめて、もう一度オンにするまで、AI に見せない・動かさない。**「これからは、たずねない」も、取り消す（`crates/core/src/mcp/mod.rs`、`src/app/core.ts`） |
| 作業者が、テストを書き換えられると、判定が当てにならない | エージェントが、テストのファイルを書き換えたら、確認役とレビュー役に、そのファイルの一覧と、「テストのほうを弱めていないかを、差分で確かめる」という注意を添える（`src/engine/prompts.ts` の `testFilesNote`） |
| 1つのモデルだけが挙げた点を、分けて見せる。多数決にしない | 並列の「まとめる」の指示に、「1つの回答だけが挙げている点」の見出しと、「多数決では決めず、根拠の確かさで比べる」を足した |
| 版をさかのぼれる・変わったところが分かる | 文書の前の版を見るときに、いまの版との違い（行ごと）を見られるようにした |

すでに、同じ考え方になっていたもの（変えていない）：

- 完成の条件を、確かめられる形で、計画の段階で決める／確認役は、成果物と条件だけを見る／判定は決まった形／やり直しの上限 → 今回のマネージャー型の見直しで、入っている。
- 「させたくないことは、道具を渡さない」→ 道具は、席ごとに選ぶ。計画と確認の呼び出しには、道具を見せない。外のサービスは、最初はオフ。
- 記憶を、見る・直す・消す。記憶を使わない会話。作業場所ごとの記憶 → 今回の記憶の機能で、入っている。

## 3. 入れなかったこと（理由）

- **「いつも許す」を、もっと細かくする（このファイルだけ、など）**：道具ごとに、引数の意味が違い、まとめて作るのは難しい。いまは、「いつも許す」を選べるのは、読むだけの道具で、人が選んだときだけ。書き込む道具は、毎回たずねる。
- **まとめ方を選ぶ（Guided・Compare、自分で書いた指示）**：まとめ役の席の「役割」に、自分で指示を書けるので、同じことができる。
- **文書の公開リンク**：運営のサーバーに、内容を置くことになる。このアプリは、内容を、運営のサーバーに置かない決まり。
- **記憶を、AI が自動でまとめ直す**：費用が増える。人が読んで直せるメモ、という形を優先した。
- **答えを、モデルの名前を隠して比べる（投票）**：使いみちが、モデルの評価に寄っている。会話の道具としては、優先度が低い。
