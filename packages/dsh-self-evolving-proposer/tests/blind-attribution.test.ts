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

    expect(reconciled.entries).toEqual([
      {
        hypothesisId: 'H1',
        mechanism: hypotheses[0]!.mechanism,
        classification: 'OVERLAPS_FAILED_LINEAGE',
        overlappingCandidateIds: ['cand-gen1'],
      },
      {
        hypothesisId: 'H2',
        mechanism: hypotheses[1]!.mechanism,
        classification: 'ORTHOGONAL_CANDIDATE',
        overlappingCandidateIds: [],
      },
    ])
    expect(reconciled.orthogonalHypotheses.map((h) => h.hypothesisId)).toEqual(['H2'])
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
})
