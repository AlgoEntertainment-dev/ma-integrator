# 調べたことの控え（2026-11-17）

「一般公開できる状態まで」の作業の前に、公式の文書で確かめたこと。決めたことは DECISIONS.md に書く。
ここは、その元になった事実の控え。**「未確認」と書いたものは、公式の文書では確かめられなかったこと。**

## 1. Google の検索（Grounding with Google Search）

- 規約（Gemini API 追加規約、2026-03-23 発効）：検索を使った返事は、**いっしょに返ってきた Search Suggestions と必ず並べて出す**。
  中身を変えない。あいだに別の画面をはさまない。どれを押したかを記録しない。出さない選択はできない。
- 見た目の決まり（Vertex AI の文書。Firebase の文書が、Gemini API にも当てはまると書いている）：
  返ってきたとおりに出す（色・字・形を変えない）。幅は、返事と同じ。押したら、**そのまま Google の検索結果のページへ**。
  返事を出しているあいだは、ずっと出しておく。
- `groundingMetadata.searchEntryPoint.renderedContent` は、HTML と CSS（Google の文書は「WebView で出す」とだけ書いている）。
  ダークモードは `prefers-color-scheme` で自動。スクリプトや外部の読み込みが無いこと、リンクの宛先の形は、未確認。
- 保存：返事の文章は2年まで保存してよい。Search Suggestions の保存は「法令を守るため」に限る、とある。
  一方で「返事を出すときは必ず並べて出す」ともある。**履歴を開き直したときにどうするかは、未確認。**
- 検索を使わなかった返事には `groundingMetadata` が無い。`searchEntryPoint` は「あれば」の項目。
- 料金（有料の枠）：
  - Gemini 3 以降：**検索の言葉1つごと**、1000 個で 14 ドル（空の言葉は数えない。月 5000 個まで無料）
  - Gemini 2.5 以前：**検索を使った呼び出し1回ごと**、1000 回で 35 ドル（1日 1500 回まで無料）
  - 請求の数を知らせる項目は無い。`webSearchQueries` の、空でない・重ならない言葉の数が、いちばん近い。

## 2. コーディングエージェント

### Claude Code の隔離
- 囲いが動くのは、macOS・Linux・**WSL2**。Windows そのものには無い。WSL1 は不可。Linux と WSL2 は `bubblewrap` と `socat` が要る。
- 囲いは、Bash のコマンドとその子だけを囲う（`claude` 本体は囲わない）。
- 確実に使うには `sandbox.enabled: true`・`failIfUnavailable: true`・`allowUnsandboxedCommands: false`。
- Windows のアプリから WSL の中で動かす：`wsl.exe -d <名前> --cd <場所> --exec <プログラム> 引数…`（`--exec` はシェルを通さない）。
  `--exec` ではログイン用の設定を読まないので、`~/.local/bin` は PATH に無いことがある（未確認）。
- 作業用のコピーは、WSL の中のファイルの場所（`/home/...`）に置くのがよい（`/mnt/c` は遅く、権限の扱いも違う）。
- 一覧：`wsl.exe -l -v`（出力は UTF-16。そのプロセスだけ `WSL_UTF8=1` にすると UTF-8）。
- 止め方：`wsl.exe` を止めても、Linux の側のプロセスが止まるかは、未確認。Linux の側で止める必要がある。
- ログインは、WSL の中と Windows で別（`~/.claude/.credentials.json`）。

### ログインしていないとき
- Claude Code：`Not logged in · Please run /login`。`-p` の中では `/login` は使えない。
  ターミナルで `claude` を起動して `/login`、または `claude auth login`。`claude auth status` は、ログイン済みなら 0 で終わる。
- Codex CLI：`codex login`（`codex login status` で確かめる）。
- Gemini CLI：保存してあるログインがあれば使う。無ければ、環境変数（`GEMINI_API_KEY` か Vertex）。

### 規約と名前
- Anthropic：
  - してはいけない：自分のアプリに Claude.ai のログインを持たせる、契約のログイン情報を集める・預かる・仲立ちする、利用料を代わりに払う・売る。
  - してよい：利用者が、**手を加えていない Claude Code に、自分の契約でログインして使う**こと（それを動かす製品も含む）。
  - 条件：Claude Code の実行ファイルに手を加えない。ログインの方法を取り除かない・制限しない。
  - 名前：「Claude Code を動かせる」と**文章で書く**のはよい。製品名・機能名・会社名・ロゴに、Claude Code や Anthropic の名前やロゴを使わない。提携しているように見せない。
- OpenAI（Codex CLI、Apache-2.0）：プログラムから使うときは API キーでの認証を勧めている。
  有料のアプリが、利用者の ChatGPT の契約でログインした `codex exec` を動かすことについては、公式の文書に書かれていない（未確認）。
- Google（Gemini CLI、Apache-2.0）：
  - 2026-06-18 から、個人の無料の枠と Google AI Pro / Ultra は、別のツール（Antigravity CLI、`agy`）に移った。
  - Gemini CLI のログイン（OAuth）を、**ほかのソフトから使うことは規約違反**と書かれている。支えられているのは、API キーか Vertex。
    公式の CLI を、ほかのアプリが起動することまで含むかは、書かれていない（未確認）。

## 3. 支払い・ストア・法律

> 0.6.53 で、ライセンスと支払いの仕組みは外した（全部の機能が無料）。下の「支払いの会社」と「特定商取引法に基づく表記」は、そのときに調べたことの控えとして残す（いまは使っていない）。

### 支払いの会社（売り手の代わりに税の手続きをする会社を優先）
| | Paddle Billing | Polar | Stripe Managed Payments | Lemon Squeezy | FastSpring |
|---|---|---|---|---|---|
| 税の手続きを代わりにする | する | する | する（日本の事業者の国内の売上は対象外） | — | する |
| 日本の個人 | 使える | 個人は未確認 | 未確認 | 新規受付を終了（2027-03-31 に終了） | 未確認 |
| 手数料 | 5% + 50¢ | 5% + 50¢、ほかに加算あり | Stripe の手数料 + 3.5% | — | 非公開 |
| 日本の消費税 | 対応 | 未確認 | 自分で行う | — | 未確認 |
| 円での販売 | できる | 未確認 | できる | — | 未確認 |
| 人数分・試用 | できる | できる（席の割り当てつき） | できる | — | 未確認 |
| 試験用の環境 | ある | ある | ある | — | ある |

- Paddle の Webhook の署名：ヘッダー `Paddle-Signature: ts=<秒>;h1=<16進>`。`ts + ":" + 本文そのまま` を HMAC-SHA256。
  主なイベント：`subscription.created` / `activated` / `updated` / `canceled` / `past_due` / `trialing`、`transaction.completed`、`adjustment.created`（返金）。
  申し込みに付けたデータ（`custom_data`）は、契約とその後の支払いに引き継がれる。
  支払いのページ：`POST /transactions` の返事の `checkout.url`。契約の管理：`POST /customers/{id}/portal-sessions`。

### スマホのアプリ（無料・アプリの中で買わせない）
- Apple（審査の指針、2026-10-16 版）：
  - 3.1.1「ライセンスキーなど、独自の仕組みで機能を開けてはいけない」。
  - 3.1.3(b)（ほかで買ったものを使える）は、同じものをアプリの中でも買えることが条件。3.1.3(f)（無料の単体アプリ）は、VoIP・クラウド保存・メール・Web ホスティングの付属アプリに限る。
  - いちばん近いのは 4.2.7（リモートデスクトップ）。利用者の持ち物のホストにつなぐ、契約の管理はホストの側で行う、が条件。
  - アプリの外の購入へ誘う文言・リンクは不可（米国以外）。
  - 2.1(a)：ログインが要るアプリは、審査用に試せる手段が要る。
- Google Play：「使うだけ」のアプリは、はっきり認められている。アプリの外の支払いへ誘う文言・リンクは不可。

### 特定商取引法に基づく表記
- 書くもの：価格、価格のほかに要る費用、支払いの時期と方法、提供の時期、申し込みの取り消し・解約、事業者の名前・住所・電話番号、動作環境、続けて契約する場合の条件。
- 最後の確認の画面（2022年の改正）：分量、価格、支払いの時期と方法、提供の時期、申し込みの期間、取り消し・解約。
- 続く契約は、目安の総額（6か月・12か月など）と、解約するまで続くことを書く。
- 個人は、住所と電話番号を「求めがあれば遅れずに知らせる」と書いて省ける（実際に知らせられることが条件）。
- 税の手続きを代わりにする会社を通すときに、誰が「販売業者」になるかは、消費者庁の文書では確かめられなかった（未確認。専門家に確かめる）。

## 4. Tauri・Apple・AWS

### Tauri のスマホ版
- Android：`tauri android init --ci` → `tauri android build --apk|--aab --ci`。署名は `gen/android/keystore.properties`（`password`・`keyAlias`・`storeFile`）と `build.gradle.kts` の書き足し。
- iOS：`tauri ios init --ci` → `tauri ios build --export-method app-store-connect --ci`。
  署名は `APPLE_API_ISSUER`・`APPLE_API_KEY`・`APPLE_API_KEY_PATH`（自動）か、`IOS_CERTIFICATE`・`IOS_CERTIFICATE_PASSWORD`・`IOS_MOBILE_PROVISION`（手動）。チームは `APPLE_DEVELOPMENT_TEAM`。
- `gen/` をリポジトリに入れるかどうかは、公式には書かれていない（未確認）。
- 遠隔の通知（APNs・FCM）：公式の通知のプラグインは、手元の通知だけ。端末のトークンは取れない。
  有志のプラグイン（`tauri-plugin-notifications` の `push-notifications` など）はあるが、出来は未確認。
- QR の読み取り：公式の `tauri-plugin-barcode-scanner`（スマホだけ）。`NSCameraUsageDescription` が要る。
- 2つめのアプリ：CLI は、動かした場所から設定を探す。`TAURI_APP_PATH`・`TAURI_FRONTEND_PATH` で場所を指定できる。

### Mac
- Touch ID：`objc2-local-authentication` の `LAContext`。`canEvaluatePolicy` → `evaluatePolicy(DeviceOwnerAuthentication)`。Mac では Info.plist の項目は要らない。
- 署名：`APPLE_CERTIFICATE`（base64 の .p12）・`APPLE_CERTIFICATE_PASSWORD`・`APPLE_SIGNING_IDENTITY`。
  公証：`APPLE_API_ISSUER`・`APPLE_API_KEY`・`APPLE_API_KEY_PATH`、または `APPLE_ID`・`APPLE_PASSWORD`・`APPLE_TEAM_ID`。
- 更新のファイル：`.app.tar.gz` と `.sig`。`latest.json` の名前は `darwin-aarch64`・`darwin-x86_64`・`windows-x86_64`。

### AWS
- API Gateway の WebSocket：1通 128KB まで（料金は 32KB ごと）、10分やり取りが無いと切れる、つなぎっぱなしは2時間まで。
  **バイナリは受け付けない**（文字で送る）。料金は、100万通で1ドル、つないでいる時間は100万分で 0.25 ドル。
- KMS：署名用の鍵は、Ed25519 が使える（`ECC_NIST_EDWARDS25519`・`ED25519_SHA_512`、2025-11 から）。鍵1つで月1ドル、署名は1万回で 0.15 ドル。（ライセンスの札の署名に使っていた。0.6.53 から、使っていない）
- GitHub Actions から AWS へ：OIDC（`token.actions.githubusercontent.com`、`sts.amazonaws.com`）。`cdk bootstrap` は、人が1回行う。
  2026-07-15 より後に作ったリポジトリは、`sub` の形が違う（`repo:ORG@ID/REPO@ID:...`）。
- 通知：APNs は HTTP/2 と ES256 の JWT（Node の標準機能で送れる）。FCM は HTTP v1（サービスアカウントの OAuth2）。

## 5. Antigravity CLI（`agy`）と、Gemini CLI のいま（追記で調べたこと）

この PC には `agy` も `gemini` も入っていないので、下は全部、公式の文書から（`agy --help` では確かめていない）。

- 入れ方：公式のスクリプトだけ（npm・Homebrew は無い）。macOS・Linux は `~/.local/bin/agy`、Windows は `%LOCALAPPDATA%\agy\bin`。版は `agy --version`。
- 画面を出さない動かし方：`agy -p "<指示>"`。指示は `-p` の値として渡す（標準入力は読まない）。
  終了コード：0＝成功、1＝モデルなどの指定の誤り、2＝指定のぶつかり、3＝エラーか時間切れ。
  端末なしで `-p` が止まったままになる、という報告が Windows で残っている（自分で時間を数えて止める必要がある）。
- 出力：`--output-format stream-json`。1行ずつの JSON で、種類は `event` に入る（Gemini CLI の `type` とは別の形）。
  - `init`：`cwd`・`tools`・`permission_mode`（`request-review` か `always-proceed`）
  - `step_update`：`conversation_id`・`step_type`（`agent_response`・`tool` など）・`text_delta`・`tool_name`・`tool_info{name,parameters,output,error}`
  - `result`：`conversation_id`・`status`（`SUCCESS`・`ERROR` など）・`response`・`error`・`num_turns`・`usage{input_tokens,output_tokens,...}`・`denied_actions`
  - 費用は知らせない（トークンの数だけ）。
- 許可：`--mode accept-edits|auto|plan`。1.5.7 から既定が `auto` になったので、`--mode accept-edits` をいつも付ける。
  確認が要る操作は、画面なしでは「断られて、先へ進む」。
  確認を全部飛ばす指定は `--dangerously-skip-permissions`（設定では `"toolPermission":"always-proceed"`）。**付けない。** 設定で有効になっていたら、`init` の `permission_mode` で分かる。
- 上限：`--print-timeout <時間>` だけ（回数・費用の上限は無い）。
- 続き：`--conversation <conversation_id>`。
- 隔離：`--sandbox`。macOS は Seatbelt、Linux は名前空間、Windows は AppContainer（Windows 11 24H2 の新しい版が要る）。使えないときは、黙って囲いなしで動く。ネットワークは既定で切れている。
- 作業場所の設定：`GEMINI.md`・`AGENTS.md`・`<作業場所>/.agents/` を読む。読ませない指定は、文書に無い。
- ログイン：`agy` を端末で起動すると、ブラウザで行う。API キー（設定の `"modelProvider":"gemini"` と `GEMINI_API_KEY`）か、gcloud の ADC（`AGY_ADC_AUTH=true`）でも使える。
  ログインしていないと、`authentication required` と出して、すぐ終わる。
- **規約：** 追加規約の第6項は「ほかのソフトからサービスを使うこと」を禁じていて、アカウントを止めることがある、としている。
  FAQ は「`agy -p` は、自分のスクリプトや CI のためのもの。個人向けのプランで、ほかのエージェントやアプリから `agy` を動かすことは、支えていない」と書き、
  ほかのアプリからは、AI Studio か Gemini Enterprise の API キーを使うよう勧めている。API キーや ADC なら問題ないかは、はっきりとは書かれていない（未確認）。
- Gemini CLI：いまも毎週更新されている（終わる日は決まっていない）。使えるのは、Gemini Code Assist の Standard / Enterprise、有料の API キー、Vertex AI。
  画面を出さない動かし方と、出力の形は、変わっていない。
