/**
 * Issue #253 — Suite-wide Ratio-of-Totals net efficiency, static holding-cost
 * tax (alpha_c * h_c * N_P), observed trigger rate (r_c), and break-even
 * reuse threshold (r_c* = alpha_c * h_c / mean_delta_c) accounting tests.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_HOLDING_COST_POLICY,
  evaluateLoaderHoldingCostGate,
  snapshotPromptAssembly,
} from '@dsh-self-evolving/candidate-sdk'
import {
  append,
  computeCandidateHoldingCostAccounting,
  computeRunHoldingCostAuditFromJournal,
  computeEventHash,
  gateHarborEvaluationOnLoaderPreflight,
  readAll,
  readHead,
  type Journal,
} from '../src/index.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('suite-wide holding-cost tax & Ratio-of-Totals accounting (issue #253)', () => {
  it('computes net efficiency as Ratio-of-Totals keeping failed and invalid trials in the denominator', () => {
    const accounting = computeCandidateHoldingCostAccounting({
      profile: { candidateId: 'cand-1', holdingCostBytes: 800, holdingCostTokens: 200 },
      alphaC: 0.1,
      trials: [
        {
          candidateId: 'cand-1',
          taskId: 'task-a',
          attemptIndex: 0,
          status: 'pass',
          reward: 1,
          consumedCostUsd: 0.02,
          consumedTokens: 1_000,
          requestCount: 4,
          invocationCount: 2,
          counterfactualDelta: 500,
        },
        {
          candidateId: 'cand-1',
          taskId: 'task-b',
          attemptIndex: 0,
          status: 'fail',
          reward: 0,
          consumedCostUsd: 0.05,
          consumedTokens: 4_000,
          requestCount: 6,
          invocationCount: 0,
        },
        {
          candidateId: 'cand-1',
          taskId: 'task-c',
          attemptIndex: 0,
          status: 'invalid',
          reward: null,
          consumedCostUsd: 0.03,
          consumedTokens: 5_000,
          requestCount: 10,
          invocationCount: 1,
          counterfactualDelta: 300,
        },
      ],
    })

    expect(accounting.trialCount).toBe(3)
    expect(accounting.passedTrials).toBe(1)
    expect(accounting.failedTrials).toBe(1)
    expect(accounting.invalidTrials).toBe(1)
    expect(accounting.totalReward).toBe(1)
    // Full cost/tokens of failed (0.05 / 4000) and invalid (0.03 / 5000) remain in denominator:
    expect(accounting.totalConsumedCostUsd).toBeCloseTo(0.1, 8)
    expect(accounting.totalConsumedTokens).toBe(10_000)
    // Ratio-of-Totals: 1 / 0.10 = 10 (NOT survivor-only 1 / 0.02 = 50, NOT mean-of-ratios 50/3)
    expect(accounting.netEfficiencyPerUsd).toBeCloseTo(10, 8)
    expect(accounting.netEfficiencyPerToken).toBeCloseTo(1 / 10_000, 10)
    // N_P = 4 + 6 + 10 = 20 requests; alpha_c * h_c * N_P = 0.1 * 200 * 20 = 400 tokens
    expect(accounting.totalRequests).toBe(20)
    expect(accounting.requestCountBasis).toBe('recorded')
    expect(accounting.holdingCostTaxTokens).toBeCloseTo(400, 8)
    expect(accounting.holdingCostTaxBytes).toBeCloseTo(1600, 8)
    // r_c = 3 / 20 = 0.15; mean_delta_c = (500 + 300) / 2 = 400; r_c* = (0.1 * 200) / 400 = 0.05
    expect(accounting.observedTriggerCount).toBe(3)
    expect(accounting.observedTriggerRate).toBeCloseTo(0.15, 8)
    expect(accounting.meanDeltaC).toBeCloseTo(400, 8)
    expect(accounting.breakEvenTriggerRate).toBeCloseTo(0.05, 8)
    expect(accounting.netPositiveAtObservedRate).toBe(true)
  })

  it('reports honest null for r_c* when counterfactual mean_delta_c is absent and refuses partial denominators', () => {
    const unmeasured = computeCandidateHoldingCostAccounting({
      profile: { candidateId: 'cand-unmeasured', holdingCostBytes: 400, holdingCostTokens: 100 },
      alphaC: 0.1,
      trials: [
        {
          candidateId: 'cand-unmeasured',
          taskId: 'task-1',
          attemptIndex: 0,
          status: 'pass',
          reward: 1,
          consumedCostUsd: 0.01,
          consumedTokens: 500,
          triggered: false,
        },
        {
          candidateId: 'cand-unmeasured',
          taskId: 'task-2',
          attemptIndex: 0,
          status: 'fail',
          reward: 0,
          consumedCostUsd: 0.03,
          // Missing consumedTokens on failed trial must NOT drop failed trial from token denominator
          consumedTokens: null,
          triggered: true,
        },
      ],
    })

    expect(unmeasured.netEfficiencyPerUsd).toBeCloseTo(1 / 0.04, 8)
    expect(unmeasured.totalConsumedTokens).toBeNull()
    expect(unmeasured.netEfficiencyPerToken).toBeNull()
    expect(unmeasured.requestCountBasis).toBe('trial-floor')
    expect(unmeasured.totalRequests).toBe(2)
    expect(unmeasured.holdingCostTaxTokens).toBeCloseTo(20, 8)
    expect(unmeasured.observedTriggerRate).toBeCloseTo(0.5, 8)
    expect(unmeasured.meanDeltaC).toBeNull()
    expect(unmeasured.breakEvenTriggerRate).toBeNull()
    expect(unmeasured.netPositiveAtObservedRate).toBeNull()

    const belowBreakEven = computeCandidateHoldingCostAccounting({
      profile: {
        candidateId: 'cand-heavy',
        holdingCostBytes: 4000,
        holdingCostTokens: 1000,
        meanDeltaC: 200,
      },
      alphaC: 0.1,
      trials: [
        {
          candidateId: 'cand-heavy',
          taskId: 'task-1',
          attemptIndex: 0,
          status: 'pass',
          reward: 1,
          consumedCostUsd: 0.02,
          requestCount: 10,
          invocationCount: 2,
        },
      ],
    })
    // r_c = 0.2, r_c* = (0.1 * 1000) / 200 = 0.5 -> below break-even
    expect(belowBreakEven.observedTriggerRate).toBeCloseTo(0.2, 8)
    expect(belowBreakEven.breakEvenTriggerRate).toBeCloseTo(0.5, 8)
    expect(belowBreakEven.netPositiveAtObservedRate).toBe(false)
  })

  it('reconstructs run holding-cost summary and rejection receipts from a hash-chain journal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-hc-journal-'))
    roots.push(dir)
    const journal: Journal = { journalDir: dir, runId: 'hc-audit', segmentMaxBytes: 1_000_000 }

    const before = snapshotPromptAssembly({ sections: [{ name: 'base', text: 'Base.' }] })
    const bloated = snapshotPromptAssembly({
      sections: [
        { name: 'base', text: 'Base.' },
        { name: 'huge', text: 'X'.repeat(10_000) },
      ],
    })
    const rejectedOutcome = await gateHarborEvaluationOnLoaderPreflight({
      journal,
      candidateId: 'cand-rejected',
      mode: 'solve',
      async preflight() {
        return evaluateLoaderHoldingCostGate({
          before,
          afterTurn1: bloated,
          afterTurn2: bloated,
          policy: DEFAULT_HOLDING_COST_POLICY,
        })
      },
      async launchHarborEvaluation() {
        throw new Error('must not execute')
      },
    })
    expect(rejectedOutcome.admitted).toBe(false)

    await append(journal, {
      eventId: 'candidate:cand-ok',
      occurredAt: '2026-08-29T00:00:00.000Z',
      type: 'candidate.admitted',
      causationId: null,
      correlationId: null,
      actor: 'test',
      payload: {
        candidateId: 'cand-ok',
        canonicalParent: null,
        donorCandidates: [],
        holdingCostBytes: 200,
        holdingCostTokens: 50,
      },
    })
    await append(journal, {
      eventId: 'obs:1',
      occurredAt: '2026-08-29T00:00:01.000Z',
      type: 'evaluation.observed',
      causationId: 'eval:cand-ok:t1',
      correlationId: 'eval:cand-ok:t1',
      actor: 'test',
      payload: {
        candidateId: 'cand-ok',
        taskId: 't1',
        attemptIndex: 0,
        status: 'pass',
        reward: 1,
        costUsd: 0.01,
        pricing: { state: 'priced' },
        consumedTokens: 800,
        requestCount: 5,
        invocationCount: 1,
      },
    })

    const events = await readAll(journal)
    const head = await readHead(journal)
    expect(events.every((ev) => computeEventHash(ev) === ev.eventHash)).toBe(true)
    expect(head?.eventHash).toBe(events[events.length - 1]!.eventHash)
    const summary = computeRunHoldingCostAuditFromJournal({ events })
    expect(summary.loaderRejectionCount).toBe(1)
    expect(summary.loaderRejectionClassifications).toEqual({ LOADER_HOLDING_COST_REJECT: 1 })
    expect(summary.candidates).toHaveLength(1)
    expect(summary.candidates[0]).toMatchObject({
      candidateId: 'cand-ok',
      holdingCostTokens: 50,
      totalRequests: 5,
      holdingCostTaxTokens: 25,
      observedTriggerRate: 0.2,
      meanDeltaC: null,
      breakEvenTriggerRate: null,
    })
  })

  it('preserves recorded requestCount per trial when mixed with invalid requestCount: null trials', () => {
    const mixed = computeCandidateHoldingCostAccounting({
      profile: { candidateId: 'cand-mixed', holdingCostBytes: 400, holdingCostTokens: 100 },
      alphaC: 0.1,
      trials: [
        {
          candidateId: 'cand-mixed',
          taskId: 'task-recorded',
          attemptIndex: 0,
          status: 'pass',
          reward: 1,
          consumedCostUsd: 0.05,
          consumedTokens: 6_000,
          requestCount: 30,
          invocationCount: 5,
        },
        {
          candidateId: 'cand-mixed',
          taskId: 'task-invalid-null-requests',
          attemptIndex: 0,
          status: 'invalid',
          reward: null,
          consumedCostUsd: 0.01,
          consumedTokens: 500,
          requestCount: null,
          invocationCount: 0,
        },
      ],
    })

    expect(mixed.requestCountBasis).toBe('trial-floor')
    // Per-trial floor: max(30, 5, 1) + max(0, 1) = 31 (never collapses to trialCount = 2)
    expect(mixed.totalRequests).toBe(31)
    expect(mixed.observedTriggerCount).toBe(5)
    expect(mixed.observedTriggerRate).toBeCloseTo(5 / 31, 8)
    expect(mixed.observedTriggerRate!).toBeLessThanOrEqual(1)
    // alpha_c (0.1) * h_c (100) * N_P (31) = 310 tokens
    expect(mixed.holdingCostTaxTokens).toBeCloseTo(310, 8)
    expect(mixed.holdingCostTaxBytes).toBeCloseTo(1240, 8)
  })
})
