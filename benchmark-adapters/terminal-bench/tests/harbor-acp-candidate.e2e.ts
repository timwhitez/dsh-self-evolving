/** Gate 2: a packed DSH candidate runs through Harbor's real generic ACP agent. */
import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:https'
import { cp, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildCandidate, packCapsule } from '@dsh-self-evolving/candidate-sdk'
import {
  buildJobConfig,
  buildRegistryEntry,
  jobConfigToYaml,
  normalizeTrial,
  packAcpBinaryArchive,
} from '../src/index.js'

/**
 * Phase timing (issue #230): the packed-candidate Harbor run legitimately
 * spans build → capsule/materialization → archive → HTTPS artifact → Harbor
 * job (verifier 120s + agent 120s budgets) → normalization; observed wall
 * time is 166-234s on this class of machine. Durations print on completion
 * and on failure so a timeout is diagnosable per phase instead of a bare
 * 300s cutoff with thin headroom.
 */
const phaseDurations: Array<[string, number]> = []
async function timedPhase<T>(name: string, phase: () => Promise<T>): Promise<T> {
  const started = Date.now()
  try {
    return await phase()
  } finally {
    phaseDurations.push([name, Date.now() - started])
    console.log(`[gate2-phase] ${name}: ${Date.now() - started}ms`)
  }
}

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..')
const harborDir = join(repoRoot, 'harbor')
const harborBin = join(harborDir, '.venv', 'bin', 'harbor')
const fixtureDir = join(here, '..', 'fixtures', 'smoke-task')
const baselineRoot = join(repoRoot, 'packages', 'candidate-baseline')
const dshRoot = join(repoRoot, 'deepseek-harness')
const tscBin = join(repoRoot, 'node_modules', '.bin', 'tsc')
const sourceFiles = [
  'src/index.ts',
  'package.json',
  'candidate.json',
  'cordis.patch.yml',
  'tsconfig.json',
]

const mockAdapterSource = [
  "import { LlmAdapter } from '@deepseek-ai/dsh-llm'",
  'class Gate2Mock extends LlmAdapter {',
  '  async * stream() {',
  "    yield { type: 'block-start', index: 0, blockType: 'text' }",
  "    yield { type: 'text-delta', index: 0, text: 'GATE2 ACP OK' }",
  "    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'GATE2 ACP OK' } }",
  "    yield { type: 'finish', reason: { kind: 'stop' } }",
  '  }',
  '}',
  "export const name = 'gate2-mock'",
  "export const inject = ['llm']",
  "export function apply(ctx) { ctx.llm.registerAdapter(['gate2-mock'], new Gate2Mock()) }",
  '',
].join('\n')

let scratch: string | undefined
let artifactServer: Server | undefined

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'dsh-self-evolving-harbor-acp-'))
})

afterEach(async () => {
  if (artifactServer !== undefined) {
    await new Promise<void>((done, reject) =>
      artifactServer!.close((error) => (error ? reject(error) : done())),
    )
    artifactServer = undefined
  }
  if (scratch !== undefined) await rm(scratch, { recursive: true, force: true })
  scratch = undefined
})

function execResult(file: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((done, reject) => {
    execFile(
      file,
      args,
      { ...(cwd === undefined ? {} : { cwd }), maxBuffer: 20 * 1024 * 1024 },
      (error, stdout, stderr) =>
        error ? reject(new Error(`${file} failed:\n${stderr}`, { cause: error })) : done(stdout),
    )
  })
}

const VIRTUAL_INTERFACE_NAME =
  /^(?:lo|docker\d*|br-|veth|virbr|cni|flannel|cali|tun|tap|wg|utun|awdl|llw|bridge)/i
const IPV4_ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}$/

function isUsableHostIpv4(address: string): boolean {
  return (
    IPV4_ADDRESS.test(address) &&
    !address.startsWith('127.') &&
    !address.startsWith('169.254.') &&
    address !== '0.0.0.0'
  )
}

function findInterfaceIpv4(
  ifaces: ReturnType<typeof networkInterfaces>,
  name: string,
): string | null {
  for (const entry of ifaces[name] ?? []) {
    if (entry.family === 'IPv4' && !entry.internal && isUsableHostIpv4(entry.address)) {
      return entry.address
    }
  }
  return null
}

/**
 * Resolve a host IPv4 address reachable from Harbor's per-trial Docker Compose
 * bridge (`br-xxxx`). On Ubuntu 24.04 (Docker Engine 28+), targeting `docker0`
 * (`172.17.0.1`) from `br-xxxx` is dropped by `iptables -t raw PREROUTING
 * ! -i docker0 -d 172.17.0.1 -j DROP`, whereas the host's primary non-Docker
 * interface IPv4 routes via local `INPUT` to the `0.0.0.0` artifact listener.
 */
async function resolveComposeReachableHostIp(): Promise<string> {
  const ifaces = networkInterfaces()
  if (process.platform === 'linux') {
    const defaultRoute = await execResult('ip', ['-4', 'route', 'show', 'default']).catch(() => '')
    for (const line of defaultRoute.split('\n')) {
      const devMatch = /\bdev\s+(\S+)/.exec(line)
      const dev = devMatch?.[1]
      if (dev !== undefined && VIRTUAL_INTERFACE_NAME.test(dev)) continue
      const srcMatch = /\bsrc\s+(\d{1,3}(?:\.\d{1,3}){3})/.exec(line)
      if (srcMatch?.[1] !== undefined && isUsableHostIpv4(srcMatch[1])) {
        return srcMatch[1]
      }
      if (dev !== undefined) {
        const byDev = findInterfaceIpv4(ifaces, dev)
        if (byDev !== null) return byDev
      }
    }
  }

  const primaryNic = /^(?:eth|ens|enp|eno|en\d)/i
  const candidateNames = Object.keys(ifaces)
    .filter((name) => !VIRTUAL_INTERFACE_NAME.test(name))
    .sort((left, right) => {
      const leftPrimary = primaryNic.test(left) ? 0 : 1
      const rightPrimary = primaryNic.test(right) ? 0 : 1
      if (leftPrimary !== rightPrimary) return leftPrimary - rightPrimary
      return left < right ? -1 : left > right ? 1 : 0
    })
  for (const name of candidateNames) {
    const addr = findInterfaceIpv4(ifaces, name)
    if (addr !== null) return addr
  }

  const gateway = (
    await execResult('/usr/bin/docker', [
      'network',
      'inspect',
      'bridge',
      '--format',
      '{{(index .IPAM.Config 0).Gateway}}',
    ])
  ).trim()
  if (!IPV4_ADDRESS.test(gateway)) {
    throw new Error(`unexpected Docker bridge gateway: ${gateway}`)
  }
  return gateway
}

async function makeTrustedHttpsArtifact(archivePath: string, taskDir: string): Promise<string> {
  const gateway = await resolveComposeReachableHostIp()
  const keyPath = join(scratch!, 'artifact.key')
  const certPath = join(scratch!, 'artifact.crt')
  await execResult('/usr/bin/openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-days',
    '1',
    '-subj',
    '/CN=dsh-self-evolving-gate2-artifact',
    '-addext',
    `subjectAltName=IP:${gateway}`,
  ])
  const cert = await readFile(certPath)
  const archive = await readFile(archivePath)
  await writeFile(join(taskDir, 'environment', 'dsh-self-evolving-local-ca.crt'), cert)
  await writeFile(
    join(taskDir, 'environment', 'Dockerfile'),
    [
      'FROM ubuntu:24.04',
      'COPY dsh-self-evolving-local-ca.crt /usr/local/share/ca-certificates/dsh-self-evolving-local-ca.crt',
      'RUN apt-get update && apt-get install -y bash ca-certificates curl python3 python3-pip python3-venv && update-ca-certificates && python3 -m venv /opt/harbor-acp-venv && /opt/harbor-acp-venv/bin/pip install --no-cache-dir agent-client-protocol==0.12.1',
      'WORKDIR /app',
      '',
    ].join('\n'),
  )

  artifactServer = createServer({ key: await readFile(keyPath), cert }, (request, response) => {
    if (request.method !== 'GET' || request.url !== '/dsh-self-evolving-acp.tar.gz') {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, {
      'content-type': 'application/gzip',
      'content-length': String(archive.byteLength),
      'cache-control': 'public, max-age=31536000, immutable',
    })
    response.end(archive)
  })
  await new Promise<void>((done, reject) => {
    artifactServer!.once('error', reject)
    artifactServer!.listen(0, '0.0.0.0', done)
  })
  const address = artifactServer.address() as AddressInfo
  return `https://${gateway}:${address.port}/dsh-self-evolving-acp.tar.gz`
}

async function findSingleTrial(jobDir: string): Promise<string> {
  const entries = await readdir(jobDir, { withFileTypes: true })
  const trials = entries.filter((entry) => entry.isDirectory() && entry.name.includes('__'))
  if (trials.length !== 1)
    throw new Error(`expected one trial under ${jobDir}; got ${trials.length}`)
  return join(jobDir, trials[0]!.name)
}

describe.skipIf(
  !(await stat(harborBin)
    .then(() => true)
    .catch(() => false)),
)('Gate 2 — packed DSH candidate through real Harbor ACP', () => {
  it(
    'produces Harbor-native trajectory, ACP events, summary, and an attributable result',
    // Verifier (120s) + agent (120s) Harbor budgets plus build/pack phases:
    // 480s leaves real headroom over the observed 166-234s instead of the
    // 300s budget that times out under parallel load (issue #230).
    { timeout: 480_000 },
    async () => {
      const receipt = await timedPhase('build-candidate', () =>
        buildCandidate({
          sourceRoot: baselineRoot,
          sourceFiles,
          tscBin,
        }),
      )
      const capsuleDir = join(scratch!, 'capsule')
      await timedPhase('pack-capsule', () =>
        packCapsule({
          outDir: capsuleDir,
          receipt,
          runnerOverlay: [
            '- id: mock-llm',
            "  name: './mock-llm.mjs'",
            '- id: acp-agent',
            "  name: '@deepseek-ai/dsh-acp-demo'",
            '  config:',
            '    provider: gate2-mock',
            '    model: gate2-mock',
            "    persona: 'Gate 2 Harbor acceptance agent.'",
            '    workspaceContext: false',
            '- id: self-evolving-candidate',
            "  name: '@dsh-self-evolving/candidate-baseline'",
            '  config:',
            `    candidateId: ${receipt.candidateId}`,
            '    mode: solve',
            '',
          ].join('\n'),
          provenanceJson: '{"dsh":"pinned"}',
          sbomJson: '{"spdxVersion":"SPDX-2.3"}',
          runnerFiles: { 'mock-llm.mjs': mockAdapterSource },
          runtimeClosure: {
            catalogRoots: [join(dshRoot, 'packages'), join(dshRoot, 'vendor')],
            seedPackages: ['@deepseek-ai/dsh-acp-demo'],
            entryPackage: '@deepseek-ai/dsh-acp-demo',
            entryBin: 'lib/bin.js',
          },
        }),
      )
      const packed = await timedPhase('pack-acp-archive', () =>
        packAcpBinaryArchive(
          join(capsuleDir, 'runtime'),
          join(scratch!, 'dsh-self-evolving-acp.tar.gz'),
        ),
      )
      const taskDir = join(scratch!, 'smoke-task')
      await cp(fixtureDir, taskDir, { recursive: true })
      const archiveUrl = await timedPhase('https-artifact', () =>
        makeTrustedHttpsArtifact(packed.archivePath, taskDir),
      )
      const registry = buildRegistryEntry({
        candidateId: receipt.candidateId,
        agentName: 'dsh-self-evolving',
        version: receipt.candidateId,
        archiveUrl,
        archiveSha256: packed.sha256,
        cmd: './dsh-self-evolving-acp',
      })
      const jobsDir = join(scratch!, 'jobs')
      const jobName = `dsh-self-evolving-gate2-${receipt.candidateId.slice(0, 12)}`
      const config = buildJobConfig({
        jobName,
        registryEntry: registry,
        // The capsule pins its provider/model. Leaving Harbor's optional model
        // route empty avoids an unrelated session/set_model override.
        modelName: '',
        tasks: [{ taskId: 'smoke', path: taskDir }],
        nAttempts: 1,
        nConcurrentTrials: 1,
        verifier: { timeoutSec: 120, agentTimeoutSec: 120 },
        idempotencyKey: `gate2/${receipt.candidateId}/smoke/0`,
        jobsDir,
      })
      const configPath = join(scratch!, 'job.yaml')
      await writeFile(configPath, jobConfigToYaml(config))
      await timedPhase('harbor-job', () =>
        execResult(harborBin, ['job', 'start', '-c', configPath], harborDir),
      )

      const trialDir = await findSingleTrial(join(jobsDir, jobName))
      await writeFile(
        join(trialDir, 'attribution.json'),
        JSON.stringify({ candidate_id: receipt.candidateId, task_id: 'smoke', attempt_index: 0 }) +
          '\n',
      )
      const summary = JSON.parse(
        await readFile(join(trialDir, 'agent', 'acp-summary.json'), 'utf8'),
      ) as Record<string, unknown>
      expect(summary['registry_entry_id']).toBe(registry.id)
      expect(summary['initialize']).toBeDefined()
      expect(summary['error'], JSON.stringify(summary)).toBeUndefined()
      expect(summary['prompt_response']).toBeDefined()

      const normalized = await timedPhase('normalize-trial', () =>
        normalizeTrial({
          trialDir,
          expectedCandidateId: receipt.candidateId,
          taskId: 'smoke',
          expectedAttemptIndex: 0,
          requireAcpEvidence: true,
        }),
      )
      expect(normalized.status).toBe('fail')
      expect(normalized.reward).toBe(0)
      expect(normalized.trajectoryHash).not.toBeNull()
      expect(normalized.acpEventsHash).not.toBeNull()
      expect(normalized.acpSummaryHash).not.toBeNull()
      expect(
        await normalizeTrial({
          trialDir,
          expectedCandidateId: receipt.candidateId,
          taskId: 'smoke',
          expectedAttemptIndex: 0,
          requireAcpEvidence: true,
        }),
      ).toEqual(normalized)
    },
  )
})
