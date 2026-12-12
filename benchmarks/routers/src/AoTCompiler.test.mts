import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TrieRouter } from '../../../src/router/trie-router/router.ts'
import { compile } from './AoTCompiler.mts'

const createMatcher = (routes: [string, string, unknown][]) =>
  new Function(`${compile(routes)}; return match`)() as (
    method: string,
    path: string,
    handlers: number[],
  ) => [number, Record<string, string>, number][]

test('static leaf routes do not repeat prefix checks', () => {
  const path = '/very/deeply/nested/route/hello/there'
  const source = compile([['GET', path, null]])
  assert.doesNotMatch(source, /path\.charCodeAt/)
  assert.doesNotMatch(source, /path\.startsWith/)

  const match = createMatcher([['GET', path, null]])
  assert.equal(match('GET', path, [0]).length, 1)
  assert.equal(match('GET', `${path}x`, [0]).length, 0)
})

test('dynamic trie entries reuse the checked prefix', () => {
  const source = compile([['GET', '/event/:id', null]])
  assert.equal(source.match(/path\.startsWith\("\/event"\)/g)?.length, 1)

  const match = createMatcher([['GET', '/event/:id', null]])
  assert.equal(match('GET', '/event/123', [0]).length, 1)
  assert.equal(match('GET', '/eventful/123', [0]).length, 0)
})

test('optimized matcher preserves route results', () => {
  const routes: [string, string, number][] = [
    ['GET', '/very/deeply/nested/route/hello/there', 0],
    ['GET', '/user', 1],
    ['GET', '/user/comments', 2],
    ['GET', '/user/:id', 3],
    ['GET', '/foo/bar', 4],
    ['GET', '/foo/:id', 5],
    ['GET', '/static/*', 6],
    ['POST', '/user', 7],
  ]
  const matcher = createMatcher(routes)
  const trie = new TrieRouter<number>()
  routes.forEach(([method, path, index]) => trie.add(method, path, index))
  const handlers = routes.map(([, , index]) => index)

  for (const [method, path] of [
    ['GET', '/very/deeply/nested/route/hello/there'],
    ['GET', '/very/deeply/nested/route/hello/therex'],
    ['GET', '/user'],
    ['GET', '/user/comments'],
    ['GET', '/user/commentsx'],
    ['GET', '/foo/bar'],
    ['GET', '/foo/baz'],
    ['GET', '/static/a/b'],
    ['POST', '/user'],
    ['DELETE', '/user'],
  ]) {
    const actual = matcher(method, path, handlers).map(([handler, params]) => [
      handler,
      JSON.stringify(params),
    ])
    const expected = trie.match(method, path)[0].map(([handler, params]) => [
      handler,
      JSON.stringify(params),
    ])
    assert.deepEqual(actual, expected, `${method} ${path}`)
  }
})
