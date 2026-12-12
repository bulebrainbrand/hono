import * as t from "@babel/types";
import { generate } from "@babel/generator";
import { METHOD_NAME_ALL } from "hono/router";

const splitPathRe = /\/(:\w+(?:{(?:(?:{[\d,]+})|[^}])+})?)|\/[^\/\?]+|\/$|(\?)/g;
const splitByStarRe = /\*(?=\/|$)/;

const id = t.identifier;
const num = t.numericLiteral;
const str = t.stringLiteral;
const member = (obj: string, prop: string) => t.memberExpression(id(obj), id(prop));
const call = (obj: string, method: string, ...args: t.Expression[]) =>
  t.callExpression(member(obj, method), args);
const eq = (a: t.Expression, b: t.Expression) => t.binaryExpression("===", a, b);
const notEq = (a: t.Expression, b: t.Expression) => t.binaryExpression("!==", a, b);
const and = (a: t.Expression, b: t.Expression) => t.logicalExpression("&&", a, b);
const plus1 = (e: t.Expression) => t.binaryExpression("+", e, num(1));
const minus1 = () => t.unaryExpression("-", num(1));
const declare = (kind: "const" | "let", name: string, init: t.Expression) =>
  t.variableDeclaration(kind, [t.variableDeclarator(id(name), init)]);
const assign = (left: t.LVal & t.Expression, right: t.Expression, op: "=" | "+=" = "=") =>
  t.expressionStatement(t.assignmentExpression(op, left, right));
const createObject = () => call("Object", "create", t.nullLiteral());

const pathLength = () => member("path", "length");
const isEnd = () => eq(id("pos"), pathLength());
const isSlash = () => eq(call("path", "charCodeAt", id("pos")), num(47));
const isBoundary = () => t.logicalExpression("||", isEnd(), isSlash());
// end が -1 なら path.length、そうでなければ end
const orPathLength = (end: string) =>
  t.conditionalExpression(eq(id(end), minus1()), pathLength(), id(end));

// ネストした if を組み立てる
const createChain = () => {
  const root: t.Statement[] = [];
  let cursor = root;
  return {
    root,
    push: (...statements: t.Statement[]) => void cursor.push(...statements),
    when: (cond: t.Expression, ...body: t.Statement[]) => {
      const block = t.blockStatement(body);
      cursor.push(t.ifStatement(cond, block));
      cursor = block.body;
    },
  };
};

const getStaticPrefix = (path: string) => {
  const segments = path.split("/").slice(1);
  const i = segments.findIndex((s) => s.startsWith(":") || s.includes("*"));
  return i === -1 ? segments : segments.slice(0, i);
};

type Route =
  // 自分で pos を持つ独立した経路
  | { plain: false; statements: t.Statement[] }
  // 静的な接頭辞の直後が正規表現なしの `:label`。セグメントの境界と slice を共有できる。
  // lastOnly は「そのラベルがパスの末尾」
  | { plain: true; lastOnly: boolean; body: t.Statement[] };
type RouteNode = {
  routes: Route[];
  literals: Map<string, t.Statement[]>;
  children: Map<string, RouteNode>;
};
const createRouteNode = (): RouteNode => ({
  routes: [],
  literals: new Map(),
  children: new Map(),
});
type MethodEntry = {
  // トライに入れた経路のパス。静的な経路に当たったときに、続けて調べるかの判定に使う
  dynamicPaths: string[];
  // どの経路にも当たる `*`
  star: t.Statement[];
  root: RouteNode;
};

// case がこの数未満の switch は if / else if に展開する。
// 分岐が少ないと jump table や二分探索の利点が無く、比較の連鎖の方が軽い。閾値はベンチで決める
const SWITCH_THRESHOLD = 4;

type Branch = { key: t.Expression; body: t.Statement[] };

// discriminant は呼ぶたびに新しい AST を返す(ノードの共有を避ける)
const emitBranches = (
  discriminant: () => t.Expression,
  branches: Branch[],
): t.Statement[] => {
  if (branches.length === 0) {return [];}
  if (branches.length < SWITCH_THRESHOLD) {
    let tail: t.Statement | null = null;
    for (let i = branches.length - 1; i >= 0; i--) {
      tail = t.ifStatement(
        eq(discriminant(), branches[i].key),
        t.blockStatement(branches[i].body),
        tail,
      );
    }
    return [tail!];
  }
  return [
    t.switchStatement(
      discriminant(),
      branches.map(({ key, body }) =>
        t.switchCase(
          key,
          [
            t.blockStatement(
              body.at(-1)?.type === "BreakStatement" ? body : [...body, t.breakStatement()],
            ),
          ],
        ),
      ),
    ),
  ];
};

const emitTrieBranches = (
  discriminant: () => t.Expression,
  branches: Branch[],
): t.Statement[] =>
  branches.length === 1 ? branches[0].body : emitBranches(discriminant, branches);

// 動的な経路 route が、静的なパス path に当たる可能性があるか。
// false を返すのは絶対に当たらないときだけ(判定しきれないものは true)
const mayMatch = (route: string, path: string) => {
  const expected = route.split("/");
  const actual = path.split("/");
  for (let i = 0; i < expected.length; i++) {
    const segment = expected[i];
    if (segment === "*" && i === expected.length - 1) {return true;}
    if (/[*{?]/.test(segment)) {return true;}
    if (i >= actual.length) {return false;}
    if (segment.startsWith(":") ? actual[i] === "" : segment !== actual[i]) {return false;}
  }
  return expected.length === actual.length;
};

// result を登録順 (index 順) に並べる。要素は少なく、ほぼ整列済みなので挿入ソートにする。
// 整列済みなら比較だけで終わり、何も確保しない
const emitSort = (): t.Statement => {
  const at = (index: t.Expression) => t.memberExpression(id("result"), index, true);
  const orderOf = (e: t.Expression) => t.memberExpression(e, num(2), true);
  const next = () => plus1(id("j"));
  return t.forStatement(
    declare("let", "i", num(1)),
    t.binaryExpression("<", id("i"), member("result", "length")),
    t.updateExpression("++", id("i")),
    t.blockStatement([
      declare("const", "item", at(id("i"))),
      declare("let", "j", t.binaryExpression("-", id("i"), num(1))),
      t.forStatement(
        null,
        and(
          t.binaryExpression(">=", id("j"), num(0)),
          t.binaryExpression(">", orderOf(at(id("j"))), orderOf(id("item"))),
        ),
        t.updateExpression("--", id("j")),
        t.blockStatement([assign(at(next()), at(id("j")))]),
      ),
      assign(at(next()), id("item")),
    ]),
  );
};

// ---- Trie AST ----

const startOf = (d: number) => id(`start${d}`);
const endOf = (d: number) => id(`end${d}`);

// 動的なパラメータを読む段階で、そのセグメントの境界を求める
const boundsOfPrefix = (depth: number, prefixLength: number): t.Statement[] => [
  declare("const", `start${depth}`, num(prefixLength + 1)),
  declare("let", `end${depth}`, call("path", "indexOf", str("/"), startOf(depth))),
  t.ifStatement(eq(endOf(depth), minus1()), assign(endOf(depth), pathLength())),
];

// ---- トライのノード ----

// consumed は、動的ルートの境界変数に一意な名前を付けるために使う
const emitRoutes = (routes: Route[], consumed: number): t.Statement[] => {
  const statements: t.Statement[] = [];
  for (let i = 0; i < routes.length; ) {
    const route = routes[i];
    if (!route.plain) {
      statements.push(...route.statements);
      i++;
      continue;
    }
    // 連続する plain な経路は、境界の判定と slice を 1 回にまとめる(登録順は保たれる)
    const run: Extract<Route, { plain: true }>[] = [];
    for (; i < routes.length; i++) {
      const next = routes[i];
      if (!next.plain) {break;}
      run.push(next);
    }
    let guard: t.Expression = t.binaryExpression(">", endOf(consumed), startOf(consumed));
    // 全部がラベルで終わるなら、末尾かどうかも slice の前に調べる
    const allLast = run.every((r) => r.lastOnly);
    if (allLast) {guard = and(guard, eq(endOf(consumed), pathLength()));}
    const bodies = run.map((r) => {
      const body = r.lastOnly && !allLast
        ? [t.ifStatement(eq(endOf(consumed), pathLength()), t.blockStatement(r.body))]
        : r.body;
      return t.blockStatement(body);
    });
    statements.push(
      t.ifStatement(
        guard,
        t.blockStatement([
          ...(bodies.length === 1 ? bodies[0].body : bodies),
        ]),
      ),
    );
  }
  return statements;
};

const compressRouteNode = (node: RouteNode) => {
  const compressedChildren: [string, RouteNode][] = [];
  let changed = false;
  for (const [label, child] of node.children) {
    compressRouteNode(child);
    let compressedLabel = label;
    let compressedChild = child;
    while (
      compressedChild.routes.length === 0 &&
      compressedChild.literals.size === 0 &&
      compressedChild.children.size === 1
    ) {
      const next = compressedChild.children.entries().next().value;
      if (!next) {break;}
      const [nextLabel, nextChild] = next;
      compressedLabel += `/${nextLabel}`;
      compressedChild = nextChild;
    }
    changed ||= compressedLabel !== label;
    compressedChildren.push([compressedLabel, compressedChild]);
  }
  if (changed) {
    node.children = new Map(compressedChildren);
  }
};

const hasDynamicRoute = (node: RouteNode): boolean =>
  node.routes.length > 0 || [...node.children.values()].some(hasDynamicRoute);

const isPrefixBoundary = (prefix: string): t.Expression =>
  and(
    call("path", "startsWith", str(prefix)),
    t.logicalExpression(
      "||",
      eq(pathLength(), num(prefix.length)),
      eq(call("path", "charCodeAt", num(prefix.length)), num(47)),
    ),
  );

const hasLiteralRoute = (node: RouteNode): boolean =>
  node.literals.size > 0 || [...node.children.values()].some(hasLiteralRoute);

const emitStaticLiteral = (
  path: string,
  body: t.Statement[],
  dynamicPaths: string[],
  hasDynamic: boolean,
  usesLabel: { value: boolean },
): t.Statement => {
  const skip = hasDynamic && !dynamicPaths.some((route) => mayMatch(route, path));
  usesLabel.value ||= skip;
  return t.ifStatement(
    eq(id("path"), str(path)),
    t.blockStatement(skip ? [...body, t.breakStatement(id("matched_static"))] : body),
  );
};

const emitStaticNode = (
  node: RouteNode,
  prefix: string,
  dynamicPaths: string[],
  hasDynamic: boolean,
  usesLabel: { value: boolean },
): t.Statement[] => {
  const own = [...node.literals].map(([path, body]) =>
    emitStaticLiteral(path, body, dynamicPaths, hasDynamic, usesLabel),
  );
  const candidates = [...node.children]
    .filter(([, child]) => hasLiteralRoute(child))
    .map(([segment, child]) => ({ prefix: `${prefix}/${segment}`, child }));
  if (candidates.length === 0) {return own;}

  const shortestLength = Math.min(...candidates.map(({ prefix: path }) => path.length));
  let charIndex = Math.min(prefix.length + 1, shortestLength - 1);
  let bestDistinctCodes = 0;
  for (let index = prefix.length + 1; index < shortestLength; index++) {
    const distinctCodes = new Set(candidates.map(({ prefix: path }) => path.charCodeAt(index))).size;
    if (distinctCodes > bestDistinctCodes) {
      bestDistinctCodes = distinctCodes;
      charIndex = index;
    }
  }
  const byCharCode = new Map<number, typeof candidates>();
  for (const candidate of candidates) {
    const code = candidate.prefix.charCodeAt(charIndex);
    const group = byCharCode.get(code);
    if (group) {group.push(candidate);} else {byCharCode.set(code, [candidate]);}
  }
  const branches = [...byCharCode].map(([code, group]) => ({
    key: num(code),
    body: group.map(({ prefix: childPrefix, child }) => {
      const literalBody = child.literals.get(childPrefix);
      if (literalBody !== undefined && child.children.size === 0) {
        return emitStaticLiteral(
          childPrefix,
          literalBody,
          dynamicPaths,
          hasDynamic,
          usesLabel,
        );
      }
      return t.ifStatement(
        isPrefixBoundary(childPrefix),
        t.blockStatement(emitStaticNode(child, childPrefix, dynamicPaths, hasDynamic, usesLabel)),
      );
    }),
  }));
  return [
    ...own,
    ...emitTrieBranches(() => call("path", "charCodeAt", num(charIndex)), branches),
  ];
};

const emitTrie = (
  root: RouteNode,
  dynamicPaths: string[],
  dynamic: t.Statement[],
): t.Statement[] => {
  if (!hasLiteralRoute(root)) {return dynamic;}
  const usesLabel = { value: false };
  const literals = emitStaticNode(root, "", dynamicPaths, dynamic.length > 0, usesLabel);
  const statements = [...literals, ...dynamic];
  return usesLabel.value
    ? [t.labeledStatement(id("matched_static"), t.blockStatement(statements))]
    : statements;
};

const emitPrefixChildren = (
  prefix: string,
  consumed: number,
  children: [string, RouteNode][],
): t.Statement[] => {
  const candidates = children
    .filter(([, child]) => hasDynamicRoute(child))
    .map(([label, child]) => ({
      prefix: `${prefix}/${label}`,
      consumed: consumed + label.split("/").length,
      child,
    }));
  if (candidates.length === 0) {return [];}
  if (candidates.length < SWITCH_THRESHOLD) {
    return candidates.map(({ prefix: childPrefix, consumed: childDepth, child }) =>
      t.ifStatement(
        isPrefixBoundary(childPrefix),
        t.blockStatement(emitNode(child, childPrefix, childDepth, true)),
      ),
    );
  }

  const shortestLength = Math.min(...candidates.map(({ prefix: p }) => p.length));
  let charIndex = Math.min(prefix.length + 1, shortestLength - 1);
  let bestDistinctCodes = 0;
  for (let index = prefix.length + 1; index < shortestLength; index++) {
    const distinctCodes = new Set(candidates.map(({ prefix: p }) => p.charCodeAt(index))).size;
    if (distinctCodes > bestDistinctCodes) {
      bestDistinctCodes = distinctCodes;
      charIndex = index;
    }
  }
  const byCharCode = new Map<number, typeof candidates>();
  for (const candidate of candidates) {
    const code = candidate.prefix.charCodeAt(charIndex);
    const group = byCharCode.get(code);
    if (group) {group.push(candidate);} else {byCharCode.set(code, [candidate]);}
  }
  return emitTrieBranches(
    () => call("path", "charCodeAt", num(charIndex)),
    [...byCharCode].map(([code, group]) => ({
      key: num(code),
      body: group.map(({ prefix: childPrefix, consumed: childDepth, child }) =>
        t.ifStatement(
          isPrefixBoundary(childPrefix),
          t.blockStatement(emitNode(child, childPrefix, childDepth, true)),
        ),
      ),
    })),
  );
};

function emitNode(
  node: RouteNode,
  prefix: string,
  consumed: number,
  prefixChecked = false,
): t.Statement[] {
  const routeStatements =
    node.routes.length === 0
      ? []
      : [
          ...(node.routes.some((route) => route.plain)
            ? boundsOfPrefix(consumed, prefix.length)
            : []),
          ...emitRoutes(node.routes, consumed),
        ];
  const own =
    node.routes.length === 0
      ? []
      : prefixChecked
        ? routeStatements
        : [
            t.ifStatement(
              isPrefixBoundary(prefix),
              t.blockStatement(routeStatements),
            ),
          ];
  return [
    ...own,
    ...emitPrefixChildren(prefix, consumed, [...node.children]),
  ];
}

/*
  生成される match() の構造:

  1. 静的・動的な経路を同じ trie に格納し、単一子の静的ノードを圧縮する。
  2. 静的な経路は trie の枝で判定し、動的 prefix に到達するまで境界計算をしない。
  3. メソッド: ALL の経路を先に、リクエストのメソッドの経路を後に積む。
  4. 整列: 1〜3 の積み順は登録順とは限らないので、最後に index で整列する(Hono はこの順に実行する)。
*/
export const compile = (routes: [string, string, unknown][]) => {
  const regexps: t.Statement[] = [];
  const methods = new Map<string, MethodEntry>();
  const getMethod = (method: string) => {
    let entry = methods.get(method);
    if (!entry) {
      methods.set(
        method,
        (entry = { dynamicPaths: [], star: [], root: createRouteNode() }),
      );
    }
    return entry;
  };

  // 登録順の index で handler を参照する
  const appendRoute = (index: number, params?: string) =>
    t.expressionStatement(
      call(
        "result",
        "push",
        t.arrayExpression([
          t.memberExpression(id("handlers"), num(index), true),
          id(params ?? "emptyParams"),
          num(index),
        ]),
      ),
    );

  let routeIndex = 0;
  for (const [method, path] of routes) {
    const index = routeIndex++;
    const entry = getMethod(method);

    if (path === "*" || path === "/*") {
      // どの分岐でも当たる(順番は最後の整列でそろえる)
      entry.star.push(appendRoute(index));
      continue;
    }

    const hasStar = path.includes("*");
    const hasLabel = path.includes(":");
    if (!hasStar && !hasLabel) {
      let node = entry.root;
      if (path !== "/") {
        for (const segment of path.slice(1).split("/")) {
          let child = node.children.get(segment);
          if (!child) {node.children.set(segment, (child = createRouteNode()));}
          node = child;
        }
      }
      const literal = node.literals.get(path);
      if (literal) {literal.push(appendRoute(index));}
      else {node.literals.set(path, [appendRoute(index)]);}
      continue;
    }

    // 静的な接頭辞はトライ側で照合済みなので、その後ろから調べる
    const prefix = getStaticPrefix(path);
    const prefixLength = prefix.reduce((n, s) => n + s.length + 1, 0);
    const chain = createChain();
    // 先頭が plain なラベルなら設定する
    let plain: { lastOnly: boolean } | undefined;
    const consume = (literal: string) =>
      chain.when(
        call("path", "startsWith", str(literal), id("pos")),
        assign(id("pos"), num(literal.length), "+="),
      );

    if (!hasLabel) {
      const endsWithStar = path.endsWith("*");
      const endsWithSlashStar = path.endsWith("/*");
      // 末尾の `*` は直前の literal に含めない(境界だけを見る)
      const parts = path.split(splitByStarRe);
      if (endsWithStar) {
        parts.pop();
        if (endsWithSlashStar) {parts[parts.length - 1] = parts[parts.length - 1].slice(0, -1);}
      }
      for (let j = 0; j < parts.length; j++) {
        const literal = j === 0 ? parts[j].slice(prefixLength) : parts[j];
        if (literal) {consume(literal);}
        if (j === parts.length - 1) {
          if (endsWithSlashStar) {chain.when(isBoundary());}
          else if (!endsWithStar) {chain.when(isEnd());}
        } else {
          if (parts[j].endsWith("/")) {chain.when(t.unaryExpression("!", isBoundary()));}
          chain.push(
            declare("const", "index", call("path", "indexOf", str("/"), id("pos"))),
            assign(id("pos"), orPathLength("index")),
          );
        }
      }
      chain.push(appendRoute(index));
    } else {
      const parts = (hasStar ? path.slice(0, -2) : path).match(splitPathRe)!;
      const params = new Map<string, string[]>();
      // 直前が plain なラベルなら、pos は必ず境界にあるので最後の確認が要らない
      let atBoundary = false;
      for (let j = prefix.length; j < parts.length; j++) {
        const part = parts[j];
        if (part.charCodeAt(1) !== 58) {
          consume(part);
          atBoundary = false;
          continue;
        }
        let name = part.slice(2);
        const value = `value${j}`;
        const isLast = j === parts.length - 1 && !hasStar;
        if (name.endsWith("}")) {
          chain.when(isSlash());
          atBoundary = false;
          const open = name.indexOf("{");
          const next = parts[j + 1];
          const lookahead =
            next && next[1] !== ":" && next[1] !== "*"
              ? `(?=${next.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`
              : hasStar
                ? "(?=/|$)"
                : next
                  ? "(?=/)"
                  : "$";
          const regexp = `regexp${regexps.length}`;
          const source = new RegExp(`(?:${name.slice(open + 1, -1)})${lookahead}`).source;
          // d フラグの代わりに y + lastIndex を使い、match 配列を作らない
          regexps.push(declare("const", regexp, t.regExpLiteral(source, "y")));
          name = name.slice(0, open);
          const lastIndex = () => member(regexp, "lastIndex");
          // `^` や後読みが無ければ、部分文字列を作らず path をそのまま照合できる
          if (!hasStar && !/(^|[^[\\])\^|\(\?<[=!]/.test(source)) {
            chain.push(assign(lastIndex(), plus1(id("pos"))));
            chain.when(
              call(regexp, "test", id("path")),
              declare("const", value, call("path", "slice", plus1(id("pos")), lastIndex())),
              assign(id("pos"), lastIndex()),
            );
          } else {
            const reset = () => assign(lastIndex(), num(0));
            chain.push(
              declare("const", "rest", call("path", "slice", plus1(id("pos")))),
              reset(),
              declare("let", "matched", call(regexp, "test", id("rest"))),
            );
            if (hasStar) {
              chain.push(
                t.ifStatement(
                  t.unaryExpression("!", id("matched")),
                  t.blockStatement([
                    declare("const", "slashPos", call("rest", "indexOf", str("/"))),
                    t.ifStatement(
                      notEq(id("slashPos"), minus1()),
                      t.blockStatement([
                        reset(),
                        assign(
                          id("matched"),
                          call(regexp, "test", call("rest", "slice", num(0), id("slashPos"))),
                        ),
                      ]),
                    ),
                  ]),
                ),
              );
            }
            chain.when(
              id("matched"),
              declare("const", value, call("rest", "slice", num(0), lastIndex())),
              assign(id("pos"), plus1(lastIndex()), "+="),
            );
          }
        } else if (j === prefix.length && !hasStar) {
          // 境界の判定は emitRoutes 側で共有し、slice は経路検証の後で行う
          plain = { lastOnly: isLast };
          atBoundary = true;
          if (j < parts.length - 1) {chain.push(declare("let", "pos", endOf(j)));}
        } else {
          chain.when(isSlash());
          atBoundary = true;
          if (isLast) {
            chain.when(
              and(
                notEq(pathLength(), plus1(id("pos"))),
                eq(call("path", "indexOf", str("/"), plus1(id("pos"))), minus1()),
              ),
              declare("const", value, call("path", "slice", plus1(id("pos")))),
            );
          } else {
            chain.push(
              declare("let", "end", call("path", "indexOf", str("/"), plus1(id("pos")))),
              t.ifStatement(eq(id("end"), minus1()), assign(id("end"), pathLength())),
            );
            chain.when(
              notEq(id("end"), plus1(id("pos"))),
              declare("const", value, call("path", "slice", plus1(id("pos")), id("end"))),
              assign(id("pos"), id("end")),
            );
          }
        }
        params.set(name, [...(params.get(name) ?? []), value]);
      }
      if (!atBoundary) {chain.when(hasStar ? isBoundary() : isEnd());}
      // 全部マッチしてから params を作る
      chain.push(
        ...(plain ? [declare("const", `value${prefix.length}`, call("path", "slice", startOf(prefix.length), endOf(prefix.length)))] : []),
        declare("const", "params", createObject()),
        ...[...params].map(([name, values]) =>
          assign(
            t.memberExpression(id("params"), str(name), true),
            values
              .map((v): t.Expression => id(v))
              .reduce((a, b) => t.logicalExpression("||", a, b)),
          ),
        ),
        appendRoute(index, "params"),
      );
    }

    entry.dynamicPaths.push(path);
    let node = entry.root;
    for (const segment of prefix) {
      let child = node.children.get(segment);
      if (!child) {node.children.set(segment, (child = createRouteNode()));}
      node = child;
    }
    node.routes.push(
      plain
        ? { plain: true, lastOnly: plain.lastOnly, body: chain.root }
        : {
            plain: false,
            statements: [
              t.blockStatement([declare("let", "pos", num(prefixLength)), ...chain.root]),
            ],
          },
    );
  }

  const body: t.Statement[] = [declare("const", "result", t.arrayExpression([]))];
  const methodBranches: Branch[] = [];
  for (const [method, entry] of methods) {
    compressRouteNode(entry.root);
    // 静的な経路 → 動的な経路 → `*` の順に積んで、最後に登録順へ整列する
    const statements: t.Statement[] = [
      ...emitTrie(entry.root, entry.dynamicPaths, emitNode(entry.root, "", 0)),
      ...entry.star,
    ];
    if (method === METHOD_NAME_ALL) {
      // メソッドに関係なく積む
      body.push(...statements);
    } else {
      methodBranches.push({ key: str(method), body: statements });
    }
  }
  body.push(...emitBranches(() => id("method"), methodBranches));
  // 経路が 1 本だけなら整列は要らない
  if (routes.length > 1) {body.push(emitSort());}
  body.push(t.returnStatement(id("result")));

  return generate(
    t.file(
      t.program([
        declare("const", "emptyParams", createObject()),
        ...regexps,
        t.functionDeclaration(
          id("match"),
          [id("method"), id("path"), id("handlers")],
          t.blockStatement(body),
        ),
      ]),
    ),
  ).code;
};
