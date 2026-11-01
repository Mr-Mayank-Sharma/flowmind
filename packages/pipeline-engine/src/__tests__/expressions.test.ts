import { describe, expect, it } from "vitest"
import { evaluateArithmeticExpression, evaluateRestrictedExpression, buildExpressionContext, resolveExpressions } from "../expressions"
import type { ExecutionContext } from "../types"
import { makeOwnerContext } from "./owner-context"

function context(): ReturnType<typeof buildExpressionContext> {
  const execution: ExecutionContext = {
    runId: "run", pipelineId: "pipeline", ownerContext: makeOwnerContext(), graph: { nodes: [], edges: [] }, input: {},
    outputs: new Map(), variables: {}, staticData: {}, nodeStaticData: new Map(), binaryData: new Map(), abortSignal: new AbortController().signal,
  }
  return buildExpressionContext(execution)
}

describe("restricted pipeline expressions", () => {
  it("evaluates data paths and boolean comparisons without JavaScript execution", () => {
    const expressionContext = context()
    expressionContext.$json.value = 10
    expect(evaluateRestrictedExpression("$json.value > 5 && $json.value < 20", expressionContext)).toBe(true)
    expect(evaluateRestrictedExpression("'active'", expressionContext)).toBe("active")
  })

  it("rejects calls, member escapes, and invalid expressions", () => {
    const expressionContext = context()
    expect(() => evaluateRestrictedExpression("$json.constructor.constructor('return 1')()", expressionContext)).toThrow()
    expect(() => evaluateRestrictedExpression("$json.value.toString()", expressionContext)).toThrow()
  })

  it("does not expose process environment through expressions or templates", () => {
    const expressionContext = context()
    expect(expressionContext.$env).toEqual({})
    expect(resolveExpressions("{{ $env.DATABASE_URL }}", expressionContext)).toBe("")
    expect(() => resolveExpressions("{{ $json.constructor.constructor('return 1')() }}", expressionContext)).toThrow()
  })


  it("evaluates immutable branch and loop scopes", () => {
    const execution: ExecutionContext = {
      runId: "run", pipelineId: "pipeline", ownerContext: makeOwnerContext(), graph: { nodes: [], edges: [] }, input: {},
      outputs: new Map(), variables: {
        $branch: { index: 2, item: { id: "branch-item" } },
        $loop: { index: 3, item: "loop-item", total: 5 },
      }, staticData: {}, nodeStaticData: new Map(), binaryData: new Map(), abortSignal: new AbortController().signal,
    }
    const expressionContext = buildExpressionContext(execution)

    expect(resolveExpressions("{{ $branch.index }}:{{ $branch.item.id }}:{{ $loop.index }}/{{ $loop.total }}", expressionContext))
      .toBe("2:branch-item:3/5")
    execution.variables.$branch = { index: 99, item: "mutated" }
    expect(resolveExpressions("{{ $branch.index }}", expressionContext)).toBe("2")
  })

  it("accepts only bounded arithmetic for the calculator", () => {
    expect(evaluateArithmeticExpression("2 + 3 * 4")).toBe(14)
    expect(() => evaluateArithmeticExpression("process.env.SECRET")).toThrow()
    expect(() => evaluateArithmeticExpression("1; process.exit()")).toThrow()
  })
})
