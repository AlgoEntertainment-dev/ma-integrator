# macOS 版を出すための準備（コード署名と公証）

macOS 版のアプリを配るには、Apple の証明書で**署名**して、Apple の検査（**公証**）を受ける必要がある。
これをしていないアプリは、Mac で「開発元を確認できないため開けません」と止められる。

署名と公証は、GitHub Actions（`.github/workflows/release.yml` の `macos` のジョブ）が自動で行う。
そのために、あなたが最初に1回だけ、Apple で証明書とキーを作り、GitHub の Secrets に6つの値を登録する。この文書は、その手順。

- 値（証明書、パスワード、キーの中身）は、**GitHub の Secrets にだけ**入れる。リポジトリのファイルにも、この文書にも、書かない。
- ここで扱うのは、Apple の署名と公証だけ。**アプリ本体の更新用の鍵**（`~/.tauri/multiaichat-updater.key`）は別のもので、これまでどおり、手元の PC にだけ置く（GitHub には置かない）。
- この手順と、ワークフローの `macos` のジョブは、Mac と GitHub Actions の上では、まだ動かして確かめていない（開発機が Windows のため）。はじめて動かすときは、下の「6. 版を出して、確かめる」を、必ず行うこと。

## 全体の流れ

| 順 | すること | どこで |
|---|---|---|
| 1 | Apple Developer Program に入る | Apple のサイト |
| 2 | 証明書「Developer ID Application」を作る | Mac と、Apple のサイト |
| 3 | 証明書を `.p12` に書き出して、base64 にする | Mac |
| 4 | App Store Connect の APIキーを作る（公証に使う） | Apple のサイト |
| 5 | GitHub の Secrets に、6つの値を登録する | GitHub |
| 6 | 版を出して、Mac で確かめる | GitHub と、Mac |

用意するもの：Mac が1台（証明書を作って書き出すのに使う。確かめるのにも使う）。

## 1. Apple Developer Program に入る

1. https://developer.apple.com/programs/enroll/ を開いて、Apple Account でサインインし、登録する。有料（年ごとの会費）。
   - 個人でも、法人でも入れる。法人は、D-U-N-S 番号が要る。
   - 承認まで、数日かかることがある。
2. 承認されたら、https://developer.apple.com/account の「メンバーシップの詳細」で、**チームID**（英数字10文字）を確かめておく。あとで、証明書の名前の中に出てくる。

証明書「Developer ID Application」を作れるのは、チームの「Account Holder」（登録した本人）だけ。

## 2. 証明書「Developer ID Application」を作る

Mac で行う。

1. 「キーチェーンアクセス」を開く。メニューの「キーチェーンアクセス →証明書アシスタント → 認証局に証明書を要求…」を選ぶ。
   - メールアドレスと名前を入れ、「ディスクに保存」を選んで、続ける。
   - `CertificateSigningRequest.certSigningRequest` というファイルができる。
2. https://developer.apple.com/account/resources/certificates/list を開き、「＋」を押す。
   - 種類は **Developer ID Application** を選ぶ（「Developer ID Installer」や「Apple Distribution」ではない）。
   - 途中で種類を聞かれたら、「G2 Sub-CA」を選ぶ。
   - (1) で作ったファイルを選んで、進める。できた証明書（`.cer`）をダウンロードする。
3. ダウンロードした `.cer` をダブルクリックして、キーチェーン（「ログイン」）に入れる。
4. 「ターミナル」で、入ったことを確かめる。

   ```bash
   security find-identity -v -p codesigning
   ```

   `"Developer ID Application: あなたの名前 (チームID)"` を含む行が出る。**この引用符（"）の中の名前の全体**（`Developer ID Application:` から、最後の `)` まで。引用符は入れない）を、あとで `APPLE_SIGNING_IDENTITY` に入れる。

## 3. 証明書を `.p12` に書き出して、base64 にする

Mac で行う。`.p12` は、証明書と秘密鍵をまとめたファイル。

1. 「キーチェーンアクセス」の「自分の証明書」で、`Developer ID Application: …` を右クリックし、「…を書き出す」を選ぶ。
   - 形式は「個人情報交換（.p12）」。
   - **書き出すときのパスワードを、自分で決めて入れる**（長いもの。ほかで使っていないもの）。あとで `APPLE_CERTIFICATE_PASSWORD` に入れる。
2. 「ターミナル」で、`.p12` を base64（文字だけの形）にして、クリップボードに入れる。画面には出ない。

   ```bash
   base64 -i 書き出したファイル.p12 | pbcopy
   ```

   これを、あとで `APPLE_CERTIFICATE` に貼る。

`.p12` には秘密鍵が入っている。リポジトリには入れない。メールやチャットでも送らない。登録が済んだら、パスワードと一緒に、安全な場所に控える（デスクトップやダウンロードのフォルダに、残したままにしない）。

## 4. App Store Connect の APIキーを作る（公証に使う）

1. https://appstoreconnect.apple.com/access/integrations/api を開く（「ユーザとアクセス →統合 → App Store Connect API」の「チームキー」）。
   - はじめてのときは、「アクセスをリクエスト」を押して、使えるようにする（Account Holder だけができる）。
2. 「＋」を押して、キーを作る。名前は、分かるもの（例：`notarize`）。アクセスは「Developer」を選ぶ。
3. 次の3つを控える。
   - **Issuer ID**（ページの上のほうに出る。`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` の形）
   - **キーID**（一覧の「キーID」の列。英数字10文字）
   - **キーのファイル**（「API キーをダウンロード」で取る。名前は `AuthKey_<キーID>.p8`）。**ダウンロードできるのは、1回だけ。**

`.p8` も秘密のファイル。`.p12` と同じように扱う。

## 5. GitHub の Secrets に、6つの値を登録する

リポジトリの「Settings → Secrets and variables → Actions → New repository secret」で、次の6つを登録する。名前は、このとおりに入れる（1文字でも違うと、読まれない）。

| 名前 | 入れるもの |
|---|---|
| `APPLE_CERTIFICATE` | 手順3で base64 にした `.p12`（クリップボードの中身を、そのまま貼る） |
| `APPLE_CERTIFICATE_PASSWORD` | 手順3で、`.p12` を書き出すときに決めたパスワード |
| `APPLE_SIGNING_IDENTITY` | 手順2の (4) で確かめた、証明書の名前の全体（`Developer ID Application:` で始まり、`(チームID)` で終わる） |
| `APPLE_API_ISSUER` | 手順4の Issuer ID |
| `APPLE_API_KEY` | 手順4のキーID（キーの中身ではなく、英数字10文字のID） |
| `APPLE_API_KEY_P8` | 手順4でダウンロードした `.p8` のファイルの中身を、最初の行（`-----BEGIN PRIVATE KEY-----`）から最後の行まで、そのまま全部 |

Secrets は、入れたあと、だれも読めない（あなたも読めない。入れ直すことはできる）。

GitHub の道具（`gh`）が Mac に入っているなら、ターミナルから登録することもできる。貼り間違いが起きにくい。リポジトリのフォルダで実行する。

```bash
base64 -i 書き出したファイル.p12 | gh secret set APPLE_CERTIFICATE
```

```bash
gh secret set APPLE_API_KEY_P8 < AuthKey_<キーID>.p8
```

```bash
gh secret set APPLE_CERTIFICATE_PASSWORD
```

最後のコマンドは、値を聞かれるので、そこで入力する（入力は画面に出ない。コマンドの履歴にも残らない）。`APPLE_SIGNING_IDENTITY`・`APPLE_API_ISSUER`・`APPLE_API_KEY` も、同じ形（`gh secret set 名前`）で登録できる。

ワークフローは、`APPLE_API_KEY_P8` の中身を、ビルドのあいだだけ一時ファイルに書いて、その場所を Tauri に渡す（環境変数 `APPLE_API_KEY_PATH`。これは登録しなくてよい）。ビルドが終わると、一時ファイルは消す。

## 6. 版を出して、確かめる

### GitHub Actions で起きること

Secrets を登録したあとの、次の版のタグ（README「新しい版を出すたびにすること」）から、`release` のワークフローが macOS 版も作る。ジョブは3つ。

| ジョブ | すること |
|---|---|
| `windows` | Windows 版を作って、配布元に置く（これまでと同じ） |
| `mac-ready` | Apple の Secrets が、6つとも登録されているかを調べる（中身は見ない） |
| `macos` | macOS 版を作る。Apple シリコンと Intel の両方で動く1つのアプリ（universal）。署名 → 公証 → 確認 → 配布元に置く |

`macos` のジョブは、配布元に置く前に、自分で次を確かめる。1つでも通らなければ失敗になり、配布元には何も置かない。

- アプリに、Apple シリコン向けと Intel 向けの両方が入っている
- アプリの署名が正しく、Developer ID Application の証明書のものである
- アプリと `.dmg` に、公証の結果が貼り付けてある
- Gatekeeper（Mac の、アプリを開いてよいかの判定）が、アプリと `.dmg` を受け付ける

配布元の `app/<版>/` に置かれるもの：

| ファイル | 使いみち |
|---|---|
| `MultiAIChat_<版>_universal.dmg` | 利用者が、手で入れるためのインストーラー |
| `MultiAIChat_<版>_universal.app.tar.gz` | 自動更新が使うファイル |
| `manifest-macos.json` | 上の2つの一覧（手元の署名 `npm run release:sign` が読む） |

そのあとの手順は、Windows だけのときと同じ。`macos` のジョブが終わってから、手元で `npm run release:sign` を実行すると、Windows 用と macOS 用の更新ファイルの両方に、更新用の鍵で署名する。できた `release/latest.json` には、`windows-x86_64`・`darwin-aarch64`・`darwin-x86_64` の3つが入る（Mac の2つは、同じファイルを指す）。

### Mac で確かめる

はじめて macOS 版を出したときと、証明書を入れ替えたときは、Mac で、次を確かめる。

1. ブラウザで、配布元から `.dmg` をダウンロードする（`https://<配布元のドメイン>/app/<版>/MultiAIChat_<版>_universal.dmg`）。
2. 「ターミナル」で、`.dmg` を確かめる。

   ```bash
   spctl -a -vv -t open --context context:primary-signature ~/Downloads/MultiAIChat_<版>_universal.dmg
   ```

   `accepted` と `source=Notarized Developer ID` が出れば、よい。

   ```bash
   xcrun stapler validate ~/Downloads/MultiAIChat_<版>_universal.dmg
   ```

   `The validate action worked!` が出れば、よい（公証の結果が貼り付けてある）。
3. `.dmg` を開いて、アプリを「アプリケーション」のフォルダに入れる。
4. 入れたアプリを確かめる。

   ```bash
   codesign --verify --deep --strict --verbose=2 /Applications/MultiAIChat.app
   ```

   `valid on disk` と `satisfies its Designated Requirement` が出れば、よい（署名が正しい）。

   ```bash
   spctl -a -vv /Applications/MultiAIChat.app
   ```

   `accepted` と `source=Notarized Developer ID`、`origin=Developer ID Application: あなたの名前 (チームID)` が出れば、よい。

   ```bash
   xcrun stapler validate /Applications/MultiAIChat.app
   ```

   `The validate action worked!` が出れば、よい。
5. アプリを、ダブルクリックで開く。「開発元を確認できないため開けません」が**出ない**こと（「インターネットからダウンロードされたアプリです。開いてもよろしいですか？」という確認は、出てよい）。
6. できれば、Apple シリコンの Mac と、Intel の Mac の両方で、起動を確かめる。
7. 次の版を出したときに、前の版の Mac のアプリに「新しい版があります」が出て、更新できることを確かめる。

## Secrets が無いとき・足りないとき

署名なしの Mac 版は、作らない（気づかないうちに、止められるアプリを配ってしまわないため）。

| 状態 | 起きること | すること |
|---|---|---|
| 6つとも無い | `mac-ready` のジョブが「macOS 版は作りません」と警告を出し、`macos` のジョブは飛ばされる。Windows 版は、これまでどおり作られ、ワークフローは成功する | macOS 版を出すなら、この文書の手順で登録する。登録したあとの、次の版から、macOS 版も作られる |
| 一部だけある | 入れ忘れとみなして、`mac-ready` のジョブが失敗し、足りない名前を表示する。`macos` のジョブは飛ばされる。Windows 版は、そのまま作られる | 足りないものを登録してから、GitHub の実行結果の画面で **Re-run failed jobs**（失敗したジョブだけをやり直す）を押す |
| 6つともあるが、値が違う | `macos` のジョブが、署名・公証・確認のどこかで失敗する。配布元には、macOS のファイルは置かれない。Windows 版は、そのまま作られる | ジョブの記録を見て、値を入れ直してから、**Re-run failed jobs** を押す |

- やり直すときは、**Re-run all jobs（すべてをやり直す）は使わない。** Windows 版も作り直されて、配布元のファイルが置き換わる。すでに `npm run release:sign` で署名していたら、その署名と合わなくなる。
- macOS 版が無いまま `npm run release:sign` を実行すると、Windows だけのお知らせファイルができる。
  - まだ一度も macOS 版を出していなければ、そのまま進む（「macOS のファイルは、配布元にありません」と表示される）。
  - 前の版では macOS にも届けていたときは、止まって、理由を表示する（`macos` のジョブが終わる前に署名してしまうのを防ぐため）。macOS には届けないと決めたときだけ、`npm run release:sign -- --allow-missing` で進める。

## あとで要ること

- **会費の更新**：Apple Developer Program は、年ごとの更新。切れると、新しい版の公証を受けられなくなる（すでに公証を受けて配った版は、そのまま動く）。
- **証明書の期限**：Developer ID Application の証明書の期限は、5年。切れる前に、手順2・3をやり直して、`APPLE_CERTIFICATE`・`APPLE_CERTIFICATE_PASSWORD`・`APPLE_SIGNING_IDENTITY` を入れ直す。
- **キーが漏れたかもしれないとき**：APIキーは App Store Connect の同じ画面で、証明書は Apple Developer の証明書の画面で、取り消す（Revoke）。作り直して、Secrets を入れ直す。

## うまくいかないとき

| 出たもの | 考えられる原因 |
|---|---|
| `APPLE_API_KEY_P8 の形が違います` | `.p8` の中身を、全部貼っていない（最初の行と最後の行も要る）。`APPLE_API_KEY` と取り違えている |
| 証明書が、指定した名前と合わない、というエラー（ビルドの途中） | `APPLE_SIGNING_IDENTITY` が、`.p12` の中の証明書の名前と違う。手順2の (4) の名前を、そのまま入れる |
| 証明書を読み込めない、というエラー（ビルドの最初のほう） | `APPLE_CERTIFICATE` が base64 になっていない、または `APPLE_CERTIFICATE_PASSWORD` が違う |
| 公証で、認証のエラー（401 など） | `APPLE_API_ISSUER`・`APPLE_API_KEY`・`APPLE_API_KEY_P8` のどれかが違う。キーを取り消していないか。Apple Developer Program の規約の同意が、新しく求められていないか（Apple Developer のサイトにサインインすると、出る） |
| 「アプリの署名が、Developer ID Application の証明書のものではありません」 | 別の種類の証明書（Apple Development など）を書き出している。手順2からやり直す |

詳しくは、Tauri の案内：https://v2.tauri.app/distribute/sign/macos/
