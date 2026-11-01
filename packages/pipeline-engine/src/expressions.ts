import type { ExecutionContext, BinaryDataEntry } from "./types"

const EXPRESSION_RE = /\{\{\s*(.+?)\s*\}\}/g
const FORBIDDEN_PATH_PARTS = new Set(["__proto__", "prototype", "constructor"])

function hasExpressionMarkers(value: string): boolean {
  return /\{\{/.test(value) && /\}\}/.test(value)
}

export interface ExpressionContext {
  $json: Record<string, unknown>
  $node: Record<string, Record<string, unknown>>
  $items: unknown[]
  $env: Record<string, string | undefined>
  $now: Date
  $run: Record<string, unknown>
  $binary: Record<string, BinaryDataEntry[]>
  $staticData: Record<string, unknown>
  $branch: Record<string, unknown>
  $loop: Record<string, unknown>
}

export function buildExpressionContext(context: ExecutionContext): ExpressionContext {
  const $node: Record<string, Record<string, unknown>> = Object.create(null)
  const $json: Record<string, unknown> = Object.create(null)

  for (const [id, output] of context.outputs) {
    const data = output.output as Record<string, unknown> | undefined ?? {}
    $node[id] = data
    if (data.json && typeof data.json === "object") Object.assign($json, data.json as Record<string, unknown>)
    if (typeof data === "object" && !Array.isArray(data)) Object.assign($json, data)
  }

  const $binary: Record<string, BinaryDataEntry[]> = Object.create(null)
  for (const [id, entries] of context.binaryData) $binary[id] = entries

  const evaluationVariables = { ...context.variables }
  const $branch = typeof evaluationVariables["$branch"] === "object" && evaluationVariables["$branch"] !== null
    ? { ...(evaluationVariables["$branch"] as Record<string, unknown>) }
    : {
        index: evaluationVariables["$branch.index"],
        item: evaluationVariables["$branch.item"],
      }
  const $loop = typeof evaluationVariables["$loop"] === "object" && evaluationVariables["$loop"] !== null
    ? { ...(evaluationVariables["$loop"] as Record<string, unknown>) }
    : {
        index: evaluationVariables["$loop.index"],
        item: evaluationVariables["$loop.item"],
        total: evaluationVariables["$loop.total"],
      }

  return {
    $json,
    $node,
    $items: Array.from(context.outputs.values()),
    // Environment variables are process-owned configuration, never tenant data.
    // Keep the namespace present for a stable expression contract, but empty.
    $env: {},
    $now: new Date(),
    $run: { ...(typeof context.input === "object" && context.input !== null ? context.input as Record<string, unknown> : {}), id: context.runId, pipelineId: context.pipelineId },
    $binary,
    $staticData: context.staticData,
    $branch,
    $loop,
  }
}

function resolvePath(obj: unknown, path: string): unknown {
  const parts = path.split(".").filter(Boolean)
  let current = obj
  for (const part of parts) {
    if (FORBIDDEN_PATH_PARTS.has(part)) throw new Error("Unsafe expression path")
    if (current === null || current === undefined) return undefined
    if (typeof current === "object" && Object.prototype.hasOwnProperty.call(current, part)) current = (current as Record<string, unknown>)[part]
    else return undefined
  }
  return current
}

export function evaluateExpression(expression: string, exprCtx: ExpressionContext): unknown {
  const trimmed = expression.trim()
  if (trimmed === "$json" || trimmed.startsWith("$json.")) return resolvePath(exprCtx.$json, trimmed.slice(6))
  if (trimmed.startsWith("$node.")) {
    const [nodeId, ...fieldPath] = trimmed.slice(6).split(".")
    if (!nodeId || FORBIDDEN_PATH_PARTS.has(nodeId)) throw new Error("Unsafe expression path")
    const nodeData = Object.prototype.hasOwnProperty.call(exprCtx.$node, nodeId) ? exprCtx.$node[nodeId] : undefined
    return nodeData ? resolvePath(nodeData, fieldPath.join(".")) : undefined
  }
  if (trimmed === "$items") return exprCtx.$items
  if (trimmed.startsWith("$items.")) return resolvePath(exprCtx.$items, trimmed.slice(7))
  if (trimmed === "$env" || trimmed.startsWith("$env.")) return undefined
  if (trimmed === "$now") return exprCtx.$now.toISOString()
  if (trimmed === "$run") return exprCtx.$run
  if (trimmed.startsWith("$run.")) return resolvePath(exprCtx.$run, trimmed.slice(5))
  if (trimmed === "$binary") return exprCtx.$binary
  if (trimmed.startsWith("$binary.")) return resolvePath(exprCtx.$binary, trimmed.slice(8))
  if (trimmed === "$staticData") return exprCtx.$staticData
  if (trimmed.startsWith("$staticData.")) return resolvePath(exprCtx.$staticData, trimmed.slice(12))
  if (trimmed === "$branch") return exprCtx.$branch
  if (trimmed.startsWith("$branch.")) return resolvePath(exprCtx.$branch, trimmed.slice(8))
  if (trimmed === "$loop") return exprCtx.$loop
  if (trimmed.startsWith("$loop.")) return resolvePath(exprCtx.$loop, trimmed.slice(6))
  throw new Error(`Unsupported expression path "${trimmed}"`)
}

type Token = { kind: "literal" | "path" | "operator" | "punctuation"; value: string }

function tokenize(expression: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  while (index < expression.length) {
    const char = expression[index]!
    if (/\s/.test(char)) { index += 1; continue }
    if (char === "'" || char === '"') {
      const quote = char
      let value = ""
      index += 1
      while (index < expression.length) {
        const current = expression[index++]!
        if (current === "\\") {
          if (index >= expression.length) throw new Error("Invalid expression string")
          const escaped = expression[index++]!
          value += escaped === "n" ? "\n" : escaped === "r" ? "\r" : escaped === "t" ? "\t" : escaped
          continue
        }
        if (current === quote) break
        value += current
      }
      if (expression[index - 1] !== quote) throw new Error("Unterminated expression string")
      tokens.push({ kind: "literal", value: JSON.stringify(value) })
      continue
    }
    const operator = expression.slice(index).match(/^(===|!==|==|!=|>=|<=|&&|\|\||[><+\-*/%!])/u)?.[1]
    if (operator) {
      tokens.push({ kind: "operator", value: operator })
      index += operator.length
      continue
    }
    if (char === "(" || char === ")") {
      tokens.push({ kind: "punctuation", value: char })
      index += 1
      continue
    }
    const word = expression.slice(index).match(/^[A-Za-z_$][A-Za-z0-9_$.]*/u)?.[0]
    if (word) {
      tokens.push({ kind: word.startsWith("$") ? "path" : "literal", value: word })
      index += word.length
      continue
    }
    const number = expression.slice(index).match(/^(?:\d+(?:\.\d*)?|\.\d+)/u)?.[0]
    if (number) {
      tokens.push({ kind: "literal", value: number })
      index += number.length
      continue
    }
    throw new Error(`Unsupported expression character "${char}"`)
  }
  return tokens
}

class RestrictedExpressionParser {
  private index = 0
  constructor(private readonly tokens: Token[], private readonly context: ExpressionContext, private readonly arithmeticOnly = false) {}

  parse(): unknown {
    const value = this.parseOr()
    if (this.index !== this.tokens.length) throw new Error("Unexpected token in expression")
    return value
  }

  private peek(value?: string): Token | undefined {
    const token = this.tokens[this.index]
    return value === undefined || token?.value === value ? token : undefined
  }

  private consume(value: string): boolean {
    if (!this.peek(value)) return false
    this.index += 1
    return true
  }

  private parseOr(): unknown {
    let left = this.parseAnd()
    while (this.consume("||")) {
      const right = this.parseAnd()
      left = Boolean(left) || Boolean(right)
    }
    return left
  }

  private parseAnd(): unknown {
    let left = this.parseEquality()
    while (this.consume("&&")) {
      const right = this.parseEquality()
      left = Boolean(left) && Boolean(right)
    }
    return left
  }

  private parseEquality(): unknown {
    let left = this.parseComparison()
    while (this.peek("===") || this.peek("!==") || this.peek("==") || this.peek("!=")) {
      const operator = this.tokens[this.index++]!.value
      const right = this.parseComparison()
      left = operator === "===" || operator === "==" ? left === right : left !== right
    }
    return left
  }

  private parseComparison(): unknown {
    let left = this.parseAdditive()
    while (this.peek(">") || this.peek("<") || this.peek(">=") || this.peek("<=")) {
      const operator = this.tokens[this.index++]!.value
      const right = this.parseAdditive()
      if (typeof left !== "number" || typeof right !== "number") throw new Error("Comparisons require numbers")
      left = operator === ">" ? left > right : operator === "<" ? left < right : operator === ">=" ? left >= right : left <= right
    }
    return left
  }

  private parseAdditive(): unknown {
    let left = this.parseMultiplicative()
    while (this.peek("+") || this.peek("-")) {
      const operator = this.tokens[this.index++]!.value
      const right = this.parseMultiplicative()
      if (operator === "+" && (typeof left === "string" || typeof right === "string")) left = String(left) + String(right)
      else if (typeof left === "number" && typeof right === "number") left = operator === "+" ? left + right : left - right
      else throw new Error("Arithmetic requires numbers")
    }
    return left
  }

  private parseMultiplicative(): unknown {
    let left = this.parseUnary()
    while (this.peek("*") || this.peek("/") || this.peek("%")) {
      const operator = this.tokens[this.index++]!.value
      const right = this.parseUnary()
      if (typeof left !== "number" || typeof right !== "number") throw new Error("Arithmetic requires numbers")
      if ((operator === "/" || operator === "%") && right === 0) throw new Error("Division by zero")
      left = operator === "*" ? left * right : operator === "/" ? left / right : left % right
    }
    return left
  }

  private parseUnary(): unknown {
    if (this.consume("!")) return !this.parseUnary()
    if (this.consume("-")) {
      const value = this.parseUnary()
      if (typeof value !== "number") throw new Error("Unary minus requires a number")
      return -value
    }
    return this.parsePrimary()
  }

  private parsePrimary(): unknown {
    if (this.consume("(")) {
      const value = this.parseOr()
      if (!this.consume(")")) throw new Error("Missing closing parenthesis")
      return value
    }
    const token = this.tokens[this.index++]
    if (!token) throw new Error("Expression is empty")
    if (token.kind === "path") {
      if (this.arithmeticOnly) throw new Error("Variables are not allowed in calculator expressions")
      return evaluateExpression(token.value, this.context)
    }
    if (token.value === "true") return true
    if (token.value === "false") return false
    if (token.value === "null") return null
    if (/^(?:\d+(?:\.\d*)?|\.\d+)$/u.test(token.value)) return Number(token.value)
    if (token.value.startsWith('"')) return JSON.parse(token.value) as string
    throw new Error(`Unsupported expression value "${token.value}"`)
  }
}

export function evaluateRestrictedExpression(expression: string, exprCtx: ExpressionContext): unknown {
  const trimmed = expression.trim()
  if (!trimmed || trimmed.length > 4096) throw new Error("Expression must contain 1–4096 characters")
  const tokens = tokenize(trimmed)
  if (tokens.length > 256) throw new Error("Expression exceeds the 256-token limit")
  return new RestrictedExpressionParser(tokens, exprCtx).parse()
}

export function evaluateArithmeticExpression(expression: string): number {
  if (!expression.trim() || expression.length > 4096) throw new Error("Calculator expression must contain 1–4096 characters")
  const tokens = tokenize(expression)
  if (tokens.length > 256) throw new Error("Calculator expression exceeds the 256-token limit")
  const context: ExpressionContext = { $json: {}, $node: {}, $items: [], $env: {}, $now: new Date(0), $run: {}, $binary: {}, $staticData: {}, $branch: {}, $loop: {} }
  const value = new RestrictedExpressionParser(tokens, context, true).parse()
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Calculator result is not finite")
  return value
}

export function resolveExpressions(template: string, exprCtx: ExpressionContext): string {
  return template.replace(EXPRESSION_RE, (_, expr: string) => {
    const result = evaluateRestrictedExpression(expr.trim(), exprCtx)
    if (result === null || result === undefined) return ""
    if (typeof result === "object") return JSON.stringify(result)
    return String(result)
  })
}

export function resolveValue(value: unknown, exprCtx: ExpressionContext): unknown {
  if (typeof value === "string" && hasExpressionMarkers(value)) return resolveExpressions(value, exprCtx)
  if (Array.isArray(value)) return value.map((v) => resolveValue(v, exprCtx))
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {}
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) result[key] = resolveValue(nested, exprCtx)
    return result
  }
  return value
}

export function hasExpressions(value: string): boolean {
  return hasExpressionMarkers(value)
}
