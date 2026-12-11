import { AoTRouter } from '../src/AoTRouter.mts'
import { compile } from '../src/AoTCompiler.mts'
import { routes as toolRoutes } from '../src/tool.mts'

export default () => {
  const specs = toolRoutes.map((r) => [r.method, r.path] as [string, string])
  const handlers = specs.map(() => () => {})
  const src = compile(specs.map((s, i) => [s[0], s[1], handlers[i]]))
  const router: any = new AoTRouter(new Function(`${src}; return match`)())
  specs.forEach((s, i) => router.add(s[0], s[1], handlers[i]))

  // indexOf / slice / charCodeAt をラップして、pos に相当する引数を観察する
  const oIO = String.prototype.indexOf
  const oSL = String.prototype.slice
  const oCC = String.prototype.charCodeAt
  const log: string[] = []
  const wrap = (label: string) => {
    ;(String.prototype as any).indexOf = function (this: string, ...a: any[]) {
      log.push(`${label} indexOf(${a.map((x) => JSON.stringify(x)).join(',')}) -> ${(oIO as any).apply(this, a)}  on "${String(this)}"`)
      return (oIO as any).apply(this, a)
    }
    ;(String.prototype as any).slice = function (this: string, ...a: any[]) {
      log.push(`${label} slice(${a.map((x) => JSON.stringify(x)).join(',')}) -> ${JSON.stringify((oSL as any).apply(this, a))}`)
      return (oSL as any).apply(this, a)
    }
    ;(String.prototype as any).charCodeAt = function (this: string, ...a: any[]) {
      log.push(`${label} charCodeAt(${a.map((x) => JSON.stringify(x)).join(',')})`)
      return (oCC as any).apply(this, a)
    }
  }
  const unwrap = () => {
    ;(String.prototype as any).indexOf = oIO
    ;(String.prototype as any).slice = oSL
    ;(String.prototype as any).charCodeAt = oCC
  }

  const probes = [
    ['GET', '/user'],
    ['GET', '/user/lookup/username/hey'],
    ['GET', '/event/abcd1234'],
    ['GET', '/event/abcd1234/comments'],
    ['POST', '/event/abcd1234/comment'],
    ['GET', '/static/index.html'],
    ['GET', '/very/deeply/nested/route/hello/there'],
    ['GET', '/map/berlin/events'],
  ] as [string, string][]

  for (const [m, p] of probes) {
    log.length = 0
    wrap(`${m} ${p}`)
    try {
      router.match(m, p)
    } finally {
      unwrap()
    }
    console.log(`\n--- ${m} ${p} (len=${p.length}) ---`)
    for (const l of log) console.log('  ' + l)
  }
}
