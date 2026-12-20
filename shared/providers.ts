export type ProviderProtocol = 'openai-compatible' | 'anthropic-compatible'

export type ProviderErrorCode =
  | 'ok'
  | 'invalid_url'
  | 'insecure_http'
  | 'credential_missing'
  | 'credential_revision_changed'
  | 'credential_store_unavailable'
  | 'dns_failed'
  | 'tls_failed'
  | 'auth_failed'
  | 'permission_denied'
  | 'rate_limited'
  | 'catalog_unavailable'
  | 'protocol_mismatch'
  | 'model_not_found'
  | 'parameter_unsupported'
  | 'redirect_blocked'
  | 'upstream_failed'
  | 'timeout'
  | 'timeout_outcome_unknown'
  | 'conflict'
  | 'not_found'
  | 'invalid_request'

export interface ProviderCredentialView {
  configured: boolean
  mask?: string
  revision?: number
  lastVerifiedAt?: string
}

export interface ProviderView {
  id: string
  displayName: string
  protocol: ProviderProtocol
  baseUrl: string
  catalogAdapter: string
  allowInsecureHttp: boolean
  revision: string
  createdAt: string
  updatedAt: string
  credential: ProviderCredentialView
}

export interface ModelDescriptor {
  id: string
  displayName?: string
  contextWindow?: number
  maxOutputTokens?: number
  capabilities?: string[]
  source: 'provider' | 'manual'
  fetchedAt?: string
  providerRevision: string
  metadata?: {
    version: 1
    value: Record<string, unknown>
  }
}

/**
 * An immutable, server-resolved model choice. Clients submit only the provider,
 * model and optional reasoning effort; revisions are filled from trusted state
 * when a run starts and are then persisted with that run.
 */
export interface AgentModelBinding {
  providerId: string
  providerRevision: number
  credentialRevision: number
  model: string
  reasoningEffort?: string
  promptRevision?: string
  promptDigest?: string
}

/** A client-editable model choice. Revisions are deliberately absent. */
export interface AgentModelSelection {
  providerId: string
  model: string
  reasoningEffort?: string
}

export interface ProviderCatalog {
  providerId: string
  providerRevision: string
  models: ModelDescriptor[]
  refreshedAt?: string
  stale: boolean
  lastError?: {
    code: ProviderErrorCode
    message: string
    at: string
    retryAfter?: number
  }
}

export interface ProviderTestResult {
  ok: boolean
  kind: 'metadata' | 'model'
  code: ProviderErrorCode
  message: string
  retryAfter?: number
  modelCount?: number
}

export interface CredentialStoreInfo {
  backend: 'macos-keychain' | 'windows-credential-manager' | 'secret-service' | 'file' | 'none'
  secure: boolean
  available: boolean
  message: string
}

export interface ProviderDiagnostics {
  credentialStore: CredentialStoreInfo
  providerCount: number
  missingCredentialCount: number
  catalogCount: number
  staleCatalogCount: number
  lastError?: {
    providerId: string
    code: ProviderErrorCode
    message: string
    at: string
  }
}
