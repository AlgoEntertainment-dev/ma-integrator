# 運営のサーバー（中継・通知）

運営が動かすサーバーは、これだけ。AWS のサーバーレス（使った分だけの料金）で動かす。

- **中継と通知**：エンジンと端末のあいだで、暗号化された「枠」を、そのまま渡す。スマホへの通知（APNs・FCM）も、ここから送る。

アプリは、だれでも無料で使える（MIT）。ライセンスと支払いのしくみは、もう無い。前の版のアプリが、名乗るときに `license` を付けてきても、中継は見ずに受け付ける。

取り決めは `docs/design/cloud-api.md`。**中継を変えるときは、そこも直すこと。**

運営のサーバーは、利用者の API キー・エージェントのログイン・コード・会話・差分を、持たない。中継を通る中身は、読めない（記録にも出さない）。

## 中身

| 場所 | 何 |
|---|---|
| `src/relay/` | 中継の決まり（`relay.ts`）。置き場所は、メモリ（`memory.ts`）か DynamoDB（`dynamo.ts`） |
| `src/push/` | 通知の送り方（`apns.ts`・`fcm.ts`）と、決まった文面（`types.ts`） |
| `src/handlers/` | Lambda の入口（設定を読んで、上の決まりにつなぐだけ） |
| `infra/` | AWS の構成（CDK）。中継と、置くためのロールの、2つのスタック |
| `dev-server.mjs` | 手元のサーバー（この PC の中だけで動く。保存はメモリ、通知は送らない） |
| `dev/` | 手元のサーバーの部品と、ひととおり試すスクリプト（`smoke.mjs`） |

決まり（`relay.ts` など）は、AWS の SDK を使わない。保存・送信・時刻は、外から渡す。だから、テストは、何も入れずに動く。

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
- 秘密の値（APNs・FCM の鍵）は、リポジトリに入れない。AWS の SSM Parameter Store（SecureString）に、持ち主が登録する。
- 自動のテストは、本物のサービス（AWS・Apple・Google）を呼ばない。本物での確かめは、`docs/setup/aws-cloud.md` に、手でやる手順として書いてある。
- 記録（ログ）に出すのは、接続の ID・エンジンの ID・端末の ID・エラーの種類だけ。枠の中身、`secret`、通知の宛先、IP アドレスは、出さない。
- 前に AWS に置いたライセンスのスタック（`<productName>CloudLicense`。表と KMS の鍵は、消さずに残す設定だった）は、ここからは消さない。要らなければ、持ち主が手で片づける。
