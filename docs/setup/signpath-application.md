# 署名の申し込み（SignPath Foundation）の下書き

Windows のインストーラーに、無料で署名してもらうための申し込みの下書きです。**申し込みは、持ち主が、自分の名前で出します。**
条件と申し込みの欄は、2026-12-03 に https://signpath.org/terms と https://signpath.org/apply で確かめました。

## 出す前にすること

1. **組織の2段階の認証を必須にする**：GitHub の組織 AlgoEntertainment-dev → Settings → Authentication security →「Require two-factor authentication」。SignPath は、チームの全員に2段階の認証を求めます。
2. **ダウンロードのページを決める**：「すでに配っている形」で、機能の説明と「SignPath Foundation で署名する」の言葉があるページが要ります。GitHub にはインストーラーを置かない決まりなので、どこに置くかを決めます（公開のリポジトリの README を「ホームページ」にできます）。
3. **使わなくなったライセンス・支払いのコードを消すか決める**：全部無料にしたあとも、`crates/core/src/license.rs` や `cloud/` の Paddle のコードが残っています。商用の二重ライセンスと見られないように、消すほうが安全です。
4. **公開のリポジトリで、ビルドが通っていることを確かめる**：Actions の `build-windows` が緑で、Artifacts にインストーラーがあること。

## 申し込みの欄（英語で入れます）

| 欄 | 入れるもの |
| --- | --- |
| Project Name | MA Integrator |
| Repository URL | https://github.com/AlgoEntertainment-dev/ma-integrator |
| Homepage URL | https://github.com/AlgoEntertainment-dev/ma-integrator |
| Download URL | 【上の 2 で決めたページ】 |
| Privacy Policy URL | https://github.com/AlgoEntertainment-dev/ma-integrator#privacy |
| Wikipedia URL | （空欄） |
| Tagline | A desktop app to talk to several AI models and coding agents in one conversation, with your own keys or CLI plans. |
| Category | 一覧から、開発者の道具（Developer Tools）に近いもの |
| Description | 下の「説明」 |
| Reputation | 下の「評判」 |
| Maintainer Type | 一覧から、個人か小さなチームに近いもの |
| Build System | GitHub Actions |
| First Name / Last Name / Email | 【持ち主】（SignPath のアカウントの名前とメールになります） |
| Company Name | 【あれば】 |
| Primary Discovery Channel | 【持ち主が選ぶ】 |
| 同意の欄 | Code of Conduct への同意と、個人の情報の扱いへの同意は、**持ち主が読んで**チェックします |

### 説明（Description）

> MA Integrator is an open source desktop app (Tauri + Rust + TypeScript, MIT license) that lets one conversation use several AI models and coding agents at once. You can add "seats" that run on your own API keys (OpenAI, Anthropic, Google, OpenRouter and others) or on AI CLIs you already pay for (Claude Code, Codex CLI and others). A manager mode plans tasks, hands them to coding agents in separate git worktrees, reviews the results and shows the diff before anything is merged. The engine runs locally; keys are stored in the OS credential store and are sent only to the provider they belong to. Spending limits and per-call cost tracking are built in.

### 評判（Reputation）

> 【公開したばかりなので、根拠はまだ少ないです。あるものを書きます。例：ベータ版を試してもらっている人数・紹介の記事・GitHub のスターの数】

## 認められたあとにすること

1. SignPath の画面で、プロジェクト・証明書の決まり（製品名を「MA Integrator」、版を同じ値に）を設定する。
2. `build-windows.yml` に、SignPath に署名を頼む手順を足す（SignPath の公式の GitHub Action を使う。頼むたびに、人が承認する）。
3. README の「Code signing policy」の「Status」を、署名していることに書き換える。
