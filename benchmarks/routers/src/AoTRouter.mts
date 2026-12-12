import { UnsupportedPathError } from 'hono/router';
import type { Params, Result, Router } from 'hono/router';

const splitPathRe = /\/(:\w+(?:{(?:(?:{[\d,]+})|[^}])+})?)|\/[^\/\?]+|\/$|(\?)/g;

const checkOptionalParameter = (path: string): string[] | null => {
  /*
    If path is `/api/animals/:type?` it will return:
    [`/api/animals`, `/api/animals/:type`]
    in other cases it will return null
  */

  if (path.charCodeAt(path.length - 1) !== 63 || !path.includes(':')) {
    return null;
  }

  const segments = path.split('/');
  const results: string[] = [];
  let basePath = '';

  for (const segment of segments) {
    if (segment === '') {
      continue;
    }
    if (segment.includes(':')) {
      if (segment.charCodeAt(segment.length - 1) === 63) {
        if (basePath.endsWith('*')) {
          // the shorter route would turn the wildcard into a trailing one
          throw new UnsupportedPathError(path);
        }
        if (results.length === 0 && basePath === '') {
          results.push('/');
        } else {
          results.push(basePath);
        }
        basePath += '/' + segment.slice(0, -1);
        results.push(basePath);
      } else {
        basePath += '/' + segment;
      }
    } else {
      basePath += '/' + segment;
    }
  }

  return results;
};

type Routes = Record<string, Record<string, number[]>>;
// 3番目の要素は登録順(Hono は先頭の2要素しか使わない)
type Matcher<T> = (method: string, path: string, handlers: T[]) => [T, Params, number][];

// 登録順に積む(= ソート不要)生成コードで、順序が崩れる登録が含まれるか。
//
// 生成コードは静的なセグメントで分岐を組む(深さベースのトライ)ので、静的な経路同士が
// 1 回の match で重なることはない。重なりうるのは
//   - 深い(動的なセグメントを含む)経路どうし
//   - 深い経路と、最後がワイルドカードの経路 (`/static/*` など)
// だけ。生成コードは前者を「登録順」に積み、後者はトライの浅い側で積むので、
// 深さごとに登録順が単調であればソートは要らない。
const needsSort = (routes: Routes): boolean => {
  // メソッド -> 動的な経路(とワイルドカード)の [深さ, 登録順]
  const orders = new Map<string, [number, number][]>();
  for (const path in routes) {
    const depth = path.split('/').length;
    const hasDynamic = path.includes(':') || path.includes('*');
    if (!hasDynamic) {
      continue; // 静的な経路は switch (path) で 1 つに解決される
    }
    for (const method in routes[path]) {
      let order = orders.get(method);
      if (!order) {
        orders.set(method, (order = []));
      }
      for (const index of routes[path][method]) {
        order.push([depth, index]);
      }
    }
  }
  for (const order of orders.values()) {
    // 浅い経路はトライの手前で積まれ、深い経路はそのあとに登録順で積まれる
    let lastDepth = 0;
    let lastIndex = -1;
    for (const [depth, index] of order) {
      if (depth < lastDepth || (depth === lastDepth && index < lastIndex)) {
        return true;
      }
      lastDepth = depth;
      lastIndex = index;
    }
  }
  return false;
};

export class AoTRouter<T> implements Router<T> {
  name: string = 'AoTRouter';
  routes: Routes = {};
  handlers: T[] = [];
  matcher: Matcher<T>;
  sorted: boolean;
  constructor(matcher: Matcher<T>) {
    this.matcher = matcher;
    this.sorted = true;
  }
  add(method: string, path: string, handler: T) {
    const starIndex = path.indexOf('*');
    if (
      starIndex !== -1 &&
      path.includes(':') &&
      (!path.endsWith('/*') || starIndex !== path.length - 1)
    ) {
      throw new UnsupportedPathError(path);
    }

    const paths = checkOptionalParameter(path) ?? [path];
    for (const p of paths) {
      if (p.includes(':')) {
        const target = p.endsWith('/*') ? p.slice(0, -2) : p;
        if ((target.match(splitPathRe) || []).join('') !== target) {
          throw new UnsupportedPathError(path);
        }
      }
    }

    const index = this.handlers.push(handler) - 1;
    for (const p of paths) {
      ((this.routes[p] ??= {})[method] ??= []).push(index);
    }

    // 生成された matcher は動的な経路を登録順に積むので、崩れる登録が来たときだけソートに切り替える
    if (this.sorted) {
      this.sorted = needsSort(this.routes);
    }
  }

  match(method: string, path: string): Result<T> {
    const matches = this.matcher(method, path, this.handlers);
    if (matches.length > 1 && this.sorted) {
      matches.sort((a, b) => a[2] - b[2]);
    }
    return [matches] as unknown as Result<T>;
  }
}
