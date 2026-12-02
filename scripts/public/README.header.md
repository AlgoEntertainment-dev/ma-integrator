# MA Integrator

**MA Integrator** is a desktop app (Windows / macOS / Linux, built with Tauri and Rust) that lets you talk to several AI models and coding agents in one conversation. It uses your own API keys or the AI CLI subscriptions you already have (Claude Code, Codex CLI and others). The engine runs on your PC. Your keys, code and conversations are not sent to us. Licensed under the [MIT License](LICENSE).

> この公開のリポジトリは、開発用の非公開のリポジトリの写しです（履歴は入れていません）。
> 判断の記録（`DECISIONS.md`・`ISSUES.md`・`docs/progress.md`）・画面の確かめの写し（`docs/ui-review`）・自動の見張り（`automation/` と、そのワークフロー）は、入れていません。本文の中に、それらを指している所があります。

## Code signing policy

- Status: **applying to SignPath Foundation.** Until the application is accepted, the Windows installers are **not signed**.
- After acceptance: Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).
- Committers and reviewers: [members of AlgoEntertainment-dev](https://github.com/orgs/AlgoEntertainment-dev/people)
- Approvers: [owners of AlgoEntertainment-dev](https://github.com/orgs/AlgoEntertainment-dev/people?query=role%3Aowner)
- Builds: the installers are built by GitHub Actions from this repository ([build-windows](.github/workflows/build-windows.yml)). Every signing request is approved by hand.

### Privacy

This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it, with one exception: to show model names and prices, it downloads the public model list from openrouter.ai (no account, key or conversation data is sent). Your messages go only to the AI providers, CLIs and services you set up, with your own keys or logins. See also [docs/privacy-policy.md](docs/privacy-policy.md) (draft, in Japanese).

---

