import { UnsupportedPathError } from 'hono/router'
import type { Params, Result, Router } from 'hono/router'

const splitPathRe = /\/(:\w+(?:{(?:(?:{[\d,]+})|[^}])+})?)|\/[^\/\?]+|\/$|(\?)/g
const checkOptionalParameter = (path: string): string[] | null => {
  /*
    If path is `/api/animals/:type?` it will return:
    [`/api/animals`, `/api/animals/:type`]
    in other cases it will return null
  */

  if (path.charCodeAt(path.length - 1) !== 63 || !path.includes(':')) {
    return null
  }

  const segments = path.split('/')
  const results: string[] = []
  let basePath = ''

  segments.forEach((segment) => {
    if (segment !== '' && !/\:/.test(segment)) {
      basePath += '/' + segment
    } else if (/\:/.test(segment)) {
      if (segment.charCodeAt(segment.length - 1) === 63) {
        if (basePath.endsWith('*')) {
          // the shorter route would turn the wildcard into a trailing one
          throw new UnsupportedPathError(path)
        }
        if (results.length === 0 && basePath === '') {
          results.push('/')
        } else {
          results.push(basePath)
        }
        const optionalSegment = segment.slice(0, -1)
        basePath += '/' + optionalSegment
        results.push(basePath)
      } else {
        basePath += '/' + segment
      }
    }
  })

  return results.filter((v, i, a) => a.indexOf(v) === i)
}
export class AoTRouter<T> implements Router<T> {
  name: string = 'AoTRouter'
  routes: Record<string, Record<string, [number, T][]>> = {}
  index: number
  matcher: (
    method: string,
    path: string,
    handler: Record<string, Record<string, [number, T][]>>
  ) => [number, T, Params][]
  constructor(
    matcher: (
      method: string,
      path: string,
      handler: Record<string, Record<string, [number, T][]>>
    ) => [number, T, Params][]
  ) {
    this.matcher = matcher
    this.index = 0
  }
  add(method: string, path: string, handler: T) {
    const starIndex = path.indexOf('*')
    if (
      starIndex !== -1 &&
      path.includes(':') &&
      (!path.endsWith('/*') || starIndex !== path.length - 1)
    ) {
      throw new UnsupportedPathError(path)
    }

    for (
      let i = 0, paths = checkOptionalParameter(path) || [path], len = paths.length;
      i < len;
      i++
    ) {
      const p = paths[i]
      if (p.includes(':')) {
        const target = p.endsWith('/*') ? p.slice(0, -2) : p
        if ((target.match(splitPathRe) || []).join('') !== target) {
          throw new UnsupportedPathError(path)
        }
      }
      this.routes[p] ??= {}
      this.routes[p][method] ??= []
      this.routes[p][method].push([this.index++, handler])
    }
  }

  match(method: string, path: string): Result<T> {
    return [
      this.matcher(method, path, this.routes)
        .sort((arg1, arg2) => arg1[0] - arg2[0])
        .map((arg) => [arg[1], arg[2]]),
    ]
  }
}
