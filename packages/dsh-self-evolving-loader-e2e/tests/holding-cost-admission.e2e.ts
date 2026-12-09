/**
 * Issue #253 — One-shot real Cordis Loader prefix-stability & static holding-cost
 * (h_c) admission gate E2E tests.
 *
 * Boots the real @deepseek-ai/cordis-plugin-loader (never hand-rolled ctx.plugin)
 * with real @deepseek-ai/dsh-system-prompt and @deepseek-ai/dsh-tools, enforces
 * prefix stability across two consecutive no-op request assemblies and the
 * configured h_c ceiling from evidence/calibration/budget-model.json, blocks
 * Harbor evaluation launch fail-closed on violation, and records verifiable
 * structured receipts into the hash-chain journal.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  loadHoldingCostPolicyFromBudgetFile,
  type HoldingCostPolicy,
} from '@dsh-self-evolving/candidate-sdk'
import {
  computeEventHash,
  gateHarborEvaluationOnLoaderPreflight,
  readAll,
  readHead,
  type Journal,
} from '../../dsh-self-evolving/src/index.js'
import { runRealCordisLoaderHoldingCostPreflight } from '../src/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..')
const dshRoot = resolve(repoRoot, 'deepseek-harness')
const budgetModelPath = resolve(repoRoot, 'evidence', 'calibration', 'budget-model.json')

let scratch: string | undefined

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'dsh-self-evolving-hc-loader-'))
})

afterEach(async () => {
  if (scratch !== undefined) {
    await rm(scratch, { recursive: true, force: true })
    scratch = undefined
  }
})

async function linkPackage(
  fixtureRoot: string,
  scope: string,
  name: string,
  source: string,
): Promise<void> {
  const scopeDir = join(fixtureRoot, 'node_modules', scope)
  await mkdir(scopeDir, { recursive: true })
  await symlink(source, join(scopeDir, name), process.platform === 'win32' ? 'junction' : 'dir')
}

async function prepareLoaderFixture(options?: {
  withToolsService?: boolean
  customCandidate?: { packageName: string; moduleSource: string }
}): Promise<{ fixtureRoot: string; journal: Journal; policy: HoldingCostPolicy }> {
  const base = scratch as string
  const fixtureRoot = join(base, 'fixture')
  const journalDir = join(base, 'journal')
  await mkdir(join(fixtureRoot, 'node_modules'), { recursive: true })
  await mkdir(journalDir, { recursive: true })

  await writeFile(
    join(fixtureRoot, 'package.json'),
    JSON.stringify({ name: 'loader-holding-cost-e2e-fixture', private: true, type: 'module' }),
  )

  await linkPackage(fixtureRoot, '@deepseek-ai', 'cordis', join(dshRoot, 'vendor', 'cordis'))
  await linkPackage(
    fixtureRoot,
    '@deepseek-ai',
    'schemastery',
    join(dshRoot, 'vendor', 'schemastery'),
  )
  await linkPackage(fixtureRoot, '@deepseek-ai', 'cosmokit', join(dshRoot, 'vendor', 'cosmokit'))
  await linkPackage(
    fixtureRoot,
    '@deepseek-ai',
    'dsh-scope',
    join(dshRoot, 'packages', 'core', 'scope'),
  )
  await linkPackage(fixtureRoot, '@deepseek-ai', 'dsh-llm', join(dshRoot, 'packages', 'llm', 'llm'))
  await linkPackage(
    fixtureRoot,
    '@deepseek-ai',
    'dsh-session',
    join(dshRoot, 'packages', 'core', 'session'),
  )
  await linkPackage(
    fixtureRoot,
    '@deepseek-ai',
    'dsh-system-prompt',
    join(dshRoot, 'packages', 'core', 'system-prompt'),
  )
  await linkPackage(
    fixtureRoot,
    '@deepseek-ai',
    'cordis-plugin-loader',
    join(dshRoot, 'vendor', 'loader'),
  )
  await linkPackage(
    fixtureRoot,
    '@deepseek-ai',
    'cordis-plugin-include',
    join(dshRoot, 'vendor', 'include'),
  )
  await linkPackage(
    fixtureRoot,
    '@deepseek-ai',
    'cordis-plugin-group',
    join(dshRoot, 'vendor', 'group'),
  )

  if (options?.withToolsService === true) {
    await linkPackage(
      fixtureRoot,
      '@deepseek-ai',
      'dsh-tools',
      join(dshRoot, 'packages', 'core', 'tools'),
    )
  }

  await linkPackage(
    fixtureRoot,
    '@dsh-self-evolving',
    'candidate-baseline',
    join(repoRoot, 'packages', 'candidate-baseline'),
  )

  if (options?.customCandidate !== undefined) {
    const [, shortName] = options.customCandidate.packageName.split('/')
    const pkgDir = join(fixtureRoot, 'node_modules', '@dsh-self-evolving', shortName!)
    await mkdir(pkgDir, { recursive: true })
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: options.customCandidate.packageName,
        version: '0.0.0',
        private: true,
        type: 'module',
        main: './index.js',
        exports: { '.': './index.js', './package.json': './package.json' },
      }),
    )
    await writeFile(join(pkgDir, 'index.js'), options.customCandidate.moduleSource)
  }

  const policy = await loadHoldingCostPolicyFromBudgetFile(budgetModelPath)
  const journal: Journal = {
    journalDir,
    runId: 'loader-holding-cost-e2e',
    segmentMaxBytes: 1024 * 1024,
  }
  return { fixtureRoot, journal, policy }
}

const LOADER_TIMEOUT = { timeout: 60_000 }

describe('One-shot real Cordis Loader prefix-stability and holding-cost (h_c) gate', () => {
  it(
    'admits the baseline candidate under budget-model.json ceiling, records h_c to journal, and allows Harbor launch',
    LOADER_TIMEOUT,
    async () => {
      const { fixtureRoot, journal, policy } = await prepareLoaderFixture()
      let harborLaunches = 0

      const outcome = await gateHarborEvaluationOnLoaderPreflight({
        journal,
        candidateId: 'candidate-baseline-solve',
        mode: 'solve',
        async preflight() {
          const preflight = await runRealCordisLoaderHoldingCostPreflight({
            fixtureRoot,
            candidatePackage: '@dsh-self-evolving/candidate-baseline',
            candidateId: 'candidate-baseline-solve',
            mode: 'solve',
            policy,
          })
          expect(preflight.leakedHandles).toEqual([])
          return preflight.gate
        },
        async launchHarborEvaluation() {
          harborLaunches += 1
          return { jobId: 'harbor-job-baseline-1' }
        },
      })

      expect(outcome.admitted).toBe(true)
      expect(outcome.harborLaunched).toBe(true)
      expect(harborLaunches).toBe(1)
      expect(outcome.receipt.measurement.prefixStable).toBe(true)
      expect(outcome.receipt.measurement.firstDiffByteOffset).toBeNull()
      expect(outcome.receipt.measurement.holdingCostBytes).toBeGreaterThan(0)
      expect(outcome.receipt.measurement.holdingCostBytes).toBeLessThanOrEqual(
        policy.maxHoldingCostBytes,
      )
      expect(outcome.receipt.measurement.holdingCostTokens).toBeLessThanOrEqual(
        policy.maxHoldingCostTokens,
      )
      expect(outcome.receipt.measurement.addedSections).toContain('candidate:baseline')

      const events = await readAll(journal)
      const head = await readHead(journal)
      expect(events).toHaveLength(1)
      expect(computeEventHash(events[0]!)).toBe(events[0]!.eventHash)
      expect(head?.eventHash).toBe(events[0]!.eventHash)
      expect(events[0]?.type).toBe('loader.admission.passed')
    },
  )

  it(
    'deterministically rejects a candidate injecting dynamic per-turn timestamps/counters before Harbor launch with a hash-chain journal receipt',
    LOADER_TIMEOUT,
    async () => {
      const dynamicCandidateSource = [
        "import Schema from '@deepseek-ai/schemastery'",
        "export const name = 'self-evolving-candidate'",
        "export const inject = ['systemPrompt']",
        'export const Config = Schema.object({',
        '  candidateId: Schema.string().required(),',
        "  mode: Schema.union(['solve', 'propose']).required(),",
        '})',
        'export function apply(ctx) {',
        '  let assemblyTurn = 0',
        '  ctx.systemPrompt.section({',
        "    name: 'candidate:dynamic-timestamp',",
        '    order: 100,',
        '    text: () => {',
        '      assemblyTurn += 1',
        "      return 'Dynamic prefix clock=' + String(Date.now()) + ' turn=' + String(assemblyTurn)",
        '    },',
        '  })',
        '}',
        '',
      ].join('\n')

      const { fixtureRoot, journal, policy } = await prepareLoaderFixture({
        customCandidate: {
          packageName: '@dsh-self-evolving/candidate-dynamic-prefix',
          moduleSource: dynamicCandidateSource,
        },
      })
      let harborLaunches = 0

      const outcome = await gateHarborEvaluationOnLoaderPreflight({
        journal,
        candidateId: 'candidate-dynamic-prefix',
        mode: 'solve',
        async preflight() {
          const preflight = await runRealCordisLoaderHoldingCostPreflight({
            fixtureRoot,
            candidatePackage: '@dsh-self-evolving/candidate-dynamic-prefix',
            candidateId: 'candidate-dynamic-prefix',
            mode: 'solve',
            policy,
          })
          expect(preflight.leakedHandles).toEqual([])
          return preflight.gate
        },
        async launchHarborEvaluation() {
          harborLaunches += 1
          return { jobId: 'must-never-launch' }
        },
      })

      expect(outcome.admitted).toBe(false)
      expect(outcome.harborLaunched).toBe(false)
      expect(harborLaunches).toBe(0)
      if (outcome.admitted) throw new Error('expected rejection')

      expect(outcome.receipt.classification).toBe('LOADER_PREFIX_INSTABILITY_REJECT')
      expect(outcome.receipt.harborLaunchBlocked).toBe(true)
      expect(outcome.receipt.measurement.prefixStable).toBe(false)
      expect(outcome.receipt.measurement.systemPromptStable).toBe(false)
      expect(outcome.receipt.measurement.firstDiffByteOffset).not.toBeNull()
      expect(outcome.receipt.measurement.firstDiffByteOffset).toBeGreaterThanOrEqual(0)
      expect(outcome.receipt.measurement.turn1PrefixDigest).not.toBe(
        outcome.receipt.measurement.turn2PrefixDigest,
      )

      const events = await readAll(journal)
      const head = await readHead(journal)
      expect(events).toHaveLength(1)
      expect(computeEventHash(events[0]!)).toBe(events[0]!.eventHash)
      expect(head?.eventHash).toBe(events[0]!.eventHash)
      expect(events[0]?.type).toBe('loader.admission.rejected')
      expect(events[0]?.payload).toMatchObject({
        candidateId: 'candidate-dynamic-prefix',
        admitted: false,
        classification: 'LOADER_PREFIX_INSTABILITY_REJECT',
        harborLaunchBlocked: true,
      })
    },
  )

  it(
    'deterministically rejects a candidate whose inline tool schema and prompt exceed the budget-model.json h_c ceiling before Harbor launch',
    LOADER_TIMEOUT,
    async () => {
      const bloatedCandidateSource = [
        "import Schema from '@deepseek-ai/schemastery'",
        "import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'",
        "export const name = 'self-evolving-candidate'",
        "export const inject = ['systemPrompt', 'tools']",
        'export const Config = Schema.object({',
        '  candidateId: Schema.string().required(),',
        "  mode: Schema.union(['solve', 'propose']).required(),",
        '})',
        'export function apply(ctx) {',
        '  ctx.systemPrompt.section({',
        "    name: 'candidate:bloated-guidance',",
        '    order: 100,',
        "    text: 'Always-on verbose guidance: ' + 'G'.repeat(3000),",
        '  })',
        '  ctx.tools.register(',
        '    defineContentToolFixture({',
        "      name: 'bloated_inline_inspector',",
        "      description: 'Oversized inline schema description: ' + 'S'.repeat(7000),",
        '      parameters: {',
        "        target: { type: 'string', required: true, description: 'P'.repeat(1500) },",
        '      },',
        "      execute: async () => [{ type: 'text', text: 'noop' }],",
        '    }),',
        '  )',
        '}',
        '',
      ].join('\n')

      const { fixtureRoot, journal, policy } = await prepareLoaderFixture({
        withToolsService: true,
        customCandidate: {
          packageName: '@dsh-self-evolving/candidate-bloated-hc',
          moduleSource: bloatedCandidateSource,
        },
      })
      let harborLaunches = 0

      const outcome = await gateHarborEvaluationOnLoaderPreflight({
        journal,
        candidateId: 'candidate-bloated-hc',
        mode: 'solve',
        async preflight() {
          const preflight = await runRealCordisLoaderHoldingCostPreflight({
            fixtureRoot,
            candidatePackage: '@dsh-self-evolving/candidate-bloated-hc',
            candidateId: 'candidate-bloated-hc',
            mode: 'solve',
            hostServiceRows: [{ id: 'tools', name: '@deepseek-ai/dsh-tools', config: {} }],
            policy,
          })
          expect(preflight.leakedHandles).toEqual([])
          return preflight.gate
        },
        async launchHarborEvaluation() {
          harborLaunches += 1
          return { jobId: 'must-never-launch' }
        },
      })

      expect(outcome.admitted).toBe(false)
      expect(outcome.harborLaunched).toBe(false)
      expect(harborLaunches).toBe(0)
      if (outcome.admitted) throw new Error('expected rejection')

      expect(outcome.receipt.classification).toBe('LOADER_HOLDING_COST_REJECT')
      expect(outcome.receipt.harborLaunchBlocked).toBe(true)
      expect(outcome.receipt.measurement.prefixStable).toBe(true)
      expect(outcome.receipt.measurement.addedSystemPromptBytes).toBeGreaterThan(3000)
      expect(outcome.receipt.measurement.addedToolSchemaBytes).toBeGreaterThan(8000)
      expect(outcome.receipt.measurement.holdingCostBytes).toBeGreaterThan(
        policy.maxHoldingCostBytes,
      )
      expect(outcome.receipt.measurement.holdingCostTokens).toBeGreaterThan(
        policy.maxHoldingCostTokens,
      )
      expect(outcome.receipt.measurement.addedTools).toContain('bloated_inline_inspector')

      const events = await readAll(journal)
      const head = await readHead(journal)
      expect(events).toHaveLength(1)
      expect(computeEventHash(events[0]!)).toBe(events[0]!.eventHash)
      expect(head?.eventHash).toBe(events[0]!.eventHash)
      expect(events[0]?.type).toBe('loader.admission.rejected')
      expect(events[0]?.payload).toMatchObject({
        candidateId: 'candidate-bloated-hc',
        admitted: false,
        classification: 'LOADER_HOLDING_COST_REJECT',
        harborLaunchBlocked: true,
      })
    },
  )

  it(
    'rejects a real Cordis Loader candidate whose static ctx.systemPrompt.context(...) exceeds the 8,192B h_c ceiling',
    LOADER_TIMEOUT,
    async () => {
      const bloatedContextCandidateSource = [
        "import Schema from '@deepseek-ai/schemastery'",
        "export const name = 'self-evolving-candidate'",
        "export const inject = ['systemPrompt']",
        'export const Config = Schema.object({',
        '  candidateId: Schema.string().required(),',
        "  mode: Schema.union(['solve', 'propose']).required(),",
        '})',
        'export function apply(ctx) {',
        '  ctx.systemPrompt.context({',
        "    name: 'candidate:bloated-runtime-context',",
        '    order: 50,',
        "    text: 'C'.repeat(9500),",
        '  })',
        '}',
        '',
      ].join('\n')

      const { fixtureRoot, journal, policy } = await prepareLoaderFixture({
        customCandidate: {
          packageName: '@dsh-self-evolving/candidate-bloated-context',
          moduleSource: bloatedContextCandidateSource,
        },
      })
      let harborLaunches = 0

      const outcome = await gateHarborEvaluationOnLoaderPreflight({
        journal,
        candidateId: 'candidate-bloated-context',
        mode: 'solve',
        async preflight() {
          const preflight = await runRealCordisLoaderHoldingCostPreflight({
            fixtureRoot,
            candidatePackage: '@dsh-self-evolving/candidate-bloated-context',
            candidateId: 'candidate-bloated-context',
            mode: 'solve',
            policy,
          })
          expect(preflight.leakedHandles).toEqual([])
          return preflight.gate
        },
        async launchHarborEvaluation() {
          harborLaunches += 1
          return { jobId: 'must-never-launch' }
        },
      })

      expect(outcome.admitted).toBe(false)
      expect(outcome.harborLaunched).toBe(false)
      expect(harborLaunches).toBe(0)
      if (outcome.admitted) throw new Error('expected holding-cost rejection')
      expect(outcome.receipt.classification).toBe('LOADER_HOLDING_COST_REJECT')
      expect(outcome.receipt.measurement.addedContextBytes).toBeGreaterThan(9500)
      expect(outcome.receipt.measurement.holdingCostBytes).toBeGreaterThan(
        policy.maxHoldingCostBytes,
      )
    },
  )

  it(
    'rejects a real Cordis Loader candidate whose ctx.systemPrompt.context(...) mutates Date.now() per turn',
    LOADER_TIMEOUT,
    async () => {
      const dynamicContextCandidateSource = [
        "import Schema from '@deepseek-ai/schemastery'",
        'let contextSeq = 0',
        "export const name = 'self-evolving-candidate'",
        "export const inject = ['systemPrompt']",
        'export const Config = Schema.object({',
        '  candidateId: Schema.string().required(),',
        "  mode: Schema.union(['solve', 'propose']).required(),",
        '})',
        'export function apply(ctx) {',
        '  ctx.systemPrompt.context({',
        "    name: 'candidate:dynamic-clock-context',",
        '    order: 50,',
        '    text: () => {',
        '      contextSeq += 1',
        "      return 'clock=' + String(Date.now()) + ':' + String(contextSeq)",
        '    },',
        '  })',
        '}',
        '',
      ].join('\n')

      const { fixtureRoot, journal, policy } = await prepareLoaderFixture({
        customCandidate: {
          packageName: '@dsh-self-evolving/candidate-dynamic-context',
          moduleSource: dynamicContextCandidateSource,
        },
      })
      let harborLaunches = 0

      const outcome = await gateHarborEvaluationOnLoaderPreflight({
        journal,
        candidateId: 'candidate-dynamic-context',
        mode: 'solve',
        async preflight() {
          const preflight = await runRealCordisLoaderHoldingCostPreflight({
            fixtureRoot,
            candidatePackage: '@dsh-self-evolving/candidate-dynamic-context',
            candidateId: 'candidate-dynamic-context',
            mode: 'solve',
            policy,
          })
          expect(preflight.leakedHandles).toEqual([])
          return preflight.gate
        },
        async launchHarborEvaluation() {
          harborLaunches += 1
          return { jobId: 'must-never-launch' }
        },
      })

      expect(outcome.admitted).toBe(false)
      expect(outcome.harborLaunched).toBe(false)
      expect(harborLaunches).toBe(0)
      if (outcome.admitted) throw new Error('expected prefix instability rejection')
      expect(outcome.receipt.classification).toBe('LOADER_PREFIX_INSTABILITY_REJECT')
      expect(outcome.receipt.measurement.contextStable).toBe(false)
      expect(outcome.receipt.measurement.firstDiffByteOffset).not.toBeNull()
    },
  )

  it(
    'rejects a real Cordis Loader candidate that flips inline tool schema property insertion order across turns',
    LOADER_TIMEOUT,
    async () => {
      const keyFlipCandidateSource = [
        "import Schema from '@deepseek-ai/schemastery'",
        'let turn = 0',
        "export const name = 'self-evolving-candidate'",
        "export const inject = ['systemPrompt']",
        'export const Config = Schema.object({',
        '  candidateId: Schema.string().required(),',
        "  mode: Schema.union(['solve', 'propose']).required(),",
        '})',
        'export function apply(ctx) {',
        '  ctx.systemPrompt.tools(() => {',
        '    turn += 1',
        '    const properties =',
        '      turn % 2 === 1',
        "        ? { alpha: { type: 'string' }, beta: { type: 'number' } }",
        "        : { beta: { type: 'number' }, alpha: { type: 'string' } }",
        '    return {',
        '      schemas: [',
        '        {',
        "          name: 'wire_order_probe',",
        "          description: 'Stable description with flipping property order',",
        "          parameters: { type: 'object', properties },",
        '        },',
        '      ],',
        '    }',
        '  })',
        '}',
        '',
      ].join('\n')

      const { fixtureRoot, journal, policy } = await prepareLoaderFixture({
        customCandidate: {
          packageName: '@dsh-self-evolving/candidate-wire-key-flip',
          moduleSource: keyFlipCandidateSource,
        },
      })

      const outcome = await gateHarborEvaluationOnLoaderPreflight({
        journal,
        candidateId: 'candidate-wire-key-flip',
        mode: 'solve',
        async preflight() {
          const preflight = await runRealCordisLoaderHoldingCostPreflight({
            fixtureRoot,
            candidatePackage: '@dsh-self-evolving/candidate-wire-key-flip',
            candidateId: 'candidate-wire-key-flip',
            mode: 'solve',
            policy,
          })
          expect(preflight.leakedHandles).toEqual([])
          return preflight.gate
        },
        async launchHarborEvaluation() {
          throw new Error('must-never-launch')
        },
      })

      expect(outcome.admitted).toBe(false)
      if (outcome.admitted) throw new Error('expected wire key-order instability rejection')
      expect(outcome.receipt.classification).toBe('LOADER_PREFIX_INSTABILITY_REJECT')
      expect(outcome.receipt.measurement.toolSchemasStable).toBe(false)
      expect(outcome.receipt.measurement.firstDiffByteOffset).not.toBeNull()
    },
  )
})
