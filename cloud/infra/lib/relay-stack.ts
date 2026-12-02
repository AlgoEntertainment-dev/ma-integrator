// 中継と通知：WebSocket API ＋ Lambda ＋ DynamoDB。
import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib'
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2'
import { WebSocketLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations'
import * as iam from 'aws-cdk-lib/aws-iam'
import type * as kms from 'aws-cdk-lib/aws-kms'
import type { Construct } from 'constructs'
import { lambdaFunction, table, type Names } from './common.ts'

export interface RelayStackProps extends StackProps {
  cloudDir: string
  names: Names
  /** 通知の題名（app.config.json の displayName） */
  appDisplayName: string
  /** スマホ版のアプリの識別子（APNs の宛先の名前。SSM に登録があれば、そちらを使う） */
  mobileIdentifier: string
  requireLicense: boolean
  /** ライセンスの札の署名の鍵（公開鍵を読むだけ） */
  licenseKey: kms.IKey
}

export class RelayStack extends Stack {
  constructor(scope: Construct, id: string, props: RelayStackProps) {
    super(scope, id, props)
    const { names } = props
    const stageName = 'relay'

    // 中継の表（エンジンの控え・接続・通知の宛先・回数の数え）。ほとんどは、自動で消える。
    // エンジンの控え（secret の SHA-256）が消えると、エンジンの ID を先取りできてしまうので、スタックを消しても、表は残す
    const relayTable = table(this, 'Relay', false)

    const handler = lambdaFunction(this, 'RelayFunction', {
      cloudDir: props.cloudDir,
      entry: 'relay-ws.ts',
      description: '中継（暗号化された枠を、エンジンと端末のあいだで、そのまま渡す）と、スマホへの通知',
      // 通知を送るときに、Apple や Google の返事を待つことがある
      timeout: Duration.seconds(25),
      environment: {
        TABLE_NAME: relayTable.tableName,
        APP_DISPLAY_NAME: props.appDisplayName,
        PARAM_PREFIX: names.parameters,
        APNS_BUNDLE_ID: props.mobileIdentifier,
        REQUIRE_LICENSE: String(props.requireLicense),
        LICENSE_KMS_KEY_ID: props.licenseKey.keyArn,
      },
    })
    // 表でできるのは、1件ずつの読み書きと、1つのエンジンの端末の接続を並べること（Query）だけ
    relayTable.grant(handler, 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:Query')
    // 札を確かめるための公開鍵を、読むだけ（署名は、できない）
    props.licenseKey.grant(handler, 'kms:GetPublicKey')
    // 通知の鍵（持ち主が、SSM に登録する）
    handler.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameters'],
        resources: ['apns', 'fcm'].map((kind) => this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: names.parameters.slice(1) + '/' + kind + '/*' })),
      }),
    )

    const integration = () => new WebSocketLambdaIntegration('RelayIntegration', handler)
    const api = new apigwv2.WebSocketApi(this, 'RelayApi', {
      apiName: names.resource + '-relay',
      description: '中継（WebSocket）',
      connectRouteOptions: { integration: integration() },
      disconnectRouteOptions: { integration: integration() },
      defaultRouteOptions: { integration: integration() },
    })
    // いたずらで、料金がふくらまないように、1秒あたりの回数をしぼる（WAF は、毎月の料金がかかるので、付けていない）
    const stage = new apigwv2.WebSocketStage(this, 'RelayStage', { webSocketApi: api, stageName, autoDeploy: true, throttle: { rateLimit: 500, burstLimit: 1000 } })

    // 相手に送る・接続を切る（この API の、この段階の接続だけ）
    handler.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['execute-api:ManageConnections'],
        resources: [this.formatArn({ service: 'execute-api', resource: api.apiId, resourceName: stageName + '/*/@connections/*' })],
      }),
    )

    new CfnOutput(this, 'RelayUrl', { value: stage.url, description: '中継の URL（アプリの設定に使う。wss:// で始まる）' })
    new CfnOutput(this, 'RelayTableName', { value: relayTable.tableName })
  }
}
