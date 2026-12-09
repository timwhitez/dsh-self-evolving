#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import SystemPrompt, {
  renderContextSnapshot,
  renderPrompt,
  type PromptAssembly,
} from '@deepseek-ai/dsh-system-prompt'
import { pathToFileURL } from 'node:url'
import {
  compareCodepoint,
  DEFAULT_HOLDING_COST_POLICY,
  probeCandidateHoldingCost,
  validateHoldingCostPolicy,
  type PromptAssemblyLike,
} from '../holding-cost.js'

const [entry, candidateId, mode, rawPolicy] = process.argv.slice(2)
if (
  entry === undefined ||
  candidateId === undefined ||
  (mode !== 'solve' && mode !== 'propose') ||
  !entry.startsWith('/runtime/node_modules/@dsh-self-evolving/')
) {
  throw new Error('v0.1.1 Loader probe: invalid trusted arguments')
}

const holdingCostPolicy =
  rawPolicy === undefined
    ? DEFAULT_HOLDING_COST_POLICY
    : validateHoldingCostPolicy(JSON.parse(rawPolicy) as unknown)

interface LoaderEntry {
  options: { id: string; name: string }
}

interface LoaderContext {
  loader: {
    internal?: { version: string; import: (specifier: string) => Promise<unknown> }
    create: (options: { id: string; name: string; config: unknown }) => Promise<string>
    await: () => Promise<void>
    entries: () => Iterable<LoaderEntry>
  }
  systemPrompt: { assemble: () => Promise<PromptAssembly> }
}

function handleCounts(): Map<string, number> {
  const counts = new Map<string, number>()
  for (const handle of (
    process as unknown as { _getActiveHandles?: () => unknown[] }
  )._getActiveHandles?.() ?? []) {
    const name = (handle as { constructor?: { name?: string } }).constructor?.name ?? 'anonymous'
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return counts
}

function effects(ctx: Context): string[] {
  const output: string[] = []
  const visit = (
    rows: Array<{ label: string; children: Array<{ label: string; children: never[] }> }>,
    prefix: string,
  ) => {
    for (const row of rows) {
      const path = prefix.length === 0 ? row.label : `${prefix}/${row.label}`
      output.push(path)
      visit(row.children, path)
    }
  }
  visit(ctx.fiber.getEffects() as never, '')
  return output.sort(compareCodepoint)
}

const toolsEntry = '/runtime/node_modules/@deepseek-ai/dsh-tools/lib/index.js'
const hasToolsRuntime = (await stat(toolsEntry).catch(() => null))?.isFile() === true

const before = handleCounts()
const ctx = new Context()
let receipt: Record<string, unknown>
try {
  await ctx.plugin(SystemPrompt)
  if (hasToolsRuntime) {
    const toolsMod = (await import(pathToFileURL(toolsEntry).href)) as { default?: unknown }
    await ctx.plugin((toolsMod.default ?? toolsMod) as Parameters<typeof ctx.plugin>[0])
  }
  await ctx.plugin(Loader)
  const runtime = ctx as unknown as LoaderContext
  runtime.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (specifier !== '@dsh-self-evolving/admission-candidate') {
        throw new Error(`v0.1.1 Loader probe: unexpected import ${specifier}`)
      }
      return import(pathToFileURL(entry).href)
    },
  }

  let entries: string[] = []
  const gate = await probeCandidateHoldingCost({
    assembler: runtime.systemPrompt,
    policy: holdingCostPolicy,
    renderPrompt: (assembly: PromptAssemblyLike) => renderPrompt(assembly as PromptAssembly),
    renderContext: (assembly: PromptAssemblyLike) =>
      renderContextSnapshot(assembly as PromptAssembly),
    async mountCandidate() {
      await runtime.loader.create({
        id: 'dsh-self-evolving-admission-candidate',
        name: '@dsh-self-evolving/admission-candidate',
        config: { candidateId, mode },
      })
      await runtime.loader.await()
      entries = [...runtime.loader.entries()]
        .map((row) => `${row.options.id}:${row.options.name}`)
        .sort(compareCodepoint)
      if (!entries.some((row) => row.startsWith('dsh-self-evolving-admission-candidate:'))) {
        throw new Error('v0.1.1 Loader probe: candidate row did not activate')
      }
    },
  })

  if (!gate.admitted) {
    throw new Error(`v0.1.1 Loader probe: ${gate.classification}: ${gate.reason}`)
  }

  const assembly = await runtime.systemPrompt.assemble()
  const renderedSections = assembly.sections
    .map((section) => `${section.name}\n${section.text}`)
    .join('\n')
  const renderedContexts = assembly.contexts
    .map((context) => `${context.name}\n${context.text}`)
    .join('\n')
  const rendered =
    renderedContexts.length === 0
      ? renderedSections
      : `${renderedSections}\n--contexts--\n${renderedContexts}`
  receipt = {
    schemaVersion: 1,
    mode,
    candidateId,
    entries,
    componentInventory: effects(ctx),
    promptSections: assembly.sections.map((section) => section.name).sort(compareCodepoint),
    replayDigest: `sha256:${createHash('sha256').update(rendered).digest('hex')}`,
    holdingCost: gate.measurement,
  }
} finally {
  await ctx.fiber.dispose()
}
const after = handleCounts()
// Membership-only comparison would hide a leaked handle whose constructor
// already existed in the baseline (e.g. a probe IPC socket); compare counts.
const leakedHandles = [...after.entries()]
  .filter(([name, count]) => count > (before.get(name) ?? 0))
  .map(([name, count]) => `${name}(+${count - (before.get(name) ?? 0)})`)
  .sort(compareCodepoint)
if (leakedHandles.length > 0) {
  throw new Error(`v0.1.1 Loader probe: leaked handles ${leakedHandles.join(',')}`)
}
process.stdout.write(
  `DSH_SELF_EVOLVING_V011_LOADER_RECEIPT=${JSON.stringify({ ...receipt!, leakedHandles })}\n`,
)
