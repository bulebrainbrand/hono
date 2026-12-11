import { generate } from '@babel/generator'
import * as t from '@babel/types'
import { METHOD_NAME_ALL } from 'hono/router'
export const compile = (routes: [string, string, unknown][]) => {
  const funcBody: t.Statement[] = []
  const resultPush = (...arg: (t.Expression | t.SpreadElement | t.ArgumentPlaceholder)[]) =>
    callMethod('result', 'push', ...arg)
  const handlersRef = (
    path: string,
    method: string,
    params: t.Expression = t.identifier('emptyParams')
  ) =>
    t.spreadElement(
      t.callExpression(
        t.memberExpression(
          t.memberExpression(
            t.memberExpression(
              t.identifier('handlers'),
              t.isValidIdentifier(path) ? t.identifier(path) : t.stringLiteral(path),
              !t.isValidIdentifier(path)
            ),
            t.isValidIdentifier(method) ? t.identifier(method) : t.stringLiteral(method),
            !t.isValidIdentifier(method)
          ),
          t.identifier('map'),
          false
        ),
        [
          t.arrowFunctionExpression(
            [t.identifier('handler')],
            t.arrayExpression([
              t.memberExpression(t.identifier('handler'), t.numericLiteral(0), true),
              t.memberExpression(t.identifier('handler'), t.numericLiteral(1), true),
              params,
            ])
          ),
        ]
      )
    )
  const callMethod = (
    vari: string,
    method: string,
    ...arg: (t.Expression | t.SpreadElement | t.ArgumentPlaceholder)[]
  ) => t.callExpression(t.memberExpression(t.identifier(vari), t.identifier(method), false), arg)
  funcBody.push(
    t.variableDeclaration('const', [
      t.variableDeclarator(t.identifier('result'), t.arrayExpression([])),
    ]),
    t.variableDeclaration('const', [
      t.variableDeclarator(
        t.identifier('emptyParams'),
        callMethod('Object', 'create', t.nullLiteral())
      ),
    ])
  )

  const splitPathRe = /\/(:\w+(?:{(?:(?:{[\d,]+})|[^}])+})?)|\/[^\/\?]+|\/$|(\?)/g
  const splitByStarRe = /\*(?=\/|$)/
  const methodStatements: Map<string, t.Statement[]> = new Map()
  /* const route = Object.entries(router.routes)
    .map(([key, value]) => Object.entries(value).map(([key2, value2]) => [key2, key, value2]))
    .flat(1) as [string, string, unknown][];
  console.log(route);*/
  for (const [routeMethod, routePath, _handler] of routes) {
    if (!methodStatements.has(routeMethod)) {
      methodStatements.set(routeMethod, [])
    }
    if (routePath === '*' || routePath === '/*') {
      methodStatements
        .get(routeMethod)!
        .push(t.expressionStatement(resultPush(handlersRef(routePath, routeMethod))))
      continue
    }
    const hasStar = routePath.includes('*')
    const hasLabel = routePath.includes(':')
    if (!hasStar && !hasLabel) {
      methodStatements
        .get(routeMethod)!
        .push(
          t.ifStatement(
            t.binaryExpression('===', t.identifier('path'), t.stringLiteral(routePath)),
            t.expressionStatement(resultPush(handlersRef(routePath, routeMethod)))
          )
        )
    } else if (hasStar && !hasLabel) {
      const endsWithStar = routePath.charCodeAt(routePath.length - 1) === 42
      const endsWithSlashStar = routePath.endsWith('/*')
      // Split before removing the tail wildcard so a preceding literal `*` stays literal.
      const parts = routePath.split(splitByStarRe)
      if (endsWithStar) {
        parts.pop()
        if (endsWithSlashStar) {
          parts[parts.length - 1] = parts[parts.length - 1].slice(0, -1)
        }
      }

      const lastIndex = parts.length - 1
      let expects: t.Statement[] = []
      let cursor = expects
      const updateExpects = (cond: t.Expression, body: t.Statement[] = []) => {
        const block = t.blockStatement(body)
        cursor.push(t.ifStatement(cond, block))
        cursor = block.body
      }
      const pushStatementToExpects = (...statement: t.Statement[]) => {
        cursor.push(...statement)
      }
      for (let j = 0, len = parts.length; j < len; j++) {
        const part = parts[j]
        updateExpects(
          callMethod('path', 'startsWith', t.stringLiteral(part), t.identifier('pos')),
          [
            t.expressionStatement(
              t.assignmentExpression('+=', t.identifier('pos'), t.numericLiteral(part.length))
            ),
          ]
        )
        if (j === lastIndex) {
          if (endsWithSlashStar) {
            updateExpects(
              t.logicalExpression(
                '||',
                t.binaryExpression(
                  '===',
                  t.memberExpression(t.identifier('path'), t.identifier('length'), false),
                  t.identifier('pos')
                ),
                t.binaryExpression(
                  '===',
                  callMethod('path', 'charCodeAt', t.identifier('pos')),
                  t.numericLiteral(47)
                )
              )
            )
          } else if (!endsWithStar) {
            updateExpects(
              t.binaryExpression(
                '===',
                t.memberExpression(t.identifier('path'), t.identifier('length'), false),
                t.identifier('pos')
              )
            )
          }
        } else {
          const standalone = part.charCodeAt(part.length - 1) === 47
          if (standalone) {
            updateExpects(
              t.unaryExpression(
                '!',
                t.logicalExpression(
                  '||',
                  t.binaryExpression(
                    '===',
                    t.memberExpression(t.identifier('path'), t.identifier('length'), false),
                    t.identifier('pos')
                  ),
                  t.binaryExpression(
                    '===',
                    callMethod('path', 'charCodeAt', t.identifier('pos')),
                    t.numericLiteral(47)
                  )
                )
              )
            )
          }
          pushStatementToExpects(
            t.variableDeclaration('const', [
              t.variableDeclarator(
                t.identifier('index'),
                callMethod('path', 'indexOf', t.stringLiteral('/'), t.identifier('pos'))
              ),
            ]),
            t.expressionStatement(
              t.assignmentExpression(
                '=',
                t.identifier('pos'),
                t.conditionalExpression(
                  t.binaryExpression(
                    '===',
                    t.identifier('index'),
                    t.unaryExpression('-', t.numericLiteral(1))
                  ),
                  t.memberExpression(t.identifier('path'), t.identifier('length'), false),
                  t.identifier('index')
                )
              )
            )
          )
        }
      }
      // push handler insert in last IfStatement
      pushStatementToExpects(t.expressionStatement(resultPush(handlersRef(routePath, routeMethod))))

      methodStatements
        .get(routeMethod)!
        .push(
          t.blockStatement([
            t.variableDeclaration('let', [
              t.variableDeclarator(t.identifier('pos'), t.numericLiteral(0)),
            ]),
            ...expects,
          ])
        )
    } else {
      const parts = (hasStar ? routePath.slice(0, -2) : routePath).match(splitPathRe) as string[]

      const lastIndex = parts.length - 1
      let expects: t.Statement[] = []
      let cursor = expects
      const updateExpects = (cond: t.Expression, body: t.Statement[] = []) => {
        const block = t.blockStatement(body)
        cursor.push(t.ifStatement(cond, block))
        cursor = block.body
      }
      const pushStatementToExpects = (...statement: t.Statement[]) => {
        cursor.push(...statement)
      }
      for (let j = 0, len = parts.length; j < len; j++) {
        const part = parts[j]
        if (part.charCodeAt(1) === 58) {
          updateExpects(
            t.binaryExpression(
              '===',
              callMethod('path', 'charCodeAt', t.identifier('pos')),
              t.numericLiteral(47)
            )
          )
          let name = part.slice(2)
          pushStatementToExpects(
            t.variableDeclaration('let', [t.variableDeclarator(t.identifier('value'))])
          )
          if (name.charCodeAt(name.length - 1) === 125) {
            // :label{pattern}
            const openBracePos = name.indexOf('{')
            const next = parts[j + 1]
            const lookahead =
              next && next !== '?' && next[1] !== ':' && next[1] !== '*'
                ? `(?=${next})`
                : hasStar
                  ? '(?=/|$)'
                  : next
                    ? '(?=/)'
                    : '$'
            const pattern = `(?:${name.slice(openBracePos + 1, -1)})${lookahead}`
            name = name.slice(0, openBracePos)
            pushStatementToExpects(
              t.variableDeclaration('const', [
                t.variableDeclarator(
                  t.identifier('regexp'),
                  t.regExpLiteral(pattern.replace(/\//g, '\\/'), 'd')
                ),
              ]),
              t.variableDeclaration('const', [
                t.variableDeclarator(
                  t.identifier('restPath'),
                  callMethod(
                    'path',
                    'slice',
                    t.binaryExpression('+', t.identifier('pos'), t.numericLiteral(1))
                  )
                ),
              ]),
              t.variableDeclaration('let', [
                t.variableDeclarator(
                  t.identifier('match'),
                  callMethod('regexp', 'exec', t.identifier('restPath'))
                ),
              ]),
              ...(hasStar
                ? [
                    t.ifStatement(
                      t.binaryExpression(
                        '!==',
                        t.optionalMemberExpression(
                          t.identifier('match'),
                          t.identifier('index'),
                          false,
                          true
                        ),
                        t.numericLiteral(0)
                      ),
                      t.blockStatement([
                        t.variableDeclaration('const', [
                          t.variableDeclarator(
                            t.identifier('slashPos'),
                            callMethod('restPath', 'indexOf', t.stringLiteral('/'))
                          ),
                        ]),
                        t.ifStatement(
                          t.binaryExpression(
                            '!==',
                            t.identifier('slashPos'),
                            t.unaryExpression('-', t.numericLiteral(1))
                          ),
                          t.expressionStatement(
                            t.assignmentExpression(
                              '=',
                              t.identifier('match'),
                              callMethod(
                                'regexp',
                                'exec',
                                callMethod(
                                  'restPath',
                                  'slice',
                                  t.numericLiteral(0),
                                  t.identifier('slashPos')
                                )
                              )
                            )
                          )
                        ),
                      ])
                    ),
                  ]
                : [])
            )
            updateExpects(
              t.logicalExpression(
                '&&',
                t.unaryExpression('!', t.unaryExpression('!', t.identifier('match'))),
                t.binaryExpression(
                  '===',
                  t.memberExpression(
                    t.memberExpression(
                      t.memberExpression(t.identifier('match'), t.identifier('indices'), false),
                      t.numericLiteral(0),
                      true
                    ),
                    t.numericLiteral(0),
                    true
                  ),
                  t.numericLiteral(0)
                )
              ),
              [
                t.expressionStatement(
                  t.assignmentExpression(
                    '=',
                    t.identifier('value'),
                    callMethod(
                      'restPath',
                      'slice',
                      t.spreadElement(
                        t.memberExpression(
                          t.memberExpression(t.identifier('match'), t.identifier('indices'), false),
                          t.numericLiteral(0),
                          true
                        )
                      )
                    )
                  )
                ),
                t.expressionStatement(
                  t.assignmentExpression(
                    '+=',
                    t.identifier('pos'),
                    t.binaryExpression(
                      '+',
                      t.memberExpression(
                        t.memberExpression(
                          t.memberExpression(t.identifier('match'), t.identifier('indices'), false),
                          t.numericLiteral(0),
                          true
                        ),
                        t.numericLiteral(1),
                        true
                      ),
                      t.numericLiteral(1)
                    )
                  )
                ),
              ]
            )
          } else {
            pushStatementToExpects(
              t.variableDeclaration('let', [
                t.variableDeclarator(
                  t.identifier('endValuePos'),
                  callMethod(
                    'path',
                    'indexOf',
                    t.stringLiteral('/'),
                    t.binaryExpression('+', t.identifier('pos'), t.numericLiteral(1))
                  )
                ),
              ]),
              t.ifStatement(
                t.binaryExpression(
                  '===',
                  t.identifier('endValuePos'),
                  t.unaryExpression('-', t.numericLiteral(1))
                ),
                t.expressionStatement(
                  t.assignmentExpression(
                    '=',
                    t.identifier('endValuePos'),
                    t.memberExpression(t.identifier('path'), t.identifier('length'), false)
                  )
                )
              )
            )
            updateExpects(
              t.binaryExpression(
                '!==',
                t.identifier('endValuePos'),
                t.binaryExpression('+', t.identifier('pos'), t.numericLiteral(1))
              ),
              [
                t.expressionStatement(
                  t.assignmentExpression(
                    '=',
                    t.identifier('value'),
                    callMethod(
                      'path',
                      'slice',
                      t.binaryExpression('+', t.identifier('pos'), t.numericLiteral(1)),
                      t.identifier('endValuePos')
                    )
                  )
                ),
                t.expressionStatement(
                  t.assignmentExpression('=', t.identifier('pos'), t.identifier('endValuePos'))
                ),
              ]
            )
          }
          pushStatementToExpects(
            t.expressionStatement(
              t.assignmentExpression(
                '||=',
                t.memberExpression(t.identifier('params'), t.stringLiteral(name), true),
                t.identifier('value')
              )
            )
          )
        } else {
          updateExpects(
            t.binaryExpression(
              '===',
              callMethod('path', 'indexOf', t.stringLiteral(part), t.identifier('pos')),
              t.identifier('pos')
            ),
            [
              t.expressionStatement(
                t.assignmentExpression('+=', t.identifier('pos'), t.numericLiteral(part.length))
              ),
            ]
          )
        }
        if (j === lastIndex) {
          // hasStarがtrueなら!(hasStar && path.charCodeAt(pos) === 47)は!path.charCodeAt(pos) === 47と等価だが hasStarがfalseなら確定でtrue
          const isLastExpressionAlwaysTrueOrMatterRuntimeValue = hasStar
          if (isLastExpressionAlwaysTrueOrMatterRuntimeValue) {
            // !( pos !== path.length && path.charCodeAt(pos) !== 47))はpos === path.length || path.charCodeAt(pos) === 47と等価のはずです
            updateExpects(
              t.logicalExpression(
                '||',
                t.binaryExpression(
                  '===',
                  t.identifier('pos'),
                  t.memberExpression(t.identifier('path'), t.identifier('length'), false)
                ),
                t.binaryExpression(
                  '===',
                  callMethod('path', 'charCodeAt', t.identifier('pos')),
                  t.numericLiteral(47)
                )
              )
            )
          } else {
            updateExpects(
              t.binaryExpression(
                '===',
                t.identifier('pos'),
                t.memberExpression(t.identifier('path'), t.identifier('length'), false)
              )
            )
          }
        }
      }
      pushStatementToExpects(
        t.expressionStatement(
          resultPush(handlersRef(routePath, routeMethod, t.identifier('params')))
        )
      )
      methodStatements
        .get(routeMethod)!
        .push(
          t.blockStatement([
            t.variableDeclaration('const', [
              t.variableDeclarator(
                t.identifier('params'),
                callMethod('Object', 'create', t.nullLiteral())
              ),
            ]),
            t.variableDeclaration('let', [
              t.variableDeclarator(t.identifier('pos'), t.numericLiteral(0)),
            ]),
            ...expects,
          ])
        )
    }
  }

  for (const [method, statements] of methodStatements) {
    if (method === METHOD_NAME_ALL) {
      funcBody.push(...statements)
    } else {
      funcBody.push(
        t.ifStatement(
          t.binaryExpression('===', t.identifier('method'), t.stringLiteral(method)),
          t.blockStatement(statements)
        )
      )
    }
  }
  funcBody.push(t.returnStatement(t.identifier('result')))
  const func = t.functionDeclaration(
    t.identifier('match'),
    [t.identifier('method'), t.identifier('path'), t.identifier('handlers')],
    t.blockStatement(funcBody)
  )
  const file = t.file(t.program([func]))
  return generate(file).code
}
