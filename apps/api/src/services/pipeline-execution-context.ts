import { prisma } from "@flowmind/db"
import type { AuthenticatedOwnerContext, OwnerBoundReference } from "@flowmind/pipeline-engine"
import { ExecutionContextError } from "@flowmind/pipeline-engine"
import type { TenantWorkspace } from "@flowmind/workspace"
import { createPrismaToolSessionRepository, ToolSessionService } from "./tool-sessions"
import { openOwnerWorkspace } from "./tenant-workspace"

const toolSessionService = new ToolSessionService(createPrismaToolSessionRepository(prisma))

export interface OwnerVerifiedPipelineExecutionRecord {
  readonly pipeline: {
    readonly id: string
    readonly userId: string | null
  }
  readonly run: {
    readonly id: string
    readonly pipelineId: string
    readonly ownerId?: string | null
  }
  readonly session: OwnerBoundReference
}

export interface PipelineExecutionContextHandle {
  readonly ownerContext: AuthenticatedOwnerContext
  readonly workspace: TenantWorkspace
  close(): Promise<void>
}

export interface OwnerPipelineExecutionLookup {
  readonly ownerId: string
  readonly pipelineId: string
  readonly runId: string
  readonly authSessionId?: string | null
}

export interface PipelineOwnerContext extends AuthenticatedOwnerContext {
  readonly workspace: TenantWorkspace
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function requireOwnerId(value: unknown, field: string): string {
  if (value === undefined || value === null || value === "") {
    throw new ExecutionContextError("MISSING_OWNER_CONTEXT", `${field} is required`)
  }
  if (typeof value !== "string" || value !== value.trim()) {
    throw new ExecutionContextError("INVALID_OWNER_CONTEXT", `${field} must be a non-empty owner id`)
  }
  return value
}

function requireId(value: unknown, field: string): string {
  if (value === undefined || value === null || value === "") {
    throw new ExecutionContextError("MISSING_OWNER_CONTEXT", `${field} is required`)
  }
  if (typeof value !== "string" || value !== value.trim()) {
    throw new ExecutionContextError("INVALID_OWNER_CONTEXT", `${field} must be a non-empty id`)
  }
  return value
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ExecutionContextError("MISSING_OWNER_CONTEXT", `${field} record is required`)
  }
  return value
}

function requireSessionReference(ownerId: string, value: unknown): OwnerBoundReference {
  const session = requireRecord(value, "session")
  const sessionOwnerId = requireOwnerId(session.ownerId, "session.ownerId")
  const sessionId = requireId(session.id, "session.id")
  if (sessionOwnerId !== ownerId) {
    throw new ExecutionContextError(
      "OWNER_MISMATCH",
      `session belongs to "${sessionOwnerId}", authenticated owner is "${ownerId}"`,
    )
  }
  return { ownerId: sessionOwnerId, id: sessionId }
}

function parseExecutionRecord(ownerId: string, value: unknown): {
  pipelineId: string
  runId: string
  session: OwnerBoundReference
} {
  const record = requireRecord(value, "pipeline execution")
  const pipeline = requireRecord(record.pipeline, "pipeline")
  const run = requireRecord(record.run, "run")
  const pipelineId = requireId(pipeline.id, "pipeline.id")
  const pipelineOwnerId = requireOwnerId(pipeline.userId, "pipeline.userId")
  if (pipelineOwnerId !== ownerId) {
    throw new ExecutionContextError(
      "OWNER_MISMATCH",
      `pipeline belongs to "${pipelineOwnerId}", authenticated owner is "${ownerId}"`,
    )
  }

  const runId = requireId(run.id, "run.id")
  const runPipelineId = requireId(run.pipelineId, "run.pipelineId")
  if (runPipelineId !== pipelineId) {
    throw new ExecutionContextError(
      "OWNER_MISMATCH",
      `run references pipeline "${runPipelineId}", expected "${pipelineId}"`,
    )
  }
  if (run.ownerId !== undefined && run.ownerId !== null) {
    const runOwnerId = requireOwnerId(run.ownerId, "run.ownerId")
    if (runOwnerId !== ownerId) {
      throw new ExecutionContextError(
        "OWNER_MISMATCH",
        `run belongs to "${runOwnerId}", authenticated owner is "${ownerId}"`,
      )
    }
  }

  return {
    pipelineId,
    runId,
    session: requireSessionReference(ownerId, record.session),
  }
}

export async function loadOwnerVerifiedPipelineExecutionRecord(
  input: OwnerPipelineExecutionLookup,
): Promise<OwnerVerifiedPipelineExecutionRecord> {
  const lookup = requireRecord(input, "pipeline execution lookup") as unknown as OwnerPipelineExecutionLookup
  const ownerId = requireOwnerId(lookup.ownerId, "ownerId")
  const pipelineId = requireId(lookup.pipelineId, "pipelineId")
  const runId = requireId(lookup.runId, "runId")
  const run = await prisma.pipelineRun.findFirst({
    where: {
      id: runId,
      pipelineId,
      pipeline: { id: pipelineId, userId: ownerId },
    },
    select: {
      id: true,
      pipelineId: true,
      pipeline: { select: { id: true, userId: true } },
    },
  })
  if (!run) {
    throw new ExecutionContextError(
      "OWNER_MISMATCH",
      `Pipeline run "${runId}" is not owned by authenticated owner "${ownerId}"`,
    )
  }

  let session: OwnerBoundReference = { ownerId, id: `pipeline-run:${run.id}` }
  if (lookup.authSessionId !== undefined && lookup.authSessionId !== null) {
    const authSessionId = requireId(lookup.authSessionId, "authSessionId")
    const authSession = await prisma.authSession.findFirst({
      where: {
        id: authSessionId,
        userId: ownerId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { id: true, userId: true },
    })
    if (!authSession) {
      throw new ExecutionContextError(
        "OWNER_MISMATCH",
        `Authenticated session "${authSessionId}" is not owned by authenticated owner "${ownerId}"`,
      )
    }
    session = { ownerId: authSession.userId, id: authSession.id }
  }

  return {
    pipeline: run.pipeline,
    run: { id: run.id, pipelineId: run.pipelineId },
    session,
  }
}

export async function createPipelineOwnerContext(
  ownerId: unknown,
  record: unknown,
): Promise<PipelineOwnerContext> {
  const authenticatedOwnerId = requireOwnerId(ownerId, "ownerId")
  const execution = parseExecutionRecord(authenticatedOwnerId, record)
  const workspace = await openOwnerWorkspace(authenticatedOwnerId)
  try {
    const policy = await toolSessionService.getPermissionState(authenticatedOwnerId)
    if (policy.ownerId !== authenticatedOwnerId) {
      throw new ExecutionContextError(
        "OWNER_MISMATCH",
        `policy belongs to "${policy.ownerId}", authenticated owner is "${authenticatedOwnerId}"`,
      )
    }
    return {
      ownerId: authenticatedOwnerId,
      workspace,
      capability: { ownerId: authenticatedOwnerId, id: `pipeline-run:${execution.runId}` },
      policy: { ownerId: authenticatedOwnerId, id: `tool-policy:${policy.version}` },
      session: execution.session,
    }
  } catch (error) {
    await workspace.close()
    throw error
  }
}

export interface LegacyOpenPipelineExecutionContextInput extends OwnerPipelineExecutionLookup {}

export function openPipelineExecutionContext(
  ownerId: unknown,
  record: unknown,
): Promise<PipelineExecutionContextHandle>
export function openPipelineExecutionContext(
  input: LegacyOpenPipelineExecutionContextInput,
): Promise<PipelineExecutionContextHandle>
export async function openPipelineExecutionContext(
  ownerOrInput: unknown,
  record?: unknown,
): Promise<PipelineExecutionContextHandle> {
  const lookup = record === undefined
    ? requireRecord(ownerOrInput, "pipeline execution lookup") as unknown as LegacyOpenPipelineExecutionContextInput
    : undefined
  const ownerContext = lookup
    ? await createPipelineOwnerContext(lookup.ownerId, await loadOwnerVerifiedPipelineExecutionRecord(lookup))
    : await createPipelineOwnerContext(ownerOrInput, record)
  return {
    ownerContext,
    workspace: ownerContext.workspace,
    close: () => ownerContext.workspace.close(),
  }
}
