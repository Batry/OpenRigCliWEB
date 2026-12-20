export type DaemonState = 'running' | 'stopped' | 'unverified' | 'unauthorized' | 'unavailable'
export interface Seat {
  id: string
  name: string
  status: string
  runtime?: string
  cwd?: string
  attention?: boolean
  session?: string
}
export interface Rig {
  id: string
  name: string
  status: string
  seats: Seat[]
  cwd?: string
}
export interface Task {
  id: string
  rigId: string
  title: string
  status: string
  owner?: string
  updated?: string
  scope?: string
  result?: string
  artifacts?: string[]
  attention?: boolean
}
export interface TaskDetails {
  history: { status: string; at?: string; detail?: string }[]
  result?: string
  artifacts?: string[]
}
export interface Monitor {
  state: DaemonState
  message: string
  version?: string
  endpoint?: string
  lastSuccess?: string
  rigs: Rig[]
  tasks: Task[]
  truncated?: boolean
  warning?: string
}
export type DoctorStatus = 'ok' | 'warning' | 'blocked' | 'unknown'
export interface DoctorCheck {
  id: string
  area: string
  status: DoctorStatus
  message: string
  detail?: string
  actionId?: string
}
export interface DoctorReport {
  status: DoctorStatus
  checkedAt: string
  checks: DoctorCheck[]
}
export interface ScopeItem {
  id: string
  name: string
  status?: string
  mission?: string
  proof?: string
}
export interface WorkTree {
  missions: ScopeItem[]
  slices: ScopeItem[]
}
export type RunJson = (args: string[], cwd?: string, timeoutMs?: number) => Promise<any>
export type Stage =
  'registered' | 'preparing' | 'daemon' | 'launching' | 'verifying' | 'running' | 'failed' | 'uncertain'
export interface Project {
  id: string
  name: string
  path: string
  rigName: string
  runtime: string
  rigId?: string
  stage: Stage
  message: string
  opId: string
  created: string
  ready: boolean
}
export interface Dashboard {
  monitor: Monitor
  projects: Project[]
  csrf: string
  roots: string[]
  runtimes: string[]
  codexDirectory?: string
  cli: string
  version: string
  daemonBusy: boolean
  daemonError?: string
}
export interface InstallOpenRigResponse {
  ok: true
  installed: boolean
  reused: boolean
  source: 'explicit' | 'managed' | 'path'
  version?: string
  executable?: string
  revision?: string
}
export interface Preview {
  path: string
  kind: 'new' | 'empty' | 'workspace' | 'nonempty'
  files: string[]
  token: string
}
