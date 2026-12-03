<p align="center">
  <img src="src-tauri/icons/128x128.png" width="96" height="96" alt="MA Integrator">
</p>

<h1 align="center">MA Integrator</h1>

<p align="center">
  <b>AI を1つに決めなくていい。</b><br>
  Claude Code も Codex も Gemini も、1つの会話の中で「チーム」として働かせる。
</p>

<p align="center">
  Windows 用 ・ 無料 ・ オープンソース（MIT） ・ ベータ版
</p>

<p align="center">
  <a href="https://github.com/AlgoEntertainment-dev/ma-integrator/releases/latest/download/MAIntegrator_x64-setup.exe"><b>⬇ Windows 版をダウンロード（無料）</b></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/AlgoEntertainment-dev/ma-integrator/releases/latest">リリース一覧</a>
  &nbsp;·&nbsp;
  <a href="#english">English</a>
</p>

![3つの AI が、同じ質問に同時に答えて並ぶ画面](docs/images/readme-compare.png)

## ひとことで言うと

あなたが契約している AI の CLI（Claude Code・Codex CLI など）や、API キーで使う AI を、1つの画面に「席」として並べるアプリです。

- 同じ質問に、何社もの AI が**同時に**答えます。答えは横に並ぶので、見比べるだけで済みます。
- AI どうしに**話し合わせる**ことも、**順番に引き継がせる**こともできます。
- **マネージャー役の AI** が計画を立て、あなたが承認すると、作業者の AI がファイルを直し、テストを回し、**別の会社の AI** が確かめます。

1つの AI に聞いて、別の窓で別の AI に聞き直して、答えを手で写して……という行き来が、無くなります。

## こんな人に

- **Claude Code と Codex の両方を契約している**のに、別々のターミナルを行ったり来たりしている人
- **Orca や T3 Code** のような「コーディングエージェントを画面で動かすアプリ」を使ってみて、次は**何社もの AI を組ませてみたい**と思った人
- 1つの AI の答えをうのみにせず、**別の会社の AI にも確かめさせたい**人
- **API の料金が心配**な人（会話ごとに予算の上限で止まります。定額の契約で動く席と、従量の料金がかかる席は、はっきり分けて出します）

## できること

| | |
|---|---|
| **並べて比べる** | 同じ質問に、選んだ AI が同時に答えます。答えを横に並べて見比べられます |
| **話し合わせる** | AI どうしが意見を出し合い、考えを深めます |
| **順番に引き継ぐ** | 「下書き → 直し → 仕上げ」のように、前の AI の答えを次の AI に渡します |
| **作業を分けて、同時に進める** | 大きな作業を分けて、何人もの作業者の AI に同時に任せます |
| **マネージャーが指揮する** | マネージャー役の AI が計画を立て、作業者の AI（Claude Code・Codex CLI など）がファイルを直します。テストと、別の会社の AI の確かめに合格したものだけを取り込みます（差分を見てから、自分で決めることもできます） |
| **定額の契約のまま使う** | Claude Code・Codex CLI・Gemini CLI・Antigravity CLI・Cursor CLI・OpenCode・GitHub Copilot CLI など、11 の CLI に対応。ログインしてあれば、API キーなしで、月額の契約の枠の中で動きます |
| **API キーでも使う** | OpenAI・Anthropic・Google・OpenRouter など、300 以上のサービスから探して足せます。画像・音楽・3D・動画を作る会社にも対応しています |
| **作ったものを、その場で確かめる** | 内蔵ブラウザで、AI が作った Web ページやアプリを動かして確かめます。画面の部品を選んで「ここを直して」と頼むこともできます |

## 安心して使えるように

- **API キーは、Windows の資格情報マネージャーにだけ**置きます。画面に出るのは末尾4文字だけです。
- **このアプリは、CLI を入れません。CLI のログインの情報にも触れません。** CLI の設定も書き換えません。
- **作業者の AI は、別のフォルダ（git worktree）で作業します。** あなたのフォルダに入るのは、テストと確かめに合格したものだけです。自動で取り込まずに、差分を見てから決めることもできます（会話ごとに切り替え）。
- **会話・コード・キーを、私たち（作った側）に送りません。** AI とのやり取りは、あなたが設定した会社や CLI とだけ行います。

## 3ステップで始める

1. **ダウンロード**：[Releases](https://github.com/AlgoEntertainment-dev/ma-integrator/releases/latest) の `MAIntegrator_x64-setup.exe` を保存します（Windows 10・11 の 64 ビット用）。
2. **入れる**：開くと「Windows によって PC が保護されました」と出ます（まだ署名が無いためです）。「**詳細情報**」→「**実行**」と進めてください。管理者の権限は要りません。
   - 上の Releases から保存したファイルだけを実行してください。ほかの場所で手に入れたファイルは、実行しないでください。
3. **話しかける**：Claude Code か Codex CLI に、ターミナルでログインしてあれば、そのまま話せます。無いときは「⚙ 設定」→「API キー」で、キーを1つ登録します。

くわしい使い方・試してほしいこと・分かっている弱点は、[手引き（docs/beta-guide.md）](docs/beta-guide.md)にあります。

## 画面

| 2つの作業を Codex が同時に進め、Gemini が確かめて差し戻す | ログインしてある CLI を見つけて、そのまま使う |
|---|---|
| ![マネージャー型の作業ボード。完成の条件と、差し戻しの回数が出る](docs/images/readme-manager.png) | ![設定の CLI の一覧。ログイン済みの CLI が緑で出る](docs/images/readme-cli.png) |

上の画面の例は、どれも定額の契約の CLI だけで動かしたもので、ドルの料金は 0 です。

## いまの状態

- **ベータ版**です。Windows 10・11（64 ビット）用のインストーラーを、[Releases](https://github.com/AlgoEntertainment-dev/ma-integrator/releases/latest) に置いています。
- 自動の更新は、まだありません。新しい版は Releases に置きます。上から入れ直せば、会話・設定・キーは残ります。
- macOS・Linux は、ソースから作れます（まだ十分に確かめていません）。
- 不具合・要望は、[Issues](https://github.com/AlgoEntertainment-dev/ma-integrator/issues) へどうぞ。

---

<a id="english"></a>

## English

**Stop picking just one AI.** MA Integrator puts Claude Code, Codex, Gemini and other AIs side by side in one conversation and lets them work as a team.

[**⬇ Download for Windows (free)**](https://github.com/AlgoEntertainment-dev/ma-integrator/releases/latest/download/MAIntegrator_x64-setup.exe) · Windows 10/11 (64-bit) · MIT · beta

- **Compare**: several AIs answer the same question at once, side by side.
- **Debate / relay / split the work**: let AIs discuss, hand off drafts, or work in parallel.
- **Manager mode**: a manager AI plans, coding agents (Claude Code, Codex CLI and others) edit files in separate git worktrees, tests run, and an AI from another company reviews. Only work that passes is merged (or turn auto-merge off and decide after seeing the diff).
- **Use the plans you already pay for**: 11 AI CLIs are supported (Claude Code, Codex CLI, Gemini CLI, Antigravity CLI, Cursor CLI, OpenCode, GitHub Copilot CLI and more). If you are logged in, no API key is needed.
- **Or use API keys**: search 300+ services (OpenAI, Anthropic, Google, OpenRouter, and image, music, 3D and video generators). Per-conversation budgets stop spending; plan seats and pay-per-use seats are always shown apart.
- **Built-in browser**: AIs can run and check the web pages and apps they build.
- **Private by design**: keys stay in the Windows Credential Manager. The app does not install CLIs, read their logins or change their settings. Your keys, code and conversations are not sent to us.

If you have tried apps like Orca or T3 Code that run coding agents in a window, MA Integrator is for the next step: getting several AI companies to work together on one task.

**Install**: the installer is **not signed yet**, so Windows shows "Windows protected your PC". Click **More info** → **Run anyway**. Only run files you downloaded from the Releases page above. No administrator rights are needed. The full guide is in [docs/beta-guide.md](docs/beta-guide.md#english). Bugs and ideas: [Issues](https://github.com/AlgoEntertainment-dev/ma-integrator/issues).

---

## Code signing policy

- Status: the Windows installers are **not signed yet**. We applied to SignPath Foundation in December 2026; it was not accepted because the project is still new and not yet widely known. We plan to apply again once more people use it.
- If accepted: Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).
- Committers and reviewers: [members of AlgoEntertainment-dev](https://github.com/orgs/AlgoEntertainment-dev/people)
- Approvers: [owners of AlgoEntertainment-dev](https://github.com/orgs/AlgoEntertainment-dev/people?query=role%3Aowner)
- Builds: the installers on the [Releases](https://github.com/AlgoEntertainment-dev/ma-integrator/releases) page are built by GitHub Actions from this repository ([build-windows](.github/workflows/build-windows.yml)), not on a personal PC. Once signing starts, every signing request will be approved by hand.

### Privacy

This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it, with one exception: to show model names and prices, it downloads the public model list from openrouter.ai (no account, key or conversation data is sent). Your messages go only to the AI providers, CLIs and services you set up, with your own keys or logins. See also [docs/privacy-policy.md](docs/privacy-policy.md) (draft, in Japanese).

---

> ここから下は、**作る人向け**の説明です（ビルドの仕方・全体の形・手順書）。
> この公開のリポジトリは、開発用の非公開のリポジトリの写しです（履歴は入れていません）。判断の記録（`DECISIONS.md`・`ISSUES.md`・`docs/progress.md`）・画面の確かめの写し（`docs/ui-review`）・自動の見張り（`automation/` と、そのワークフロー）は、入れていません。本文の中に、それらを指している所があります。

