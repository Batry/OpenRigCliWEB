export const configurationApiVersion = 'openrigweb/v1' as const

export type WorkspacePermission = 'read-only' | 'isolated-write' | 'shared-write'
export type WorkflowWorkspace = 'read-only' | 'isolated-write' | 'integrate'
export type NodeCondition = 'success' | 'always' | 'approved'

export interface ModelDeclaration {
  providerId: string
  modelId: string
  effort?: string
}

export interface AutoModelPolicy {
  /** Planner-only filters. Explicit node or request model choices still win. */
  capabilities?: string[]
  contextLengthTokens?: number
  maxOutputTokens?: number
  budgetUsdPerRun?: number
  maxUsdPerRequest?: number
  preferFast?: boolean
}

export interface AgentDefinition {
  apiVersion: typeof configurationApiVersion
  kind: 'Agent'
  id: string
  displayName: string
  runtime: {
    id: string
    profile?: string
    /** Stable ID of the OpenRig Agent specification. Built-in roles may omit it. */
    openRigAgentId?: string
  }
  model: ModelDeclaration
  /** When 'auto', the static model declaration is a fallback display value. */
  modelPolicy?: 'auto'
  autoModel?: AutoModelPolicy
  prompt: {
    file: string
  }
  permissions: {
    workspace: WorkspacePermission
    tools: string[]
  }
  io?: {
    inputSchema?: string
    outputSchema?: string
  }
  limits?: {
    timeoutSeconds?: number
    maxAttempts?: number
  }
}

export interface WorkflowNode {
  id: string
  title: string
  agent: string
  dependsOn: string[]
  condition?: NodeCondition
  requiresApproval?: boolean
  inputs?: string[]
  outputSchema?: string
  /** How the controller provisions this node's repository workspace. */
  workspace: WorkflowWorkspace
  /** Named files or commit evidence declared in the node artifact manifest. */
  outputs?: string[]
  /** Exact model override for this node. */
  model?: ModelDeclaration
}

export interface WorkflowDefinition {
  apiVersion: typeof configurationApiVersion
  kind: 'Workflow'
  id: string
  displayName: string
  nodes: WorkflowNode[]
}

export interface ConfigurationDiagnostic {
  path: string
  message: string
}

export interface AgentDocument {
  path: string
  source: string
  revision: string
  definition: AgentDefinition
  prompt: MarkdownDocument
}

export interface MarkdownDocument {
  path: string
  source: string
  revision: string
  variables: string[]
}

export interface SchemaDocument {
  path: string
  source: string
  revision: string
  /** Parsed at the configuration boundary. Schema validation happens when an artifact is verified. */
  value: unknown
}

export interface WorkflowDocument {
  path: string
  source: string
  revision: string
  definition: WorkflowDefinition
  /** Populated by the compiler for a valid workflow. */
  levels?: string[][]
}

export interface ProjectConfigurationView {
  initialized: boolean
  revision: string
  agents: AgentDocument[]
  prompts: MarkdownDocument[]
  /** Paths of schema files that contain valid JSON. */
  schemas: string[]
  schemaDocuments: SchemaDocument[]
  workflows: WorkflowDocument[]
  diagnostics: ConfigurationDiagnostic[]
}

export interface CompiledWorkflow {
  id: string
  levels: string[][]
  edges: { from: string; to: string }[]
  nodeCount: number
}

export interface RenderRequest {
  agentId: string
  variables: Record<string, string>
}

export interface RenderResult {
  agentId: string
  promptRevision: string
  source: string
  rendered: string
  renderedRevision: string
  variables: string[]
}

export interface RunAgentSnapshot {
  /** Exact YAML text captured when the run starts. */
  source: string
  definition: AgentDefinition
  definitionRevision: string
  prompt: {
    path: string
    source: string
    revision: string
  }
}

export interface RunConfigurationSnapshot {
  capturedAt: string
  revision: string
  workflowId: string
  /** The selected workflow, frozen with its original source and revision. */
  workflow: WorkflowDocument
  /** Only agents referenced by `workflow`, in workflow agent order. */
  agents: RunAgentSnapshot[]
  /** Only Agent and node schemas referenced by the frozen closure. */
  schemas: SchemaDocument[]
}

export interface ConfigurationWrite {
  content: string
  /** Hash of the content the editor started from. Omit only when creating a file. */
  revision?: string
}
