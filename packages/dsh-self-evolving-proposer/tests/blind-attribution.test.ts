/**
 * Issue #253 — Two-step blind counter-attribution unit & tool-filtering tests.
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as AgentSpine from '@deepseek-ai/dsh-agent-spine-demo'
import { CallId } from '@deepseek-ai/dsh-llm'
import {
  buildBlindAttributionStep1Prompt,
  buildBlindFailureView,
  detectRepeatedDevFailures,
  installV011BlindStep1Tools,
  parseBlindCompetingHypotheses,
  reconcileBlindHypothesesWithLineage,
} from '../src/index.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function hexSha256(bytes: string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

describe('proposer two-step blind counter-attribution (issue #253)', () => {
  it('detects repeatedly failing unsolved DEV_OBSERVED tasks and rejects non-DEV_OBSERVED labels', () => {
    const repeated = detectRepeatedDevFailures([
      {
        candidateId: 'baseline',
        parentCandidateId: null,
        taskId: 'task-z',
        attemptIndex: 0,
        status: 'fail',
        reward: 0,
        label: 'DEV_OBSERVED',
      },
      {
        candidateId: 'gen-1',
        parentCandidateId: 'baseline',
        taskId: 'task-z',
        attemptIndex: 0,
        status: 'fail',
        reward: 0,
        label: 'DEV_OBSERVED',
      },
      {
        candidateId: 'baseline',
        parentCandidateId: null,
        taskId: 'task-resolved',
        attemptIndex: 0,
        status: 'fail',
        reward: 0,
      },
      {
        candidateId: 'gen-1',
        parentCandidateId: 'baseline',
        taskId: 'task-resolved',
        attemptIndex: 0,
        status: 'pass',
        reward: 1,
      },
    ])
    expect(repeated).toEqual([
      {
        taskId: 'task-z',
        failedCandidateIds: ['baseline', 'gen-1'],
        failureCount: 2,
      },
    ])

    expect(() =>
      detectRepeatedDevFailures([
        {
          candidateId: 'baseline',
          parentCandidateId: null,
          taskId: 'sealed-1',
          attemptIndex: 0,
          status: 'fail',
          reward: 0,
          label: 'SEALED',
        },
      ]),
    ).toThrow(/disallowed observation label SEALED/)
  })

  it('strips prior candidate subjective attribution prose while retaining raw DEV_OBSERVED observations and tool receipts', () => {
    const secretSubjectiveAnchor = 'PRIOR_CANDIDATE_ANCHOR_TRANSIENT_NETWORK_JITTER_991'
    const analysisBody = JSON.stringify({
      schemaVersion: 1,
      falsifiableHypothesis: secretSubjectiveAnchor,
      selectedCluster: 'transient-jitter',
    })
    const trialSummaryBody = JSON.stringify({
      taskId: 'task-compile-elf',
      status: 'fail',
      reward: 0,
      exitCode: 2,
      verifierStatus: 'ELF_HEADER_MISSING',
      hypothesis: secretSubjectiveAnchor,
      selfJustification: 'I believed retrying curl once would solve it.',
      toolReceipts: [
        {
          type: 'tool/result',
          toolCallId: 'call-1',
          stdout: '',
          stderr: 'ld: cannot find -lz: No such file or directory',
          isError: true,
        },
      ],
    })
    const textTrace = [
      'taskId=task-compile-elf verifier=FAIL exitCode=2',
      'Prior Hypothesis: ' + secretSubjectiveAnchor,
      'Self-Justification: previous candidate blamed DNS flake',
      'tool/result call-1 stderr: ld: cannot find -lz',
    ].join('\n')

    const analysisDigest = hexSha256(analysisBody)
    const summaryDigest = hexSha256(trialSummaryBody)
    const traceDigest = hexSha256(textTrace)

    const view = buildBlindFailureView({
      repeatedFailureTaskIds: ['task-compile-elf'],
      artifacts: [
        {
          digest: analysisDigest,
          label: 'DEV_OBSERVED',
          mediaType: 'application/vnd.dsh-self-evolving.analysis+json',
          content: analysisBody,
        },
        {
          digest: summaryDigest,
          label: 'DEV_OBSERVED',
          mediaType: 'application/vnd.dsh-self-evolving.normalized-trial-record+json',
          content: trialSummaryBody,
        },
        {
          digest: traceDigest,
          label: 'DEV_OBSERVED',
          mediaType: 'text/plain',
          content: textTrace,
        },
      ],
    })

    expect(view.excludedSubjectiveDigests).toEqual([`sha256:${analysisDigest}`])
    expect(view.retainedArtifacts).toHaveLength(2)
    expect(view.totalStrippedFields).toBeGreaterThanOrEqual(4)

    const step1Prompt = buildBlindAttributionStep1Prompt({ blindView: view })
    expect(step1Prompt).not.toContain(secretSubjectiveAnchor)
    expect(step1Prompt).not.toContain('retrying curl once')
    expect(step1Prompt).not.toContain('blamed DNS flake')
    expect(step1Prompt).toContain('ELF_HEADER_MISSING')
    expect(step1Prompt).toContain('ld: cannot find -lz')
    expect(step1Prompt).toContain('exitCode')

    expect(() =>
      buildBlindFailureView({
        repeatedFailureTaskIds: ['task-compile-elf'],
        artifacts: [
          {
            digest: summaryDigest,
            label: 'DEV_GUARD',
            mediaType: 'text/plain',
            content: 'guarded',
          },
        ],
      }),
    ).toThrow(/disallowed evidence label DEV_GUARD/)
  })

  it('parses >=2 distinct competing hypotheses and reconciles orthogonal vs lineage-overlapping mechanisms', () => {
    expect(() =>
      parseBlindCompetingHypotheses(
        JSON.stringify({
          competingHypotheses: [
            {
              hypothesisId: 'H1',
              mechanism: 'Only one hypothesis anchored prematurely.',
              evidenceDigests: ['sha256:' + '1'.repeat(64)],
              falsifyingSignal: 'still fails',
            },
          ],
        }),
      ),
    ).toThrow(/at least 2 competing hypotheses/)

    const hypotheses = parseBlindCompetingHypotheses(
      JSON.stringify({
        competingHypotheses: [
          {
            hypothesisId: 'H1',
            mechanism: 'Retry transient network socket timeouts during package download.',
            evidenceDigests: ['sha256:' + '1'.repeat(64)],
            falsifyingSignal: 'offline linker step fails with zero network calls',
          },
          {
            hypothesisId: 'H2',
            mechanism:
              'Verify missing native library headers and linker flags before build invocation.',
            evidenceDigests: ['sha256:' + '2'.repeat(64)],
            falsifyingSignal: 'zlib headers exist yet ELF output still missing',
          },
        ],
      }),
    )

    const reconciled = reconcileBlindHypothesesWithLineage({
      competingHypotheses: hypotheses,
      lineage: [
        {
          candidateId: 'cand-gen1',
          parentCandidateId: 'baseline',
          taskId: 'task-compile-elf',
          attemptIndex: 0,
          status: 'fail',
          reward: 0,
          outcomeStatus: 'TARGET_UNCHANGED',
          clusterSlug: 'network-socket-timeouts',
          priorHypothesis: 'Retry transient network socket timeouts during package download.',
        },
      ],
    })

    // ORTHOGONAL_CANDIDATE hypotheses are deterministically ordered ahead of overlapping ones:
    expect(reconciled.entries).toEqual([
      {
        hypothesisId: 'H2',
        mechanism: hypotheses[1]!.mechanism,
        classification: 'ORTHOGONAL_CANDIDATE',
        overlappingCandidateIds: [],
      },
      {
        hypothesisId: 'H1',
        mechanism: hypotheses[0]!.mechanism,
        classification: 'OVERLAPS_FAILED_LINEAGE',
        overlappingCandidateIds: ['cand-gen1'],
      },
    ])
    expect(reconciled.orthogonalHypotheses.map((h) => h.hypothesisId)).toEqual(['H2'])

    // Fails closed when all Step 1 hypotheses overlap non-empty failed lineage:
    expect(() =>
      reconcileBlindHypothesesWithLineage({
        competingHypotheses: hypotheses,
        lineage: [
          {
            candidateId: 'cand-gen1',
            parentCandidateId: 'baseline',
            taskId: 'task-compile-elf',
            attemptIndex: 0,
            status: 'fail',
            reward: 0,
            clusterSlug: 'network-socket-timeouts',
            priorHypothesis: 'Retry transient network socket timeouts during package download.',
          },
          {
            candidateId: 'cand-gen2',
            parentCandidateId: 'cand-gen1',
            taskId: 'task-compile-elf',
            attemptIndex: 0,
            status: 'fail',
            reward: 0,
            clusterSlug: 'missing-native-headers',
            priorHypothesis:
              'Verify missing native library headers and linker flags before build invocation.',
          },
        ],
      }),
    ).toThrow(/NO_ORTHOGONAL_HYPOTHESIS/)
  })

  it('rejects malformed or unretained evidence digests and stemmed near-duplicate mechanisms in Step 1 parsing', () => {
    const validDigest = `sha256:${'a'.repeat(64)}`
    const unretainedDigest = `sha256:${'b'.repeat(64)}`

    expect(() =>
      parseBlindCompetingHypotheses(
        JSON.stringify({
          competingHypotheses: [
            {
              hypothesisId: 'H1',
              mechanism: 'Verify missing native library headers before linker invocation.',
              evidenceDigests: ['sha256:not-64-hex'],
              falsifyingSignal: 'headers exist',
            },
            {
              hypothesisId: 'H2',
              mechanism: 'Inspect ELF archive magic bytes before running objcopy section dump.',
              evidenceDigests: [validDigest],
              falsifyingSignal: 'magic bytes valid',
            },
          ],
        }),
      ),
    ).toThrow(/sha256:<64-hex>/)

    expect(() =>
      parseBlindCompetingHypotheses(
        JSON.stringify({
          competingHypotheses: [
            {
              hypothesisId: 'H1',
              mechanism: 'Verify missing native library headers before linker invocation.',
              evidenceDigests: [validDigest],
              falsifyingSignal: 'headers exist',
            },
            {
              hypothesisId: 'H2',
              mechanism: 'Inspect ELF archive magic bytes before running objcopy section dump.',
              evidenceDigests: [unretainedDigest],
              falsifyingSignal: 'magic bytes valid',
            },
          ],
        }),
        {
          blindView: {
            retainedArtifacts: [
              {
                digest: validDigest as `sha256:${string}`,
                label: 'DEV_OBSERVED',
                mediaType: 'text/plain',
                sanitizedContent: 'raw',
                strippedFieldCount: 0,
              },
            ],
          },
        },
      ),
    ).toThrow(/not present in retained blind evidence/)

    // Stemmed near-duplicates ('timeout' vs 'timeouts', 'download' vs 'downloads'):
    expect(() =>
      parseBlindCompetingHypotheses(
        JSON.stringify({
          competingHypotheses: [
            {
              hypothesisId: 'H1',
              mechanism: 'Network socket timeout waiting for package archive download.',
              evidenceDigests: [validDigest],
              falsifyingSignal: 'local cache used',
            },
            {
              hypothesisId: 'H2',
              mechanism: 'Network socket timeouts while waiting for package archive downloads.',
              evidenceDigests: [validDigest],
              falsifyingSignal: 'offline build',
            },
          ],
        }),
      ),
    ).toThrow(/distinct non-overlapping mechanisms/)
  })

  it('enforces structural blindness in installV011BlindStep1Tools by hiding archive and subjective objects', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-v011-blind-tools-'))
    roots.push(dir)
    const evidenceDir = join(dir, 'evidence')
    const objectsDir = join(evidenceDir, 'objects')
    const contractsDir = join(dir, 'contracts')
    await mkdir(objectsDir, { recursive: true })
    await mkdir(contractsDir, { recursive: true })

    const secretNarrative = 'SECRET_PRIOR_NARRATIVE_DO_NOT_LEAK_774'
    const analysisBytes = JSON.stringify({ falsifiableHypothesis: secretNarrative })
    const analysisDigest = hexSha256(analysisBytes)
    await writeFile(join(objectsDir, analysisDigest), analysisBytes)

    const rawTrialBytes = JSON.stringify({
      taskId: 'task-7',
      status: 'fail',
      exitCode: 127,
      hypothesis: secretNarrative,
      stderr: 'objcopy: command not found',
    })
    const rawTrialDigest = hexSha256(rawTrialBytes)
    await writeFile(join(objectsDir, rawTrialDigest), rawTrialBytes)

    await writeFile(
      join(evidenceDir, 'manifest.json'),
      JSON.stringify({
        exportId: 'exp-1',
        principal: 'proposer:1',
        purpose: 'candidate-expansion',
        allowedLabels: ['DEV_OBSERVED'],
        objects: [
          {
            digest: analysisDigest,
            label: 'DEV_OBSERVED',
            mediaType: 'application/vnd.dsh-self-evolving.analysis+json',
          },
          {
            digest: rawTrialDigest,
            label: 'DEV_OBSERVED',
            mediaType: 'application/vnd.dsh-self-evolving.normalized-trial-record+json',
          },
        ],
        createdFromStateHash: null,
        merkleRoot: 'sha256:' + '0'.repeat(64),
        canaryAbsenceReceipt: { checked: 2, excluded: 0, excludedHash: '0'.repeat(64) },
      }),
    )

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
      installV011BlindStep1Tools(ctx, { evidence: evidenceDir, contracts: contractsDir })

      const callTool = async (name: string, args: Record<string, unknown>) => {
        const res = await ctx.tools.execute({
          callId: CallId(`call-${name}-${Date.now()}`),
          name,
          arguments: args,
          signal: new AbortController().signal,
        })
        return {
          isError: res.isError,
          text: res.content.map((b) => ('text' in b ? b.text : '')).join('\n'),
        }
      }

      const archiveAttempt = await callTool('list_files', { root: 'archive' })
      expect(archiveAttempt.isError).toBe(true)

      const listed = await callTool('list_files', { root: 'evidence' })
      expect(listed.isError).toBe(false)
      expect(listed.text).toContain(`objects/${rawTrialDigest}`)
      expect(listed.text).not.toContain(analysisDigest)

      const blockedAnalysis = await callTool('read_file', {
        root: 'evidence',
        path: `objects/${analysisDigest}`,
      })
      expect(blockedAnalysis.isError).toBe(true)
      expect(blockedAnalysis.text).toMatch(/subjective attribution artifact is hidden/)

      const readRaw = await callTool('read_file', {
        root: 'evidence',
        path: `objects/${rawTrialDigest}`,
      })
      expect(readRaw.isError).toBe(false)
      expect(readRaw.text).toContain('objcopy: command not found')
      expect(readRaw.text).not.toContain(secretNarrative)

      const searchLeak = await callTool('search_text', {
        root: 'evidence',
        query: secretNarrative,
      })
      expect(searchLeak.isError).toBe(false)
      expect(searchLeak.text).toBe('')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('closes all 4 Step 1 leakage vectors: contracts/request.json lineage, outcome/rejection objects, non-objects evidence files, and snake_case/multiline attribution', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-v011-blind-4vectors-'))
    roots.push(dir)
    const evidenceDir = join(dir, 'evidence')
    const objectsDir = join(evidenceDir, 'objects')
    const contractsDir = join(dir, 'contracts')
    await mkdir(objectsDir, { recursive: true })
    await mkdir(join(contractsDir, 'schemas'), { recursive: true })

    const secretCluster = 'LEAK_VECTOR_CLUSTER_SLUG_TRANSIENT_DNS_401'
    const secretOutcome = 'LEAK_VECTOR_OUTCOME_HYPOTHESIS_402'
    const secretRejection = 'LEAK_VECTOR_REJECTION_DIAGNOSTIC_403'
    const secretSideFile = 'LEAK_VECTOR_UNALLOWLISTED_EVIDENCE_FILE_404'
    const secretSnakeKey = 'LEAK_VECTOR_SNAKE_PRIOR_HYPOTHESIS_405'
    const secretMultiline = 'LEAK_VECTOR_INDENTED_MULTILINE_CONTINUATION_406'

    const outcomeBytes = JSON.stringify({
      targetClusterSlug: secretCluster,
      hypothesis: secretOutcome,
      status: 'TARGET_UNCHANGED',
    })
    const outcomeDigest = hexSha256(outcomeBytes)
    await writeFile(join(objectsDir, outcomeDigest), outcomeBytes)

    const rejectionBytes = JSON.stringify({
      classification: 'PROPOSAL_SEMANTIC_REJECT',
      reason: secretRejection,
    })
    const rejectionDigest = hexSha256(rejectionBytes)
    await writeFile(join(objectsDir, rejectionDigest), rejectionBytes)

    const rawJsonBytes = JSON.stringify({
      taskId: 'task-elf',
      status: 'fail',
      exitCode: 2,
      prior_hypothesis: secretSnakeKey,
      'TARGET-CLUSTER-SLUG': secretCluster,
      root_cause_narrative: secretOutcome,
      stderr: 'readelf: Error: Not an ELF file',
    })
    const rawJsonDigest = hexSha256(rawJsonBytes)
    await writeFile(join(objectsDir, rawJsonDigest), rawJsonBytes)

    const rawLogBytes = [
      'taskId=task-elf exitCode=2',
      'Prior Hypothesis:',
      '  first indented line blaming DNS',
      `  second indented line with ${secretMultiline}`,
      '',
      `    third indented paragraph line still carrying ${secretMultiline}`,
      'Diagnosis: ```text',
      `unindented line inside fenced diagnosis ${secretMultiline}`,
      '```',
      'verifierStatus=MISSING_ELF_SYMBOL',
    ].join('\n')
    const rawLogDigest = hexSha256(rawLogBytes)
    await writeFile(join(objectsDir, rawLogDigest), rawLogBytes)

    // Vector 3 probe: unallowlisted sidecar files inside evidence/
    await writeFile(join(evidenceDir, 'lineage-notes.txt'), secretSideFile)
    await mkdir(join(objectsDir, 'nested'), { recursive: true })
    await writeFile(join(objectsDir, 'nested', 'extra.json'), secretSideFile)

    await writeFile(
      join(evidenceDir, 'manifest.json'),
      JSON.stringify({
        exportId: 'exp-4vectors',
        principal: 'proposer:step1',
        purpose: 'candidate-expansion',
        allowedLabels: ['DEV_OBSERVED'],
        objects: [
          {
            digest: outcomeDigest,
            label: 'DEV_OBSERVED',
            mediaType: 'application/vnd.dsh-self-evolving.mechanism-outcome+json',
          },
          {
            digest: rejectionDigest,
            label: 'DEV_OBSERVED',
            mediaType: 'application/vnd.dsh-self-evolving.rejection+json',
          },
          {
            digest: rawJsonDigest,
            label: 'DEV_OBSERVED',
            mediaType: 'application/vnd.dsh-self-evolving.normalized-trial-record+json',
          },
          {
            digest: rawLogDigest,
            label: 'DEV_OBSERVED',
            mediaType: 'text/plain',
          },
        ],
        createdFromStateHash: null,
        merkleRoot: 'sha256:' + '0'.repeat(64),
        canaryAbsenceReceipt: { checked: 4, excluded: 0, excludedHash: '0'.repeat(64) },
      }),
    )

    // Vector 1 probe: contracts/request.json and contracts/parent-evidence-binding.json
    await writeFile(
      join(contractsDir, 'request.json'),
      JSON.stringify({
        proposalId: 'p_' + '1'.repeat(32),
        contextWindow: 131_072,
        exportManifestDigest: 'sha256:' + '2'.repeat(64),
        exportMerkleRoot: 'sha256:' + '3'.repeat(64),
        capabilityCatalogDigest: 'sha256:' + '4'.repeat(64),
        ancestorClusters: [secretCluster],
        targetClusterSlug: secretCluster,
        requiredParentEvidence: {
          schemaVersion: 1,
          analysisDigest: 'sha256:' + '5'.repeat(64),
          mechanismOutcomeDigest: `sha256:${outcomeDigest}`,
        },
        blindCounterAttribution: {
          enabled: true,
          repeatedFailureTaskIds: ['task-elf'],
        },
      }),
    )
    await writeFile(
      join(contractsDir, 'parent-evidence-binding.json'),
      JSON.stringify({ parentCluster: secretCluster }),
    )
    await writeFile(
      join(contractsDir, 'capability-catalog.json'),
      JSON.stringify({ schemaVersion: 1, capabilities: [] }),
    )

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
      installV011BlindStep1Tools(ctx, { evidence: evidenceDir, contracts: contractsDir })

      const callTool = async (name: string, args: Record<string, unknown>) => {
        const res = await ctx.tools.execute({
          callId: CallId(`call-${name}-${Math.random()}`),
          name,
          arguments: args,
          signal: new AbortController().signal,
        })
        return {
          isError: res.isError,
          text: res.content.map((b) => ('text' in b ? b.text : '')).join('\n'),
        }
      }

      // Vector 1: contracts listing/reading/searching hides parent-evidence-binding.json and strips ancestorClusters/requiredParentEvidence
      const listedContracts = await callTool('list_files', { root: 'contracts' })
      expect(listedContracts.isError).toBe(false)
      expect(listedContracts.text).toContain('request.json')
      expect(listedContracts.text).toContain('capability-catalog.json')
      expect(listedContracts.text).not.toContain('parent-evidence-binding.json')

      const blockedBinding = await callTool('read_file', {
        root: 'contracts',
        path: 'parent-evidence-binding.json',
      })
      expect(blockedBinding.isError).toBe(true)

      const projectedRequest = await callTool('read_file', {
        root: 'contracts',
        path: 'request.json',
      })
      expect(projectedRequest.isError).toBe(false)
      expect(projectedRequest.text).toContain('repeatedFailureTaskIds')
      expect(projectedRequest.text).not.toContain(secretCluster)
      expect(projectedRequest.text).not.toContain('ancestorClusters')
      expect(projectedRequest.text).not.toContain('requiredParentEvidence')

      const contractSearch = await callTool('search_text', {
        root: 'contracts',
        query: secretCluster,
      })
      expect(contractSearch.text).toBe('')

      // Vector 2 & 3: outcome+json, rejection+json, and non-objects evidence files are hidden and rejected fail-closed
      const listedEvidence = await callTool('list_files', { root: 'evidence' })
      expect(listedEvidence.text).not.toContain(outcomeDigest)
      expect(listedEvidence.text).not.toContain(rejectionDigest)
      expect(listedEvidence.text).not.toContain('lineage-notes.txt')
      expect(listedEvidence.text).not.toContain('nested/extra.json')

      for (const forbiddenPath of [
        `objects/${outcomeDigest}`,
        `objects/${rejectionDigest}`,
        'lineage-notes.txt',
        'objects/nested/extra.json',
      ]) {
        const res = await callTool('read_file', { root: 'evidence', path: forbiddenPath })
        expect(res.isError).toBe(true)
      }

      // Vector 4: snake_case/UPPER-KEBAB keys and indented/fenced multiline blocks are stripped
      const cleanedJson = await callTool('read_file', {
        root: 'evidence',
        path: `objects/${rawJsonDigest}`,
      })
      expect(cleanedJson.isError).toBe(false)
      expect(cleanedJson.text).toContain('Not an ELF file')
      expect(cleanedJson.text).not.toContain(secretSnakeKey)
      expect(cleanedJson.text).not.toContain(secretCluster)
      expect(cleanedJson.text).not.toContain(secretOutcome)

      const cleanedLog = await callTool('read_file', {
        root: 'evidence',
        path: `objects/${rawLogDigest}`,
      })
      expect(cleanedLog.isError).toBe(false)
      expect(cleanedLog.text).toContain('verifierStatus=MISSING_ELF_SYMBOL')
      expect(cleanedLog.text).not.toContain(secretMultiline)
      expect(cleanedLog.text).not.toContain('blaming DNS')

      for (const secret of [
        secretCluster,
        secretOutcome,
        secretRejection,
        secretSideFile,
        secretSnakeKey,
        secretMultiline,
      ]) {
        const hit = await callTool('search_text', { root: 'evidence', query: secret })
        expect(hit.text).toBe('')
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
