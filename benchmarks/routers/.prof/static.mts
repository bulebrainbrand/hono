// pos が静的に決まるかどうかを、コンパイル時の情報だけで判定する
import { routes as toolRoutes } from '../src/tool.mts'

const getStaticPrefix = (path: string) => {
  const segments = path.split('/').slice(1)
  const i = segments.findIndex((s) => s.startsWith(':') || s.includes('*'))
  return i === -1 ? segments : segments.slice(0, i)
}

const splitPathRe = /\/(?::([^/]+)|([^/]+))/g

export default () => {
  console.log('経路'.padEnd(38), 'prefix'.padEnd(26), 'prefixLen', '静的な pos')
  console.log('-'.repeat(90))
  for (const r of toolRoutes) {
    if (!r.path.includes(':') && !r.path.includes('*')) continue
    const prefix = getStaticPrefix(r.path)
    const prefixLength = prefix.reduce((n, s) => n + s.length + 1, 0)
    // ラベルの位置を列挙
    const parts = r.path.match(/[^/]+/g) ?? []
    const labels: string[] = []
    let acc = 0
    for (const p of parts) {
      if (p.startsWith(':')) labels.push(`${p}@${acc + 1}`)
      acc += p.length + 1
    }
    console.log(
      r.path.padEnd(38),
      ('[' + prefix.join(',') + ']').padEnd(26),
      String(prefixLength).padStart(8),
      ' ' + labels.join(' ')
    )
  }
  void splitPathRe
}
