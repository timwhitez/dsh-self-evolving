import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentDefaultModel from '@deepseek-ai/dsh-agent-default-model'
import * as AgentSpine from '@deepseek-ai/dsh-agent-spine-demo'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { digestV011 } from '@dsh-self-evolving/candidate-sdk'
import {
  buildV011ProposalPrompt,
  deriveV011LineageFromEvidenceExport,
  runV011TwoStepBlindProposalTurn,
} from '../src/v011-runner.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function shaHex(bytes: string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

describe('v0.1.1 proposal prompt contract', () => {
  it('requires NodeNext-safe namespace imports for nested components', () => {
    const prompt = buildV011ProposalPrompt({
      proposalId: 'p_11111111111111111111111111111111',
      parentDigest: `sha256:${'1'.repeat(64)}`,
      exportManifestDigest: `sha256:${'2'.repeat(64)}`,
      exportMerkleRoot: `sha256:${'3'.repeat(64)}`,
      capabilityCatalogDigest: `sha256:${'4'.repeat(64)}`,
      ancestorClusters: ['transient-tool-stop'],
      modeContract: { targetModes: ['solve'], preservedModes: ['propose'] },
      requiredParentEvidence: {
        schemaVersion: 1,
        parentCandidateDigest: `sha256:${'5'.repeat(64)}`,
        parentEvaluationActionId: 'eval:candidate:1',
        parentExternalJobId: 'stable-parent-job',
        analysisDigest: `sha256:${'6'.repeat(64)}`,
        mechanismOutcomeDigest: `sha256:${'7'.repeat(64)}`,
        normalizedTrialDigest: `sha256:${'8'.repeat(64)}`,
        trajectoryDigest: `sha256:${'9'.repeat(64)}`,
      },
      roots: {
        parent: '/input/parent',
        archive: '/input/archive',
        evidence: '/input/evidence',
        contracts: '/input/contracts',
        childTree: '/work/child/tree',
        slot: '/work/child',
      },
    })
    expect(prompt).toContain('import * as componentName')
    expect(prompt).toContain('relative `.js` specifier')
    expect(prompt).toContain('NodeNext extension')
    expect(prompt).toContain('Do not call ctx.onDispose')
    expect(prompt).toContain('do not read source files in tests')
    expect(prompt).toContain('must not import node:* built-ins')
    expect(prompt).toContain('admission policy scan')
    expect(prompt).toContain(`sha256:${'6'.repeat(64)}`)
    expect(prompt).toContain(`sha256:${'7'.repeat(64)}`)
    expect(prompt).toContain(`sha256:${'8'.repeat(64)}`)
    expect(prompt).toContain(`sha256:${'9'.repeat(64)}`)
    expect(prompt).toContain('selected failure cluster')
    expect(prompt).toContain('Runtime modes that MUST change: ["solve"]')
    expect(prompt).toContain(
      'Runtime modes that MUST remain behaviorally identical to the parent: ["propose"]',
    )
    expect(prompt).toContain('Gate every new runtime effect by config.mode')
  })

  it('reconciles Step 1 blind hypotheses against exported v0.1.1 outcome/analysis lineage before Step 2', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-v011-blind-runner-'))
    roots.push(dir)
    const evidenceDir = join(dir, 'evidence')
    const objectsDir = join(evidenceDir, 'objects')
    const contractsDir = join(dir, 'contracts')
    const parentDir = join(dir, 'parent')
    const archiveDir = join(dir, 'archive')
    const slotDir = join(dir, 'slot')
    const childTree = join(slotDir, 'tree')
    await Promise.all(
      [objectsDir, contractsDir, parentDir, archiveDir, childTree].map((p) =>
        mkdir(p, { recursive: true }),
      ),
    )

    const priorHypothesis = 'Retry transient network socket timeouts during package download.'
    const priorCluster = 'network-socket-timeouts'
    const analysisBytes = JSON.stringify({
      schemaVersion: 1,
      selectedCluster: priorCluster,
      falsifiableHypothesis: priorHypothesis,
      failureClusters: [{ slug: priorCluster, mechanism: priorHypothesis, citations: [] }],
    })
    const analysisDigest = shaHex(analysisBytes)
    await writeFile(join(objectsDir, analysisDigest), analysisBytes)

    const outcomeBytes = JSON.stringify({
      schemaVersion: 1,
      candidateDigest: `sha256:${'c'.repeat(64)}`,
      hypothesisDigest: digestV011(priorHypothesis),
      targetClusterSlug: priorCluster,
      targetTaskHandle: 'task-elf',
      status: 'TARGET_UNCHANGED',
      label: 'DEV_OBSERVED',
    })
    const outcomeDigest = shaHex(outcomeBytes)
    await writeFile(join(objectsDir, outcomeDigest), outcomeBytes)

    const rawTrialBytes = JSON.stringify({
      taskId: 'task-elf',
      status: 'fail',
      reward: 0,
      stderr: 'ld: cannot find -lz',
    })
    const rawTrialDigest = shaHex(rawTrialBytes)
    await writeFile(join(objectsDir, rawTrialDigest), rawTrialBytes)

    await writeFile(
      join(evidenceDir, 'manifest.json'),
      JSON.stringify({
        exportId: 'exp-v011-reconcile',
        principal: 'proposer:test',
        purpose: 'candidate-expansion',
        allowedLabels: ['DEV_OBSERVED'],
        objects: [
          {
            digest: analysisDigest,
            label: 'DEV_OBSERVED',
            mediaType: 'application/vnd.dsh-self-evolving.analysis+json',
          },
          {
            digest: outcomeDigest,
            label: 'DEV_OBSERVED',
            mediaType: 'application/vnd.dsh-self-evolving.mechanism-outcome+json',
          },
          {
            digest: rawTrialDigest,
            label: 'DEV_OBSERVED',
            mediaType: 'application/vnd.dsh-self-evolving.normalized-trial-record+json',
          },
        ],
        createdFromStateHash: null,
        merkleRoot: `sha256:${'0'.repeat(64)}`,
        canaryAbsenceReceipt: { checked: 3, excluded: 0, excludedHash: '0'.repeat(64) },
      }),
    )

    const derivedLineage = await deriveV011LineageFromEvidenceExport({
      evidenceRoot: evidenceDir,
      ancestorClusters: [priorCluster],
      repeatedFailureTaskIds: ['task-elf'],
    })
    expect(derivedLineage).toHaveLength(1)
    expect(derivedLineage[0]?.clusterSlug).toBe(priorCluster)
    expect(derivedLineage[0]?.priorHypothesis).toContain(priorHypothesis)

    const step1Reply = JSON.stringify({
      competingHypotheses: [
        {
          hypothesisId: 'H1',
          mechanism: 'Retry transient network socket timeout during package downloads.',
          evidenceDigests: [`sha256:${rawTrialDigest}`],
          falsifyingSignal: 'offline build still fails',
        },
        {
          hypothesisId: 'H2',
          mechanism: 'Verify missing zlib native headers and linker flags before build invocation.',
          evidenceDigests: [`sha256:${rawTrialDigest}`],
          falsifyingSignal: 'zlib headers present yet linker fails',
        },
      ],
    })

    const capturedPrompts: string[] = []
    class CapturingMockAdapter extends LlmAdapter {
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const promptDump = JSON.stringify(options.messages)
        capturedPrompts.push(promptDump)
        const text = capturedPrompts.length === 1 ? step1Reply : 'STEP2_DONE'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const ctx = new Context()
    try {
      await ctx.plugin(AgentSpine, {
        dshHome: join(dir, 'dsh-home'),
        workspaceContext: false,
        skills: { enabled: false },
        goals: false,
        toolBash: false,
        toolJobs: false,
        includeRuntimeContext: false,
      })
      ctx.llm.registerAdapter(['mock-v011'], new CapturingMockAdapter())
      await ctx.plugin(AgentDefaultModel, { provider: 'mock-v011', model: 'mock-model' })

      const result = await runV011TwoStepBlindProposalTurn(
        ctx,
        { provider: 'mock-v011', model: 'mock-model' },
        {
          proposalId: 'p_' + 'a'.repeat(32),
          parentDigest: `sha256:${'1'.repeat(64)}`,
          exportManifestDigest: `sha256:${'2'.repeat(64)}`,
          exportMerkleRoot: `sha256:${'3'.repeat(64)}`,
          capabilityCatalogDigest: `sha256:${'4'.repeat(64)}`,
          ancestorClusters: [priorCluster],
          repeatedFailureTaskIds: ['task-elf'],
          roots: {
            parent: parentDir,
            archive: archiveDir,
            evidence: evidenceDir,
            contracts: contractsDir,
            childTree,
            slot: slotDir,
          },
        },
      )

      expect(capturedPrompts).toHaveLength(2)
      // Step 1 prompt is strictly blind to priorCluster & priorHypothesis:
      expect(capturedPrompts[0]).not.toContain(priorCluster)
      expect(capturedPrompts[0]).not.toContain(priorHypothesis)
      // Step 2 prompt receives deterministic ORTHOGONAL_CANDIDATE vs OVERLAPS_FAILED_LINEAGE classifications:
      expect(capturedPrompts[1]).toContain('ORTHOGONAL_CANDIDATE')
      expect(capturedPrompts[1]).toContain('OVERLAPS_FAILED_LINEAGE')
      expect(result.competingHypotheses.map((h) => h.hypothesisId)).toEqual(['H2', 'H1'])
      expect(result.lineageReconciliation.entries[0]?.classification).toBe('ORTHOGONAL_CANDIDATE')
      expect(result.lineageReconciliation.entries[1]?.classification).toBe(
        'OVERLAPS_FAILED_LINEAGE',
      )
      expect(result.step1Transcript.assistantText).toBe(step1Reply)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
