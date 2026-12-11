import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { readFileSync } from 'node:fs'

registerHooks({
  load(url, ctx, next) {
    if (url.startsWith('file:') && /\.(mts|ts)$/.test(url)) {
      return {
        format: 'module',
        source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'strip' }),
        shortCircuit: true,
      }
    }
    return next(url, ctx)
  },
})

const file = process.argv[2]
if (!file) { console.error('usage: node run.mjs <file>'); process.exit(1) }
const mod = await import(new URL(file, `file:///${process.cwd().replace(/\\/g, '/')}/`).href)
if (typeof mod.default === 'function') await mod.default()
