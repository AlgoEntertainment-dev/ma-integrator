# エージェントと規約の見張り（3つの層）

コーディングエージェント（Claude Code・Codex CLI・Antigravity CLI・Gemini CLI）と、その規約の変化を、自動で見張る仕組みの説明です。
各社の API の見張り（README「API の仕様変更を拾う仕組み」）と同じ仕組みを、そのまま使っています。知らせは、すべて GitHub の Issue です。

見張り方を、3つ重ねています。

| 層 | 何をするか | いつ | ワークフロー |
|---|---|---|---|
| 1. 変更履歴を読む | 公式のページを取り、前回から変わったところを知らせる。AI の判定は、手で動かしたときだけ | 毎日 06:23（日本時間。判定なし）。判定は、手で動かしたとき | `api-changelog` |
| 2. 実際に動かして確かめる | エージェントを、アプリと同じ引数で、小さな作業を1回させる | 新しい版が出たとき。ふだんは、この PC で `npm run agents:local`（キーなし）。GitHub の probe（キーを使う）は、手で動かしたときだけ | `agent-watch`（定期は、新しい版を見るだけ）・この PC |
| 3. ニュースを検索する | AI に Web を検索させて、提供の終了・名前の変更・規約や料金の変更を探す | 手で動かしたときだけ | `news-watch` |

**0.5.4 から、お金のかかる見張りは、定期では動かしません。** 定期で動くのは、キーを使わないものだけです（変更履歴を見比べる・新しい版を見る・新しく足したエージェントの `--help` を見る・見張りの見張り）。キーを使うもの（AI の判定・GitHub の上でエージェントを動かす probe・ニュースの検索）は、「Actions → <ワークフロー> → Run workflow」で、手で動かしたときだけ動きます。

どの層でも、**方針の判断が要る変化（提供の終了・名前の変更・規約や契約の条件の変更）は、自動では直しません。**「判断が要る」として知らせるだけです（下の「自動で直すもの・直さないもの」）。

> 定期実行は、変数 `AUTOMATION_ENABLED` が `true` のときだけ動く（`docs/setup/github.md`）。それまでは、何もせずに終わる。手で動かす（Run workflow）のは、いつでもできる。

## 1つめの層：変更履歴と規約を読む

`automation/changelog.mjs` が、`automation/config.json` の `changelogs` にあるページを取り、前回の控え（`automation/state/changelog/`）と見比べます。
初めて取ったページは、控えるだけです。ページの種類（`kind`）で、扱いが違います。

### エージェントの変更履歴（`kind: "agent"`）

| エージェント | 見るページ |
|---|---|
| Claude Code | https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md |
| Codex CLI | https://learn.chatgpt.com/docs/changelog （`developers.openai.com/codex/changelog` の移転先。ChatGPT のアプリの変更も、同じページに載る） |
| Antigravity CLI | https://antigravity.google/docs/changelog |
| Gemini CLI | https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/changelogs/index.md |

増えた行を、このアプリの「引数の組み立て」（`crates/core/src/agents.rs` の、その部分）と「出力の読み取り」（`src/engine/agents.ts` の、その部分）のソースと一緒に、AI に見せます。答えは3つです。

| 判定 | 意味 | すること |
|---|---|---|
| 関係なし | 新機能・不具合の修正・使っていない機能の変更 | 何もしない（実行の要約に残るだけ） |
| 直せば済む | このアプリが渡している引数か、読んでいる出力の形が変わる | ［自動修正］の知らせ → 修正のプルリクエスト（API の見張りと同じ流れ） |
| 判断が要る | 提供の終了、名前の変更、ログインや契約・料金の条件の変更、ほかのアプリから動かすことへの制限、既定の許可の広がり | ［判断が要る］の知らせだけ。コードは変えない |

「直せば済む」になるのは、AI がそう答え、**かつ**「判断が要るものは含まない」と、はっきり答えたときだけです。答えの形が違うとき・判定に失敗したときは、「判断が要る」に倒します。
定期の実行には、判定用のキーを渡しません（0.5.4 から）。そのため、定期の実行で更新を見つけたときは、判定をせず、**［お知らせ］変更履歴の更新（判定なし）：<ページ>** として知らせます。読むだけの知らせで、修正の下書きには回しません。関係があるかは、人か、この PC の Claude Code が読んで決めます。判定させたいときは、「Actions → api-changelog → Run workflow」で、手で動かします（このときだけ、`ANTHROPIC_API_KEY` を渡すので、上の表の判定と、修正の起動が、これまでどおり動きます）。

### 規約・利用条件のページ（`kind: "terms"`）

| ページ | URL |
|---|---|
| Claude Code の「Legal and compliance」 | https://code.claude.com/docs/en/legal-and-compliance.md |
| Anthropic の案内「Agent SDK を Claude のプランで使う」 | https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan |
| Codex の認証の案内 | https://learn.chatgpt.com/docs/auth.md |
| Codex の「画面を出さない動かし方」の案内 | https://learn.chatgpt.com/docs/non-interactive-mode.md |
| Codex のプランと料金の案内 | https://learn.chatgpt.com/docs/pricing.md |
| Google Antigravity の追加規約 | https://antigravity.google/terms |
| Google Antigravity の FAQ | https://antigravity.google/docs/faq |
| Gemini CLI の規約とプライバシーの案内 | https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/resources/tos-privacy.md |

規約が変わったら、**コードには触りません。** 増えた行と消えた行を AI に要約させて、知らせます。

- このアプリが、そのエージェントを動かしてよいか・どう動かすかに関わる変更 → **［判断が要る］規約の変更**
- 関わらない変更（言い回しの直しなど） → ［お知らせ］規約の変更
- 判定用のキーが無い（定期の実行は、いつもこれ）・判定に失敗した → 要約なしで、［判断が要る］として知らせる（規約の変更は、必ず知らせます）

規約の知らせからは、どう判定されても、修正のプルリクエストは作りません。

OpenAI の利用規約そのもの（`openai.com/policies/…`）は、機械からの閲覧を断られるので、ページとしては見ていません（3つめの層のニュースの検索が、補います）。
「◯週間前に更新」のように、中身が変わらなくても変わる行は、ページごとの `ignore`（正規表現）で、見比べから外しています。
見るページを足す・外すときは、`automation/config.json` を直します。3回続けて取れないページは、知らせます。

## 2つめの層：実際に動かして確かめる

0.5.4 から、実際に動かす確認は、ふだんは**この PC**で行います。GitHub の上で動かす確認（probe）は、キーを使う（お金がかかる）ので、手で動かしたときだけです。

### この PC で確かめる（`npm run agents:local`）

```
npm run agents:local
```

- この PC に入れてあって、ログインしてあるエージェントを、アプリと同じ道すじで、1回ずつ動かします（下の「何を確かめるか」と同じ作業）。
- エージェントの**契約のログイン**で動かします。API キーは渡しません（キー・トークンらしい名前の環境変数も、渡しません）。
- エージェントを入れません。ログインもしません。ログインしていないものは、飛ばします。
- 決まりで API キーを使うもの（Antigravity CLI・Gemini CLI）は、ここでは確かめません。確かめるときは、GitHub の `agent-watch` を手で動かします。
- 結果は `automation/state/agents-local.json` に残します（版・結果・時刻だけ。秘密は書きません）。
- `-- --only claude,codex` で、確かめるものを絞れます。`-- --dry-run` で、何をするかだけを表示します。
- 版の確認のとき（［お知らせ］エージェントの新しい版 が届いたときなど）に、この PC の Claude Code が動かします。

### GitHub の上で確かめる（`agent-watch`）

`automation/agents.mjs` が、3つの手順で動きます（GitHub の `agent-watch`）。

1. **detect**：いちばん新しい版を取り、確かめるエージェントを決める。キーは使わない。
2. **probe**：疑似エージェントでのテスト（`src/engine/agents.test.ts`・`cargo test -p maic-core agents`）を動かし、そのあと、エージェントを入れて、実際に1回動かす。**キーを使うので、手で動かしたときだけ**動く（定期の実行では、動かさない）。
3. **report**：結果を記録（`automation/state/agents.json`）して、知らせる。新しい版が出ていたら、**［お知らせ］エージェントの新しい版：<名前>** を作る（この PC で確かめてほしい、という知らせ）。

### 版の出どころ

| エージェント | 出どころ |
|---|---|
| Claude Code | npm の公開情報 `https://registry.npmjs.org/-/package/@anthropic-ai/claude-code/dist-tags` の `latest` |
| Codex CLI | 同じく `@openai/codex` の `latest` |
| Gemini CLI | 同じく `@google/gemini-cli` の `latest` |
| Antigravity CLI | 公式のインストーラー（https://antigravity.google/cli/install.sh）が読む一覧 `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json` の `version`（npm では配られていない） |

Antigravity CLI の一覧の場所は、公式のインストーラーの中の `DOWNLOAD_BASE_URL` から取りました。場所が変わると、3回続けて取れなくなった時点で知らせが出るので、`src/automation/agentWatch.ts` の `AGENT_SOURCES` を直します。

### いつ確かめるか

- **毎日 05:53**（定期）：新しい版が出ていないかを見るだけ（キーなし）。出ていたら、［お知らせ］エージェントの新しい版 で知らせる。実際に動かす確認は、この PC で行う（`npm run agents:local`）
- **毎週月曜 04:17**（定期）：新しく足したエージェントの軽い見張り（`--help` の旗と、道具の一覧）を、新しい版が無くても全部（キーなし）
- **手で動かしたとき**：新しい版が出たもの（「全部を確かめる」を選べば、4つとも）を、GitHub の上で実際に動かす（probe。キーを使う）。前回が、時間切れや提供元の混雑で終わったときは、次に手で動かしたときに、やり直す（3回続いたら、壊れているものとして知らせる）
- 手で動かす：「Actions → agent-watch → Run workflow」（「全部を確かめる」を選べる）。「動かす見張り」で `cli` を選ぶと、新しいエージェントの軽い見張り（cli-check・cli-report）だけが動く（キーを使う動作確認は動かない。秘密情報が要らない）。コマンドなら `gh workflow run agent-watch.yml -f only=cli`

同じ版を、通ったあと・壊れていたあと・飛ばしたあとに、毎日は動かしません。

### 何を確かめるか（短い動作確認）

エージェントごとに、使い捨ての小さな git のリポジトリで、「`hello.txt` を作る」という作業を1回だけさせます。

- 起動は、**アプリと同じ道筋**（Rust 側の `run_agent`。引数は `build_args` が組み立てたもの、そのまま）。`crates/core/src/agents_tests.rs` の `live_probe_once` が行う。
- 出力は、**アプリと同じ読み取り方**（`src/engine/agents.ts` の `createAgentParser`）で読む。
- 見るのは3つ：最後まで動いたか／出力を読めたか（成功の知らせ・続きのための ID・報告の文）／ファイルを書き換えられたか。
- 上限：5回（ターン）まで、180秒まで。Claude Code には、費用の上限 0.50 ドルも渡す。
- **確認を全部飛ばす指定は、付けません。**

キーの渡し方：アプリは、各社のキーの環境変数を、エージェントに渡しません（`STRIPPED_ENV`）。見張りは、ログイン済みの契約を持たないので、確認用のキーで動かす必要があります。
そこで、**テストのビルドにしか入らない入口**（`#[cfg(test)]` の `apply_probe_env`）から、そのエージェントのキー1つだけを渡します。配るアプリには、この入口そのものが入りません。

| エージェント | 使う秘密情報 | エージェントに渡すときの名前 |
|---|---|---|
| Claude Code | `ANTHROPIC_API_KEY` | `ANTHROPIC_API_KEY` |
| Codex CLI | `OPENAI_API_KEY` | `CODEX_API_KEY` |
| Antigravity CLI | `GEMINI_API_KEY` | `GEMINI_API_KEY`（もともと、アプリがそのまま渡す）。キーで動かす設定は、アプリが起動のときに `--settings` で付ける |
| Gemini CLI | `GEMINI_API_KEY` | `GEMINI_API_KEY`（もともと、アプリがそのまま渡す） |

### 結果と、知らせ

| 結果 | 知らせ |
|---|---|
| 新しい版が出た（定期の実行） | ［お知らせ］エージェントの新しい版：<名前>（この PC で `npm run agents:local` を動かして確かめる） |
| 通った | 知らせない（そのエージェントの、開いている失敗の知らせを閉じる） |
| 通らなかった（前は通っていた） | **［自動修正］エージェントの動作確認の失敗** → 修正のプルリクエスト（API の見張りと同じ流れ） |
| 通らなかった（まだ1回も通っていない） | ［要対応］エージェントの動作確認が、まだ1回も通っていません（修正の下書きは作らない。アプリのせいか、動かす環境のせいかを、見分けられないため） |
| 確認用のキーが断られた | ［要対応］確認用のキーが使えません |
| 飛ばした | ［お知らせ］エージェントの動作確認をしていません（理由つき。同じ理由では、1回だけ知らせる） |

**飛ばすのは、次のときです。** 確認用のキーが登録されていない／その版を入れられなかった（npm の失敗、インストーラーの失敗）／入れたのに、アプリの探し方で見つからなかった。

### 安全のための作り

- エージェントを動かすジョブ（probe）は、リポジトリの読み取りしかできません（書き込み・知らせ・ほかのワークフローの起動は、できない。リポジトリに書き込める手がかりも、残さない）。
- 確認用のキーは、エージェントを動かす手順にだけ渡します。スクリプトは、入れる手順にはキーを渡さず、動かす手順には、そのエージェントのキー1つだけを渡します。
- 記録や知らせに残す文字列からは、キーを伏せます。
- 手元の PC では、エージェントを入れません（`probe` は、GitHub Actions の外では、始まりません）。`npm run agents:local` も、入れてあるものを動かすだけで、入れたり、ログインしたりはしません。

## 3つめの層：ニュースを検索する

`automation/news.mjs` が、相手ごとに AI を1回呼び、Web を検索させます（GitHub の `news-watch`）。**0.5.4 から、定期では動かしません。** キーを使う（お金がかかる）ので、「Actions → news-watch → Run workflow」で、手で動かしたときだけです。

- 調べる相手（10）：OpenRouter・OpenAI・Anthropic・Google（Gemini API）・DeepSeek・xAI と、Claude Code・Codex CLI・Antigravity CLI・Gemini CLI。
- 探すもの：**提供の終了・名前の変更・規約や料金の変更**（この30日ほどのあいだに発表されたもの）。新しいモデルや新機能は、探しません。
- 使うキー：**`ANTHROPIC_API_KEY`**（変更履歴の判定に使っているのと同じキー。Anthropic の API の Web 検索の機能を、アプリと同じコードで使う）。新しい秘密情報は、要りません。
- 知らせるのは、**出どころの URL が付いていて、その URL が、提供元が返した検索の結果の中にある話だけ**です（AI が作った URL の話は、捨てます）。
- 前に知らせた出どころの話は、もう一度は知らせません（`automation/state/news.json`）。
- 見つけたものは、どれも **［判断が要る］ニュース** として知らせます。修正のプルリクエストは、作りません（このワークフローには、修正のワークフローを起動する権限も付けていません）。

AI のまとめは、間違っていることがあります。判断の前に、出どころのページを読んでください。

## 自動で直すもの・直さないもの

| 変化 | 扱い |
|---|---|
| 引数か、出力の形の変更（変更履歴から） | 自動で、修正のプルリクエストを作る |
| 実際に動かす確認が、通らなくなった | 自動で、修正のプルリクエストを作る |
| 提供の終了・名前の変更・ログインや契約や料金の条件の変更 | **直さない。**［判断が要る］で知らせる |
| 規約のページの変更 | **直さない。** 要約を知らせる |
| ニュースの検索で見つけたもの | **直さない。**［判断が要る］で知らせる |

「直さない」は、AI への指示だけでなく、コードで守っています（テストつき）。

1. 見張りのスクリプトは、修正のワークフローを起動する前に、必ず `shouldAutoFix`（`src/automation/issues.ts`）を通す。ラベル `needs-decision`・`terms`・`news` か、件名が「［判断が要る］」の知らせは、`auto-fix` のラベルが付いていても、起動しない。
2. 修正のワークフロー（`auto-fix`）の入口で、もう一度確かめる（`automation/fix-guard.mjs gate`）。手で番号を入れて動かしても、上の知らせは断る。
3. 修正のワークフローの出口で、AI が作った変更を確かめる（`automation/fix-guard.mjs check`）。1つでも当てはまれば、プルリクエストを作らず、理由を知らせに書く：
   - 変えてよい場所の外（エージェントの修正で変えてよいのは、`src/engine/agents.ts`・`crates/core/src/agents.rs` と、そのテスト、`DECISIONS.md` だけ）
   - 中継の許可リスト、キーの扱い、`crates/link`、`cloud/`、ライセンスと支払い、署名の鍵、ワークフロー、見張りそのもの
   - エージェントに渡さない環境変数（`STRIPPED_ENV`・`GOOGLE_ENV`・`prepare_env`）、囲いの既定（`is_isolated`・`claude_settings`）、同意の確認（`check_launch`）、秘密の場所、入力の検査の変更
   - 確認を全部飛ばす指定・囲いを外す指定（`--dangerously-skip-permissions`・`bypassPermissions`・`--yolo`・`danger-full-access`・`always-proceed` など）の追加
   - 許可や囲いに関わる行を書き換えたときは、プルリクエストの本文に「人が特に確かめること」として書く

プルリクエストを取り込むかどうかは、これまでどおり、人が決めます。

## 見張り役の見張り

`watchdog`（6時間ごと。キーなし）が、`agent-watch`（72時間）と `api-changelog`（72時間）を、長いあいだ成功していなければ知らせます。`news-watch` は、0.5.4 から手で動かすだけなので、見張りません。
どちらも、失敗したときは、どの手順で失敗したかを付けて知らせ、成功すると閉じます。一覧は `src/automation/issues.ts` の `WATCHED_WORKFLOWS`（定期実行を足したのに、ここに足し忘れると、テストが失敗します）。

## 依存しているものの更新（Dependabot）

`.github/dependabot.yml` で、npm（リポジトリの直下と `cloud/`）・Rust（直下のワークスペース）・GitHub Actions の更新を、毎週月曜 07:30（日本時間）に、プルリクエストで知らせてもらいます。

- 小さな更新（minor・patch）は、種類ごとに1つのプルリクエストにまとめます。大きな更新（major）は、1つずつです。
- 同時に開くプルリクエストは、npm と Rust が3つまで、Actions が2つまで。
- プルリクエストは、ほかのものと同じく `ci` を通ります。**取り込むのは、持ち主です（自動では取り込みません）。**
- Dependabot のプルリクエストでは、秘密情報は使えません（`ci` は、秘密情報を使わないので、そのまま動きます）。

## 登録するもの（持ち主の作業）

**新しく登録する秘密情報は、ありません**（Settings → Secrets and variables → Actions）。0.5.4 から、どれも、**手で動かしたときだけ**使います（定期の実行には渡しません）。

| 秘密情報 | 使うところ（手で動かしたとき） | 無いとき |
|---|---|---|
| `ANTHROPIC_API_KEY` | 変更履歴と規約の判定、ニュースの検索、Claude Code の動作確認、修正のプルリクエスト | 判定とニュースの検索はしない。Claude Code の動作確認は飛ばす |
| `OPENAI_API_KEY` | Codex CLI の動作確認 | 飛ばす |
| `GEMINI_API_KEY` | Antigravity CLI・Gemini CLI の動作確認 | 飛ばす |

- 変数（Variables）は、足すものはありません。
- ラベル（`needs-decision`・`agent-cli`・`terms`・`news`）は、最初の知らせのときに、自動でできます（色を付けたいときだけ、手で直す）。
- 「Settings → Actions → General → Allow GitHub Actions to create and approve pull requests」は、いまの修正のプルリクエストと同じく、オンのままにします。
- Dependabot は、`.github/dependabot.yml` があれば動きます（「Settings → Code security → Dependabot version updates」がオフになっていたら、オンにする）。
- 確認用のキーは、利用上限の小さいものにしておくと安心です。

## 手元で試す（何も書かない・知らせも出さない）

```
node --disable-warning=ExperimentalWarning --import ./scripts/lib/ts-hooks.mjs automation/agents.mjs detect --dry-run
node --disable-warning=ExperimentalWarning --import ./scripts/lib/ts-hooks.mjs automation/changelog.mjs --dry-run
node --disable-warning=ExperimentalWarning --import ./scripts/lib/ts-hooks.mjs automation/news.mjs --dry-run --only gemini-cli
```

- `agents.mjs detect --dry-run`：いまの版と、どれを確かめることになるかを表示する（キーは要らない。実際に動かす確認は、手元ではしない）。
- `changelog.mjs --dry-run`：ページを取って見比べる。`ANTHROPIC_API_KEY` を環境変数に入れておくと、判定まで行う（費用がかかる）。
- `news.mjs --dry-run`：`ANTHROPIC_API_KEY` があれば、検索まで行う（費用がかかる）。無ければ、何もせずに終わる。
- テスト：`npx vitest run automation src/automation`。通信はしません（保存したページ・にせものの AI・にせもののエージェントで動かす）。

## 費用の目安

AI の料金は、判定に使うモデル（`automation/config.json` の `judge`。いまは Claude Opus 5.5：入力 100万トークンで 4 ドル、出力で 20 ドル）と、Web 検索（1000回で 10 ドル）から見積もりました。
どれも見積もりで、実際の請求では確かめていません。

| 何に | 1回あたり | 回数の見込み（月） | 月の目安 |
|---|---|---|---|
**0.5.4 から、定期の見張りは、AI の料金が 0 ドルです**（キーを使わないため）。料金がかかるのは、手で動かしたときだけです。

| 何に | 1回あたり（手で動かしたとき） |
|---|---|
| エージェントの変更履歴の判定（層1） | 約 0.09 ドル（入力 約1万4千トークン＝アプリのソースの該当部分 約2万2千字＋増えた行、出力 約1500トークン）。更新があったページごと |
| 規約の変更の要約（層1） | 約 0.04 ドル |
| 実際に動かす確認（層2。GitHub の probe） | 1つのエージェントで 約 0.1 ドル（小さな作業を1回。Claude Code は 0.50 ドルで止まる） |
| ニュースの検索（層3） | 1つの相手で 約 0.25 ドル（検索5回まで＝0.05 ドル、検索の結果の読み込み 約3万トークン＝0.12 ドル、出力） → 1回の実行（10の相手）で 約 2.5 ドル |

- この PC の確認（`npm run agents:local`）は、エージェントの契約の枠を使います（API の料金は、かかりません）。
- 修正のプルリクエストを作る実行（`auto-fix`）は、手で動かしたとき（または、手で動かした見張りが起動したとき）だけで、1回に数ドルかかることがあります。
- GitHub Actions の実行時間（定期）：`agent-watch` は、版を見るだけの日で 約1〜2分、軽い見張りの日で 約5分。月に 約60分。手で probe を動かすと、1回 約10〜15分。`news-watch` は、手で動かすと 1回 約5分。
- 減らしたいとき：ニュースの検索の相手を減らす（`src/automation/news.ts` の `NEWS_SUBJECTS`）、Codex のプランと料金のページを外す（`automation/config.json`）、判定のモデルを安いものにする（`automation/config.json` の `judge`）。

## 動作確認が通らないとき

1. 「Actions → agent-watch」の、その実行のログを開く。`probe` のジョブに、入れる手順と、動かす手順の記録がある。知らせの本文にも、出力の終わりと、標準エラー出力の終わりが載る。
2. 「確認用のキーが使えません」のとき：提供元の管理画面で、残高と利用上限を確かめる。Antigravity CLI は、キーで使うための設定（`modelProvider`）が要る（スクリプトが書く）。
3. 「まだ1回も通っていません」のとき：GitHub の実行環境で、そのエージェントが動かない理由があるかもしれない（囲いが使えない、端末が無いと止まる、など）。ログを見て、アプリの側の問題か、環境の問題かを判断する。環境の問題なら、そのエージェントは「変更履歴を読む」と「疑似エージェントのテスト」だけで見ることになる。
4. 直したあと、すぐ確かめたいとき：この PC で `npm run agents:local`（キーなし）。キーで動かすもの（Antigravity CLI・Gemini CLI）は、「Actions → agent-watch → Run workflow」。

## 確かめたこと・確かめていないこと

- 確かめた：テスト（`npx vitest run automation src/automation`、`cargo test -p maic-core agents`）、型チェック、見るページが全部取れること（23ページ。2026-11-17 に、手元から）、版の出どころが4つとも読めること。
- 確かめていない：GitHub Actions の中での実行（ワークフローは、1回も動かしていない）。本物のエージェントでの動作確認（4つとも）。
  とくに、GitHub の実行環境で、Codex CLI の囲いが動くか、`CODEX_API_KEY` と `ANTHROPIC_API_KEY` だけで画面なしの起動が通るか、Antigravity CLI のインストーラーが画面なしで終わるかは、動かしてみないと分からない。
  最初の実行で通らなかったエージェントは、「まだ1回も通っていません」として知らせが出る（修正の下書きには回らない）。
- AI の判定と、ニュースの検索は、本物の AI では動かしていない（にせものの AI で、読み取りと、決まりの部分を確かめた）。費用は、見積もり。
