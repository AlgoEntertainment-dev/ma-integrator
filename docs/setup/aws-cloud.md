# 運営のサーバーを、AWS に置くための準備

運営のサーバー（中継・通知）を、AWS に置いて、動かすまでの手順。**やるのは、持ち主だけ。**
構成は `cloud/` にあり、「設定を入れれば動く」ところまで、できている。ここに書いてあるのは、人の手が要るところ。

- 秘密の値（鍵、パスワード）は、**AWS の SSM Parameter Store にだけ**入れる。リポジトリのファイルにも、GitHub にも、この文書にも、書かない。
- お金がかかるのは、置いたあと。毎月決まってかかるものは無く、どれも、使った分だけ（下の「10. 料金のめやす」）。
- 0.6.53 から、ライセンスと支払いの仕組みは無い（アプリは、全部の機能が無料）。置くのは、中継と通知だけ。前の版で、ライセンスのスタックを置いていたら、「11」の手順で片づける。
- この手順と、`cloud-deploy` のワークフローは、**本物の AWS・Apple・Google では、まだ動かして確かめていない**（自動のテストは、本物のサービスを呼ばない決まりのため）。はじめて動かすときは、「9. 本物で確かめる」を、必ず行うこと。
- 名前に出てくる `multiaichat`・`MultiAIChat` は、`app.config.json` の `slug`・`productName` から決まる。そこを変えたら、ここに書いた名前も、同じように変わる。

## 全体の流れ

| 順 | すること | どこで |
|---|---|---|
| 1 | AWS のアカウントと、リージョンを決める | AWS |
| 2 | 手元の PC の準備（`npm ci`） | 手元 |
| 3 | `cdk bootstrap`（1回だけ、手で） | 手元 |
| 4 | GitHub Actions が使うロールを作る（1回だけ、手で） | 手元 |
| 5 | GitHub に、環境（production）と Variables を登録する | GitHub |
| 6 | はじめて置く | GitHub |
| 7 | 中継の URL を読んで、アプリに入れる | AWS と、リポジトリ |
| 8 | 通知（APNs・FCM）の値を、SSM に登録する | Apple・Google と、AWS |
| 9 | 本物で確かめる | 全部 |

## 1. AWS のアカウントと、リージョンを決める

- アカウントは、配布元（S3・CloudFront）を置いたものと、同じでよい。
- リージョンは、利用者に近いところ（日本なら、東京＝`ap-northeast-1`）。

## 2. 手元の PC の準備

- AWS CLI を入れて、管理者として使えるようにしておく（`aws sts get-caller-identity` で、アカウントの番号が出ること）。
- Node 22.18 以上。

```
cd cloud
npm ci
```

## 3. `cdk bootstrap`（1回だけ、手で）

CDK が使う置き場所（S3 のバケットと、いくつかのロール）を、そのアカウントとリージョンに作る。

```
cd cloud
npx cdk bootstrap aws://<アカウントの番号>/<リージョン>
```

もう済んでいるアカウントとリージョンなら、要らない。

## 4. GitHub Actions が使うロールを作る（1回だけ、手で）

GitHub Actions は、鍵（アクセスキー）を持たずに、GitHub が出す、その場かぎりの札（OIDC）で、AWS に入る。そのための、ロールを作る。

**ロールは、リポジトリを組織に移したあとに作る**（札に入る「持ち主」が、組織のものになるため。移す前の値で作ったロールは、使えない）。リポジトリは、もう `AlgoEntertainment-dev/multi-ai-chat` に移してある。

そのまま貼れば動く形（2026-11-17 に、GitHub の API で読んだ、本物の値）：

```
cd cloud
```

```
npx cdk deploy MAIntegratorCloudDeployRole -c "githubSub=repo:AlgoEntertainment-dev@357704679/multi-ai-chat@1460909786:environment:production"
```

- **このリポジトリの札の `sub` は、番号つきの形**：`repo:AlgoEntertainment-dev@357704679/multi-ai-chat@1460909786:environment:production`。
  - 確かめ方：`gh api repos/AlgoEntertainment-dev/multi-ai-chat/actions/oidc/customization/sub` の返事が、`"use_immutable_subject": true`、`"sub_claim_prefix": "repo:AlgoEntertainment-dev@357704679/multi-ai-chat@1460909786"`。この後ろに、`:environment:production`（`cloud-deploy` のワークフローは、`production` という環境から動くため）が付く。
  - 番号は、組織の番号（`gh api orgs/AlgoEntertainment-dev --jq .id` ＝ 357704679）と、リポジトリの番号（`gh api repos/AlgoEntertainment-dev/multi-ai-chat --jq .id` ＝ 1460909786）。リポジトリの番号は、移しても変わらない。組織の名前や、リポジトリの名前を変えると、`sub` の名前の部分は変わる（番号は、そのまま）。そのときは、もう一度、上の確かめ方で読んで、ロールを作り直す。
  - 番号の無い、古い形（`-c githubRepo=AlgoEntertainment-dev/multi-ai-chat`）で作ったロールは、このリポジトリからは、借りられない。
- **GitHub の OIDC プロバイダー**（`token.actions.githubusercontent.com`）は、1つのアカウントに、1つしか作れない。
  - 配布元のスタック（`infra/distribution.yml`）を、もう作ってあるなら、そのときに、できている。上のままでよい。
  - まだ無いなら（IAM の「ID プロバイダー」に載っていないなら）、後ろに `-c createOidcProvider=true` を足す。
- このロールを借りられるのは、**このリポジトリの、`production` という環境（Environment）からの実行だけ**。
- 終わると、`DeployRoleArn` が出る。次で使う。
- このロールが、直接できるのは、「`cdk bootstrap` が作ったロールを借りること」だけ。
- 「6」で `Not authorized to perform sts:AssumeRoleWithWebIdentity` と出て止まったら、`sub` が合っていない。AWS の CloudTrail の、`AssumeRoleWithWebIdentity` の記録に、実際に届いた `sub` が出るので、それに合わせて、作り直す。
- このコマンドは、あなたが、自分の端末で動かす（AWS の認証情報を使うため）。

## 5. GitHub に、環境と Variables を登録する

1. リポジトリの「Settings → Environments → New environment」で、**`production`** を作る。
   - 組織が無料のプラン（Free）で、リポジトリが非公開のあいだは、環境に「承認する人」（Required reviewers）を付けられない。そのときは、`deploy` は、手で動かした時点で、そのまま進む（動かせるのは、リポジトリに書き込める人だけ）。
   - 「Required reviewers」に、自分を入れておく。そうすると、置く前に、必ず、自分の承認が要る。
2. 「Settings → Secrets and variables → Actions → **Variables**」に、次を登録する。

| 名前 | 値 | 要るか |
|---|---|---|
| `CLOUD_DEPLOY_ROLE_ARN` | 「4」で出た `DeployRoleArn` | 要る |
| `CLOUD_AWS_REGION` | 「1」で決めたリージョン（例：`ap-northeast-1`） | 要る |

- **Secrets に登録するものは、無い。** 秘密の値は、GitHub を通さずに、AWS の SSM に、直接入れる（「8」）。
- 前の版で使っていた `CLOUD_REQUIRE_LICENSE`・`CLOUD_PADDLE_ENV`・`CLOUD_PLAN_PRICES` は、0.6.53 から使わない。登録してあれば、消してよい。

## 6. はじめて置く

1. GitHub の「Actions → cloud-deploy → Run workflow」を開く。
2. まず、`action` を **`diff`** のままで動かす。何が作られるかが、出る（何も置かない）。
3. よければ、`action` を **`deploy`** にして、もう一度動かす。`production` の承認を求められるので、承認する。

- Variables が足りないときは、何も置かずに、足りない名前を出して、止まる。
- 手元から置くこともできる：`cd cloud && npx cdk deploy --all`。
- 作られるもの（名前の頭は、`app.config.json` の `productName` ＋ `Cloud`）：
  - `MAIntegratorCloudRelay`：WebSocket API、Lambda、DynamoDB の表

## 7. 中継の URL を読んで、アプリに入れる

「6」の「置く」の出力（または、AWS の CloudFormation の画面の、スタックの「出力」）に、次のものがある。

| 出力 | 何 | 入れる先（`app.config.json`） |
|---|---|---|
| `RelayUrl` | 中継の URL（`wss://…/relay`） | `relayUrl` |

## 8. 通知の値を、SSM に登録する

登録するのは、AWS の SSM Parameter Store（「6」と同じリージョン）。登録してから、5分ほどで、反映される（置き直しは、要らない）。
登録していないあいだは、**通知は送らずに、そのことを記録するだけ**。エラーには、ならない。

### 8.1 iPhone への通知（APNs）

Apple Developer の「Certificates, Identifiers & Profiles → Keys」で、「Apple Push Notifications service (APNs)」に印を付けた鍵を作り、`.p8` のファイルをダウンロードする（ダウンロードできるのは、1回だけ）。鍵の ID（10文字）と、チームの ID（10文字）を控える。

```
aws ssm put-parameter --name /multiaichat/cloud/apns/key     --type SecureString --value file://AuthKey_XXXXXXXXXX.p8
aws ssm put-parameter --name /multiaichat/cloud/apns/key-id  --type SecureString --value <鍵の ID>
aws ssm put-parameter --name /multiaichat/cloud/apns/team-id --type SecureString --value <チームの ID>
```

| パラメーターの名前 | 中身 |
|---|---|
| `/multiaichat/cloud/apns/key` | `.p8` のファイルの中身 |
| `/multiaichat/cloud/apns/key-id` | 鍵の ID |
| `/multiaichat/cloud/apns/team-id` | チームの ID |
| `/multiaichat/cloud/apns/bundle-id` | スマホ版のアプリの識別子。**登録しなければ、`app.config.json` の `mobileIdentifier`（いまは `com.multiaichat.remote`）を使う**。違うものにしたいときだけ、登録する（`--type String`） |

登録したら、`.p8` のファイルは、手元から消すか、安全なところにしまう。

### 8.2 Android への通知（FCM）

Firebase のコンソールの「プロジェクトの設定 → サービスアカウント → 新しい秘密鍵を生成」で、JSON のファイルをダウンロードする。

```
aws ssm put-parameter --name /multiaichat/cloud/fcm/service-account --type SecureString --value file://<ダウンロードしたファイル>.json
```

| パラメーターの名前 | 中身 |
|---|---|
| `/multiaichat/cloud/fcm/service-account` | サービスアカウントの JSON の中身（そのまま） |

## 9. 本物で確かめる

自動のテストは、本物のサービスを呼ばない。置いたあとに、手で確かめること。

| 確かめること | やり方 |
|---|---|
| 中継 | アプリ（PC）と、スマホの実機を組み合わせて、外の回線（スマホの回線）から、つながる。10分以上、開いたままにしても、切れない（4分ごとの `ping`）。2時間たって切れたあと、つなぎ直す |
| なりすまし | 同じエンジンの ID で、違う `secret` を送ると、`bad_secret` で断られる（アプリのテストと同じこと） |
| iPhone への通知 | 実機で、承認待ちを起こして、通知が届く。開発用のビルド（試験用の環境）と、配布用のビルドの、両方 |
| Android への通知 | 実機で、同じことを確かめる |
| 記録 | CloudWatch Logs に、枠の中身・`secret`・通知の宛先が、出ていない |

## 10. 料金のめやす

| 何 | 料金 |
|---|---|
| 中継（API Gateway の WebSocket） | 100万通で1ドル（32KB ごとに1通と数える）。つないでいる時間は、100万分で 0.25 ドル（エンジン1つが、1か月つなぎっぱなしで、約 0.01 ドル） |
| Lambda・DynamoDB（オンデマンド）・CloudWatch Logs | 使った分だけ。使われなければ、ほぼ 0。ログは、1か月で消える |
| SSM のパラメーター（標準） | 無料 |

- どれも、無料の枠があるあいだは、その中に収まることが多い。数字は、2026-11 に調べたもの（`docs/design/research-2026-11.md`）。正確な値は、AWS の料金表で確かめること。
- いたずらで、料金がふくらまないように、API Gateway に、1秒あたりの回数の上限を付けてある（中継は 500 通）。利用者が増えて、足りなくなったら、`cloud/infra/lib/` の数字を上げる。
- **WAF は、付けていない**（毎月の料金がかかるため）。攻撃が目立つようになったら、API Gateway の前に付けることを考える。
- AWS の「Budgets」で、月の料金が、決めた額を超えたら知らせるようにしておくと、安心。

## 11. 元に戻す・消す

- **前の版に戻す**：`cloud-deploy` を動かすときに、「Use workflow from」で、前の版のタグ（またはブランチ）を選んで、`deploy` する。
- **設定だけを戻す**：SSM の値や、GitHub の Variables を、前の値に戻す（Variables は、戻したあと、`cloud-deploy` を動かす）。
- **全部消す**（手元から。中継を先に消す）：

  ```
  cd cloud
  npx cdk destroy MAIntegratorCloudRelay
  npx cdk destroy MAIntegratorCloudDeployRole -c "githubSub=repo:AlgoEntertainment-dev@357704679/multi-ai-chat@1460909786:environment:production"
  ```

  - **DynamoDB の表は、消えずに残る**（まちがって消すと、エンジンの控えが、戻せないため）。本当に要らないときは、AWS のコンソールから、手で消す。
  - SSM のパラメーターは、スタックの外なので、`aws ssm delete-parameter --name <名前>` で、1つずつ消す。
- **前の版のライセンスのスタックを片づける**（0.6.52 までの手順で、`MAIntegratorCloudLicense` を置いていたときだけ）：いまの `cloud/` には、このスタックの定義が無いので、`cdk destroy` では消せない。AWS の CloudFormation の画面か、`aws cloudformation delete-stack --stack-name MAIntegratorCloudLicense` で消す。
  - 表と KMS の鍵は、消えずに残る設定だった。要らなければ、AWS のコンソールから、手で消す（KMS の鍵は、残しているあいだ、月に約1ドルかかる。消すと決めてから、実際に消えるまで、7〜30日の待ち時間がある）。
  - 支払いのために SSM に登録した値も、要らなければ、上と同じく `aws ssm delete-parameter` で消す。

## 12. 版ごとに、置き直しが要るもの

### 0.5.0：通知の種類「play」

0.5.0 で、スマホへの通知に、種類 `play`（文面は、0.6.16 から「開く準備ができました」）を足した（`cloud/src/push/types.ts`）。0.6.16 から、PC のアプリは、この種類を送らない（作ったものを開くのは、チャットで頼んだときだけのため）。前の版のアプリのために、中継では残す。文面を変えたものは、置き直すまで、前の文面（「遊んでみる準備ができました」）のまま。

- **中継（`MAIntegratorCloudRelay`）を、0.5.0 のコードで置き直すまで、この通知は届かない。** 前の中継は、`play` を知らない種類として断るだけ。ほかの通知（作業の終わり・承認待ち・予算の上限）と、中継のつなぎには、影響しない。
- 置き直しは、運営の作業。「6. はじめて置く」と同じ手順で、`cloud-deploy` を、0.5.0 のタグ（またはブランチ）から、`diff` → `deploy` の順で動かす。
- 置き直したら、ほかの通知（作業の終わりなど）が届くことを、スマホの実機で確かめる（`docs/setup/mobile.md` の「7」）。
