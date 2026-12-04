# MA Integrator ベータ版の手引き（0.8.48） / Beta guide (0.8.48)

<img src="../src-tauri/icons/128x128.png" width="64" height="64" alt="MA Integrator のアイコン / MA Integrator icon">

**MA Integrator**（Multi AI Integrator）。0.8.31 から、名前が「MA Integration」から変わりました（0.8.0 では「マルチAIチャット」から）。 / The app was renamed from "MA Integration" in 0.8.31 (and from "MultiAIChat" in 0.8.0).

- [日本語](#日本語)
- [English](#english)

---

## 日本語

ベータに参加していただき、ありがとうございます。この手引きは、ベータの参加者（開発者の方）のためのものです。くわしい説明は `docs/beta/`（入れ方・最初の設定・試してほしいこと・不具合の送り方・集める情報）にあります。

### 配るもの

- `MAIntegrator_x64-setup.exe`（[Releases](https://github.com/AlgoEntertainment-dev/ma-integrator/releases/latest) に置いています。Windows 10・11 の 64 ビット用。あなたのユーザーだけに入ります。管理者の権限は要りません）
- **署名がありません。** 入れるときに Windows の警告が出ます（下の「入れ方」）。
- **自動の更新はありません。** 新しい版は [Releases](https://github.com/AlgoEntertainment-dev/ma-integrator/releases) に置きます。新しいインストーラーを上から入れてください（会話・設定・キーは残ります）。
- **0.8.47 との違い：** Codex CLI と Antigravity CLI のモデルを選べるようにしました。そのアカウントでいま使えるモデルを、CLI 自身から取って候補に出します（新しいモデルが出れば、そのまま出ます）。Claude Code に fable、GitHub Copilot CLI に auto を足しました。API キーで動く Antigravity CLI の作業者は、既定のモデルのままです。
- **0.8.46 との違い（0.8.47 で）：** Antigravity CLI の作業者にも、このアプリの中継の MCP（内蔵ブラウザ・許したサーバーの道具など）を渡すようにしました。渡すのは中継だけで、agy に自分で登録した MCP は使えません。
- **0.8.45 との違い（0.8.46 で）：** 「⏰ 決まった時間」の予定を、会話ごとにいくつも（10 個まで）決められるようにしました。予定ごとに「その時間に、メールを読んで依頼に添える」をオンにすると、前の回から届いたメールを、送り主を問わず全部読んで（読むだけ・既読にしません）、依頼と一緒に AI に渡します。要るものを選んで対応するのは AI です。新しいメールが無い回は動かしません（変えられます）。同じ時刻の予定が2つあっても、15 分まで待って、順に送ります。「出来事で動かす」の「新しい Issue」「CI の失敗」は、GitHub でプログラムを作る人向けの機能で、使わないなら要りません（画面に説明を足しました）。
- **0.8.44 との違い（0.8.45 で）：** 人が見ていなくても、任せて動けるようにしました。「⏰ 決まった時間」の画面（名前は「自動で動かす」）に「出来事で動かす」のタブを足しました（決まった送り主からのメール・新しい Issue・CI の失敗を、5 分ごとに読むだけで確かめ、見つけたら、決めた依頼にその中身を添えて送ります）。自動で動いた回は、画面の上の「留守のあいだに」の帯と一覧で、状態・残りの作業・費用・あなたを待っているものを見られます。自動の回は、報告の前に終わっていないものを確かめ、失敗した作業を一度だけやり直し、報告から抜けた残りをアプリが足します。作業中の「いま伝える」で新しい頼みごとを書くと、マネージャーが、いまの作業を止めずに新しい作業として足します（続けて書いても落としません）。「⚙ 設定」→「道具とブラウザ」に「保管したログイン」を足しました（AI が内蔵ブラウザでログインするとき、アプリがパスワードを入れます。AI には見せません。メールで届くワンタイムのコードも、受け箱を入れておけば、アプリが読んで入れます）。ほかに：サービス（Gmail・Google カレンダー・Notion など）にボタンでつなぐ・PC にサインインしたら裏で起動する（既定はオフ）・小さな計画は承認を待たずに始める（既定はオフ）・入力欄の「毎朝 9 時に〜」から決まった時間を作る・サーバー版（Linux）を Releases に置く。
- **0.8.43 との違い（0.8.44 で）：** 「⏰ 決まった時間」に「計画を自動で承認する」を足しました（マネージャー型・並列の会話でだけ出ます。既定はオフ）。オンにすると、予約で動いた回は、計画ができたら、あなたを待たずに作業を始めます。予算と上限・確かめ・合格したものだけの取り込みは、いつもどおりです。
- **0.8.42 との違い（0.8.43 で）：** マネージャー型の「マネージャーの作業記録」で、計画・確かめ・レビューが、JSON のままではなく、読める形（作業ごとの指示と完成の条件、条件ごとの ✓✗ と根拠など）で出るようにしました。
- **0.8.41 との違い（0.8.42 で）：** 「API キー」のページで会社を探す欄から、「最初から」の札と点線の枠を外し、ほかのサービスと同じ形（✓ つき）にしました。
- **0.8.40 との違い（0.8.41 で）：** 入力欄の下の「記憶」「作業場所・予算」のボタンを、「ファイルを添付」と同じ形にして、そのすぐ横に並べました（前は、右の端に、違う形で離れていました）。
- **0.8.39 との違い（0.8.40 で）：** 「記憶」と「作業場所・予算」のボタンを、上の AI の帯の右の端から、入力欄の下（「ファイルを添付」の並び）へ移しました。押すと、入力欄の上に開きます。
- **0.8.38 との違い（0.8.39 で）：** 内蔵ブラウザは、いつも使えるようにしました（「使う」のチェックを無くしました。AI の作業者が使うのは、これまでどおり、計画で許したときだけです）。画像・音楽・3D・動画を作る会社の API キーの欄を、「画像・音楽・動画」のページから「API キー」のページへ移しました。「API キー」のページには、キーを登録した会社だけを出します（ほかの会社は、上の欄で名前を探して選ぶと出ます）。接続先を足すときの「モデルの名前」の欄は、モデルの一覧を出さないサービスのときだけ、「使うモデルの ID」として出します。
- **0.8.37 との違い（0.8.38 で）：** AI の席の「定額（CLI）」の欄に、同じ CLI が「読むだけで答える」と「作業者（ファイルを直す）」の2回出ていたのを、1回だけにしました。どちらで動くかは、席の役目で決まります（マネージャー型の「作業」の役目は、ファイルを直す作業者。ほかの役目は、読むだけ）。欄の下に、どちらで動くかを1行で出します。GitHub Copilot CLI は、手引きの「動くか試す」で、1回だけ「1+1は？」と聞いて、本当に動くかを確かめるようにしました（契約の枠を1回使います）。Copilot の設定や契約で CLI が使えないときは、そう知らせ、GitHub の Copilot の設定のページを開けます。ログインしてあって使える CLI は、緑の字で出します。
- **0.8.36 との違い（0.8.37 で）：** 接続先の名前から「（直接）」を外しました（「OpenAI」など）。設定の並びで、「CLI」を「API キー」より上にしました。Antigravity CLI のログインを、前もって確かめられるようにしました（公式の `agy models`）。GitHub Copilot CLI は、ログインを確かめるコマンドが無いので、手引きで「終わった」を押すと「ログインしました」と出るようにしました。
- **0.8.35 との違い（0.8.36 で）：** 設定の「CLI」と「コーディングエージェント」で「使う」を押すと、ログインまで順に案内します。ターミナルを開き（ログインは、あなたがします）、このアプリに戻ると、自動で確かめて「ログインできました」と出ます。API キーでログインしていたら、料金がかかると知らせます。Muse Code は、先に支払い方法の登録の案内が出ます。
- **0.8.34 との違い（0.8.35 で）：** Muse Code にログインしていないとき、AI の席の欄に「使えます」ではなく「ログインしていません」と出るようにしました。「ログインする」は、公式の `muse login` を開きます。Muse Code の CLI は、支払い方法を登録した Meta のアカウントが要ります。
- **0.8.33 との違い（0.8.34 で）：** 使っていなかったライセンスと支払いの仕組みを、アプリから消しました（0.8.29 から、全部の機能が無料です）。できることは変わりません。スマホからの遠隔操作も、そのまま使えます。
- **0.8.32 との違い（0.8.33 で）：** Muse Code にログインしていないとき、ほかのエラーではなく「ログインしていません」の案内（`muse login` の手順つき）が出るようにしました。開発の中身（公開用の写しを作るしくみ）も足しました。
- **0.8.31 との違い（0.8.32 で）：** お金と安全の見直しをしました。Grok Build・Muse Code の CLI は、定額で動くと言い切れないので、「定額か不明」と出し、自動では選びません。API キーで動いた CLI が料金を知らせないときは、0 ドルでなく「料金不明」と出します。1つの返事で画像などを何枚も頼んでも、予算を超えないようにしました。3D・動画などが、会社に受け付けられたあとに失敗したり止めたりしたときも、かかった額を数えます。作業者（コーディングエージェント）が、このアプリを操作する MCP を使えないようにし、アプリが動かす git に、秘密の環境変数を渡さないようにしました。
- **0.8.30 との違い（0.8.31 で）：** アプリの名前を「MA Integration」から「**MA Integrator**」に変えました。0.8.30 の上から入れると、前の名前の版は「インストールされているアプリ」から消え、スタートメニューのショートカットも新しい名前になります。会話・設定・キーは、そのまま使えます。API キーで動く CLI（Gemini CLI の作業者・API キーでログインした Claude Code など）は、「定額（CLI）」でなく「従量（API）」の欄に出し、「料金がかかります」と出すようにしました。自動で席を選ぶときは、定額と分かる CLI だけを選びます。
- **0.8.29 との違い（0.8.30 で）：** AI の席の欄を、左に項目名のある4行（名前・定額（CLI）・従量（API）・モデル）にしました。月額の契約で動く CLI は「定額（CLI）」、API キーで使うぶんだけ払うものは「従量（API）」から選びます。「契約で動く CLI」という呼び方は「CLI」にしました。＋で足す役割の名前を「作業」「レビュー」などに短くしました。会話の上の右の操作（使った量・横に並べる・決まった時間・文書と表・…）を、1つの枠の、印のついた同じ形のボタンにそろえました。
- **0.8.28 との違い（0.8.29 で）：** 有料のプランをやめ、全部の機能を無料にしました（設定の「プラン」のページは無くなりました）。上の札の「作業場所・予算」や「記憶」を押しても、札が左へずれなくなりました。Muse Code の答えが空になる不具合を直し、設定の Muse Code の欄に、サインイン・残りの量（muse usage）・増やし方を書きました。コーディングエージェントの「見つかったもの」に、登録済みと同じ種類（VS Code の Copilot など）が二重に出なくなりました。
- **0.8.27 との違い（0.8.28 で）：** AI の設定の欄で「Web 検索」にチェックを入れても、行が増えなくなりました（検索の料金は、同じ行に短く出ます。指を置くと、くわしい説明が出ます）。上の「＋」で AI を足すとき、役割を選べます（マネージャーの方式：作業・レビュー・指揮。話し合い・比較：ふつう・まとめ役）。
- **0.8.26 との違い（0.8.27 で）：** 設定の左の一覧を「基本」「AI とつなぐ」「できること」「アプリ」の4つに分けました。「API キー」のページは、いちばん上で接続先を名前で探せます（最初から入っている OpenRouter・OpenAI なども、足せるサービスも）。その下が「接続先とキー」、いちばん下が「キーの守り方」です。音楽・3D・画像の道具だけに使う会社のキーは、「画像・音楽・動画」のページへ移しました。
- **0.8.25 との違い（0.8.26 で）：** 「自分で足した接続先」で、世の中の AI のサービス（約 300）を名前で探せるようになりました。Azure・Amazon Bedrock・Cohere・DeepInfra・Venice なども入っています。OpenAI と同じ形に加えて、Anthropic と同じ形の API も使えます。URL にアカウントの部分があるサービス（Azure など）は、その部分を入れる欄が出ます。モデルの一覧を出さないサービスは、モデルの名前を入れれば使えます。同梱の一覧に単価があるモデルは、料金を数え、予算の上限も効きます。
- **0.8.24 との違い（0.8.25 で）：** 一覧に無い AI のサービスも、自分で足せるようになりました。「設定」→「API キー」→「自分で足した接続先」で、サービスの名前で探して選ぶか（Groq・Mistral・Together・Cerebras・Moonshot・Hugging Face・SambaNova・Novita・Ollama・LM Studio）、URL を入れ、キーを貼って「足して確かめる」を押します。OpenAI と同じ形の API を出しているサービスなら使えます。料金が分からないので、予算の上限は効きません（そのサービスの管理画面で上限を付けてください）。
- **0.8.23 との違い（0.8.24 で）：** 「設定」の CLI の欄で「入れる」を押したあと、Muse Code と Grok Build が「入っていません」のままになることがあったのを直しました。入れ終わるまで（10 分まで）、アプリに戻るたびと 20 秒ごとに探し直します。
- **0.8.22 との違い（0.8.23 で）：** 左下の「⇄ つなぎ先：この PC」をまた出しました。「SSH で、別の PC のエンジンにつなぐ」で、自分のサーバーや家のデスクトップで動かしているサーバー版に、SSH でつなげます。この PC の ssh を新しいターミナルで動かし（パスワードなどは、そのターミナルで入れます）、両方の PC の中どうしをつなぐ道を作ります。外から入れる口は開けません。手順は docs/setup/server.md の「5-2」。
- **0.8.21 との違い（0.8.22 で）：** 仕事の流れを、ほかの会話からも見やすくしました。
  - 左の一覧の上に「あなたを待っています」が出ます。全部の会話から、計画の承認・判断・道具の承認・取り込むか・PR の CI の失敗・直したものを PR に送る・止まったもの、を集めます。押すと、その会話を開きます。
  - 会話を「⏸ 後回し」「✓ 片づける」で、一覧の下にたためます。PR がマージされた・閉じられた会話は、自動で「片づけた」へ移ります。その会話で送ると、ふだんの一覧に戻ります。GitHub の Issue から始めた会話には、題名の横に「#番号」が出ます。
  - 「⏰ 決まった時間」で、時刻をいくつも決められます（「3 時間ごと」のように並べることもできます）。送る先を「毎回、新しい会話」にもできます。回の履歴が見られ、「今すぐ動かす」で1回動かせます。
  - PR の欄に「CI が失敗したら、自動でこの作業者に直してもらう」を足しました（1〜3 回まで）。渡すのは、失敗したチェックだけです。PR に送り直すのは、今までどおりあなたです。
- **0.8.20 との違い（0.8.21 で）：** 「⚙ 設定」→「契約で動く CLI」で、入っていない CLI（Claude Code・Codex CLI・Antigravity CLI・Gemini CLI・GitHub Copilot CLI・Grok Build・Muse Code・Kiro CLI）に「入れる」ボタンを付けました。押すと、各社の公式の入れ方のコマンドを見せて確かめ、新しいターミナルで動かします。入れ終わってアプリに戻ると、探し直します。入れたのに「入っていません」と出るときは、下の「確かめ直す」で探し直せます。アプリを開いたあとに入れた CLI も、開き直さずに見つかるようにしました。Antigravity CLI が入っているのに見つからないことがあったのも直しました（版を確かめるときに、自動の更新が始まらないようにしました）。
- **0.8.19 との違い（0.8.20 で）：** 「⚙ 設定」→「外のサービス（MCP）」に「ほかの AI から操作する」を足しました。「使う」を入れると、Claude Code などの AI から、MCP で、このアプリの会話を読む・新しく作る・送る・止める・返事を待つことができます（最初は切ってあります）。この PC の中だけで待ち受け、合言葉が要ります。「Claude Code に足すコマンドを写す」で写したコマンドをターミナルで動かすと、つながります。計画や道具の承認は、今までどおりアプリの画面でします。Claude Duet など、クラウドで動く AI からは、まだつなげません。
- **0.8.18 との違い（0.8.19 で）：** 会話の上の「方式」（0.8.18 までの「進め方」）の欄を作り直しました。札にマウスを乗せると開き、離れると閉じます。左に6つの方式、右に説明と設定が並び、方式を選び直しても、欄の大きさや行の位置が変わりません。左の「＋ 新しい会話」「⚙ 設定」は、印を除いた字を真ん中にしました。スマホとつなぐしくみはまだ使えないので、「⇄ この PC」のボタンは出さないようにしました。新しいモデルのお知らせの「見た」は「確認した」になりました。
- **0.8.17 との違い（0.8.18 で）：** 画面の言葉を、ふつうの日本語に直しました。「席」という言い方をやめ、「AI」と書くようにしました（例：「席を追加」→「AI を足す」、最初の名前「席1」→「AI 1」、「席にする…」→「使う…」）。設定の「契約で動く席」は「契約で動く CLI」になりました。動きは変わりません。前に付いた「席1」などの名前も、そのまま使えます。Muse Code の「ログインする」は、`muse` を起動して開くようにしました（公式の文書に `muse login` が無かったため。前に起動したことがあれば、画面の中で `/login` と打ちます）。
- **0.8.16 との違い（0.8.17 で）：** 左の会話の一覧で、題名の前に様子の印を出すようにしました（▲ あなたの答えを待っている・● 動いている・✓ 終わった・■ 止まった）。ほかの会話がいまどうなっているかが、一覧から分かります。✓ と ■ は、その会話を開くと消えます。
- **0.8.15 との違い（0.8.16 で）：** AI が動いているあいだも、入力欄に書けるようにしました。「終わったら送る」（Ctrl+Enter）で、いまの作業が終わったら順に送ります。「いま伝える」では、マネージャー型ならマネージャーが受け取って作業者に伝えるかを決め、ふつうの会話なら、いまの返事を止めてすぐ送ります。返事の下に、かかった時間と、AI が変えたファイルの数と行を出します。左の一覧の下に、Claude Code・Codex CLI が知らせてきた契約の残りを出します（ログインの情報は読みません）。モデルを選んだことが無ければ、新しい会話は、ログインしてある CLI ですぐ話せる状態で始まります。
- **0.8.14 との違い（0.8.15 で）：** 作業中のコーディングエージェント（Claude Code・Codex CLI）を、途中から、あなたがターミナルで引き継げるようにしました。席のタブの「ターミナルで引き継ぐ」を押すと、その作業者を止めて、アプリの中のターミナルで、その会話の続き（`claude --resume`・`codex resume`）を開きます。あなたが直接やりとりして、ターミナルの CLI を終えたら「AI に戻す」（一言を添えられます）を押すと、AI が、作業用のコピーのいまの状態から続けます。CLI は、あなたのふだんのログインで動きます（アプリのキーは渡しません）。PC のアプリだけで、スマホからは使えません。「区切りで伝える」「今すぐ割り込む」は、今までどおりです。
- **0.8.13 との違い（0.8.14 で）：** Grok Build（xAI）と Muse Code（Meta）を、設定なしで「契約で動く席」にできるようにしました。`grok login`・`muse login` でログインしてあれば、Claude Code などと同じに、席の候補に出ます（0.8.13 までは、「自分の判断で席にできるもの」で、注意を読んでオンにしたときだけでした）。どちらも読むだけで動きます。ログインで動いたときに、契約の枠になるのか、API の料金になるのかは、各社が公式に書いていません。Muse Code は、お住まいの地域で使えないことがあります。「自分の判断で席にできるもの」は、Gemini CLI と Kiro CLI だけになりました。
- **0.8.12 との違い（0.8.13 で）：** 「契約で動く CLI」に、GitHub Copilot CLI を足しました（`copilot login` でログインしてあれば、設定なしで席にできます。読むだけで動き、ファイルの書き換え・コマンド・Web を断ります）。Kiro CLI（AWS）も、「自分の判断で席にできるもの」に足しました（最初はオフ。Kiro の規約に当たるおそれがあるので、「席にする…」で注意を読んでからオンにします）。どちらも、席（読むだけで答える役）にだけ使い、コーディングエージェント（作業者）にはしません。Muse Code を「席にする」でオンにしても、席の候補に出なかったのを直しました。
- **0.8.11 との違い（0.8.12 で）：** 「⚙ 設定」を、左の項目の一覧（一般・契約で動く CLI・API キー・コーディングエージェント・道具とブラウザ・予算と上限 など）で分けました。押した項目だけが右に出ます（前の「詳しい設定」は、なくしました）。「契約で動く CLI」では、見つかった CLI（Claude Code など）を、その行の「使う」で、そのまま登録できます。
- **0.8.10 との違い（0.8.11 で）：** 会話の「⏰ 決まった時間」（予約の実行）で、Antigravity CLI の席がある会話も、動くようにしました（0.8.10 までは、飛ばしていました）。飛ばすのは、Gemini CLI の席がある会話だけです（規約違反のおそれがあるため）。Grok Build・Muse Code の席は、今までどおり動きます。
- **0.8.9 との違い（0.8.10 で）：** Antigravity CLI を、Claude Code などと同じ「契約で動く席」にしました。登録してあれば、設定なしで席にできます（一覧には「使えます（ログインは、呼んだときに確かめます）」と出ます。ログインは、ターミナルで「agy」）。作業者の Antigravity CLI も、ふだんは、あなたの Google の契約のログインで動きます（0.8.9 の「契約のログインで動かす」の設定は、なくしました）。API キーで動かしたいときは、「⚙ 設定」→「コーディングエージェント」の「Antigravity CLI の作業者を、API キーで動かす」をオンにしてください。上限に達しても、有料の AI クレジットは使いません。Gemini CLI は、今までどおりです。
- **0.8.8 との違い（0.8.9 で）：** 「⚙ 設定」→「コーディングエージェント」に、「Antigravity CLI の作業者を、契約のログインで動かす」を足しました（最初はオフ。オンにするときに説明が出ます）。オンにすると、作業者の Antigravity CLI が、API キーなしで、あなたが agy でログインしてある Google の契約（Google AI Pro・Ultra など）の枠で動きます（今の Antigravity の規約で許されている使い方）。上限に達しても、有料の AI クレジットは使いません。見張りと、使ってよいコマンドの決まりは、API キーのときと同じです。Gemini CLI の作業者は、今までどおり API キーだけです。
- **0.8.7 との違い（0.8.8 で）：** Google の Antigravity の規約が 2026年12月1日ごろに変わり、改造しない Antigravity CLI を、ほかのアプリから画面なしで動かすことが、はっきり許されました（違反と見なされても、止められるのは Antigravity だけ）。そのため、「契約で動く席」の Antigravity CLI の行の注意を「今の規約で許されている使い方」に変えました（最初はオフのまま。「席にする…」で、くわしい説明が出ます）。Antigravity の席は、契約の上限に達しても、買い足しの AI クレジット（有料）を使いません（上限に達したら止まります）。**Gemini CLI の規約は変わっていないので、今までどおり「規約違反のおそれ」です。**
- **0.8.6 との違い（0.8.7 で）：** 「⚙ 設定」の席の動かし方を、「契約で動かす」と「APIキーで動かす」のタブに分けました。Antigravity CLI・Gemini CLI・Grok Build・Muse Code は、「契約で動く席」の一覧の行（「自分の判断で席にできるもの」）に並べ、「席にする…」を押すと、規約の警告が出ます（「OK」を押したときだけ、オンになります）。Antigravity CLI と Gemini CLI は、1つずつ選べるようになりました（前の版で「Google の CLI を席にする」にチェックを入れてあった人は、2つともオンのままです）。
- **0.8.5 との違い（0.8.6 で）：** Grok Build（xAI）と Muse Code（Meta）を、あなたのログインのまま「契約で動く席」にできるようにした（**既定はオフ**）。「⚙ 設定」→「よく使う設定」→「契約で動く席」の下の「Grok Build・Muse Code を、ログインのまま席にする」で、それぞれオンにします。xAI と Meta は、ほかのアプリから個人のログインで動かしてよいか、契約の枠になるのか API の料金がかかるのかを、公式に書いていません。オンにするとき・席に座らせるときに確かめ、席には「規約は未確認」と出ます。席では、読むだけで動きます（ファイルの書き換え・コマンド・Web を断ります）。CLI の入れ方とログインは、あなたがターミナルで行います。開発者の PC に CLI が無いため、本物ではまだ動かしていません。
- **0.8.4 との違い（0.8.5 で）：** GitHub の Issue から始めるところを、2つ直した。(1) 「⚙ 設定」→「外のサービス（MCP）」の「＋ GitHub」は、ログインではなく、GitHub で作ったトークン（Developer settings → Fine-grained tokens）を貼る形にした（GitHub は、ログインのボタンでのつなぎ方を受け付けないため。公開のリポジトリを読むだけなら、権限を足さなくてよい）。(2) 本文の長い Issue が多いと、一覧の答えが長すぎて切れ、「開いている Issue はありません」とまちがって出ていた。件数を減らして頼み直すようにした（読めなければ「読めませんでした」と出す）。
- **0.8.3 との違い（0.8.4 で）：** 4つ足した。(1) **デザインの選び取り**：入力欄の下の「🎯 ページの部品を選ぶ」で、内蔵ブラウザのあなたのタブのページの部品をクリックすると、その部品の HTML・見た目などが入力欄に入る（送るのは、あなたが見てから。Esc でやめる）。「右半分に並べる」で、アプリとブラウザの窓を左右に並べる。(2) **GitHub の Issue から始める**：作業場所のリポジトリの、開いている Issue を選ぶと、中身が入力欄に入る（GitHub の MCP のサーバーで `list_issues`・`issue_read` をオンにする。PR の本文には `Refs #番号` が入る）。(3) **横に並べる**：会話の上の「⫿ 横に並べる」で、ターミナル・文書と表・差分とログを、会話の右に重ねずに出す。(4) **決まった時間に動かす**：会話の上の「⏰ 決まった時間」で、時刻・曜日・依頼を決めると、その時刻に、その依頼を送る（アプリが動いているときだけ。Google の CLI の席がある会話は動かさない。予算と上限は、いつもどおり）。
- **0.8.2 との違い（0.8.3 で）：** 「⚙ 設定」→「契約で動く席」の下に、「Google の CLI を、Google のログインのまま席にする（規約違反のおそれ）」を足した（**最初はオフ**）。オンにすると、登録してある Antigravity CLI・Gemini CLI を、あなたの Google のログイン（Google AI Pro・Ultra など）のまま、席にできる（読むだけで動かす）。**Google の規約は、個人の契約のログインのまま、ほかのアプリから動かすことを認めていません（アカウントを止めることがある、と書いています）。** オンにするときと、席に座らせるときに、確かめの画面が出る。席には、いつも「規約違反のおそれ」と出る。自動では選ばない。作業者（コーディングエージェント）の Google の CLI は、今までどおり API キーだけで動く。
- **0.8.1 との違い（0.8.2 で）：** アプリの窓が、開いたときに、画面の使える広さ（タスクバーを除く）に収まり、真ん中に出るようになった。小さい画面や、文字を大きくしている PC（125%・150% など）では、前は窓の下が画面からはみ出して切れていたため。広い画面では、前と同じ大きさ。内蔵ブラウザの窓と、開いたものの窓も同じ。
- **0.8.0 との違い（0.8.1 で）：** アプリを入れる場所が `%LOCALAPPDATA%\Programs\MA Integration`（Windows の、あなた用のアプリの場所）になった。PC によっては、前の場所（`%LOCALAPPDATA%\MA Integration`）だと、デスクトップのショートカットのアイコンが、白い仮の絵になっていたため。0.8.0 の上から入れると、前の場所のプログラムを消し、スタートメニュー・デスクトップ・タスクバーのピン留めのショートカットを、新しい場所に向け直す（会話・設定などのデータは、別の場所にあるので、そのまま）。
- **0.7.12 との違い（0.8.0 で）：** 名前が「**MA Integration**」（Multi AI Integration の略。前の名前は「マルチAIチャット」）になり、アイコンが新しくなった（窓・タスクバー・スタートメニュー・インストーラー・「インストールされているアプリ」・設定の「このアプリについて」）。データの置き場所の名前（識別子）も変わったので、新しい版を初めて起動したときに、前の版の会話・設定・実行の記録・作業ノート・内蔵ブラウザのログイン・キーなどを、新しい置き場所に引き継ぐ（数秒かかることがある。終わったら1回だけ「引き継ぎました」と出る）。前のデータは消さずに残すので、消すかは「⚙ 設定」→「このアプリについて」の「前のデータを消す」で決める。前の版（MultiAIChat）の上から入れると、前の版は「インストールされているアプリ」とスタートメニューから消え、MA Integration だけが残る（前のデータは消えない）。タスクバーに前の版をピン留めしていたときは、外して、MA Integration をピン留めし直す。
- **0.7.11 との違い（0.7.12 で）：** ターミナルが、ふつうのターミナルと同じに、シェルの自分用の設定（PowerShell のプロファイル・`.bashrc` など）を読んで起動するようになった（別名・PATH の足し分が使える）。欄の上の「自分の設定を読む」を外すと、読まずに起動する。
- **0.7.10 との違い（0.7.11 で）：** 会話の上の「ターミナル」が、ふつうのターミナルと同じに動くようになった（Windows は ConPTY の疑似端末。色・vim などの画面・`npm init` のような対話・Ctrl+C・窓の大きさの変更が使える。選んで Ctrl+C でコピー、Ctrl+V で貼り付け）。AI が「止めました」「開きました」「戻しました」と答えても、アプリが本当の様子を確かめ、食い違えば「まだ動いています」のような1行を出して、AI にも伝える（API キーの席は、その場で AI が止める道具を呼び直せる）。
- **0.7.9 との違い（0.7.10 で）：** 開いたものの「止める」ボタンと箱をやめた。止めるのは、チャットの「止めて」・開いた窓を閉じる・しばらく使わないと止まる、の3つ（頼まずに止まったときは、会話に1行出る）。作業用のコピーごとに、準備の台本・写すファイル（git に入らない設定など。`.env` などの秘密らしいファイルは写さない）・片づけの台本を決められる（作業場所の `.multiaichat/workspace.json` で共有もでき、中身を確かめてから使う）。作業ごとに重ならないポート（41000 から 10 個ずつ）を `PORT` で渡すので、並べた作業の開発サーバーがぶつからない。発言の「ここまで戻す」で、会話とエージェントのファイルを、その時点に戻せる（「戻すのをやめる」で元に戻る。チャットで「戻して」でも）。作業のカードから、その作業だけを戻すこともできる。会話の上の「ターミナル」で、作業場所・作業用のコピーの中にターミナルを開ける（AI には出力を見せない。「会話に貼る」で、伏せて入力の欄に入れる）。会話の上の費用のボタンで「使った量と費用」：席ごとのコンテキスト・契約の枠（公式の CLI が知らせたときだけ。無ければ「分からない」）・会話・モデル・日ごとの費用と CSV。
- **0.7.8 との違い（0.7.9 で）：** 実行のカードの開くボタンと、終わったときに自動で開く動きをやめた。開くのは、チャットで「開いて」と頼んだときだけ（カードに「チャットで「開いて」と頼むと開けます」と出る）。ゲーム以外も開ける：Web のものはアプリの別の窓、1つのファイル（画像・3D・PDF・動画・Markdown など）は、この PC の既定のアプリで開く（「その PDF を開いて」）。決められないときは、AI が候補と「フォルダで開く」を出して聞く。開くアプリが無い種類は、開かずにそう答える。画面の言葉から、ゲーム向けの言葉をやめた（「開く」「動かして確かめる」）。前の版の設定・会話・実行の記録は、そのまま読める。
- **0.7.7 との違い（0.7.8 で）：** チャットで頼めば、作ったものを開ける。作業場所のある会話で「開いて」「さっきの見せて」と書くと、AI が、いちばん新しい成果（無ければ作業場所）を、この PC の中だけで動かして、アプリの別の窓で開く。「止めて」「閉じて」で止まる。「フォルダ開いて」でエクスプローラー、「VS Code で開いて」で VS Code。API キーの席・契約の Claude Code と Codex の席・マネージャー型で使える。どれを開くか決められないときは、AI が聞く。初めての作業場所では、同意のカードが出る。開いたら、AI の返事の下に「開きました（場所・URL）」と1行出る。
- **0.7.6 との違い（0.7.7 で）：** 上限に「無制限」を選べる：差し戻し（合格するまで）・予算・エージェントの時間と回数・CLI の回数と時間・道具の回数。「⚙ 設定」と、会話ごとの作業の画面で選べる。承認の画面に、無制限の項目が出る。無制限でも止めないが、同じ条件で 3 回続けて不合格になったとき・予算が無制限で費用が大きく増えたときは、画面の上とスマホに「確かめてほしいこと」を知らせる（止めるかはあなたが決める）。前の作業が作った大きいファイル（50MB より大きい 3D など）を、後の作業に渡す。作業者は、書き出しで選べるなら 50MB より小さくなる設定を選ぶ。向きごとの絵（正面・左・後ろ・右）の確認で、正しい絵を差し戻しにくくした。作業者は、分からない数（費用・クレジット）を推測や 0 で書かない。
- **0.7.5 との違い（0.7.6 で）：** マネージャー型・並列の実行が最後まで合格したら、アプリが自動で取り込む（設定と会話ごとに切れる。既定はオン。カードと画面の上の知らせに「取り込みました」と「取り消す」。条件を満たさないときは、理由を出して人に任せる。送る・PR にするは自動ではしない）。内蔵ブラウザの帯：計画で開くと決めたサイトのページからの送信は、聞かずに通す（保存先などの別のドメインも）。広告・計測は黙って止める。聞くのは、お金・共有や公開や削除・ログインやアカウント・計画に無いサイトだけ。通した・止めた送信は、作業の記録に数を残す。API キーの席の内蔵ブラウザの費用を下げた（古い画面の写しを送り直さない）。ブラウザの作業は、契約のエージェントがいればそちらに任せる。「Gemini で絵」は Gemini の画像のモデルを使う。外のサイトを使う作業の時間の上限は 60 分より短くしない。
- **0.7.4 との違い（0.7.5 で）：** 内蔵ブラウザで、サイトが開くログインの窓（Google でログインなど）が、別の窓で開くようになった（前は白いまま止まった）。設定が同時に保存されると、設定のファイルが壊れることがあったのを直した。承認の画面で、API キーのチャットの席の作業にも、開くサイトと Tripo のサイトの注意を出す。チャットの席が落とした 3D を、計画の置く場所に置く。
- **0.7.3 との違い（0.7.4 で）：** Tripo のキーが無くても、3D は内蔵ブラウザで Tripo のサイトを使う作業になる（承認の画面に「サイトのクレジットを使う・サイトの決まりを守るのは利用者」と出る）。API キーのチャットの席も、作業ごとの置き場所から絵を上げて、落としたファイルを次の作業・確認・取り込みに渡せる。Gemini の画像は、置く場所が .png なら PNG にして置く。画像の料金の見込みを、正しい単価で出す。Gemini CLI の作業者に、利用者の ~/.env を読ませない。
- **0.7.2 との違い（0.7.3 で）：** マネージャー型で、エージェントの作業者（Claude Code・Codex・Gemini CLI など）が、アプリに登録したキーで、画像・3Dモデル・曲・動画を作れる（承認の画面に数と額が出て、承認した額まで）。元の画像が無い 3D は「Gemini で正面と向きごとの絵 → Tripo で 3D」の流れになる。API キーのチャットの席も、計画で許した作業だけ、内蔵ブラウザを使える（画面の写しを読めるモデルだけ）。Gemini CLI にも MCP（中継）を渡せる。
- Google AI Pro・Ultra の人は、毎月の Google Cloud のクレジットで Gemini の API の代金を払える（AI Studio でキーを作る）。
- **0.7.1 との違い（0.7.2 で）：** 画面の一部が失敗しても、アプリ全体が白くならない（その部分だけ「表示できませんでした」と出て、ほかはそのまま使える。表示できなかった会話は、次の起動で自動では開かない）。形の壊れた会話のファイルも、読めるところだけ出す。設定の「不具合の報告」に「報告用の情報を写す」ボタン。
- **0.7.0 との違い（0.7.1 で）：** はじめての画面の直し（最初の依頼で席の欄を閉じる・契約の CLI の席に「契約の枠で動く」と出す）、設定の「データの大きさ」と「古い実行の記録を消す」、会話を消すとその実行の記録も消す、開いた差分・出力・画像の控えに上限を付けた、内蔵ブラウザの press で、くり返しの毎回で押したまま写せる。
- Mac・Linux の版はありません。

### 1. 入れ方

1. [Releases](https://github.com/AlgoEntertainment-dev/ma-integrator/releases/latest) から、`MAIntegrator_x64-setup.exe` を保存します。ほかの場所で手に入れたファイルは、実行しないでください。ブラウザが「一般的にダウンロードされていません」と出したら、「保存」（Edge は「…」→「保存」→「保持する」）を選びます。
2. ダブルクリックすると、青い画面「**Windows によって PC が保護されました**」が出ます。署名を付けていないためです。
   1. 「**詳細情報**」を押します。
   2. 「アプリ：MAIntegrator_x64-setup.exe」「発行元：不明な発行元」と出ます。ファイル名が合っているかを確かめます。
   3. 「**実行**」を押します。
3. 「次へ」→「インストール」→「完了」。スタートメニューの「**MA Integrator**」から起動します。

> 「詳細情報」が出ない PC（会社の PC など）では、署名の無いアプリを止める設定になっています。その PC では試せません。
> **管理者として実行しないでください。** 管理者の権限で動いているあいだは、コーディングエージェントを起動しません（安全のため）。

### 2. 最初にすること

はじめて起動すると、入力欄の上に「**まだ、使える AI がありません**」と出ます。次のどちらか1つをします。

**A：CLI の契約で使う（API キーは要りません）**

1. Claude Code か Codex CLI（ほかに OpenCode・Cursor CLI）を、各社の公式の手順で入れて、ターミナルでログインします。アプリの「⚙ 設定」→「契約で動く席」に、各社の公式の入れ方へのボタンがあります。**このアプリは、CLI を入れません。ログインの情報にも触れません。**
2. アプリの「⚙ 設定」→「契約で動く席」→「**確かめ直す**」を押します。「ログイン済み」と出れば使えます。
3. 新しい会話を作ると、最初の席が、その CLI になります。ドルの料金はかからず、各社の月額の契約の枠の中で動きます（1回の実行での回数と時間の上限で止めます）。

**B：API キーで使う**

1. **このアプリ専用のキーを作り、各社の管理画面で利用上限を付けてください。** 迷ったら、OpenRouter のキー1つで、各社のモデルを使えます。
2. 「⚙ 設定」→「API キー」で、キーを貼り付けて「登録して確認」を押します。キーは Windows の資格情報マネージャーにだけ保存します（画面には末尾4文字だけ）。
3. 料金は、あなたに提供元から請求されます。会話ごとに予算の上限を決められます（「⚙ 作業場所・予算」）。

コーディングエージェント（Claude Code・Codex CLI などに、ファイルを書き換えさせる）を使うときは、「⚙ 設定」→「コーディングエージェント」→「この PC から探す」で登録します。**git が要ります。**

### 3. 試してほしいこと

かならず、**試し用に新しく作ったフォルダ（git のリポジトリ）**で試してください。大事なリポジトリや仕事のデータでは試さないでください。

1. **1対1の相談**：CLI の席か、キーの席で、ふつうに質問する。
2. **マネージャー型**：「進め方」を「マネージャー」にして、作業者にコーディングエージェント（Codex CLI など）を置き、小さな Web のページやアプリを作ってもらう。計画を承認 → 作業 → 確かめ → 取り込む（または「捨てる」）まで。
3. **差分へのコメントで差し戻す**：できあがりの「差分を見る」で、行にコメントを付けて「コメントを付けて差し戻す」。
4. **作ったものを開く**：チャットで「開いて」と頼んで、作ったページ・画像・PDF などを、この PC で開いて、見て・さわる。
5. **内蔵ブラウザ**：AI に、作ったもの（Web のページ・アプリ）を内蔵ブラウザで動かして確かめてもらう（AI が使うのは、計画で許したときだけです。矢印キー・Shift・押し続けるなども試せます）。
6. **画面の英語**：「⚙ 設定」→「画面の言葉（Language）」で English に切り替えて、同じことをする。

気づいたことは、小さなことでも[Issues](https://github.com/AlgoEntertainment-dev/ma-integrator/issues) に送ってください（公開されます。キー・個人の情報は書かないでください）（書いてほしいことの見本は `docs/beta/4-report.md`）。
「⚙ 設定」→「不具合の報告」の「報告用の情報を写す」ボタン（画面の一部が「表示できませんでした」になったときは、そこにも出ます）で写したものを、貼ってください（アプリの版・OS の版・画面の言葉・最後のエラー・CLI の版だけが入ります。どこにも送られません）。

### 4. 分かっている弱点

- 署名がないため、入れるときに警告が出ます。自動の更新もありません。
- **CLI の席は、その CLI の、あなたの設定を読みます。** たとえば Claude Code は、あなたの `~/.claude/CLAUDE.md` に「日本語で答える」と書いてあれば、英語で頼んでも日本語で答えます。
- CLI を探すのは、起動のときと「確かめ直す」を押したときだけです。アプリを開いたまま CLI を入れたときは、「確かめ直す」を押してください。
- スマホからつなぐ（中継）・通知・自動の更新は、このベータでは**まだ用意していません**（画面には「まだ設定されていません」と出ます）。
- 新しいエージェント（OpenCode・Cursor CLI・DeepSeek Harness・Grok Build・Muse Code）は、本物のツールでは、まだ確かめていません。
- メモリ：何もしていないとき、アプリ全体で 600MB 前後を使います（そのうち、Windows が実際に取っておくのは 300〜450MB ほど。会話が多く長いほど、また長く使うほど、少しずつ増えます。気になるときは、アプリを起動し直してください）。内蔵ブラウザを開いているあいだは約 350〜400MB、動いている CLI は1つにつき 50〜400MB が足されます（内蔵ブラウザは、タブを全部閉じると、すぐ手放します）。
- 管理者の権限で動かすと、コーディングエージェントは動きません。
- GitHub への push は、約 104.9MB（GitHub の決まりの 100MiB）を超えるファイルがあると、その前に止めます。

### 5. データの場所と消し方

| もの | 場所 |
|---|---|
| 会話・設定・記憶・ログ・内蔵ブラウザのデータ（ログイン） | `%APPDATA%\com.algoentertainment.maintegration` |
| アプリの画面のデータ（WebView2） | `%LOCALAPPDATA%\com.algoentertainment.maintegration` |
| エージェントの作業用のコピー（残っていれば） | `%USERPROFILE%\.multiaichat-worktrees` |
| API キー | Windows の資格情報マネージャー（名前に `com.algoentertainment.maintegration` が付いたもの） |
| アプリ本体 | `%LOCALAPPDATA%\Programs\MA Integrator`（0.8.30 までは `%LOCALAPPDATA%\Programs\MA Integration`。0.8.31 を入れると、そこは消える） |
| 前の版（マルチAIチャット）のデータ（引き継いだあとも残る） | `%APPDATA%\com.multiaichat.desktop`・`%LOCALAPPDATA%\com.multiaichat.desktop`・資格情報マネージャーの `com.multiaichat.desktop` が付いたもの。「⚙ 設定」→「このアプリについて」の「前のデータを消す」で消せる |

**消し方**

1. 先にアプリの「⚙ 設定」→「API キー」で、各キーの「削除」を押します（資格情報マネージャーからも消えます）。
2. Windows の「設定」→「アプリ」→「インストールされているアプリ」→「MA Integrator」→「…」→「アンインストール」。
3. データも消したいときは、アンインストールの画面で「アプリのデータを消す」の欄を選ぶか、上の表のフォルダを、エクスプローラーのアドレス欄に貼り付けて開き、フォルダごと消します。

「⚙ 設定」→「データ」→「データの大きさ」で、何がどれだけあるかを数えられます。古い実行の記録（作業の出力・差分・画面の写し）は、そこから日数を選んで消せます（会話・作業ノート・キー・ログインは消えません）。

アプリは、運営者に何も送りません（利用の記録・自動の不具合の報告・広告の識別子はありません）。あなたが書いた内容は、あなたが選んだ AI の提供元（またはあなたの CLI）にだけ送られます。

### 6. 問い合わせ・特典

- 問い合わせ・不具合の送り先：[Issues](https://github.com/AlgoEntertainment-dev/ma-integrator/issues)（公開されます。キー・個人の情報は書かないでください）
- ベータに参加した方への特典：【　　】

---

## English

Thank you for joining the beta. This guide is for beta participants (developers). More detail (in Japanese) is in `docs/beta/`.

### What you get

- `MAIntegrator_x64-setup.exe` on the [Releases](https://github.com/AlgoEntertainment-dev/ma-integrator/releases/latest) page (Windows 10/11, 64-bit). It installs for your user only; no administrator rights needed.
- **It is not signed.** Windows shows a warning when you install it (see "Install").
- **There are no automatic updates.** New versions are put on the [Releases](https://github.com/AlgoEntertainment-dev/ma-integrator/releases) page. Install the new installer over the old one (your conversations, settings and keys stay).
- **Changes since 0.8.47:** You can now choose models for Codex CLI and Antigravity CLI. The app asks the CLI itself which models your account can use right now, so new models appear without an app update. Claude Code gets fable, and GitHub Copilot CLI gets auto. Antigravity CLI workers that run on an API key keep the default model.
- **Changes in 0.8.47 (since 0.8.46):** Antigravity CLI workers now also get this app's MCP relay (the built-in browser, tools of servers you allowed, and so on). Only the relay is passed; MCP servers you registered in agy yourself are not used.
- **Changes in 0.8.46 (since 0.8.45):** You can now set several schedules per conversation (up to 10). Turn on "Read mail at that time" for a schedule and all mail that arrived since the last run, from any sender, is read (read-only, not marked as read) and sent to the AI with the request. The AI picks what needs action and handles it. Runs with no new mail are skipped (you can change this). Two schedules at the same time are sent one after the other, waiting up to 15 minutes. "New Issue" and "CI failure" under "On events" are for people who build software on GitHub; you do not need them otherwise (the screen now explains this).
- **Changes in 0.8.45 (since 0.8.44):** The app can now be left to work on its own. The "Schedule" screen (now called "Run automatically") has an "On events" tab: it checks every 5 minutes, read-only, for mail from a sender, new Issues or CI failures, and when it finds one it sends your request with what happened attached. Automatic runs are listed under "While you were away" at the top, with their status, unfinished tasks, cost and what is waiting for you. Automatic runs check for unfinished work before reporting, retry failed tasks once, and the app adds anything missing from the report. If you write a new request with "Tell now" while work is running, the manager adds it as a new task without stopping current work (nothing is dropped, even if you write several). Settings > Tools and browser has "Saved logins": when the AI signs in with the built-in browser, the app fills in the password without showing it to the AI, and it can read one-time codes from a mailbox you add. Also: connect services (Gmail, Google Calendar, Notion and more) with a button, start in the background when you sign in to the PC (off by default), start small plans without waiting for approval (off by default), make a schedule from text like "every morning at 9", and the server version (Linux) on Releases.
- **Changes in 0.8.44 (since 0.8.43):** "Scheduled runs" now has "Approve the plan automatically" (shown only in manager and parallel conversations; off by default). When it is on, a scheduled run starts work as soon as the plan is ready, without waiting for you. Budgets and limits, checks, and merging only what passed work as usual.
- **Changes in 0.8.43 (since 0.8.42):** In manager mode, the "Manager's work log" now shows plans, checks and reviews in a readable form (each task's instruction and done criteria, a ✓/✗ and the evidence for each criterion, and so on) instead of raw JSON.
- **Changes in 0.8.42 (since 0.8.41):** In the provider search on the "API keys" page, the "built-in" tags and dashed borders are gone; those providers now look like the other services (with a ✓).
- **Changes in 0.8.41 (since 0.8.40):** Below the message box, the "Memory" and "Workspace & budget" buttons now have the same shape as "Attach files" and sit right next to it (they used to be at the far right in a different shape).
- **Changes in 0.8.40 (since 0.8.39):** The "Memory" and "Workspace & budget" buttons moved from the right end of the AI bar at the top to below the message box (next to "Attach files"). They open above the message box.
- **Changes in 0.8.39 (since 0.8.38):** The built-in browser is now always available (the "Use" checkbox is gone; AI workers still use it only when the plan allows it). The API key fields for the providers that make images, music, 3D models and videos moved from the "Images, music and video" page to the "API keys" page. The "API keys" page now shows only providers that have a key (search a provider name at the top to show others). When adding a service, the "Model names" field now appears only for services that do not publish a model list, as "Model IDs to use".
- **Changes in 0.8.38 (since 0.8.37):** In an AI seat, the "Plan (CLI)" list used to show the same CLI twice ("Answers only" and "Workers (edit files)"). It now shows each CLI once, and the seat's role decides how it runs (the "Worker" role in the manager mode edits files; other roles answer read-only). A line under the list says which. For GitHub Copilot CLI, "Try it" in the guide now asks "1+1?" once to check that it really works (this uses your plan once). If your Copilot settings or plan do not allow the CLI, the app says so and can open the Copilot settings page on GitHub. CLIs that are signed in and usable are shown in green.
- **Changes in 0.8.37 (since 0.8.36):** "(direct)" has been removed from the service names ("OpenAI" and so on). In the settings, "CLI" now comes above "API keys". The Antigravity CLI sign-in is now checked in advance (the official `agy models`). GitHub Copilot CLI has no command to check the sign-in, so pressing "Done" in the guide now shows "Signed in".
- **Changes in 0.8.36 (since 0.8.35):** Pressing "Use" under "CLI" or "Coding agents" in the settings now guides you step by step until you are signed in. It opens a terminal (you sign in yourself) and, when you come back to this app, checks automatically and says "Signed in". If you signed in with an API key, it tells you that charges apply. For Muse Code, it first shows how to add a payment method.
- **Changes in 0.8.35 (since 0.8.34):** When Muse Code is not signed in, the AI seat panel now says "Not signed in" instead of "Available". "Sign in" opens the official `muse login`. The Muse Code CLI needs a Meta account with a payment method.
- **Changes in 0.8.34 (since 0.8.33):** The unused license and payment code has been removed from the app (every feature has been free since 0.8.29). Nothing you can do changes, and the phone remote keeps working.
- **Changes in 0.8.33 (since 0.8.32):** When Muse Code is not logged in, the app now shows the "not logged in" guide (with the `muse login` steps) instead of a generic error.
- **Changes in 0.8.32 (since 0.8.31):** A review of money and safety. Grok Build and Muse Code CLIs are now shown as "plan or unknown" because we cannot be sure they run on your plan, and they are never picked automatically. When a CLI that ran on an API key does not report its cost, the reply now says "cost unknown" instead of $0. Asking for several images (or other paid items) in one reply can no longer go over the budget. When 3D, video and similar jobs fail or are stopped after the service accepted them, the cost is still counted. Coding agents can no longer use the MCP that controls this app, and the git commands the app runs no longer receive secret environment variables.
- **Changes in 0.8.31 (since 0.8.30):** The app is now called **MA Integrator** (formerly "MA Integration"). Installing over 0.8.30 removes the old name from "Installed apps" and renames the Start menu shortcut. Your conversations, settings and keys stay as they are. CLIs that run on an API key (the Gemini CLI worker, Claude Code signed in with an API key, and so on) are now listed under "Pay per use (API)" instead of "Plan (CLI)", with a note that charges apply. When the app picks a seat for you, it only picks CLIs known to run on your plan.
- **Changes in 0.8.30 (since 0.8.29):** The AI seat panel now has four labeled rows (Name, Plan (CLI), Pay per use (API), Model). Pick a CLI that runs on your monthly plan under "Plan (CLI)", or a pay-per-use API provider under "Pay per use (API)". "Plan-based seats" is now just "CLI". The roles in the + menu have shorter names. The buttons at the top right of a conversation (usage, side by side, schedule, docs, …) now share one framed toolbar with matching icon buttons.
- **Changes in 0.8.29 (since 0.8.28):** Paid plans are gone and every feature is free (the "Plan" settings page was removed). Clicking "Workspace and budget" or "Memory" in the top bar no longer shifts the chips to the left. Muse Code answers no longer come back empty, and its settings card now explains sign-in, remaining usage (muse usage) and how to get more. Coding agents found on this PC no longer show a second copy of a kind that is already registered (such as the VS Code Copilot shim).
- **Changes in 0.8.28 (since 0.8.27):** Turning on "Web search" in a seat's settings no longer adds a line (the search cost now shows on the same line; hover for details). When you add an AI with "＋" at the top, you can choose its role (Manager mode: worker, reviewer or lead; Discussion and Compare: regular or summarizer).
- **Changes in 0.8.27 (since 0.8.26):** The settings list is now split into four groups: Basics, Connect AI, Features and App. The API keys page starts with a search that finds built-in providers (OpenRouter, OpenAI and others) and services you can add; below are "Providers and keys" and "Keeping keys safe". Keys for providers used only by the music, 3D and image tools moved to the "Images, music, video" page.
- **Changes in 0.8.26 (since 0.8.25):** In "Services you added", you can now search about 300 AI services by name, including Azure, Amazon Bedrock, Cohere, DeepInfra and Venice. Anthropic-style APIs work as well as OpenAI-style ones. For services whose URL has an account part (such as Azure), a field for it appears. Services without a model list work if you enter model names. Models with a price in the bundled list are costed, and the budget limit applies to them.
- **Changes in 0.8.25 (since 0.8.24):** You can now add AI services that are not in the list. In Settings → API keys → "Services you added", search by name (Groq, Mistral, Together, Cerebras, Moonshot, Hugging Face, SambaNova, Novita, Ollama, LM Studio) or enter a URL, paste the key and press "Add and check". Any service with an OpenAI-style API works. Prices are unknown, so the budget limit does not apply (set a limit in the service's console).
- **Changes in 0.8.24 (since 0.8.23):** After pressing "Install" in the CLI section of Settings, Muse Code and Grok Build could stay "not installed". Fixed: the app now finds the Muse Code entry the official installer places, and keeps searching (on return to the app and every 20 seconds, up to 10 minutes) until the CLI is found.
- **Changes in 0.8.23 (since 0.8.22):** The "⇄ Connected to: this PC" button is back at the bottom left. "Connect to an engine on another PC over SSH" connects to the server edition running on your own server or home desktop. It runs this PC's ssh in a new terminal (type passwords there) and makes a tunnel between the two PCs' 127.0.0.1 only; no port reachable from outside is opened. Steps: section 5-2 of docs/setup/server.md.
- **Changes in 0.8.22 (since 0.8.21):** It is easier to follow work across conversations. Above the conversation list, "Waiting for you" gathers everything that needs you from all conversations (plan approval, decisions, tool approval, whether to merge, failed PR checks, a fix to send to the PR, stopped runs); click one to open it. Conversations can be moved to "⏸ Later" or "✓ Done", folded below the list; a conversation whose PR was merged or closed moves to Done by itself, and sending in it brings it back. Conversations started from a GitHub issue show "#number" next to the title. "⏰ Schedule" now takes several times a day (you can fill in "every 3 hours"), can start a new conversation each time, shows the run history and has "Run now". The PR panel has "When CI fails, ask this worker to fix it automatically" (up to 1–3 times); only the failed checks are passed on, and you still send the fix to the PR yourself.
- **Changes in 0.8.21 (since 0.8.20):** On "⚙ Settings" → "Plan-based CLIs", CLIs that are not installed (Claude Code, Codex CLI, Antigravity CLI, Gemini CLI, GitHub Copilot CLI, Grok Build, Muse Code, Kiro CLI) now have an "Install" button. It shows the vendor's official install command, asks you, and runs it in a new terminal. When you come back to the app, it searches again. If a CLI you installed still shows "Not installed", press "Check again" to search again. CLIs installed after the app was opened are now found without reopening it. Fixed: Antigravity CLI was sometimes not found even though it was installed (the version check no longer starts its self-update).
- **Changes in 0.8.20 (since 0.8.19):** "⚙ Settings" → "External services (MCP)" has a new section, "Control from other AIs". When you turn on "Use", AIs such as Claude Code can read, start, send to, stop and wait for conversations in this app through MCP (off by default). It listens only on this PC and needs a token. Run the command copied with "Copy the command for Claude Code" in a terminal to connect. Plans and tool uses are still approved in the app. AIs that run in the cloud, such as Claude Duet, cannot connect yet.
- **Changes in 0.8.19 (since 0.8.18):** The mode panel above the conversation has been rebuilt. Hover over the mode chip to open it; move away to close it. The six modes are listed on the left, with the description and settings on the right, and the panel no longer changes size or shifts rows when you pick another mode. The sidebar buttons now center their text (not counting the icon). The "⇄ This PC" button is hidden because phone pairing cannot be used yet. In the new-model notice, the dismiss button now reads "Checked" in Japanese.
- **Changes in 0.8.18 (since 0.8.17):** The Japanese screen wording is simpler and more natural: the made-up Japanese word for “seat” is gone and the screen just says “AI” (for example, new ones are named “AI 1” in Japanese). The English screen is unchanged. Nothing works differently, and names given by earlier versions still work. “Sign in” for Muse Code now starts `muse` itself (the official docs have no `muse login`; if you have started it before, type `/login` inside it).
- **Changes in 0.8.17 (since 0.8.16):** The conversation list now shows a small status mark before each title (▲ waiting for your answer, ● working, ✓ finished, ■ stopped), so you can see what other conversations are doing. ✓ and ■ go away when you open the conversation.
- **Changes in 0.8.16 (since 0.8.15):** You can now type while the AI is working. "Send when done" (Ctrl+Enter) sends your messages in order once the current work finishes. "Tell now" passes it to the manager in manager runs (the manager decides whether to tell a worker), or stops the current reply and sends it right away in ordinary chats. Each reply now shows the time taken and the files the AI changed (with lines added and removed). Under the conversation list, the plan quota that Claude Code and Codex CLI reported is shown (login info is not read). If you have never picked a model, new conversations start ready to chat with a signed-in CLI.
- **Changes in 0.8.15 (since 0.8.14):** You can now take over a running coding agent (Claude Code or Codex CLI) in a terminal. Press "Take over in terminal" on the seat tab: the worker stops and its conversation opens in the in-app terminal (`claude --resume` / `codex resume`). Work with it directly; when you are done, exit the CLI and press "Back to AI" (you can add a note). The AI continues from the current state of the working copy. The CLI runs with your usual sign-in (the app's keys are not passed). PC app only; not available from the phone. "Tell at a break" and "Interrupt now" work as before.
- **Changes in 0.8.14 (since 0.8.13):** Grok Build (xAI) and Muse Code (Meta) can now be "seats that run on your plan" without turning anything on. If you are signed in with `grok login` or `muse login`, they appear as seat choices like Claude Code (up to 0.8.13 they had to be turned on under "Seats you can turn on at your own risk" after reading a notice). Both run read-only. Neither company officially says whether a signed-in run uses your plan or is billed like the API. Muse Code may not be available in your region. "Seats you can turn on at your own risk" now lists only Gemini CLI and Kiro CLI.
- **Changes in 0.8.13 (since 0.8.12):** GitHub Copilot CLI is added to "Plan-based CLIs" (if you are signed in with `copilot login`, it can be a seat without turning anything on; it runs read-only and refuses file edits, commands and the web). Kiro CLI (AWS) is added to "Seats you can turn on at your own risk" (off by default; it may break the Kiro terms, so read the note under "Use as seat…" before turning it on). Both are used only as seats (read-only answers), never as coding agents (workers). Fixed: turning on Muse Code with "Use as seat" did not make it a seat choice.
- **Changes in 0.8.12 (since 0.8.11):** "⚙ Settings" is now split into pages listed on the left (General, Plan-based CLIs, API keys, Coding agents, Tools and browser, Budget and limits, and so on). Only the page you pick is shown on the right ("Advanced settings" is gone). On "Plan-based CLIs", a CLI that was found (Claude Code and so on) can be registered right from its row with "Use".
- **Changes in 0.8.11 (since 0.8.10):** Scheduled runs ("Schedule" on a conversation) now also run conversations that have an Antigravity CLI seat (up to 0.8.10 they were skipped). Only conversations with a Gemini CLI seat are skipped (it may break the terms). Grok Build and Muse Code seats run as before.
- **Changes in 0.8.10 (since 0.8.9):** Antigravity CLI is now a regular "plan-based seat", like Claude Code. If it is registered, you can use it as a seat without turning anything on (the list says "Available (the sign-in is checked when it is called)"; to sign in, type "agy" in a terminal). Antigravity CLI workers also run on your Google plan sign-in by default (the 0.8.9 "Run Antigravity CLI workers on your plan sign-in" option is gone). To run them with an API key, turn on "Run Antigravity CLI workers with an API key" under "⚙ Settings" → "Coding agents". Paid AI credits are never used after you reach your limit. Gemini CLI is unchanged.
- **Changes in 0.8.9 (since 0.8.8):** "⚙ Settings" → "Coding agents" has a new option, "Run Antigravity CLI workers on your plan sign-in" (off by default; turning it on shows an explanation). When on, Antigravity CLI workers run without an API key, within the plan of the Google account you signed in to with agy (Google AI Pro, Ultra and so on), which the current Antigravity terms allow. Paid AI credits are never used after you reach the limit. The guard and the allowed-commands rules are the same as with an API key. Gemini CLI workers still run with an API key only.
- **Changes in 0.8.8 (since 0.8.7):** Google changed the Antigravity terms around 2026-12-01, and running the unmodified Antigravity CLI headless from other apps is now explicitly allowed (a violation would suspend only Antigravity). The note on the Antigravity CLI row under "Plan-based seats" now says it is allowed by the current terms (still off by default; "Use as seat…" shows the details). An Antigravity seat never uses paid AI credits after you reach your plan’s limit (it stops instead). **The Gemini CLI terms did not change, so Gemini CLI still shows "may break the terms".**
- **Changes in 0.8.7 (since 0.8.6):** In "⚙ Settings", how seats run is now split into two tabs: "Run on your plan" and "Run with API keys". Antigravity CLI, Gemini CLI, Grok Build and Muse Code are now rows in the "Plan-based seats" list ("Seats you can turn on at your own risk"). Pressing "Use as seat…" shows the terms warning, and the seat is turned on only if you press OK. Antigravity CLI and Gemini CLI can now be chosen one by one (if you had turned on "Google CLIs as seats" in an earlier version, both stay on).
- **Changes in 0.8.6 (since 0.8.5):** Grok Build (xAI) and Muse Code (Meta) can now be "seats that run on your plan" with your own sign-in (**off by default**). Turn each on under "⚙ Settings" → "Common settings" → "Plan-based seats" → "Use Grok Build and Muse Code as seats with your sign-in". xAI and Meta do not officially say whether other apps may run their CLIs with your sign-in, or whether such runs use your plan or are billed. The app asks you to confirm when you turn one on and when you seat it, and the seat always says "terms not confirmed". As a seat it runs read-only (file edits, commands and the web are refused). You install and sign in to the CLI yourself in a terminal. These seats have not been tried with the real CLIs yet (they are not installed on the developer's PC).
- **Changes in 0.8.5 (since 0.8.4):** Two fixes for starting from a GitHub issue. (1) "+ GitHub" under "⚙ Settings" → "External services (MCP)" now asks for a token you create on GitHub (Developer settings → Fine-grained tokens) instead of a login button, because GitHub does not accept that kind of login. No extra permissions are needed to read public repositories. (2) When issues had long bodies, the list reply was cut off for being too long, and the app wrongly said there were no open issues. It now asks again for fewer issues, and says it could not read the list if that still fails.
- **Changes in 0.8.4 (since 0.8.3):** Four additions. (1) **Pick a design element**: "🎯 Pick a page element" below the message box. Click a part of the page in your built-in browser tab, and its HTML and main styles go into the message box (nothing is sent until you send it; Esc cancels). "Put on the right half" places the app window on the left and the browser window on the right. (2) **Start from a GitHub issue**: "From a GitHub issue" lets you pick an open issue of the workspace repository, and its text goes into the message box (turn on `list_issues` and `issue_read` in your GitHub MCP server; a PR body gets `Refs #number`). (3) **Side by side**: "⫿ Side by side" above the conversation shows the terminal, documents and tables, and diffs and logs to the right of the conversation instead of on top of it. (4) **Scheduled runs**: "⏰ Schedule" above the conversation sends a request you set at a time and on days you choose (only while the app is running; never in a conversation with a Google CLI seat; budgets and limits apply as usual).
- **Changes in 0.8.3 (since 0.8.2):** Under "⚙ Settings" → "Plan-based seats", there is a new option, "Use Google CLIs as seats with your Google sign-in (may break the terms)". **It is off by default.** When it is on, registered Antigravity CLI and Gemini CLI can be seats with your Google sign-in (Google AI Pro, Ultra and so on), and they run read-only. **Google’s terms do not allow running them from other apps while signed in with a personal plan, and Google says it may suspend the account.** You are asked to confirm when you turn it on and when you put one in a seat. Such seats always show "may break the terms". They are never picked automatically. Google CLIs as workers (coding agents) still run only with an API key.
- **Changes in 0.8.2 (since 0.8.1):** App windows now fit in the usable part of the screen (without the taskbar) and open in the middle. On small screens, or when text is made larger (125%, 150% and so on), the bottom of the window used to go off the screen. On large screens, the size is the same as before. The same goes for built-in browser windows and windows of opened things.
- **Changes in 0.8.1 (since 0.8.0):** The app is now installed in `%LOCALAPPDATA%\Programs\MA Integration` (Windows' place for apps installed for your user only). On some PCs, the desktop shortcut showed a blank placeholder icon when the app was in the previous place (`%LOCALAPPDATA%\MA Integration`). Installing over 0.8.0 removes the program from the previous place and points the Start menu, desktop and pinned taskbar shortcuts to the new place (your conversations, settings and other data are stored elsewhere and stay as they are).
- **Changes in 0.8.0 (since 0.7.12):** The app is now called **MA Integration** (short for Multi AI Integration; formerly "MultiAIChat"), with a new icon (window, taskbar, Start menu, installer, "Installed apps", and Settings > About this app). The app's data folder name (identifier) changed too, so the first time the new version starts, it carries over the previous version's conversations, settings, run records, work notes, built-in browser sign-ins, keys and so on to the new place (this can take a few seconds; when done, it says so once). The previous data is kept; you decide whether to delete it with "Delete the previous data" in "⚙ Settings" → "About this app". Installing over the previous version (MultiAIChat) removes it from "Installed apps" and the Start menu, so only MA Integration remains (the previous data is not deleted). If you pinned the previous version to the taskbar, unpin it and pin MA Integration again.
- **Changes in 0.7.12 (since 0.7.11):** The terminal now starts the shell with your own settings, like a normal terminal (PowerShell profile, `.bashrc` and so on), so your aliases and PATH additions work. Turn off "Load my shell settings" above the panel to start without them.
- **Changes in 0.7.11 (since 0.7.10):** "Terminal" at the top of a conversation now works like a normal terminal (a real pseudo terminal: ConPTY on Windows). Colors, full-screen programs such as vim, interactive prompts such as `npm init`, Ctrl+C and window resizing work. Select and press Ctrl+C to copy, Ctrl+V to paste. When the AI says it stopped, opened or rewound something, the app now checks the real state; if it does not match, one line such as "Still running" appears and the AI is told too (an API-key seat can call the stop tool right away).
- **Changes in 0.7.10 (since 0.7.9):** the "Stop" button and box for opened things are gone. Things stop when you say "stop" in the chat, close the opened window, or leave it unused for a while (when it stops without you asking, one line appears in the chat). For each work copy, you can now set a setup script, files to copy (settings not in git; secret-looking files such as `.env` are never copied) and a cleanup script (they can be shared in the workspace's `.multiaichat/workspace.json`, and are used only after you check the contents). Each task gets its own port range (10 ports from 41000) in `PORT`, so dev servers of parallel tasks do not clash. "Rewind to here" on a message takes the conversation and the agents' files back to that point ("Undo rewind" brings them back; you can also ask in the chat). A task card can rewind just that task. "Terminal" at the top of a conversation opens a terminal in the workspace or a work copy (the AI does not see its output; "Paste to chat" puts it, with secrets hidden, into the message box). The cost button at the top opens "Usage and cost": context per seat, plan limits (only when the official CLI reports them; otherwise "unknown"), and cost by conversation, model, day and so on, with CSV.
- **Changes in 0.7.9 (since 0.7.8):** the open button on run cards and opening automatically when a run finishes are gone. Things open only when you ask in the chat (run cards say: Ask "open it" in the chat to open it.)It is no longer only for games: web things open in a separate app window, and a single file (an image, a 3D model, a PDF, a video, Markdown...) opens in this PC's default app ("open that PDF"). If it is not clear what to open, the AI shows the choices, including "open the folder", and asks you. If this PC has no app for that kind of file, it says so instead of opening. Game-only words were removed from the screens ("open", "run and check"). Settings, conversations and run records from earlier versions still load.
- **Changes in 0.7.8 (since 0.7.7):** you can now open what was made from the chat. In a conversation with a workspace, write "open it" or "show me what you made", and the AI runs the latest result (or the workspace) on this PC only and opens it in a separate app window. "Stop" or "close it" stops it. "Open the folder" opens File Explorer, and "open it in VS Code" opens VS Code. This works with API-key seats, subscription Claude Code and Codex seats, and the manager mode. If it is not clear which one to open, the AI asks you. The first time in a workspace, a consent card appears. After opening, a line under the AI's reply says "Opened (place, URL)".
- **Changes in 0.7.7 (since 0.7.6):** limits can now be set to "Unlimited": rejections (keep going until it passes), budget, agent time and turns, CLI calls and time, and tool calls. Choose this in Settings or per conversation on the task screen. The approval screen lists which limits are unlimited. Unlimited runs never stop by themselves, but the app tells you at the top of the screen and on your phone when the same check fails 3 times in a row, or when cost grows a lot while the budget is unlimited. You decide whether to stop. Large files made by an earlier task (such as a 3D file over 50MB) are now passed on to later tasks. Workers choose export settings that keep files under 50MB when they can. Checks of pictures from different directions (front, left, back, right) no longer reject correct pictures as easily. Workers do not fill in numbers they do not know (cost, credits) with guesses or 0.
- **Changes in 0.7.6 (since 0.7.5):** when a manager or parallel run passes every check to the end, the app now merges the work in by itself (you can turn this off in Settings or per conversation; it is on by default). The card and a notice at the top say "merged in (automatically)" with an "Undo" button, which takes back only that merge. If any condition is not met, the app stops and shows why, and you decide. It still never pushes or opens a PR by itself. Built-in browser prompts: requests from the pages of sites the plan opens now pass without asking, even to other domains such as storage. Ads and trackers are blocked silently. The app asks only about money, sharing/publishing/deleting, sign-in or account settings, and sites not in the plan. The task record counts what passed and what was blocked. API-key seats using the built-in browser cost less (old screenshots are not sent again). Browser tasks go to a subscription agent when there is one. "Pictures with Gemini" uses a Gemini image model. Tasks that use outside websites get at least 60 minutes.
- **Changes in 0.7.5 (since 0.7.4):** in the built-in browser, sign-in windows that a site opens (such as "Sign in with Google") now open as a separate window (before, they stayed blank). Fixed a problem where the settings file could break when two saves happened at the same time. The approval screen now also shows the sites to open, and the note about Tripo website credits, for API-key chat seat tasks. 3D files that a chat seat downloads are placed where the plan says.
- **Changes in 0.7.4 (since 0.7.3):** without a Tripo key, 3D tasks now use the Tripo website in the built-in browser (the approval screen says the task uses your website credits and that following the site's terms is your responsibility). API-key chat seats get a folder per task: they upload pictures from it, and the files they download go on to the next task, the review and the import. Gemini images are saved as PNG when the target name ends in .png. Image cost estimates use the correct prices. Gemini CLI workers no longer read your ~/.env.
- **Changes in 0.7.3 (since 0.7.2):** in the manager mode, agent workers (Claude Code, Codex, Gemini CLI and others) can create images, 3D models, music and videos with the API keys you registered in the app (the approval screen shows the count and amount; they can spend up to what you approve). A 3D task with no source image follows the flow "front and side views with Gemini → 3D with Tripo". API-key chat seats can also use the built-in browser, only for tasks the plan allows and only with models that can read screenshots. Gemini CLI can now get MCP (the relay).
- If you have Google AI Pro or Ultra, you can pay for the Gemini API with your monthly Google Cloud credits (create the key in AI Studio).
- **Changes in 0.7.2 (since 0.7.1):** if part of the screen fails, the whole app no longer goes blank (only that part says "Could not display this" and the rest keeps working; a conversation that could not be displayed is not opened automatically at the next start), a conversation file with a broken shape is shown as far as it can be read, and a "Copy info for a report" button under "Reporting a problem" in Settings.
- **Changes in 0.7.1 (since 0.7.0):** first-screen fixes (the seat panel closes on your first request; a subscription CLI seat says it runs on your plan), "Data size" and "Delete old run records" in Settings, deleting a conversation also deletes its run records, the app keeps fewer opened diffs, logs and images in memory, and the built-in browser's press can take a screenshot while held on every repeat.
- There is no Mac or Linux version.

### 1. Install

1. Download `MAIntegrator_x64-setup.exe` from the [Releases](https://github.com/AlgoEntertainment-dev/ma-integrator/releases/latest) page. Do not run copies from anywhere else. If your browser says the file "isn't commonly downloaded", choose "Keep" (Edge: "..." → "Keep" → "Keep anyway").
2. Double-click it. A blue screen "**Windows protected your PC**" appears, because the installer is not signed.
   1. Click "**More info**".
   2. It shows "App: MAIntegrator_x64-setup.exe" and "Publisher: Unknown publisher". Check that the file name matches.
   3. Click "**Run anyway**".
3. "Next" → "Install" → "Finish". Start "**MA Integrator**" from the Start menu.

> If "More info" does not appear (for example on a company PC), unsigned apps are blocked there and you cannot try it on that PC.
> **Do not run it as administrator.** While it runs with administrator rights, it does not start coding agents (for safety).

### 2. First steps

On the first start, the message "**No AI is ready to use yet**" appears above the input box. Do one of these:

**A: Use a CLI with your monthly plan (no API key needed)**

1. Install Claude Code or Codex CLI (or OpenCode / Cursor CLI) using the official instructions, and sign in from a terminal. "⚙ Settings" → "Plan-based seats" has buttons that open each official install page. **This app does not install CLIs and never touches their sign-in data.**
2. In "⚙ Settings" → "Plan-based seats", press "**Check again**". When it says signed in, you can use it.
3. New conversations start with that CLI as the first seat. There is no dollar cost; it runs within each company's monthly plan (a run stops at a call count and time limit).

**B: Use an API key**

1. **Create a key just for this app and set a spending limit in the provider's dashboard.** If unsure, one OpenRouter key gives you models from many companies.
2. In "⚙ Settings" → "API keys", paste the key and press the register button. Keys are stored only in Windows Credential Manager (the screen shows only the last 4 characters).
3. The provider bills you. You can set a budget limit per conversation ("⚙ Workspace and budget").

To let coding agents (Claude Code, Codex CLI, ...) edit files, register them in "⚙ Settings" → "Coding agents" → "Search this PC". **git is required.**

### 3. What to try

Always use **a new folder (git repository) made just for testing**. Do not try it on important repositories or work data.

1. **One-on-one chat**: ask questions with a CLI seat or a key seat.
2. **Manager mode**: set the mode to "Manager", put a coding agent (such as Codex CLI) as a worker, and ask for a small web page or app. Go through approving the plan → work → checks → integrate (or "Discard").
3. **Send back with diff comments**: in "View diff", comment on a line and press the send-back button.
4. **Open what was made**: ask "open it" in the chat to open the page, picture, PDF and so on on this PC, and look at it.
5. **Built-in browser**: let the AI run what it made (a web page or app) in the built-in browser to check it (the AI uses it only when the plan allows it; arrow keys, Shift, holding keys, and so on).
6. **Japanese screen**: switch "⚙ Settings" → "Language" and do the same.

Please send anything you notice, however small, to [Issues](https://github.com/AlgoEntertainment-dev/ma-integrator/issues) (it is public: do not post keys or personal information; see `docs/beta/4-report.md` for what to include).
Please paste what the "Copy info for a report" button copies ("⚙ Settings" → "Reporting a problem"; it also appears when part of the screen says "Could not display this"). It contains only the app version, OS version, screen language, the last error and CLI versions, and is not sent anywhere.

### 4. Known weaknesses

- Not signed, so Windows warns on install. No automatic updates.
- **A CLI seat reads that CLI's own settings on your PC.** For example, if your `~/.claude/CLAUDE.md` says "answer in Japanese", Claude Code answers in Japanese even when you ask in English.
- The app looks for CLIs only at start-up and when you press "Check again". If you install a CLI while the app is open, press "Check again".
- Phone connection (relay), notifications and automatic updates are **not set up yet** in this beta (the screen says they are not configured).
- The newer agents (OpenCode, Cursor CLI, DeepSeek Harness, Grok Build, Muse Code) have not been tried with the real tools yet.
- Memory: about 600 MB in total when idle (of which Windows actually keeps about 300–450 MB; it grows slowly with many long conversations and with long sessions — restart the app if it bothers you). The built-in browser adds about 350–400 MB while it is open, and each running CLI adds 50–400 MB (the built-in browser is released as soon as all its tabs are closed).
- Coding agents do not run when the app runs as administrator.
- Pushing to GitHub stops beforehand when a file is over about 104.9 MB (GitHub's 100 MiB limit).

### 5. Where your data is and how to remove it

| What | Where |
|---|---|
| Conversations, settings, memory, logs, built-in browser data (sign-ins) | `%APPDATA%\com.algoentertainment.maintegration` |
| App screen data (WebView2) | `%LOCALAPPDATA%\com.algoentertainment.maintegration` |
| Agents' working copies (if any are left) | `%USERPROFILE%\.multiaichat-worktrees` |
| API keys | Windows Credential Manager (entries with `com.algoentertainment.maintegration` in the name) |
| The app itself | `%LOCALAPPDATA%\Programs\MA Integrator` (up to 0.8.30 it was `%LOCALAPPDATA%\Programs\MA Integration`; installing 0.8.31 removes it) |
| Data of the previous version (MultiAIChat; kept after the carry-over) | `%APPDATA%\com.multiaichat.desktop`, `%LOCALAPPDATA%\com.multiaichat.desktop`, and Credential Manager entries with `com.multiaichat.desktop`. Delete them with "Delete the previous data" in "⚙ Settings" → "About this app" |

**To remove it**

1. First, in "⚙ Settings" → "API keys", delete each key (this also removes it from Credential Manager).
2. Windows "Settings" → "Apps" → "Installed apps" → "MA Integrator" → "..." → "Uninstall".
3. To remove your data too, tick the "delete the application data" box in the uninstaller, or paste each folder above into the Explorer address bar and delete the folder.

"⚙ Settings" → "Data" → "Data size" shows what takes how much space. You can delete old run records (task output, diffs and screenshots) there by age (conversations, work notes, keys and sign-ins are not deleted).

The app sends nothing to the operator (no usage analytics, no automatic crash reports, no advertising IDs). What you write goes only to the AI provider you chose (or to your own CLI).

### 6. Contact and perks

- Contact / bug reports: [Issues](https://github.com/AlgoEntertainment-dev/ma-integrator/issues) (public: do not post keys or personal information)
- Perks for beta participants: 【　　】
