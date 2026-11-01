export type NodeType =
  | "cronTrigger" | "webhookTrigger" | "channelTrigger" | "manualTrigger" | "pollingTrigger"
  | "aiAgent" | "contentWriter" | "dataExtractor" | "classifier" | "summarizer" | "webResearcher" | "imageGenerator"
  | "ragRetrieve"
  | "httpRequest" | "databaseQuery" | "sqliteQuery" | "sendEmail" | "sendMessage" | "codeExecute" | "transform" | "fileIo"
  | "condition" | "switch" | "parallelFork" | "merge" | "loop" | "wait"
  | "subPipeline"
  | "integrationNode"
  | "openhumanMessage"
  | "humanApproval"

export type NodeKind = "trigger" | "ai" | "action" | "flow" | "integration"

export interface PipelineNode {
  id: string
  type: NodeType
  label: string
  position: { x: number; y: number }
  config: Record<string, unknown>
  continueOnFail?: boolean
  retryOnFail?: boolean
  maxRetries?: number
  pinData?: unknown
  disabled?: boolean
}

export interface PipelineEdge {
  id: string
  source: string
  target: string
  sourceHandle?: string
  targetHandle?: string
  type?: string
}

export interface PipelineGraph {
  nodes: PipelineNode[]
  edges: PipelineEdge[]
}

export interface WorkflowSettings {
  timezone?: string
  executionOrder?: "sequential" | "parallel"
  errorWorkflowId?: string
  saveDataOnError?: "all" | "none"
  saveManualExecutions?: boolean
  retryOnFail?: boolean
  maxRetries?: number
  timeout?: number
}

export interface NodeOutput {
  nodeId: string
  nodeType: NodeType
  output: unknown
  error?: string
  durationMs: number
  timestamp: number
  retryCount?: number
}

export interface BinaryDataEntry {
  fileName: string
  mimeType: string
  data: string
  id: string
}

export interface LLMProvider {
  complete(req: { model?: string; provider?: string; messages: Array<{ role: string; content: string }>; temperature?: number; maxTokens?: number }): Promise<{ content: string; model: string; provider?: string }>
}

export interface MediaProvider {
  generateImage(prompt: string, model?: string): Promise<{ url: string; format: "png" | "jpeg" | "webp" }>
  transcribeAudio(audio: Uint8Array): Promise<string>
}

export interface OwnerBoundReference {
  readonly ownerId: string
  readonly id?: string
}

export interface AuthenticatedOwnerContext {
  readonly ownerId: string
  readonly workspace: OwnerBoundReference
  readonly capability: OwnerBoundReference
  readonly policy: OwnerBoundReference
  readonly session: OwnerBoundReference
}

export interface PipelineWorkspaceCapability {
  readonly ownerId: string
  relativePath(input: unknown): string
  readFile(input: string): Promise<Uint8Array>
  writeFile(input: string, value: string | Uint8Array): Promise<void>
  deleteFile(input: string): Promise<void>
}

export type ExecutionContextErrorCode = "MISSING_OWNER_CONTEXT" | "INVALID_OWNER_CONTEXT" | "OWNER_MISMATCH"

export class ExecutionContextError extends Error {
  readonly code: ExecutionContextErrorCode

  constructor(code: ExecutionContextErrorCode, message: string) {
    super(message)
    this.name = "ExecutionContextError"
    this.code = code
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function requireOwnerId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
    throw new ExecutionContextError("INVALID_OWNER_CONTEXT", `${field} must be a non-empty authenticated owner id`)
  }
  return value
}

function requireOwnerReference(
  ownerId: string,
  value: unknown,
  referenceName: keyof Omit<AuthenticatedOwnerContext, "ownerId">,
): OwnerBoundReference {
  if (!isRecord(value)) {
    throw new ExecutionContextError(
      "MISSING_OWNER_CONTEXT",
      `Execution context requires an owner-bound ${referenceName} reference`,
    )
  }

  const referenceOwnerId = requireOwnerId(value.ownerId, `${referenceName}.ownerId`)
  if (referenceOwnerId !== ownerId) {
    throw new ExecutionContextError(
      "OWNER_MISMATCH",
      `Execution context owner mismatch: ${referenceName} belongs to "${referenceOwnerId}", authenticated owner is "${ownerId}"`,
    )
  }
  return value as unknown as OwnerBoundReference
}

export function validateAuthenticatedOwnerContext(value: unknown): AuthenticatedOwnerContext {
  if (!isRecord(value)) {
    throw new ExecutionContextError(
      "MISSING_OWNER_CONTEXT",
      "Pipeline execution requires an authenticated owner-bound context",
    )
  }

  const ownerId = requireOwnerId(value.ownerId, "ownerId")
  return {
    ownerId,
    workspace: requireOwnerReference(ownerId, value.workspace, "workspace"),
    capability: requireOwnerReference(ownerId, value.capability, "capability"),
    policy: requireOwnerReference(ownerId, value.policy, "policy"),
    session: requireOwnerReference(ownerId, value.session, "session"),
  }
}

export function validateExecutionContext(value: unknown): asserts value is ExecutionContext {
  if (!isRecord(value)) {
    throw new ExecutionContextError(
      "MISSING_OWNER_CONTEXT",
      "Pipeline execution requires an authenticated owner-bound context",
    )
  }
  validateAuthenticatedOwnerContext(value.ownerContext)
}

export interface RAGChunk {
  id: string
  content: string
  score: number
  metadata: Record<string, unknown>
}

export type RAGSearchFn = (query: { text: string; topK?: number; filters?: Record<string, unknown> }) => Promise<RAGChunk[]>

export interface ApprovalDecision {
  approved: boolean
  note?: string
}

export type ApprovalRequester = (nodeId: string, request: Record<string, unknown>) => Promise<ApprovalDecision>

export interface ExecutionContext {
  runId: string
  pipelineId: string
  ownerContext: AuthenticatedOwnerContext
  pipelineWorkspace?: PipelineWorkspaceCapability
  graph: PipelineGraph
  settings?: WorkflowSettings
  input: unknown
  outputs: Map<string, NodeOutput>
  variables: Record<string, unknown>
  staticData: Record<string, unknown>
  nodeStaticData: Map<string, Record<string, unknown>>
  binaryData: Map<string, BinaryDataEntry[]>
  abortSignal: AbortSignal
  credentialResolver?: CredentialResolver
  subPipelineRunner?: SubPipelineRunner
  llm?: LLMProvider
  media?: MediaProvider
  ragSearch?: RAGSearchFn
  requestApproval?: ApprovalRequester
  approvalOverrides?: Record<string, ApprovalDecision>
  /**
   * Executes a subset of the graph (by node id) in topological order using the
   * same shared context. Used by `loop` and `parallelFork` runners to re-run
   * their downstream subgraph once per iteration/branch. Injected by the engine.
   */
  executeSubgraph?: (nodeIds: string[], extraVars?: Readonly<Record<string, unknown>>) => Promise<Map<string, NodeOutput>>
}

export interface CredentialResolver {
  getCredential(credentialId: string): Promise<Record<string, string> | null>
  getCredentialsByType(type: string): Promise<Array<{ id: string; name: string; config: Record<string, unknown> }>>
}

export interface SubPipelineRunner {
  run(pipelineId: string, input: unknown, parentContext: ExecutionContext): Promise<unknown>
}

export type NodeStatusCallback = (event: {
  runId: string
  nodeId: string
  nodeType: string
  status: "running" | "completed" | "failed"
  error?: string
  durationMs?: number
  output?: unknown
}) => void

export interface NodeRunner {
  type: NodeType
  execute(node: PipelineNode, context: ExecutionContext): Promise<unknown>
}

export interface ExecutionPlan {
  nodes: PipelineNode[]
  edges: PipelineEdge[]
  executionOrder: string[]
}

export interface RunResult {
  runId: string
  status: "success" | "error" | "cancelled" | "awaiting_approval"
  outputs: NodeOutput[]
  error?: string
  startedAt: number
  completedAt: number
  durationMs: number
}

export interface TriggerEvent {
  id: string
  type: string
  source: string
  payload: unknown
  timestamp: number
}

export interface TriggerHandler {
  type: string
  start(pipelineId: string, config: Record<string, unknown>, onEvent: (event: TriggerEvent) => void): Promise<() => void>
}

export interface CredentialStore {
  encrypt(value: string): Promise<string>
  decrypt(value: string): Promise<string>
  save(credential: { id: string; name: string; type: string; encrypted: string; userId: string }): Promise<void>
  get(id: string): Promise<{ id: string; name: string; type: string; encrypted: string } | null>
  listByType(type: string): Promise<Array<{ id: string; name: string; type: string }>>
  delete(id: string): Promise<void>
}

export function kindForNodeType(type: NodeType): NodeKind {
  if (["cronTrigger", "webhookTrigger", "channelTrigger", "manualTrigger", "pollingTrigger"].includes(type)) return "trigger"
  if (["aiAgent", "contentWriter", "dataExtractor", "classifier", "summarizer", "webResearcher", "imageGenerator", "ragRetrieve"].includes(type)) return "ai"
  if (["httpRequest", "databaseQuery", "sqliteQuery", "sendEmail", "sendMessage", "codeExecute", "transform", "fileIo", "subPipeline", "openhumanMessage"].includes(type)) return "action"
  if (["condition", "switch", "parallelFork", "merge", "loop", "wait", "humanApproval"].includes(type)) return "flow"
  return "integration"
}

export function isSubPipeline(nodeType: NodeType): boolean {
  return nodeType === "subPipeline"
}

export const expressionPrefixes: string[] = ["$json", "$node", "$items", "$env", "$now", "$run", "$binary"]
