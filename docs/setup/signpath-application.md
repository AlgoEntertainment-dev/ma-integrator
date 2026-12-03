# 署名の申し込み（SignPath Foundation）の下書き

Windows のインストーラーに、無料で署名してもらうための申し込みの下書きです。**申し込みは、持ち主が、自分の名前で出します。**
条件と申し込みの欄は、2026-12-03 に https://signpath.org/terms と https://signpath.org/apply で確かめました。

**2026-12-03 に申し込みを出しました**（「Form submitted」まで確かめた）。下の表は、実際に入れたものに直してあります。

**2026-12-04 に、断りの返事が来ました。** 理由は、品質ではなく「まだ世の中に知られていないこと」です。見るものとして、次が挙がっていました：GitHub のスター・フォーク・コントリビューター、外の記事、ほかの場での話題（Reddit・Stack Overflow・YouTube など）、団体の後ろ盾、続けて動いていること。広く知られたら、もう一度申し込んでよい、とのことです。有料の SignPath の契約なら、すぐに使えるとも書いてありました（使うかは持ち主が決める）。

**2026-12-04：持ち主が「署名いらない」と決めた。** 当面は署名なしで配り、出し直しもしない（下は、気が変わったときのための控え）。

### もう一度出す前に

- 記事（`docs/promo/` の下書き）を出し、スター・Issue・外での話題を増やす。
- 組織の2段階の認証（下の 1）を済ませておく。
- 「評判」の欄に、記事の URL・スターの数・利用者の声など、外から確かめられるものを書く。

## 出す前にすること

1. **組織の2段階の認証を必須にする**：GitHub の組織 AlgoEntertainment-dev → Settings → Authentication security →「Require two-factor authentication」。SignPath は、チームの全員に2段階の認証を求めます。
2. ~~ダウンロードのページを決める~~ → **済み（2026-12-03）**：公開のリポジトリの Releases に、CI が作ったインストーラーを置いた（「すでに配っている形」）。機能の説明と「Code signing policy」は、README にある。
3. ~~使わなくなったライセンス・支払いのコードを消す~~ → **済み**：0.6.53 で消した（`crates/core/src/license.rs` は無い。残っている「paddle」の文字は、内蔵ブラウザが気をつける支払いのサイトの一覧と、テストの中の言葉だけ）。ライセンスは MIT のまま（2026-12-03 に持ち主が決めた。「販売はだめ」のライセンスは、OSI の決まりに入らず、この無料の署名の条件に合わない）。
4. **公開のリポジトリで、ビルドが通っていることを確かめる**：Actions の `build-windows` が緑で、Artifacts にインストーラーがあること。

## 申し込みの欄（英語で入れます）

| 欄 | 入れるもの |
| --- | --- |
| Project Name | MA Integrator |
| Repository URL | https://github.com/AlgoEntertainment-dev/ma-integrator |
| Homepage URL | https://github.com/AlgoEntertainment-dev/ma-integrator |
| Download URL | https://github.com/AlgoEntertainment-dev/ma-integrator#readme （この欄は「SignPath で署名すると書いてあるページ」が条件。Releases のページにはその言葉が無いので、README にした） |
| Privacy Policy URL | https://github.com/AlgoEntertainment-dev/ma-integrator#privacy |
| Wikipedia URL | （空欄） |
| Tagline | A desktop app to use several AI models and coding agents in one conversation, with your own API keys or the AI CLI plans you already have. |
| Category | AI Tools |
| Description | 下の「説明」 |
| Reputation | 下の「評判」 |
| Maintainer Type | Independent community project (no formal organization) |
| Build System | GitHub Actions |
| First Name / Last Name / Email | 持ち主の名前とメール（SignPath のアカウントになる） |
| Company Name | （空欄） |
| Primary Discovery Channel | AI / LLM tools（詳しい欄：Claude (AI assistant)） |
| 同意の欄 | Code of Conduct への同意と、個人の情報の扱いへの同意（持ち主が同意すると言い、チェックした）。宣伝のメールは受け取らない |

### 説明（Description）

> MA Integrator is an open source desktop app (Tauri + Rust + TypeScript, MIT license) that lets one conversation use several AI models and coding agents at once. You can add "seats" that run on your own API keys (OpenAI, Anthropic, Google, OpenRouter and others) or on AI CLIs you already pay for (Claude Code, Codex CLI and others). A manager mode plans tasks, hands them to coding agents in separate git worktrees, runs the tests, and has an AI from a different provider check every done-criterion before the work is merged. The engine runs locally; keys are stored in the OS credential store and are sent only to the provider they belong to. Spending limits and per-call cost tracking are built in.

### 評判（Reputation）

> 新しいプロジェクトで、まだ記事も利用者も少ないと正直に書いた。代わりに、MIT で公開していること・インストーラーは公開の CI で作り、SHA-256 を Releases に載せていること・送るたびに約 1,400 のテストが CI で回ること・README にプライバシーと署名の方針があることを書いた。

## 認められたあとにすること

1. SignPath の画面で、プロジェクト・証明書の決まり（製品名を「MA Integrator」、版を同じ値に）を設定する。
2. `build-windows.yml` に、SignPath に署名を頼む手順を足す（SignPath の公式の GitHub Action を使う。頼むたびに、人が承認する）。
3. README の「Code signing policy」の「Status」を、署名していることに書き換える。
