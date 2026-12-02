# 運営のサーバーを、手元で試す

運営のサーバー（中継・通知・ライセンス）を、この PC の中だけで動かして、ひととおりの流れを試す手順。
AWS も、支払いの会社も、Apple も Google も、使わない。お金は、動かない。

- つなげるのは、この PC の中からだけ（`127.0.0.1`）。
- 保存は、メモリの中だけ。止めると、ライセンスも、端末の組み合わせも、全部消える。
- 署名の鍵は、動かすたびに、その場で作る（試験用の鍵。本番の鍵とは、関係ない）。
- 支払いは、疑似のもの。通知は、送らない（何を送るはずだったかを、画面に出すだけ）。

## 1. 動かす

Node 22.18 以上が要る。`npm install` は、要らない。

```
node cloud/dev-server.mjs
```

動くと、次のものが出る。

```
  中継（WebSocket）     ws://127.0.0.1:8788/relay
  ライセンス（HTTP）    http://127.0.0.1:8788
  署名の公開鍵          （base64 と、16進）
  鍵の名前（kid）       （16文字）
  app.config.json に入れる形   "licenseKeys": [{"kid":"…","key":"…"}]
```

| 付けるもの | 意味 |
|---|---|
| `--port 8788` | 待ち受けるポート。既定は 8788（サーバー版のエンジンの既定の 8787 と、ぶつからないように） |
| `--require-license` | 中継が、ライセンスの札の無いエンジンを断る（`license_required`・`license_invalid` を試すとき） |
| `--keep-key` | 署名の鍵を `cloud/.dev/` に置いて、次も同じ鍵を使う（アプリに入れた公開鍵を、毎回入れ直さなくて済む）。試験用の鍵で、リポジトリには入らない |

止めるには、Ctrl+C。

## 2. ひととおりの流れを、自動で通す

別の画面で：

```
node cloud/dev/smoke.mjs
```

試用 → 札 → 申し込み → 疑似の支払い → 番号の受け取り → 札 → 中継（エンジンと端末）→ 枠 → 通知 → 切れたとき、までを順に通して、「全部、通りました。」と出れば、よい。
ポートを変えたときは `--url http://127.0.0.1:<ポート>` を付ける。

## 3. 手で試す

### ライセンス

```
# プランの一覧
curl http://127.0.0.1:8788/v1/plans

# 試用（番号が返る）
curl -X POST http://127.0.0.1:8788/v1/trial -H "content-type: application/json" -d '{"email":"taro@example.com","device":"my-test-device-01"}'

# 札を受け取る（<番号> は、上で返った MAIC-… の番号）
curl -X POST http://127.0.0.1:8788/v1/activate -H "content-type: application/json" -d '{"licenseKey":"<番号>","device":"my-test-device-01"}'
```

### 申し込み → 支払い → 番号の受け取り

1. アプリが作る乱数（`claimSecret`）の代わりに、好きな文字列（16文字以上）を決める。例：`my-claim-secret-0001`。
2. その SHA-256（16進）を作る：
   `node -e "console.log(require('crypto').createHash('sha256').update('my-claim-secret-0001').digest('hex'))"`
3. 申し込む（`url` が返る）：
   `curl -X POST http://127.0.0.1:8788/v1/checkout -H "content-type: application/json" -d '{"plan":"team","seats":3,"claim":"<上の16進>"}'`
4. 返ってきた `url` を、ブラウザで開いて、「支払う（疑似）」を押す。署名つきの知らせが、ライセンスの窓口（`/v1/webhook/fake`）に届く。
5. 番号を受け取る（1回だけ。2回目は `gone`）：
   `curl -X POST http://127.0.0.1:8788/v1/claim -H "content-type: application/json" -d '{"claimSecret":"my-claim-secret-0001"}'`
6. 契約の、その後を試す：`curl -X POST http://127.0.0.1:8788/v1/portal -H "content-type: application/json" -d '{"licenseKey":"<番号>"}'` で返る `url` を開くと、「更新する」「支払いを遅らせる」「解約する」「返金する」のボタンがある。押すたびに、その知らせが届く。

### 中継

中継は、WebSocket（`ws://127.0.0.1:8788/relay`）。やり取りの形は `docs/design/cloud-api.md` の 1。
手で試すより、`node cloud/dev/smoke.mjs` の中身を見て、書き足すほうが早い。

## 4. アプリを、手元のサーバーに向ける

アプリは、運営のサーバーの宛先と、札を確かめる公開鍵を、リポジトリの直下の `app.config.json` から読む（`relayUrl`・`licenseUrl`・`licenseKeys`）。

- **中継だけを試す**：開発用のビルド（`npm run app:dev`）は、環境変数 `MAIC_RELAY_URL` があれば、そちらを使う。
  - PowerShell：`$env:MAIC_RELAY_URL = "ws://127.0.0.1:8788/relay"; npm run app:dev`
  - サーバー版のエンジンは、設定ファイルの `[relay]` の `url` に `ws://127.0.0.1:8788/relay` を書く。
- **ライセンスも試す**：`app.config.json` の3つを、手元のサーバーのものに書き換えて、ビルドし直す。**書き換えたものは、コミットしない**（試し終わったら、元に戻す）。
  - `relayUrl`：`ws://127.0.0.1:8788/relay`
  - `licenseUrl`：`http://127.0.0.1:8788`
  - `licenseKeys`：手元のサーバーが出した「app.config.json に入れる形」を、そのまま入れる。`--keep-key` を付けて動かしておくと、鍵が変わらないので、入れ直さなくて済む。
  - 公開鍵（`key`）は、32バイトを base64 にしたもの。アプリの側が、16進で読む作りなら、手元のサーバーが出す「16進」のほうを入れる。

スマホから試すときは、スマホは、この PC の `127.0.0.1` には、つなげない。スマホの実機で中継を試すのは、AWS に置いたあと（`docs/setup/aws-cloud.md`）。

## 5. 自動のテスト

```
npx vitest run cloud
```

リポジトリの直下で動かす。`cloud/` の中での `npm install` は、要らない（直下の、いつもの `npm ci` だけで動く）。本物のサービスは、呼ばない（通知や支払いは、送る中身を組み立てるところまでを確かめる）。
