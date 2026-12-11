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

type RouteNode = { statements: t.Statement[]; children: Map<string, RouteNode> };
const createRouteNode = (): RouteNode => ({ statements: [], children: new Map() });

const getStaticPrefix = (path: string) => {
  const segments = path.split("/").slice(1);
  const i = segments.findIndex((s) => s.startsWith(":") || s.includes("*"));
  return i === -1 ? segments : segments.slice(0, i);
};

const emitRouteSwitch = (node: RouteNode, depth: number, start: t.Expression): t.Statement[] => {
  const end = `end${depth}`;
  const segment = `segment${depth}`;
  return [
    declare("const", end, call("path", "indexOf", str("/"), start)),
    declare(
      "const",
      segment,
      call(
        "path",
        "slice",
        start,
        t.conditionalExpression(eq(id(end), minus1()), pathLength(), id(end)),
      ),
    ),
    t.switchStatement(
      id(segment),
      [...node.children].map(([name, child]) =>
        t.switchCase(str(name), [
          t.blockStatement([
            ...child.statements,
            ...(child.children.size > 0
              ? [
                  t.ifStatement(
                    notEq(id(end), minus1()),
                    t.blockStatement(emitRouteSwitch(child, depth + 1, plus1(id(end)))),
                  ),
                ]
              : []),
            t.breakStatement(),
          ]),
        ]),
      ),
    ),
  ];
};

export const compile = (routes: [string, string, unknown][]) => {
  const regexps: t.Statement[] = [];
  const methods = new Map<string, { literals: t.SwitchCase[]; root: RouteNode }>();

  const append = (path: string, method: string, params = "emptyParams") =>
    t.expressionStatement(
      t.callExpression(id("appendHandlers"), [
        id("result"),
        t.memberExpression(
          t.memberExpression(id("handlers"), str(path), true),
          str(method),
          true,
        ),
        id(params),
      ]),
    );

  for (const [method, path] of routes) {
    let entry = methods.get(method);
    if (!entry) {methods.set(method, (entry = { literals: [], root: createRouteNode() }));}

    if (path === "*" || path === "/*") {
      entry.root.statements.push(append(path, method));
      continue;
    }
    const hasStar = path.includes("*");
    const hasLabel = path.includes(":");
    if (!hasStar && !hasLabel) {
      entry.literals.push(t.switchCase(str(path), [append(path, method), t.breakStatement()]));
      continue;
    }

    // 静的な接頭辞はトライ側で照合済みなので、その後ろから調べる
    const prefix = getStaticPrefix(path);
    const prefixLength = prefix.reduce((n, s) => n + s.length + 1, 0);
    const chain = createChain();
    const consume = (literal: string) =>
      chain.when(
        call("path", "startsWith", str(literal), id("pos")),
        assign(id("pos"), num(literal.length), "+="),
      );

    if (!hasLabel) {
      const endsWithStar = path.endsWith("*");
      const endsWithSlashStar = path.endsWith("/*");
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
            assign(
              id("pos"),
              t.conditionalExpression(eq(id("index"), minus1()), pathLength(), id("index")),
            ),
          );
        }
      }
      chain.push(append(path, method));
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
        append(path, method, "params"),
      );
    }

    let node = entry.root;
    for (const segment of prefix) {
      let child = node.children.get(segment);
      if (!child) {node.children.set(segment, (child = createRouteNode()));}
      node = child;
    }
    node.statements.push(
      t.blockStatement([declare("let", "pos", num(prefixLength)), ...chain.root]),
    );
  }

  const body: t.Statement[] = [declare("const", "result", t.arrayExpression([]))];
  const methodCases: t.SwitchCase[] = [];
  for (const [method, { literals, root }] of methods) {
    const statements = [
      ...(literals.length > 0 ? [t.switchStatement(id("path"), literals)] : []),
      ...(root.children.size > 0 ? emitRouteSwitch(root, 0, num(1)) : []),
      ...root.statements,
    ];
    if (method === METHOD_NAME_ALL) {
      body.push(...statements);
    } else {
      methodCases.push(
        t.switchCase(str(method), [t.blockStatement([...statements, t.breakStatement()])]),
      );
    }
  }
  if (methodCases.length > 0) {body.push(t.switchStatement(id("method"), methodCases));}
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
