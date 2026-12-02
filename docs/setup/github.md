# GitHub に登録するものと、変える設定

リポジトリの場所：**`AlgoEntertainment-dev/multi-ai-chat`**（組織 `AlgoEntertainment-dev` の、非公開のリポジトリ。2026-11-17 に、個人のアカウントから移した）。
`https://github.com/AlgoEntertainment-dev/multi-ai-chat`

持ち主がすることの一覧。秘密の値は、GitHub の画面に、自分で貼る。リポジトリのファイルにも、チャットにも、書かない。

## 先に知っておくこと

- **登録が済むまで、定期の見張りは動かない。** 定期実行（api-changelog・agent-watch・watchdog）は、変数 `AUTOMATION_ENABLED` が `true` のときだけ動く。それまでは、何もせずに終わる（実行時間も使わない。失敗の知らせも出ない）。
- **0.5.4 から、定期の見張りは、キーを使わない（お金がかからない）ものだけ。** キーを使うもの（agent-watch の probe・api-changelog の AI の判定・news-watch・auto-fix）は、手で動かしたときだけ動く。
- 手で動かす（Actions → ワークフローを選ぶ → Run workflow）のは、いつでもできる。登録したあと、まず手で1回動かして確かめ、うまく動いたら `AUTOMATION_ENABLED` を入れる。
- **タグ（`v` で始まる）を push すると、リリースの流れが動く。** 配布元（AWS）の設定が無ければ、インストーラーを作るだけで、置かない（失敗にはならない）。Apple の秘密情報が無ければ、Mac 版と iPhone 版は、飛ばす。
- main に push すると、`ci`（テスト）が動く。ふだんの push は、Linux だけ（Rust 側が変わったときで、利用枠を 約8分ぶん）。文書だけの変更（`docs/` と `.md`）では、動かない。
- 3つの OS（Linux・macOS・Windows）で確かめるのは、main へのプルリクエスト（人が出したもの）、リリースの前、手で動かしたとき（Actions → ci → Run workflow）。1回で、約50〜90分ぶん（Mac は10倍、Windows は2倍に数えられるため）。
- Dependabot は、リポジトリを置いた直後と、毎週月曜の朝に、依存の更新のプルリクエストを開く（同時に開くのは、全部で6つまで）。
- 月の実行時間の見積もりは、README「GitHub Actions の実行時間の目安」。

### Dependabot のプルリクエストを取り込むとき

npm か Rust の更新では、使っている部品の版が変わるので、OSS の一覧と、ライセンスの全文も、変わる。**これは、CI が自動で作り直して、同じプルリクエストに足す**（手元での作業は、要らない）。

1. プルリクエストを開いて、CI（`ci`）が通っているのを見る。
   - 一覧が変わったときは、「OSS の一覧と、ライセンスの全文を、作り直す（自動）」というコミットが、足されている。そのコミットには、「ci / 作り直した OSS の一覧で確かめた」という印が付く（GitHub の決まりで、自動で足したコミットでは、CI が動き直さないため。足す前の実行が、同じ中身で確かめ終わっている）。
   - 足したコミットに、「承認待ち」（Approve and run）の実行が1つ出ることがある。押さなくてよい（印が付いていれば、確かめは済んでいる）。押すと、足したあとの中身で、もう一度 CI が動く。
2. 変更の中身（どの部品が、どの版になるか）を見て、取り込む。
3. Dependabot のプルリクエストの CI は、Linux だけで動く。Rust 側の更新を取り込んだあと、気になるときは、Actions → ci → Run workflow で、3つの OS で確かめる（リリースの前にも、3つの OS で確かめる）。

大きな更新（major）は、壊れる変更を含むことがある。急がないものは、閉じてよい（次の週に、また開く）。

## 1. 設定を変える（Settings）

**先に、組織の設定が要る。** 組織の設定がオフのあいだは、リポジトリの側では、オンにできない（2026-11-17 に試して、「組織が、許していない」と断られた）。**1〜3 は、2026-11-17 に済んでいる**（1 は、持ち主が、ブラウザで。2 は、そのあと API で。3 は、組織を作ったときから、上限 0ドルの予算が入っていた）。

| # | どこ | すること | 理由 |
|---|---|---|---|
| 1 | **組織**の Settings → Actions → General（`https://github.com/organizations/AlgoEntertainment-dev/settings/actions`）の、いちばん下「Workflow permissions」 | **Allow GitHub Actions to create and approve pull requests** にチェックして、Save | 修正のプルリクエストを、自動で作るため。組織でオンにしないと、リポジトリでオンにできない |
| 2 | **リポジトリ**の Settings → Actions → General（`https://github.com/AlgoEntertainment-dev/multi-ai-chat/settings/actions`）の、いちばん下 | 同じ **Allow GitHub Actions to create and approve pull requests** にチェックして、Save | 同上（リポジトリの側の切り替え） |
| 3 | **組織**の Settings → Billing and licensing → Budgets and alerts（`https://github.com/organizations/AlgoEntertainment-dev/billing/budgets`） | Actions の予算の上限を決める（0ドルにすると、無料の枠を使い切ったところで止まる。請求は、来ない） | 思わぬ請求を防ぐため。リポジトリが組織のものなので、実行時間は、組織の枠（Free で、月2,000分）から使う |
| 4 | リポジトリの Settings → Advanced Security（Code security） | Dependabot version updates が、オンになっていることを見る（`.github/dependabot.yml` があれば、ふつうは自動でオン） | 依存の更新の知らせ |
| 5 | スマホの GitHub アプリ | 通知をオンにする（README「知らせを、スマホで受け取る」）。リポジトリの「Watch」を、All Activity にする | 見張りの知らせ（Issue）を受け取るため |

- **「Read and write permissions」を選ぶ手順は、要らない。** 全部のワークフローが、要る権限を、自分で書いている（`permissions:`）ので、既定の権限は「読み取りだけ」（Read repository contents and packages permissions）のままでよい。いまも、そうなっている。
- いまの状態（2026-11-17 に、API で読んだもの）：既定の権限＝読み取りだけ。プルリクエストの作成＝**オン**。秘密情報と変数＝**まだ、1つも登録されていない**。
- Actions の予算の画面（Budgets and alerts）に、「Actions　$0.00 / $0.00　100%　Usage blocked」と出ているのは、「お金のかかる使い方は、止めてある」という意味（上限が 0ドルのため）。無料の枠（月2,000分）は、これとは別に使える。

## 2. 見張りに要るもの（Settings → Secrets and variables → Actions）

| 種類 | 名前 | 値の取り方 | 無いとき |
|---|---|---|---|
| Secrets | `ANTHROPIC_API_KEY` | Anthropic の管理画面（Console）で、見張り専用のキーを作る。月の上限を小さくする。**手で動かしたときだけ**使う | AI の判定・修正のプルリクエスト・ニュースの検索・Claude Code の動作確認が、できない |
| Secrets | `OPENAI_API_KEY` | OpenAI の管理画面（Platform → API keys）。**手で動かしたときだけ**使う | Codex CLI の動作確認を、飛ばす |
| Secrets | `GEMINI_API_KEY` | Google AI Studio（Get API key）。**手で動かしたときだけ**使う | Antigravity CLI・Gemini CLI の動作確認を、飛ばす |
| Variables | `AWS_ROLE_ARN`・`AWS_REGION`・`S3_BUCKET` | 配布元のスタックの出力の `RoleArn`・`Region`・`BucketName`（README「配布元（AWS）を作る」） | 配布元に置けない |
| Variables | `AUTOMATION_ENABLED` | `true` と入れる（**いちばん最後に**） | 定期の見張りは、動かない |

- 確認用のキーは、このためだけに作り、各社の管理画面で、月の上限を数ドルにしておく。費用の目安は、README「エージェントと規約の見張り」と `docs/setup/agent-watch.md`。
- **0.5.4 から、次の Secrets は要らない**（カタログの見張り catalog-watch と、カタログの署名を、なくしたため）：`CATALOG_SIGNING_KEY`・`CATALOG_SIGNING_KEY_PASSWORD`・`OPENROUTER_API_KEY`・`DEEPSEEK_API_KEY`・`XAI_API_KEY`。
- `S3_BUCKET` などの AWS の変数は、アプリ本体の更新ファイル（`app/`）を置くのに使う。0.5.4 から、バケットの `catalog/` には置かない。
- アプリ本体の更新用の鍵（`~/.tauri/multiaichat-updater.key`）と、そのパスワードは、GitHub には置かない。

## 3. Mac 版を作るとき（手順は `docs/setup/mac-signing.md`）

| 種類 | 名前 | 値の取り方 |
|---|---|---|
| Secrets | `APPLE_CERTIFICATE` | Developer ID Application の証明書を .p12 で書き出し、base64 にしたもの |
| Secrets | `APPLE_CERTIFICATE_PASSWORD` | .p12 を書き出すときに、自分で付けたパスワード |
| Secrets | `APPLE_SIGNING_IDENTITY` | 証明書の名前（例：`Developer ID Application: 名前 (チームID)`） |
| Secrets | `APPLE_API_ISSUER`・`APPLE_API_KEY`・`APPLE_API_KEY_P8` | App Store Connect の「ユーザとアクセス → 統合 → App Store Connect API」で作るキーの、Issuer ID・Key ID・.p8 のファイルの中身 |

## 4. スマホ版を作るとき（手順は `docs/setup/mobile.md`）

| 種類 | 名前 | 値の取り方 |
|---|---|---|
| Secrets | `ANDROID_KEY_BASE64` | 自分で作った署名用の鍵（.jks）を、base64 にしたもの |
| Secrets | `ANDROID_KEY_PASSWORD`・`ANDROID_KEY_ALIAS` | その鍵を作ったときに、自分で決めたパスワードと、鍵の名前 |
| Secrets | `GOOGLE_SERVICES_JSON` | Firebase のプロジェクトの設定から落とす `google-services.json` の中身（通知に使う） |
| Secrets | `APPLE_DEVELOPMENT_TEAM` | Apple Developer のチームID（10文字） |
| Secrets | `APPLE_API_ISSUER`・`APPLE_API_KEY`・`APPLE_API_KEY_P8` | Mac 版と同じもの |

## 5. 運営のサーバー（中継・ライセンス）を置くとき（手順は `docs/setup/aws-cloud.md`）

| 種類 | 名前 | 値の取り方 |
|---|---|---|
| Variables | `CLOUD_DEPLOY_ROLE_ARN` | 配置用のロールのスタックの出力 `DeployRoleArn` |
| Variables | `CLOUD_AWS_REGION` | 置くリージョン（例：`ap-northeast-1`） |
| Variables | `CLOUD_REQUIRE_LICENSE`・`CLOUD_PADDLE_ENV`・`CLOUD_PLAN_PRICES` | 無くてもよい（手順書のとおり） |

- 通知（Apple・Google）と支払い（Paddle）の秘密の値は、GitHub には登録しない。AWS の SSM Parameter Store に、直接入れる。
- `cloud-deploy` は、手で動かしたときだけ動く。

## 6. やる順番

1. 「1」の設定を変える（組織の設定 → リポジトリの設定の順）。
2. 「2」の Secrets と Variables を入れる（`AUTOMATION_ENABLED` は、まだ入れない）。
3. Actions → agent-watch → Run workflow で、「動かす見張り」を `cli` にして1回動かし（キーを使わない）、成功するのを見る。
4. `AUTOMATION_ENABLED` に `true` を入れる。ここから、定期の見張りが動く。
5. Mac 版・スマホ版・運営のサーバーは、要るときに、「3」〜「5」を入れる。
