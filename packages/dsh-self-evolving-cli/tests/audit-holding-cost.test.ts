/**
 * Issue #253 — CLI auditStableRun holding-cost accounting & budget-model
 * validation tests.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { append, type Journal } from '@dsh-self-evolving/core'
import { auditStableRun, createStableDemoConfig } from '../src/index.js'

const roots: string[] = []
const realRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('CLI auditStableRun holding-cost accounting (issue #253)', () => {
  it('surfaces Ratio-of-Totals efficiency, alpha_c * h_c * N_P tax, r_c, and Loader rejections in StableAuditReport', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dsh-cli-audit-hc-'))
    roots.push(stateDir)
    const journalDir = join(stateDir, 'journal')
    await mkdir(journalDir, { recursive: true })
    const journal: Journal = { journalDir, runId: 'audit-hc', segmentMaxBytes: 1_000_000 }

    await append(journal, {
      eventId: 'candidate:baseline',
      occurredAt: '2026-08-29T00:00:00.000Z',
      type: 'candidate.admitted',
      causationId: null,
      correlationId: null,
      actor: 'test',
      payload: {
        candidateId: 'baseline',
        canonicalParent: null,
        donorCandidates: [],
        holdingCostBytes: 160,
        holdingCostTokens: 40,
      },
    })
    await append(journal, {
      eventId: 'build:1:1:rejected',
      occurredAt: '2026-08-29T00:00:01.000Z',
      type: 'build.rejected',
      causationId: null,
      correlationId: null,
      actor: 'test',
      payload: {
        generation: 1,
        attempt: 1,
        proposalId: 'p1',
        classification: 'LOADER_PREFIX_INSTABILITY_REJECT',
        errorDigest: 'sha256:' + 'a'.repeat(64),
      },
    })
    await append(journal, {
      eventId: 'obs:pass',
      occurredAt: '2026-08-29T00:00:02.000Z',
      type: 'evaluation.observed',
      causationId: 'eval:baseline:t1',
      correlationId: 'eval:baseline:t1',
      actor: 'test',
      payload: {
        candidateId: 'baseline',
        taskId: 't1',
        attemptIndex: 0,
        status: 'pass',
        reward: 1,
        costUsd: 0.02,
        pricing: { state: 'priced' },
        consumedTokens: 1000,
        requestCount: 4,
        triggered: true,
        rawEvidenceDigests: ['sha256:' + '1'.repeat(64)],
      },
    })
    await append(journal, {
      eventId: 'obs:fail',
      occurredAt: '2026-08-29T00:00:03.000Z',
      type: 'evaluation.observed',
      causationId: 'eval:baseline:t2',
      correlationId: 'eval:baseline:t2',
      actor: 'test',
      payload: {
        candidateId: 'baseline',
        taskId: 't2',
        attemptIndex: 0,
        status: 'fail',
        reward: 0,
        costUsd: 0.06,
        pricing: { state: 'priced' },
        consumedTokens: 3000,
        requestCount: 6,
        triggered: false,
        rawEvidenceDigests: ['sha256:' + '2'.repeat(64)],
      },
    })

    const cfg = createStableDemoConfig({
      runId: 'audit-hc',
      stateDir,
      repoRoot: realRepoRoot,
      codeCommit: 'b'.repeat(40),
    })
    const report = await auditStableRun(cfg)
    expect(report.holdingCostAccounting.loaderRejectionCount).toBe(1)
    expect(report.holdingCostAccounting.loaderRejectionClassifications).toEqual({
      LOADER_PREFIX_INSTABILITY_REJECT: 1,
    })
    expect(report.holdingCostAccounting.suiteTotals.totalReward).toBe(1)
    expect(report.holdingCostAccounting.suiteTotals.totalConsumedCostUsd).toBeCloseTo(0.08, 8)
    expect(report.holdingCostAccounting.suiteTotals.totalConsumedTokens).toBe(4000)
    expect(report.holdingCostAccounting.suiteTotals.netEfficiencyPerUsd).toBeCloseTo(12.5, 8)
    expect(report.holdingCostAccounting.suiteTotals.netEfficiencyPerToken).toBeCloseTo(0.00025, 8)
    // alpha_c (0.1) * h_c (40) * N_P (10) = 40 tokens
    expect(report.holdingCostAccounting.suiteTotals.totalHoldingCostTaxTokens).toBeCloseTo(40, 8)
    const baselineRow = report.holdingCostAccounting.candidates[0]!
    expect(baselineRow.observedTriggerRate).toBeCloseTo(0.1, 8)
    expect(baselineRow.breakEvenTriggerRate).toBeNull()
  })

  it('flags an invalid holdingCostPolicy in budget-model.json fail-closed during audit', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'dsh-cli-audit-bad-budget-'))
    roots.push(scratch)
    const fakeRepo = join(scratch, 'repo')
    const stateDir = join(scratch, 'state')
    await mkdir(join(fakeRepo, 'evidence', 'calibration'), { recursive: true })
    await mkdir(join(stateDir, 'journal'), { recursive: true })
    await writeFile(
      join(fakeRepo, 'evidence', 'calibration', 'budget-model.json'),
      JSON.stringify({ holdingCostPolicy: { maxHoldingCostBytes: -10 } }) + '\n',
    )
    const cfg = createStableDemoConfig({
      runId: 'bad-budget',
      stateDir,
      repoRoot: fakeRepo,
      codeCommit: 'c'.repeat(40),
    })
    const report = await auditStableRun(cfg)
    expect(report.accepted).toBe(false)
    expect(report.reasons.join('\n')).toMatch(/budget holding-cost policy is invalid/)
  })
})
