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
    mark: () => ({ body: cursor, index: cursor.length }),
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

type RouteCode = {
  statements: t.Statement[];
  sharedLabel?: { prefixLength: number; value: string; tail: t.Statement[] };
};
type RouteNode = { methods: Map<string, RouteCode[]>; children: Map<string, RouteNode> };
const createRouteNode = (): RouteNode => ({ methods: new Map(), children: new Map() });
type MethodEntry = {
  literals: { key: t.Expression; body: t.Statement[] }[];
  // どの経路にも当たる `*`。元の実装と同じく、他の積み込みが終わった最後に積む
  star: t.Statement[];
  root: RouteNode;
  hasTrie: boolean;
};

// case がこの数未満の switch は if / else if に展開する。
// 分岐が少ないと jump table や二分探索の利点が無く、比較の連鎖の方が軽い。閾値はベンチで決める
const SWITCH_THRESHOLD = 4;

// discriminant は呼ぶたびに新しい AST を返す(ノードの共有を避ける)。
// fallback はどの分岐にも当たらなかったときの文(switch なら default)
const emitBranches = (
  discriminant: () => t.Expression,
  branches: { key: t.Expression; body: t.Statement[] }[],
  fallback: t.Statement[] = [],
): t.Statement[] => {
  if (branches.length === 0) {return fallback;}
  if (branches.length < SWITCH_THRESHOLD) {
    let tail: t.Statement | null = fallback.length > 0 ? t.blockStatement(fallback) : null;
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
    t.switchStatement(discriminant(), [
      ...branches.map(({ key, body }) =>
        t.switchCase(key, [t.blockStatement([...body, t.breakStatement()])]),
      ),
      ...(fallback.length > 0 ? [t.switchCase(null, fallback)] : []),
    ]),
  ];
};

// ---- トライのセグメント分岐 ----
// セグメントは params の値には使わない(値は別に value${j} として slice している)ので、
// slice もハッシュも作らず、境界 (start/end) だけ求めて
// 「長さ / charCodeAt」の整数 switch で候補を絞り、最後に startsWith で検証する。

const startOf = (d: number) => id(`start${d}`);
const endOf = (d: number) => id(`end${d}`);
// 最後のセグメントなら end が path.length になる
const hasMore = (d: number) => notEq(endOf(d), pathLength());

// 深さ d のセグメントの境界だけ求める。slice もハッシュも作らない
const boundsOf = (depth: number): t.Statement[] => [
  declare("const", `start${depth}`, depth === 0 ? num(1) : plus1(endOf(depth - 1))),
  declare("let", `end${depth}`, call("path", "indexOf", str("/"), startOf(depth))),
  t.ifStatement(eq(endOf(depth), minus1()), assign(endOf(depth), pathLength())),
];

type Candidate = { segment: string; body: t.Statement[] };
type Feature = { kind: "length" } | { kind: "char"; index: number };

const keyOf = (f: Feature, s: string) =>
  f.kind === "length" ? s.length : s.charCodeAt(f.index);

const groupBy = (cands: Candidate[], f: Feature) => {
  const groups = new Map<number, Candidate[]>();
  for (const c of cands) {
    const key = keyOf(f, c.segment);
    const group = groups.get(key);
    if (group) {group.push(c);} else {groups.set(key, [c]);}
  }
  return groups;
};

// 最大グループが最小になる特徴を選ぶ(同点は二乗和が小さい方)
const pickFeature = (cands: Candidate[]): Feature => {
  const minLength = Math.min(...cands.map((c) => c.segment.length));
  const features: Feature[] = [{ kind: "length" }];
  // minLength 未満の位置だけ。短い候補にとっては範囲外(次のセグメント)を読むことになる
  for (let i = 0; i < minLength; i++) {features.push({ kind: "char", index: i });}
  let best!: Feature;
  let bestMax = Infinity;
  let bestSquares = Infinity;
  for (const f of features) {
    const sizes = [...groupBy(cands, f).values()].map((g) => g.length);
    if (sizes.length === 1) {continue;} // 割れない特徴
    const max = Math.max(...sizes);
    const squares = sizes.reduce((n, s) => n + s * s, 0);
    if (max < bestMax || (max === bestMax && squares < bestSquares)) {
      best = f;
      bestMax = max;
      bestSquares = squares;
    }
  }
  return best; // 互いに異なる 2 個以上なら、長さか文字位置のどれかで必ず割れる
};

const emitSegmentSwitch = (
  depth: number,
  cands: Candidate[],
  lengthKnown = false,
): t.Statement[] => {
  if (cands.length < SWITCH_THRESHOLD) {
    // 少数なら絞り込まず、長さ → startsWith を順に確かめる if / else if にする
    let tail: t.Statement | null = null;
    for (let i = cands.length - 1; i >= 0; i--) {
      const { segment, body } = cands[i];
      const checks: t.Expression[] = [];
      if (!lengthKnown) {
        checks.push(
          eq(endOf(depth), t.binaryExpression("+", startOf(depth), num(segment.length))),
        );
      }
      // 絞り込みは候補選びだけなので、最後に必ず全体を検証する
      checks.push(call("path", "startsWith", str(segment), startOf(depth)));
      tail = t.ifStatement(
        checks.reduce((a, b) => t.logicalExpression("&&", a, b)),
        t.blockStatement(body),
        tail,
      );
    }
    return [tail!];
  }
  const feature = pickFeature(cands);
  const discriminant = () =>
    feature.kind === "length"
      ? t.binaryExpression("-", endOf(depth), startOf(depth))
      : call(
          "path",
          "charCodeAt",
          feature.index === 0
            ? startOf(depth)
            : t.binaryExpression("+", startOf(depth), num(feature.index)),
        );
  const branches = [...groupBy(cands, feature)].map(([key, group]) => ({
    key: num(key),
    body: emitSegmentSwitch(depth, group, lengthKnown || feature.kind === "length"),
  }));
  return emitBranches(discriminant, branches);
};

/*
  生成される match() の構造:

  1. 静的な経路: パス全体を 1 つの switch (path) で比べる。同時に 2 つ以上は当たらない。
  2. 動的な経路: 静的なセグメントで組んだトライを辿り、深さごとに「経路の追加順」で積む。
     静的な経路は 1. で解決済みなので、ここへ来るのは動的な経路だけになる。深い側
     (=動的な経路)は追加順 = 登録順に積まれるので、match 側でのソートが要らなくなる。
  3. メソッド: 動的な経路を登録順に積むため、メソッドの判定は最後に置く。
*/
export const compile = (routes: [string, string, unknown][]) => {
  const regexps: t.Statement[] = [];
  const methods = new Map<string, MethodEntry>();
  const getMethod = (method: string) => {
    let entry = methods.get(method);
    if (!entry) {
      methods.set(
        method,
        (entry = { literals: [], star: [], root: createRouteNode(), hasTrie: false }),
      );
    }
    return entry;
  };

  // [handler, params, 登録順] を積む。ソートが要る構成でも match 側で詰め直せるように 3 つ目を残す
  const appendRoute = (path: string, method: string, params?: string) =>
    t.expressionStatement(
      t.callExpression(id("appendHandlers"), [
        id("result"),
        t.memberExpression(
          t.memberExpression(id("handlers"), str(path), true),
          str(method),
          true,
        ),
        id(params ?? "emptyParams"),
      ]),
    );

  for (const [method, path] of routes) {
    const entry = getMethod(method);

    if (path === "*" || path === "/*") {
      // どの分岐でも当たるので、このメソッドの最後に積む(元の実装と同じ順序になる)
      entry.star.push(appendRoute(path, method));
      continue;
    }

    const hasStar = path.includes("*");
    const hasLabel = path.includes(":");
    if (!hasStar && !hasLabel) {
      entry.literals.push({ key: str(path), body: [appendRoute(path, method)] });
      continue;
    }

    // 静的な接頭辞はトライ側で照合済みなので、その後ろから調べる
    const prefix = getStaticPrefix(path);
    const prefixLength = prefix.reduce((n, s) => n + s.length + 1, 0);
    const chain = createChain();
    let sharedLabelBoundary: { body: t.Statement[]; index: number } | undefined;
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
      chain.push(appendRoute(path, method));
    } else {
      const parts = (hasStar ? path.slice(0, -2) : path).match(splitPathRe)!;
      const params = new Map<string, string[]>();
      for (let j = prefix.length; j < parts.length; j++) {
        const part = parts[j];
        if (part.charCodeAt(1) !== 58) {
          consume(part);
          continue;
        }
        chain.when(isSlash());
        let name = part.slice(2);
        const canShareLabel = j === prefix.length && !hasStar && !name.endsWith("}");
        const value = `value${j}`;
        if (name.endsWith("}")) {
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
          const reset = () => assign(member(regexp, "lastIndex"), num(0));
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
            declare("const", value, call("rest", "slice", num(0), member(regexp, "lastIndex"))),
            assign(id("pos"), plus1(member(regexp, "lastIndex")), "+="),
          );
        } else {
          if (j === parts.length - 1 && !hasStar) {
            chain.push(declare("const", "end", pathLength()));
            chain.when(
              t.logicalExpression(
                "&&",
                notEq(id("end"), plus1(id("pos"))),
                t.unaryExpression("!", call("path", "includes", str("/"), plus1(id("pos")))),
              ),
              declare("const", value, call("path", "slice", plus1(id("pos")), id("end"))),
              assign(id("pos"), id("end")),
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
        if (canShareLabel) {
          sharedLabelBoundary = chain.mark();
        }
        params.set(name, [...(params.get(name) ?? []), value]);
      }
      chain.when(hasStar ? isBoundary() : isEnd());
      // 全部マッチしてから params を作る
      chain.push(
        declare("const", "params", createObject()),
        ...[...params].map(([name, values]) =>
          assign(
            t.memberExpression(id("params"), str(name), true),
            values
              .map((v): t.Expression => id(v))
              .reduce((a, b) => t.logicalExpression("||", a, b)),
          ),
        ),
        appendRoute(path, method, "params"),
      );
    }

    // 動的な経路は、このメソッドの列の末尾へ(= 経路の追加順に)積む
    let node = entry.root;
    for (const segment of prefix) {
      let child = node.children.get(segment);
      if (!child) {node.children.set(segment, (child = createRouteNode()));}
      node = child;
    }
    let sharedLabel: RouteCode["sharedLabel"];
    if (sharedLabelBoundary) {
      const tail = sharedLabelBoundary.body
        .slice(sharedLabelBoundary.index)
        .map((statement) => t.cloneNode(statement, true));
      sharedLabel = { prefixLength, value: `value${prefix.length}`, tail };
    }
    node.methods.set(
      method,
      (node.methods.get(method) ?? []).concat([
        {
          statements: [t.blockStatement([declare("let", "pos", num(prefixLength)), ...chain.root])],
          sharedLabel,
        },
      ]),
    );
    entry.hasTrie = true;
  }

  const emitRouteCodes = (routeCodes: RouteCode[]) => {
    const statements: t.Statement[] = [];
    for (let i = 0; i < routeCodes.length; ) {
      const current = routeCodes[i];
      const shared = current.sharedLabel;
      if (!shared) {
        statements.push(...current.statements);
        i++;
        continue;
      }

      let end = i + 1;
      const sharedTails = [shared.tail];
      while (end < routeCodes.length) {
        const next = routeCodes[end].sharedLabel;
        if (
          !next ||
          next.prefixLength !== shared.prefixLength ||
          next.value !== shared.value
        ) {
          break;
        }
        sharedTails.push(next.tail);
        end++;
      }
      if (end === i + 1) {
        statements.push(...current.statements);
        i++;
        continue;
      }

      statements.push(
        t.blockStatement([
          declare("let", "pos", num(shared.prefixLength)),
          t.ifStatement(
            isSlash(),
            t.blockStatement([
              declare("let", "end", call("path", "indexOf", str("/"), plus1(id("pos")))),
              t.ifStatement(eq(id("end"), minus1()), assign(id("end"), pathLength())),
              t.ifStatement(
                notEq(id("end"), plus1(id("pos"))),
                t.blockStatement([
                  declare("const", shared.value, call("path", "slice", plus1(id("pos")), id("end"))),
                  assign(id("pos"), id("end")),
                  ...sharedTails.map((tail) => t.blockStatement(tail)),
                ]),
              ),
            ]),
          ),
        ]),
      );
      i = end;
    }
    return statements;
  };

  // 深さごとに、静的なセグメントで case を選び、動的な経路は該当する case にだけ積む。
  // only を渡すと、そのメソッドの経路だけを出力する(メソッドごとにトライを出すため)
  const emitRouter = (
    depth: number,
    children: [string, RouteNode][],
    only: string,
  ): { statements: t.Statement[]; routes: number } => {
    let routes = 0;
    const candidates: Candidate[] = [];
    for (const [segment, child] of children) {
      const body: t.Statement[] = [];
      // methods は経路の追加順なので、この順に積むと登録順になる
      let subtreeRoutes = 0;
      for (const [method, routeCodes] of child.methods) {
        if (method !== only) {continue;}
        body.push(...emitRouteCodes(routeCodes));
        subtreeRoutes += routeCodes.length;
      }
      if (child.children.size > 0) {
        const deeper = emitRouter(depth + 1, [...child.children], only);
        // 子孫にこのメソッドの経路が無ければ、降りる意味が無い
        if (deeper.routes > 0) {
          subtreeRoutes += deeper.routes;
          body.push(
            t.ifStatement(
              hasMore(depth),
              t.blockStatement([...boundsOf(depth + 1), ...deeper.statements]),
            ),
          );
        }
      }
      // このメソッドに経路が無いセグメントは、何もしない case にしかならない
      if (subtreeRoutes === 0) {continue;}
      routes += subtreeRoutes;
      candidates.push({ segment, body });
    }
    return { statements: candidates.length > 0 ? emitSegmentSwitch(depth, candidates) : [], routes };
  };

  // あるメソッドの動的な経路を、深さベースのトライとして組み立てる。
  // 先頭セグメント (深さ 0) は全メソッドで共有する
  const emitRouterRoot = (only: string): t.Statement[] => {
    const roots = new Map<string, RouteNode>();
    // 静的な接頭辞を持たない経路 (`/:root` など) は深さ 0 に積まれる
    const atRoot: t.Statement[] = [];
    for (const entry of methods.values()) {
      // 深さ 0 の経路は、どの先頭セグメントにも属さない
      atRoot.push(...emitRouteCodes(entry.root.methods.get(only) ?? []));
      for (const [segment, child] of entry.root.children) {
        let root = roots.get(segment);
        if (!root) {roots.set(segment, (root = createRouteNode()));}
        for (const [method, routeCodes] of child.methods) {
          if (method !== only) {continue;}
          root.methods.set(method, (root.methods.get(method) ?? []).concat(routeCodes));
        }
        for (const [name, node] of child.children) {
          if (!root.children.has(name)) {root.children.set(name, node);}
        }
      }
    }
    const candidates: Candidate[] = [];
    for (const [segment, root] of roots) {
      const body: t.Statement[] = [];
      const routeCodes: RouteCode[] = [];
      for (const codes of root.methods.values()) {
        routeCodes.push(...codes);
      }
      body.push(...emitRouteCodes(routeCodes));
      let routes = routeCodes.length;
      if (root.children.size > 0) {
        const deeper = emitRouter(1, [...root.children], only);
        // 子孫にこのメソッドの経路が無ければ、降りる意味が無い
        if (deeper.routes > 0) {
          routes += deeper.routes;
          body.push(
            t.ifStatement(
              hasMore(0),
              t.blockStatement([...boundsOf(1), ...deeper.statements]),
            ),
          );
        }
      }
      // このメソッドに経路が無いセグメントは、何もしない case にしかならない
      if (routes === 0) {continue;}
      candidates.push({ segment, body });
    }
    // 先頭セグメントで分岐するものが無ければ、境界を求める必要も無い
    if (candidates.length === 0) {
      return atRoot;
    }
    return [...boundsOf(0), ...atRoot, ...emitSegmentSwitch(0, candidates)];
  };

  const body: t.Statement[] = [declare("const", "result", t.arrayExpression([]))];
  const methodBranches: { key: t.Expression; body: t.Statement[] }[] = [];
  for (const [method, entry] of methods) {
    // 1. 静的な経路: パス全体を比べる。当たればそのメソッドの照合は打ち切る
    // 2. 動的な経路: 深さベースのトライ。このメソッドの経路だけを積む
    // 3. `*` は他の積み込みが終わった最後に積む(元の実装と同じ順序になる)
    // 2. は静的な経路に当たらなかったときだけ調べる(fallback)。
    // このメソッド自身がトライを持つ場合だけ出す(無ければ空文や空分岐が残る)
    const dynamic: t.Statement[] = entry.hasTrie ? emitRouterRoot(method) : [];
    const statements: t.Statement[] = [
      ...emitBranches(() => id("path"), entry.literals, dynamic),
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
  body.push(t.returnStatement(id("result")));

  // [handler, params, 登録順] の形で積むので、match 側の詰め替えが不要
  const appendHandlers = t.functionDeclaration(
    id("appendHandlers"),
    [id("result"), id("routeHandlers"), id("params")],
    t.blockStatement([
      t.forOfStatement(
        t.variableDeclaration("const", [t.variableDeclarator(id("handler"))]),
        id("routeHandlers"),
        t.expressionStatement(
          call(
            "result",
            "push",
            t.arrayExpression([
              // routeHandlers の要素は [登録順, handler]
              t.memberExpression(id("handler"), num(1), true),
              id("params"),
              t.memberExpression(id("handler"), num(0), true),
            ]),
          ),
        ),
      ),
    ]),
  );

  return generate(
    t.file(
      t.program([
        declare("const", "emptyParams", createObject()),
        ...regexps,
        appendHandlers,
        t.functionDeclaration(
          id("match"),
          [id("method"), id("path"), id("handlers")],
          t.blockStatement(body),
        ),
      ]),
    ),
  ).code;
};
