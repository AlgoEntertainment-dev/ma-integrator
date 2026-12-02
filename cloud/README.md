# 運営のサーバー（中継・通知・ライセンス）

運営が動かすサーバーは、この2つだけ。どちらも AWS のサーバーレス（使った分だけの料金）で動かす。

- **中継と通知**：エンジンと端末のあいだで、暗号化された「枠」を、そのまま渡す。スマホへの通知（APNs・FCM）も、ここから送る。
- **ライセンスと支払い**：試用、申し込み、番号の受け取り、署名つきの札の発行、支払いの会社（Paddle）からの知らせ。

取り決めは `docs/design/cloud-api.md`。**どちらかを変えるときは、そこも直すこと。**

運営のサーバーは、利用者の API キー・エージェントのログイン・コード・会話・差分を、持たない。中継を通る中身は、読めない（記録にも出さない）。

## 中身

| 場所 | 何 |
|---|---|
| `src/relay/` | 中継の決まり（`relay.ts`）。置き場所は、メモリ（`memory.ts`）か DynamoDB（`dynamo.ts`） |
| `src/push/` | 通知の送り方（`apns.ts`・`fcm.ts`）と、決まった文面（`types.ts`） |
| `src/license/` | ライセンスの決まり（`service.ts`）、窓口（`http.ts`）、番号（`key.ts`）、札（`token.ts`） |
| `src/payments/` | 支払いの会社（`paddle.ts`）と、疑似の支払い（`fake.ts`） |
| `src/handlers/` | Lambda の入口（設定を読んで、上の決まりにつなぐだけ） |
| `infra/` | AWS の構成（CDK）。中継・ライセンス・置くためのロールの、3つのスタック |
| `dev-server.mjs` | 手元のサーバー（この PC の中だけで動く。保存はメモリ、支払いは疑似） |
| `dev/` | 手元のサーバーの部品と、ひととおり試すスクリプト（`smoke.mjs`）、公開鍵を読む道具（`public-key.mjs`） |

決まり（`relay.ts`・`service.ts` など）は、AWS の SDK を使わない。保存・送信・署名・時刻は、外から渡す。だから、テストは、何も入れずに動く。

## 動かし方

```
# テスト（リポジトリの直下で。cloud/ の中での npm install は要らない）
npx vitest run cloud

# 手元のサーバー（npm install は要らない。Node 22.18 以上）
node cloud/dev-server.mjs
node cloud/dev/smoke.mjs        # 別の画面で。ひととおりの流れを通す

# 型チェックと、構成の組み立て（こちらは、cloud/ の中で npm ci が要る）
cd cloud
npm ci
npm run typecheck
npm run synth                   # 組み立てるだけ。AWS には、置かない
```

- 手元で試す手順：`docs/setup/cloud-local.md`
- AWS に置く準備（持ち主がやること）：`docs/setup/aws-cloud.md`

## 決めごと

- **本番に置く・アカウントを作る・お金がかかること・秘密の値の登録は、持ち主だけがやる。** ここにあるのは「設定を入れれば動く」ところまで。
- 秘密の値（APNs・FCM・Paddle の鍵）は、リポジトリに入れない。AWS の SSM Parameter Store（SecureString）に、持ち主が登録する。
- 札の署名の鍵は、AWS KMS の中（Ed25519、取り出せない）。カタログ用・更新用の鍵とは、別の鍵。
- 自動のテストは、本物のサービス（AWS・Paddle・Apple・Google）を呼ばない。本物での確かめは、`docs/setup/aws-cloud.md` に、手でやる手順として書いてある。
- 記録（ログ）に出すのは、接続の ID・エンジンの ID・端末の ID・ライセンスの内部の ID・エラーの種類だけ。枠の中身、`secret`、ライセンスの番号、通知の宛先、メールアドレス、IP アドレスは、出さない。
