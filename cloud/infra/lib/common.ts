// スタックで、共通に使うもの。
import { join } from 'node:path'
import { Duration, RemovalPolicy } from 'aws-cdk-lib'
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs'
import * as logs from 'aws-cdk-lib/aws-logs'
import type { Construct } from 'constructs'

export interface Names {
  stack: string
  resource: string
  parameters: string
}

/** 表。使った分だけの料金（オンデマンド）。キーは pk と sk、自動で消える時刻は ttl。スタックを消しても、表は残す */
export function table(scope: Construct, id: string, backup: boolean): dynamodb.Table {
  return new dynamodb.Table(scope, id, {
    partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    timeToLiveAttribute: 'ttl',
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: backup },
    removalPolicy: RemovalPolicy.RETAIN,
  })
}

/** Lambda。記録（ログ）は、1か月で消す */
export function lambdaFunction(scope: Construct, id: string, options: { cloudDir: string; entry: string; description: string; environment: Record<string, string>; timeout?: Duration }): NodejsFunction {
  const logGroup = new logs.LogGroup(scope, id + 'Logs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY })
  return new NodejsFunction(scope, id, {
    description: options.description,
    entry: join(options.cloudDir, 'src', 'handlers', options.entry),
    handler: 'handler',
    runtime: lambda.Runtime.NODEJS_22_X,
    architecture: lambda.Architecture.ARM_64,
    memorySize: 256,
    timeout: options.timeout ?? Duration.seconds(15),
    logGroup,
    environment: options.environment,
    projectRoot: options.cloudDir,
    depsLockFilePath: join(options.cloudDir, 'package-lock.json'),
    // AWS の SDK は、Lambda に入っているものを使う（まとめるファイルを小さくする）
    bundling: { format: OutputFormat.ESM, target: 'node22', minify: false, sourceMap: false },
  })
}
