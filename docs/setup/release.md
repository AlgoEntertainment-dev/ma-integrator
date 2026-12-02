# 新しい版を出す流れ

Windows・Mac のアプリ、サーバー版（Linux・Docker）、スマホ版（Android・iPhone）を、**同じ版の番号・同じタグ**で作る。
作るのは GitHub Actions。配る（利用者に届ける）ところには、どれも、人の操作が1回入る。

## 1. 全体の流れ

| # | すること | だれが | できるもの |
|---|---|---|---|
| 1 | 版の番号を上げる：`npm run release:version 0.3.0` | 手元 | 書いてある場所（5か所）が、まとめて変わる |
| 2 | 確かめる：`npm run check` と `npm run release:check` | 手元 | — |
| 3 | コミットして、タグ（`v0.3.0`）を付けて push する | 手元 | 下の3つのワークフローが、同時に動く |
| 4 | `release`：Windows と Mac のインストーラーを作る | GitHub Actions | 配布元の `app/0.3.0/`（設定が無ければ、Actions の Artifacts だけ） |
| 5 | `server`：サーバー版の実行ファイル（x86_64・arm64）と、Docker のイメージを作る | GitHub Actions | 配布元の `server/0.3.0/` と、`ghcr.io/algoentertainment-dev/multi-ai-chat/server:0.3.0`・`:latest` |
| 6 | `mobile`：Android（.apk・.aab）と、iPhone（.ipa）を作る | GitHub Actions | Actions の Artifacts（**ストアには、出さない**） |
| 7 | **PC のアプリを届ける**：手元で署名して、`release/latest.json` を push する | 手元（持ち主の承認1回） | 配布済みのアプリに、更新が届く |
| 8 | **スマホ版を出す**：Artifacts から取って、ストアに提出する | 手元（持ち主） | ストアの審査へ |
| 9 | **運営のサーバーを置き直す**（`cloud/` を変えたときだけ）：Actions → cloud-deploy → `deploy` | 手元（持ち主） | AWS に反映 |

- どのワークフローも、最初に、**版の番号がタグと同じか・書いてある場所の全部で同じか**を確かめる（`scripts/release-check.mjs`）。違えば、何も作らずに止まる。
- サーバー版の Docker のイメージは、タグのときに、すぐ `:latest` になる（PC のアプリのような「承認1回」は、無い）。サーバーを動かしている人が、自分で、新しいイメージに替える。
- スマホ版と、PC のアプリ・サーバー版は、**同じ取り決めの版どうしで、つながる**（取り決めの版が変わる更新では、PC・サーバーを先に更新する）。

## 2. コマンド

```bash
npm run release:version 0.3.0
```

```bash
npm run check
```

```bash
npm run release:check
```

```bash
git commit -am "版 0.3.0"
```

```bash
git tag v0.3.0
```

```bash
git push origin main v0.3.0
```

`release` が終わったら、PC のアプリを届ける（更新用の鍵のパスワードは、自分で、環境変数に入れておく。README「署名用の鍵とパスワード」）。

```bash
npm run release:sign -- --notes notes.md
```

```bash
git add release/latest.json
```

```bash
git commit -m "版 0.3.0 を公開する"
```

```bash
git push
```

## 3. 秘密情報が無いとき

| 無いもの | どうなるか |
|---|---|
| 配布元の変数（`AWS_ROLE_ARN`・`AWS_REGION`・`S3_BUCKET`） | インストーラーと、サーバー版の実行ファイルは、作るだけで、置かない（Actions の Artifacts から取れる）。失敗には、ならない |
| Apple の秘密情報 | Mac 版と、iPhone 版のジョブは、飛ばす（署名なしでは、作らない） |
| Android の署名の鍵 | 署名なしで作る（作れることだけを確かめる。ストアには、出せない） |
| `GOOGLE_SERVICES_JSON` | Android 版は、通知なしで作る |

登録するものの一覧は `docs/setup/github.md`。

## 4. それぞれの、くわしい手順

| もの | 手順書 |
|---|---|
| PC のアプリの更新（署名、公開、届かないとき） | README「アプリ本体の更新（自動更新）」 |
| Mac 版の署名・公証 | `docs/setup/mac-signing.md` |
| サーバー版の入れ方・更新のしかた | `docs/setup/server.md` |
| スマホ版の作り方・ストアに出す準備 | `docs/setup/mobile.md` |
| 運営のサーバーの置き方 | `docs/setup/aws-cloud.md` |

## 5. 出したあとに、戻したいとき

- **PC のアプリ**：配布済みのアプリは、いまより大きい番号の版だけを受け取る。戻すには、直した版を、次の番号で出す（`release/latest.json` を前のものに戻しても、もう更新した人は、戻らない）。
- **サーバー版**：前の版のイメージ（`:0.2.0`）か、前の版の実行ファイルに、替える。データ用のフォルダは、そのまま使える（取り決めの版が変わっていなければ）。
- **スマホ版**：ストアで、前の版に戻すことは、できない。直した版を、次の番号で出す。
- **カタログ**：0.5.4 から、アプリに入れてあるものだけ（外から差し替えない）。戻すときは、アプリを前の版に戻す。

## 6. 確かめたこと・確かめていないこと

- 確かめたこと：版の番号を上げて、Rust 側が組み上がること（手元で、上げて、戻した）。版の番号の確かめ（自動テスト）。`ci`（テスト）は、GitHub の上で、Windows・macOS・Linux の3つで通った。
- 確かめていないこと：タグを push して、`release`・`server`・`mobile` を、実際に動かすこと（Mac 版・iPhone 版・Android 版・Docker のイメージ・Linux 用の実行ファイル）。最初の版を出すときに、ここが、まとめて初めて動く。失敗したら、ログを見て直す（ワークフローは、秘密情報が無くても、失敗を繰り返さない形にしてある）。
