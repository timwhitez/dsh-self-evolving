/**
 * Hash-chain journal Loader admission/rejection receipts and suite-wide
 * Ratio-of-Totals / context holding-cost tax (alpha_c * h_c * N_P) accounting.
 *
 * Uses ASCII/codepoint deterministic ordering everywhere — never localeCompare.
 */
import {
  canonicalV011,
  compareCodepoint,
  DEFAULT_HOLDING_COST_POLICY,
  digestV011,
  holdingCostPolicyDigest,
  validateHoldingCostPolicy,
  type HoldingCostMeasurement,
  type HoldingCostPolicy,
  type LoaderHoldingCostGateResult,
  type LoaderHoldingCostRejectClassification,
} from '@dsh-self-evolving/candidate-sdk'
import type { BudgetEntry } from './budget/index.js'
import { append, type Journal, type JournalEvent } from './journal/index.js'
import { observationPricing, type EvaluationObservation } from './saga/index.js'

export interface LoaderAdmissionRejectionReceipt {
  schemaVersion: 1
  candidateId: string
  mode: 'solve' | 'propose'
  admitted: false
  classification: LoaderHoldingCostRejectClassification
  reason: string
  reasonDigest: `sha256:${string}`
  policy: HoldingCostPolicy
  policyDigest: `sha256:${string}`
  measurement: HoldingCostMeasurement
  harborLaunchBlocked: true
  receiptDigest: `sha256:${string}`
}

export interface LoaderAdmissionPassedReceipt {
  schemaVersion: 1
  candidateId: string
  mode: 'solve' | 'propose'
  admitted: true
  classification: null
  reason: null
  policy: HoldingCostPolicy
  policyDigest: `sha256:${string}`
  measurement: HoldingCostMeasurement
  harborLaunchBlocked: false
  receiptDigest: `sha256:${string}`
}

export type LoaderAdmissionJournalReceipt =
  LoaderAdmissionPassedReceipt | LoaderAdmissionRejectionReceipt

export function buildLoaderAdmissionJournalReceipt(input: {
  candidateId: string
  mode: 'solve' | 'propose'
  gate: LoaderHoldingCostGateResult
}): LoaderAdmissionJournalReceipt {
  if (typeof input.candidateId !== 'string' || input.candidateId.trim().length === 0) {
    throw new Error('loader admission receipt: candidateId must be a non-empty string')
  }
  if (input.mode !== 'solve' && input.mode !== 'propose') {
    throw new Error('loader admission receipt: mode must be solve or propose')
  }
  const policy = validateHoldingCostPolicy(input.gate.policy)
  const policyDigest = holdingCostPolicyDigest(policy)

  if (!input.gate.admitted) {
    const body = {
      schemaVersion: 1 as const,
      candidateId: input.candidateId,
      mode: input.mode,
      admitted: false as const,
      classification: input.gate.classification,
      reason: input.gate.reason,
      reasonDigest: digestV011(input.gate.reason),
      policy,
      policyDigest,
      measurement: input.gate.measurement,
      harborLaunchBlocked: true as const,
    }
    return {
      ...body,
      receiptDigest: digestV011(canonicalV011(body)),
    }
  }

  const body = {
    schemaVersion: 1 as const,
    candidateId: input.candidateId,
    mode: input.mode,
    admitted: true as const,
    classification: null,
    reason: null,
    policy,
    policyDigest,
    measurement: input.gate.measurement,
    harborLaunchBlocked: false as const,
  }
  return {
    ...body,
    receiptDigest: digestV011(canonicalV011(body)),
  }
}

export async function recordLoaderHoldingCostGateToJournal(input: {
  journal: Journal
  candidateId: string
  mode: 'solve' | 'propose'
  gate: LoaderHoldingCostGateResult
  eventId?: string
  causationId?: string | null
  correlationId?: string | null
  occurredAt?: string
}): Promise<{ receipt: LoaderAdmissionJournalReceipt; event: JournalEvent }> {
  const receipt = buildLoaderAdmissionJournalReceipt({
    candidateId: input.candidateId,
    mode: input.mode,
    gate: input.gate,
  })
  const defaultActionId = `loader-admission:${input.candidateId}:${input.mode}`
  const suffix = receipt.admitted ? 'passed' : 'rejected'
  const event = await append(input.journal, {
    eventId: input.eventId ?? `${defaultActionId}:${suffix}`,
    occurredAt: input.occurredAt ?? new Date().toISOString(),
    type: receipt.admitted ? 'loader.admission.passed' : 'loader.admission.rejected',
    causationId: input.causationId === undefined ? defaultActionId : input.causationId,
    correlationId: input.correlationId === undefined ? defaultActionId : input.correlationId,
    actor: 'dsh-self-evolving-controller',
    payload: receipt as unknown as Record<string, unknown>,
  })
  return { receipt, event }
}

export type GatedHarborEvaluationResult<T> =
  | {
      admitted: false
      harborLaunched: false
      receipt: LoaderAdmissionRejectionReceipt
      event: JournalEvent
    }
  | {
      admitted: true
      harborLaunched: true
      receipt: LoaderAdmissionPassedReceipt
      event: JournalEvent
      evaluation: T
    }

/**
 * Enforce the One-shot Cordis Loader prefix-stability and static holding-cost
 * gate strictly BEFORE launching Harbor evaluation, recording the structured
 * admission or rejection receipt into the hash-chain journal.
 */
export async function gateHarborEvaluationOnLoaderPreflight<T>(input: {
  journal: Journal
  candidateId: string
  mode: 'solve' | 'propose'
  preflight: () => Promise<LoaderHoldingCostGateResult>
  launchHarborEvaluation: () => Promise<T>
  occurredAt?: string
}): Promise<GatedHarborEvaluationResult<T>> {
  const gate = await input.preflight()
  const recorded = await recordLoaderHoldingCostGateToJournal({
    journal: input.journal,
    candidateId: input.candidateId,
    mode: input.mode,
    gate,
    ...(input.occurredAt === undefined ? {} : { occurredAt: input.occurredAt }),
  })
  if (!recorded.receipt.admitted) {
    return {
      admitted: false,
      harborLaunched: false,
      receipt: recorded.receipt,
      event: recorded.event,
    }
  }
  const evaluation = await input.launchHarborEvaluation()
  return {
    admitted: true,
    harborLaunched: true,
    receipt: recorded.receipt,
    event: recorded.event,
    evaluation,
  }
}

export interface HoldingCostTrialObservation {
  candidateId: string
  taskId: string
  attemptIndex: number
  status: 'pass' | 'fail' | 'invalid'
  reward: number | null
  /** Full settled USD cost consumed by this trial (including failed/invalid trials). */
  consumedCostUsd?: number | null
  /** Full model tokens consumed by this trial (including failed/invalid trials). */
  consumedTokens?: number | null
  /** Number of model requests in this trial contributing to N_P. */
  requestCount?: number | null
  /** Boolean flag indicating whether the candidate plugin triggered on this trial. */
  triggered?: boolean | null
  /** Exact plugin invocation count across requests in this trial, when recorded. */
  invocationCount?: number | null
  /** Counterfactual token savings delta_c on a triggered invocation, when measured. */
  counterfactualDelta?: number | null
}

export interface CandidateHoldingCostProfile {
  candidateId: string
  holdingCostBytes: number | null
  holdingCostTokens: number | null
  meanDeltaC?: number | null
}

export interface CandidateHoldingCostAccounting {
  candidateId: string
  trialCount: number
  passedTrials: number
  failedTrials: number
  invalidTrials: number
  /** Sum of passing trial rewards (failed/invalid trials contribute 0). */
  totalReward: number
  /** Sum of consumed USD across ALL trials (failed/invalid trials included in full). */
  totalConsumedCostUsd: number | null
  /** Sum of consumed tokens across ALL trials (failed/invalid trials included in full). */
  totalConsumedTokens: number | null
  /** Suite-wide Ratio-of-Totals net efficiency: totalReward / totalConsumedCostUsd. */
  netEfficiencyPerUsd: number | null
  /** Suite-wide Ratio-of-Totals net efficiency: totalReward / totalConsumedTokens. */
  netEfficiencyPerToken: number | null
  /** Prefix-cache discount weight alpha_c. */
  alphaC: number
  /** Static holding cost h_c in UTF-8 bytes. */
  holdingCostBytes: number | null
  /** Static holding cost h_c in estimated tokens. */
  holdingCostTokens: number | null
  /** Suite request count N_P across evaluated trials. */
  totalRequests: number
  requestCountBasis: 'recorded' | 'trial-floor' | 'none'
  /** Static holding-cost tax estimate alpha_c * h_c * N_P (tokens). */
  holdingCostTaxTokens: number | null
  /** Static holding-cost tax estimate alpha_c * h_c * N_P (UTF-8 bytes). */
  holdingCostTaxBytes: number | null
  /** Observed plugin trigger/invocation count across the suite. */
  observedTriggerCount: number | null
  /** Observed trigger/invocation rate r_c = observedTriggerCount / N_P. */
  observedTriggerRate: number | null
  /** Counterfactual mean benefit per trigger mean_delta_c (null when unmeasured). */
  meanDeltaC: number | null
  /** Break-even reuse threshold r_c* = (alpha_c * h_c) / mean_delta_c (null when unmeasured or non-positive). */
  breakEvenTriggerRate: number | null
  /** True when observed r_c exceeds r_c*, false when below or non-positive delta, null when unmeasured. */
  netPositiveAtObservedRate: boolean | null
}

export interface RunHoldingCostAuditSummary {
  policy: HoldingCostPolicy
  loaderRejectionCount: number
  loaderRejectionClassifications: Record<string, number>
  suiteTotals: {
    trialCount: number
    passedTrials: number
    failedTrials: number
    invalidTrials: number
    totalReward: number
    totalConsumedCostUsd: number | null
    totalConsumedTokens: number | null
    netEfficiencyPerUsd: number | null
    netEfficiencyPerToken: number | null
    totalRequests: number
    totalHoldingCostTaxTokens: number | null
  }
  candidates: CandidateHoldingCostAccounting[]
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && !Object.is(value, -0)
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function computeCandidateHoldingCostAccounting(input: {
  profile: CandidateHoldingCostProfile
  trials: readonly HoldingCostTrialObservation[]
  alphaC?: number
}): CandidateHoldingCostAccounting {
  const alphaC = input.alphaC ?? DEFAULT_HOLDING_COST_POLICY.prefixCacheAlpha
  if (!isNonNegativeFinite(alphaC) || alphaC > 1) {
    throw new Error('holding-cost accounting: alphaC must be finite and within [0, 1]')
  }
  const holdingCostBytes = input.profile.holdingCostBytes
  const holdingCostTokens = input.profile.holdingCostTokens
  if (holdingCostBytes !== null && !isNonNegativeSafeInt(holdingCostBytes)) {
    throw new Error(
      'holding-cost accounting: holdingCostBytes must be null or a non-negative integer',
    )
  }
  if (holdingCostTokens !== null && !isNonNegativeSafeInt(holdingCostTokens)) {
    throw new Error(
      'holding-cost accounting: holdingCostTokens must be null or a non-negative integer',
    )
  }

  const sortedTrials = [...input.trials].sort((left, right) => {
    const byTask = compareCodepoint(left.taskId, right.taskId)
    return byTask !== 0 ? byTask : left.attemptIndex - right.attemptIndex
  })

  const trialCount = sortedTrials.length
  let passedTrials = 0
  let failedTrials = 0
  let invalidTrials = 0
  let totalReward = 0

  for (const trial of sortedTrials) {
    if (trial.status === 'pass') {
      passedTrials += 1
      if (typeof trial.reward === 'number' && Number.isFinite(trial.reward) && trial.reward >= 0) {
        totalReward += trial.reward
      }
    } else if (trial.status === 'fail') {
      failedTrials += 1
    } else {
      invalidTrials += 1
    }
  }

  // Ratio-of-Totals: EVERY evaluated trial (including failed and invalid trials)
  // must remain in the denominator; missing per-trial cost/tokens yields null
  // rather than silently dropping failed trials from the denominator.
  let totalConsumedCostUsd: number | null = 0
  for (const trial of sortedTrials) {
    if (!isNonNegativeFinite(trial.consumedCostUsd)) {
      totalConsumedCostUsd = null
      break
    }
    totalConsumedCostUsd += trial.consumedCostUsd
  }
  if (trialCount === 0) totalConsumedCostUsd = 0

  let totalConsumedTokens: number | null = 0
  for (const trial of sortedTrials) {
    if (!isNonNegativeFinite(trial.consumedTokens)) {
      totalConsumedTokens = null
      break
    }
    totalConsumedTokens += trial.consumedTokens
  }
  if (trialCount === 0) totalConsumedTokens = null

  const netEfficiencyPerUsd =
    trialCount > 0 && totalConsumedCostUsd !== null && totalConsumedCostUsd > 0
      ? totalReward / totalConsumedCostUsd
      : null
  const netEfficiencyPerToken =
    trialCount > 0 && totalConsumedTokens !== null && totalConsumedTokens > 0
      ? totalReward / totalConsumedTokens
      : null

  let totalRequests = 0
  let requestCountBasis: 'recorded' | 'trial-floor' | 'none' = 'none'
  if (trialCount > 0) {
    const allRecorded = sortedTrials.every((trial) => isNonNegativeSafeInt(trial.requestCount))
    if (allRecorded) {
      totalRequests = sortedTrials.reduce((acc, trial) => acc + (trial.requestCount as number), 0)
      requestCountBasis = 'recorded'
    } else {
      totalRequests = sortedTrials.reduce((acc, trial) => {
        const recordedInvocations = isNonNegativeSafeInt(trial.invocationCount)
          ? trial.invocationCount
          : trial.triggered === true
            ? 1
            : 0
        if (isNonNegativeSafeInt(trial.requestCount)) {
          return acc + Math.max(trial.requestCount, recordedInvocations, 1)
        }
        return acc + Math.max(recordedInvocations, 1)
      }, 0)
      requestCountBasis = 'trial-floor'
    }
  }

  const holdingCostTaxTokens =
    holdingCostTokens !== null ? alphaC * holdingCostTokens * totalRequests : null
  const holdingCostTaxBytes =
    holdingCostBytes !== null ? alphaC * holdingCostBytes * totalRequests : null

  let observedTriggerCount: number | null = null
  if (trialCount > 0) {
    if (sortedTrials.every((trial) => isNonNegativeSafeInt(trial.invocationCount))) {
      observedTriggerCount = sortedTrials.reduce(
        (acc, trial) => acc + (trial.invocationCount as number),
        0,
      )
    } else if (sortedTrials.every((trial) => typeof trial.triggered === 'boolean')) {
      observedTriggerCount = sortedTrials.filter((trial) => trial.triggered === true).length
    }
  }
  const observedTriggerRate =
    observedTriggerCount !== null && totalRequests > 0 ? observedTriggerCount / totalRequests : null

  let meanDeltaC: number | null = null
  if (input.profile.meanDeltaC !== undefined && input.profile.meanDeltaC !== null) {
    if (!Number.isFinite(input.profile.meanDeltaC)) {
      throw new Error('holding-cost accounting: meanDeltaC must be finite when provided')
    }
    meanDeltaC = input.profile.meanDeltaC
  } else {
    const recordedDeltas = sortedTrials
      .map((trial) => trial.counterfactualDelta)
      .filter((delta): delta is number => typeof delta === 'number' && Number.isFinite(delta))
    if (recordedDeltas.length > 0) {
      meanDeltaC = recordedDeltas.reduce((acc, value) => acc + value, 0) / recordedDeltas.length
    }
  }

  const breakEvenTriggerRate =
    holdingCostTokens !== null && meanDeltaC !== null && meanDeltaC > 0
      ? (alphaC * holdingCostTokens) / meanDeltaC
      : null

  let netPositiveAtObservedRate: boolean | null = null
  if (observedTriggerRate !== null && holdingCostTokens !== null && meanDeltaC !== null) {
    if (meanDeltaC <= 0) {
      netPositiveAtObservedRate = alphaC * holdingCostTokens === 0
    } else if (breakEvenTriggerRate !== null) {
      netPositiveAtObservedRate =
        alphaC * holdingCostTokens === 0
          ? observedTriggerRate >= 0
          : observedTriggerRate > breakEvenTriggerRate
    }
  }

  return {
    candidateId: input.profile.candidateId,
    trialCount,
    passedTrials,
    failedTrials,
    invalidTrials,
    totalReward,
    totalConsumedCostUsd,
    totalConsumedTokens,
    netEfficiencyPerUsd,
    netEfficiencyPerToken,
    alphaC,
    holdingCostBytes,
    holdingCostTokens,
    totalRequests,
    requestCountBasis,
    holdingCostTaxTokens,
    holdingCostTaxBytes,
    observedTriggerCount,
    observedTriggerRate,
    meanDeltaC,
    breakEvenTriggerRate,
    netPositiveAtObservedRate,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function computeRunHoldingCostAuditFromJournal(input: {
  events: readonly JournalEvent[]
  candidateIds?: readonly string[]
  budgetEntries?: readonly BudgetEntry[]
  candidateProfiles?: ReadonlyMap<string, CandidateHoldingCostProfile>
  policy?: HoldingCostPolicy
}): RunHoldingCostAuditSummary {
  const policy = validateHoldingCostPolicy(input.policy ?? DEFAULT_HOLDING_COST_POLICY)

  const spendUsdByAction = new Map<string, number>()
  const spendTokensByAction = new Map<string, number>()
  for (const entry of input.budgetEntries ?? []) {
    if (entry.kind === 'spend' && entry.dimension === 'usd') {
      spendUsdByAction.set(
        entry.actionId,
        (spendUsdByAction.get(entry.actionId) ?? 0) + entry.amount,
      )
    } else if (entry.kind === 'spend' && entry.dimension === 'solverTokens') {
      spendTokensByAction.set(
        entry.actionId,
        (spendTokensByAction.get(entry.actionId) ?? 0) + entry.amount,
      )
    }
  }

  const profiles = new Map<string, CandidateHoldingCostProfile>()
  for (const id of input.candidateIds ?? []) {
    profiles.set(id, {
      candidateId: id,
      holdingCostBytes: null,
      holdingCostTokens: null,
    })
  }
  if (input.candidateProfiles !== undefined) {
    for (const [id, profile] of input.candidateProfiles.entries()) {
      profiles.set(id, { ...profile, candidateId: id })
    }
  }

  const loaderRejectionClassifications: Record<string, number> = {}
  let loaderRejectionCount = 0

  const trialsByCandidate = new Map<string, HoldingCostTrialObservation[]>()

  for (const event of input.events) {
    const payload = isRecord(event.payload) ? event.payload : {}
    if (event.type === 'candidate.admitted' || event.type === 'build.completed') {
      const candidateId = payload['candidateId']
      if (typeof candidateId === 'string' && candidateId.length > 0) {
        const existing = profiles.get(candidateId) ?? {
          candidateId,
          holdingCostBytes: null,
          holdingCostTokens: null,
        }
        const bytes = isNonNegativeSafeInt(payload['holdingCostBytes'])
          ? payload['holdingCostBytes']
          : existing.holdingCostBytes
        const tokens = isNonNegativeSafeInt(payload['holdingCostTokens'])
          ? payload['holdingCostTokens']
          : existing.holdingCostTokens
        const meanDelta =
          typeof payload['meanDeltaC'] === 'number' && Number.isFinite(payload['meanDeltaC'])
            ? payload['meanDeltaC']
            : existing.meanDeltaC
        profiles.set(candidateId, {
          candidateId,
          holdingCostBytes: bytes,
          holdingCostTokens: tokens,
          ...(meanDelta === undefined ? {} : { meanDeltaC: meanDelta }),
        })
      }
    } else if (event.type === 'loader.admission.passed') {
      const candidateId = payload['candidateId']
      const measurement = isRecord(payload['measurement']) ? payload['measurement'] : null
      if (typeof candidateId === 'string' && candidateId.length > 0 && measurement !== null) {
        const existing = profiles.get(candidateId)
        const bytes = isNonNegativeSafeInt(measurement['holdingCostBytes'])
          ? measurement['holdingCostBytes']
          : (existing?.holdingCostBytes ?? null)
        const tokens = isNonNegativeSafeInt(measurement['holdingCostTokens'])
          ? measurement['holdingCostTokens']
          : (existing?.holdingCostTokens ?? null)
        profiles.set(candidateId, {
          candidateId,
          holdingCostBytes: bytes,
          holdingCostTokens: tokens,
          ...(existing?.meanDeltaC === undefined ? {} : { meanDeltaC: existing.meanDeltaC }),
        })
      }
    } else if (event.type === 'loader.admission.rejected') {
      const classification =
        typeof payload['classification'] === 'string'
          ? payload['classification']
          : 'LOADER_HOLDING_COST_REJECT'
      loaderRejectionCount += 1
      loaderRejectionClassifications[classification] =
        (loaderRejectionClassifications[classification] ?? 0) + 1
    } else if (event.type === 'build.rejected') {
      const classification = payload['classification']
      if (
        classification === 'LOADER_PREFIX_INSTABILITY_REJECT' ||
        classification === 'LOADER_HOLDING_COST_REJECT'
      ) {
        loaderRejectionCount += 1
        loaderRejectionClassifications[classification] =
          (loaderRejectionClassifications[classification] ?? 0) + 1
      }
    } else if (event.type === 'evaluation.observed') {
      const candidateId = payload['candidateId']
      const taskId = payload['taskId']
      const attemptIndex = payload['attemptIndex']
      const status = payload['status']
      if (
        typeof candidateId !== 'string' ||
        typeof taskId !== 'string' ||
        !isNonNegativeSafeInt(attemptIndex) ||
        (status !== 'pass' && status !== 'fail' && status !== 'invalid')
      ) {
        continue
      }
      if (!profiles.has(candidateId)) {
        profiles.set(candidateId, {
          candidateId,
          holdingCostBytes: null,
          holdingCostTokens: null,
        })
      }
      const actionId = event.causationId ?? ''
      const settledUsd = actionId.length > 0 ? spendUsdByAction.get(actionId) : undefined
      const obsAsTyped = payload as unknown as EvaluationObservation
      const pricedUsd =
        observationPricing(obsAsTyped).state === 'priced' ? obsAsTyped.costUsd : null
      const consumedCostUsd = settledUsd ?? pricedUsd

      const settledTokens = actionId.length > 0 ? spendTokensByAction.get(actionId) : undefined
      const payloadTokens = isNonNegativeFinite(payload['consumedTokens'])
        ? payload['consumedTokens']
        : null
      const consumedTokens = payloadTokens ?? settledTokens ?? null

      const requestCount = isNonNegativeSafeInt(payload['requestCount'])
        ? payload['requestCount']
        : null
      const triggered = typeof payload['triggered'] === 'boolean' ? payload['triggered'] : null
      const invocationCount = isNonNegativeSafeInt(payload['invocationCount'])
        ? payload['invocationCount']
        : null
      const counterfactualDelta =
        typeof payload['counterfactualDelta'] === 'number' &&
        Number.isFinite(payload['counterfactualDelta'])
          ? payload['counterfactualDelta']
          : null

      const list = trialsByCandidate.get(candidateId) ?? []
      list.push({
        candidateId,
        taskId,
        attemptIndex,
        status,
        reward:
          typeof payload['reward'] === 'number' && Number.isFinite(payload['reward'])
            ? payload['reward']
            : null,
        consumedCostUsd,
        consumedTokens,
        requestCount,
        triggered,
        invocationCount,
        counterfactualDelta,
      })
      trialsByCandidate.set(candidateId, list)
    }
  }

  const sortedCandidateIds = [...profiles.keys()].sort(compareCodepoint)
  const candidates = sortedCandidateIds.map((candidateId) =>
    computeCandidateHoldingCostAccounting({
      profile: profiles.get(candidateId)!,
      trials: trialsByCandidate.get(candidateId) ?? [],
      alphaC: policy.prefixCacheAlpha,
    }),
  )

  let suiteTrialCount = 0
  let suitePassed = 0
  let suiteFailed = 0
  let suiteInvalid = 0
  let suiteTotalReward = 0
  let suiteTotalCostUsd: number | null = 0
  let suiteTotalTokens: number | null = 0
  let suiteHasAnyTokenTrial = false
  let suiteTotalRequests = 0
  let suiteTotalTaxTokens: number | null = 0
  let suiteHasEvaluatedCandidate = false

  for (const row of candidates) {
    suiteTrialCount += row.trialCount
    suitePassed += row.passedTrials
    suiteFailed += row.failedTrials
    suiteInvalid += row.invalidTrials
    suiteTotalReward += row.totalReward
    suiteTotalRequests += row.totalRequests

    if (row.trialCount > 0) {
      suiteHasEvaluatedCandidate = true
      if (suiteTotalCostUsd !== null) {
        if (row.totalConsumedCostUsd === null) suiteTotalCostUsd = null
        else suiteTotalCostUsd += row.totalConsumedCostUsd
      }
      if (suiteTotalTokens !== null) {
        if (row.totalConsumedTokens === null) suiteTotalTokens = null
        else {
          suiteHasAnyTokenTrial = true
          suiteTotalTokens += row.totalConsumedTokens
        }
      }
      if (suiteTotalTaxTokens !== null) {
        if (row.holdingCostTaxTokens === null) suiteTotalTaxTokens = null
        else suiteTotalTaxTokens += row.holdingCostTaxTokens
      }
    }
  }

  if (!suiteHasAnyTokenTrial) suiteTotalTokens = null
  if (!suiteHasEvaluatedCandidate) suiteTotalTaxTokens = null

  const sortedClassifications: Record<string, number> = {}
  for (const key of Object.keys(loaderRejectionClassifications).sort(compareCodepoint)) {
    sortedClassifications[key] = loaderRejectionClassifications[key]!
  }

  return {
    policy,
    loaderRejectionCount,
    loaderRejectionClassifications: sortedClassifications,
    suiteTotals: {
      trialCount: suiteTrialCount,
      passedTrials: suitePassed,
      failedTrials: suiteFailed,
      invalidTrials: suiteInvalid,
      totalReward: suiteTotalReward,
      totalConsumedCostUsd: suiteTotalCostUsd,
      totalConsumedTokens: suiteTotalTokens,
      netEfficiencyPerUsd:
        suiteTrialCount > 0 && suiteTotalCostUsd !== null && suiteTotalCostUsd > 0
          ? suiteTotalReward / suiteTotalCostUsd
          : null,
      netEfficiencyPerToken:
        suiteTrialCount > 0 && suiteTotalTokens !== null && suiteTotalTokens > 0
          ? suiteTotalReward / suiteTotalTokens
          : null,
      totalRequests: suiteTotalRequests,
      totalHoldingCostTaxTokens: suiteTotalTaxTokens,
    },
    candidates,
  }
}
