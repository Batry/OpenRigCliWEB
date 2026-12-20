import type {
  ModelCandidate,
  ModelPlanningContext,
  ModelPlanningResult,
  ModelRejection,
} from './types.ts'

export interface ModelOverride {
  providerId: string
  model: string
}

export interface ModelPlannerInput {
  candidates: ModelCandidate[]
  context: ModelPlanningContext
  explicit?: ModelOverride
  fallback?: ModelOverride
}

function byIdentity(left: ModelCandidate, right: ModelCandidate) {
  return left.providerId.localeCompare(right.providerId) || left.model.localeCompare(right.model)
}

function find(candidates: ModelCandidate[], override: ModelOverride) {
  return candidates.find(
    (candidate) => candidate.providerId === override.providerId && candidate.model === override.model,
  )
}

function estimatedRequestCost(candidate: ModelCandidate, context: ModelPlanningContext) {
  const input = context.contextLengthTokens ?? context.maxInputTokens ?? 0
  const output = context.maxOutputTokens ?? 4096
  const inputCost = candidate.costPerMInput === undefined ? undefined : (input / 1_000_000) * candidate.costPerMInput
  const outputCost = candidate.costPerMOutput === undefined ? undefined : (output / 1_000_000) * candidate.costPerMOutput
  if (inputCost === undefined && outputCost === undefined) return undefined
  return (inputCost ?? 0) + (outputCost ?? 0)
}

function rejectionFor(candidate: ModelCandidate, context: ModelPlanningContext): ModelRejection | undefined {
  const missing = context.requiredCapabilities.filter(
    (capability) => !candidate.capabilities.includes(capability),
  )
  if (missing.length > 0) return { code: 'missing_capability', missing }

  if (candidate.contextWindow !== undefined) {
    const required = Math.max(
      context.contextLengthTokens ?? 0,
      context.maxInputTokens ?? 0,
    )
    if (required > candidate.contextWindow)
      return { code: 'context_too_small', contextWindow: candidate.contextWindow, required }
  }

  if (
    candidate.maxOutputTokens !== undefined &&
    context.maxOutputTokens !== undefined &&
    context.maxOutputTokens > candidate.maxOutputTokens
  )
    return { code: 'output_too_small', maxOutputTokens: candidate.maxOutputTokens, required: context.maxOutputTokens }

  const cost = estimatedRequestCost(candidate, context)
  if (context.maxUsdPerRequest !== undefined && cost !== undefined && cost > context.maxUsdPerRequest)
    return { code: 'over_budget', estimatedUsd: cost, budgetUsd: context.maxUsdPerRequest }
  if (context.budgetUsdPerRun !== undefined && cost !== undefined && cost > context.budgetUsdPerRun)
    return { code: 'over_budget', estimatedUsd: cost, budgetUsd: context.budgetUsdPerRun }

  return undefined
}

function rank(left: ModelCandidate, right: ModelCandidate, context: ModelPlanningContext) {
  if (context.preferFast) {
    if (right.speed !== left.speed) return right.speed - left.speed
    if (right.quality !== left.quality) return right.quality - left.quality
  } else {
    if (right.quality !== left.quality) return right.quality - left.quality
    if (right.speed !== left.speed) return right.speed - left.speed
  }
  const leftCost = left.costPerMInput ?? Infinity
  const rightCost = right.costPerMInput ?? Infinity
  if (leftCost !== rightCost) return leftCost - rightCost
  return byIdentity(left, right)
}

function eligible(candidates: ModelCandidate[], context: ModelPlanningContext) {
  return candidates.filter((candidate) => rejectionFor(candidate, context) === undefined)
}

/**
 * Deterministic model planning. An explicit override wins unconditionally, a
 * fallback wins when no explicit override exists, and the remaining candidates
 * are filtered by capability, context, output, and budget before ranking.
 */
export function planModel(input: ModelPlannerInput): ModelPlanningResult {
  if (!Array.isArray(input.candidates) || input.candidates.length === 0)
    throw new Error('至少需要一个模型候选')
  const candidates = [...input.candidates].sort(byIdentity)
  const identities = new Set(candidates.map((candidate) => `${candidate.providerId}\0${candidate.model}`))
  if (identities.size !== candidates.length) throw new Error('模型候选重复')

  if (input.explicit) {
    const selected = find(candidates, input.explicit)
    if (!selected) throw new Error(`显式模型 ${input.explicit.providerId}/${input.explicit.model} 不在候选列表`)
    return {
      selected,
      candidates: candidates.map((candidate) => ({
        candidate,
        ...(candidate === selected ? {} : { rejection: { code: 'explicit_override', reason: '被显式模型覆盖' } as ModelRejection }),
      })),
      reason: `显式选择 ${selected.providerId}/${selected.model}`,
    }
  }

  if (input.fallback) {
    const selected = find(candidates, input.fallback)
    if (!selected) throw new Error(`回退模型 ${input.fallback.providerId}/${input.fallback.model} 不在候选列表`)
    return {
      selected,
      candidates: candidates.map((candidate) => ({
        candidate,
        ...(candidate === selected ? {} : { rejection: { code: 'fallback_disallowed', reason: '被回退模型覆盖' } as ModelRejection }),
      })),
      reason: `回退选择 ${selected.providerId}/${selected.model}`,
    }
  }

  const ranked = eligible(candidates, input.context).sort((left, right) => rank(left, right, input.context))
  if (ranked.length === 0) {
    const reasons = candidates
      .map((candidate) => {
        const rejection = rejectionFor(candidate, input.context)
        return `${candidate.providerId}/${candidate.model}:${rejection?.code ?? 'unknown'}`
      })
      .join(';')
    throw new Error(`没有满足条件的模型候选：${reasons}`)
  }
  const selected = ranked[0]
  const result = candidates.map((candidate) => {
    const rejection = rejectionFor(candidate, input.context)
    return { candidate, ...(rejection === undefined ? {} : { rejection }) }
  })
  return {
    selected,
    candidates: result,
    reason: `按 ${input.context.preferFast ? '速度' : '质量'}优先，选中 ${selected.providerId}/${selected.model}`,
  }
}

export { estimatedRequestCost }

