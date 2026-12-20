import type { AgentModelBinding, AgentModelSelection } from './providers.ts'
import type { RunConfigurationSnapshot } from './configuration.ts'

export type Role = 'lead' | 'frontend' | 'backend' | 'builder' | 'qa' | 'reviewer'
export type Phase = 'plan' | 'build' | 'integrate' | 'check' | 'repair' | 'deliver'
export type RunState =
  'draft' | 'running' | 'approval' | 'paused' | 'blocked' | 'expired' | 'cancelled' | 'completed'
export type StepState = 'waiting' | 'sending' | 'pending' | 'working' | 'passed' | 'failed' | 'blocked'
export interface Settings {
  brief: string
  criteria: string
  mode: 'manual' | 'guided' | 'auto'
  team: 'compact' | 'fullstack'
  concurrency: number
  minutes: number
  repairs: number
}
export interface Step {
  id: string
  phase: Phase
  role: Role
  round: number
  state: StepState
  title: string
  mission?: string
  slice?: string
  session?: string
  sentAt?: string
  claimedAt?: string
  endedAt?: string
  result?: string
  evidence?: string
  issue?: string
}
export interface DevRun extends Settings {
  id: string
  projectId: string
  rigId?: string
  path: string
  runtime: string
  state: RunState
  created: string
  updated: string
  /** Highest repair round. It is the workspace generation passed to seat launches. */
  round: number
  /**
   * In-flight single-seat launch. `addAt` blocks automatic repeats after a
   * launch, including across process restarts; only a manual retry clears it.
   */
  addAt?: string
  addRole?: Role
  /** Real launch commands issued per role. Inspect polls never increment this. */
  addAttempts?: Partial<Record<Role, number>>
  /** Server-resolved and immutable for the lifetime of a started run. */
  bindings?: Partial<Record<Role, AgentModelBinding>>
  /** Immutable Agent, Prompt and Workflow inputs captured when this run starts. */
  configurationSnapshot?: RunConfigurationSnapshot
  /** Draft-only client input. Cleared when bindings are frozen at start. */
  modelSelections?: Partial<Record<Role, AgentModelSelection>>
  assignment?: Partial<Record<Role, string>>
  mission?: string
  deadline?: string
  phase: Phase
  steps: Step[]
  message: string
  notes: string[]
  report?: string
  events: { at: string; text: string }[]
}
export interface AgentInfo {
  role: Role
  session?: string
  starting?: boolean
  status: 'ready' | 'missing' | 'attention' | 'busy' | 'offline'
  message: string
  runtime?: string
}
export interface Readiness {
  ok: boolean
  message: string
  agents: AgentInfo[]
}
export interface StudioData {
  runs: DevRun[]
  readiness: Readiness
}
export type Action = 'pause' | 'resume' | 'approve' | 'cancel' | 'note' | 'retry'
export interface AgentDetail {
  output?: string
  diff?: string
  tokens?: number
  cost?: number
  warnings: string[]
}
export function roles(team: Settings['team']): Role[] {
  return team === 'compact'
    ? ['lead', 'builder', 'qa', 'reviewer']
    : ['lead', 'frontend', 'backend', 'qa', 'reviewer']
}
export interface Receipt {
  id: string
  destination: string
  state: string
  claimedAt?: string
  result?: string
  closure?: string
  evidence?: string
  blocker?: string
}
