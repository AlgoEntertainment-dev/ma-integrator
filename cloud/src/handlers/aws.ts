// Lambda の入口で、共通に使うもの（設定の読み方）。
// 秘密の値は、環境変数には入れない。AWS の秘密情報の置き場所（SSM Parameter Store の SecureString）から、動くときに読む。
// 環境変数に入るのは、置き場所の名前（パラメーターの名前の頭）だけ。
import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm'

export const env = (name: string): string => process.env[name] ?? ''

/** 読んだ設定を、覚えておく長さ（秒）。値を登録し直したら、このくらいで反映される */
export const SETTINGS_LIFE = 300

const ssm = new SSMClient({})

/** SSM から、まとめて読む（1回に 10 個まで）。登録されていないものは、結果に入らない。値は、記録に出さない */
export async function readParameters(names: string[]): Promise<Record<string, string>> {
  const values: Record<string, string> = {}
  for (let at = 0; at < names.length; at += 10) {
    const result = await ssm.send(new GetParametersCommand({ Names: names.slice(at, at + 10), WithDecryption: true }))
    for (const parameter of result.Parameters ?? []) if (parameter.Name && parameter.Value) values[parameter.Name] = parameter.Value.trim()
  }
  return values
}

/** しばらく覚えておく（Lambda が、同じ入れ物で動いているあいだ） */
export function remember<T>(load: () => Promise<T>, life = SETTINGS_LIFE): () => Promise<T> {
  let cached: { value: Promise<T>; at: number } | null = null
  return () => {
    const now = Date.now() / 1000
    if (!cached || now - cached.at > life) {
      const value = load()
      cached = { value, at: now }
      // 読めなかったときは、覚えない（次に、読み直す）
      value.catch(() => (cached = null))
    }
    return cached.value
  }
}
