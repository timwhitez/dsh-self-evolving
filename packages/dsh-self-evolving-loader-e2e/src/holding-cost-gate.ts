/**
 * Offline One-shot real Cordis Loader prefix-stability and static holding-cost
 * (h_c) preflight gate.
 *
 * Boots the real @deepseek-ai/cordis-plugin-loader (with Include and Group
 * builtins matching @deepseek-ai/dsh-app-boot), mounts @deepseek-ai/dsh-system-prompt
 * (and optional host services such as @deepseek-ai/dsh-tools), captures the
 * pre-candidate request-assembly snapshot, mounts the candidate plugin via the
 * real Loader, runs two consecutive no-op request assemblies, enforces prefix
 * stability and the configured h_c ceiling, and verifies clean Fiber disposal
 * with zero leaked handles.
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Group from '@deepseek-ai/cordis-plugin-group'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import {
  renderContextSnapshot,
  renderPrompt,
  type PromptAssembly,
} from '@deepseek-ai/dsh-system-prompt'
import {
  compareCodepoint,
  DEFAULT_HOLDING_COST_POLICY,
  probeCandidateHoldingCost,
  validateHoldingCostPolicy,
  type HoldingCostPolicy,
  type LoaderHoldingCostGateResult,
  type PromptAssemblyLike,
} from '@dsh-self-evolving/candidate-sdk'
import { activeHandleCounts, leakedHandleDelta } from './inventory.js'

interface LoaderEntry {
  options: { id: string; name: string }
}

interface RealLoaderContext {
  loader: {
    internal?: { version: string; import: (specifier: string) => Promise<unknown> }
    builtins: { include: unknown; group: unknown }
    create: (opts: { id: string; name: string; config: unknown }) => Promise<string>
    await: () => Promise<void>
    entries: () => Iterable<LoaderEntry>
  }
  systemPrompt?: { assemble: () => Promise<PromptAssembly> }
}

export interface RealCordisLoaderPreflightInput {
  /** Isolated fixture root containing package.json and node_modules with linked DSH packages. */
  fixtureRoot: string
  /** Candidate package specifier resolved from fixtureRoot (e.g. '@dsh-self-evolving/candidate-baseline'). */
  candidatePackage: string
  /** Immutable candidate identity passed in config.candidateId. */
  candidateId: string
  /** Execution mode passed in config.mode. */
  mode: 'solve' | 'propose'
  /** Optional extra host service rows mounted through the real Loader before the candidate (e.g. '@deepseek-ai/dsh-tools'). */
  hostServiceRows?: ReadonlyArray<{ id: string; name: string; config?: Record<string, unknown> }>
  /** Holding-cost admission policy (typically loaded from evidence/calibration/budget-model.json). */
  policy?: HoldingCostPolicy
  /** Optional hook executed between the two consecutive no-op assemblies. */
  betweenAssemblies?: () => Promise<void>
}

export interface RealCordisLoaderPreflightOutput {
  candidateId: string
  candidatePackage: string
  mode: 'solve' | 'propose'
  entries: string[]
  leakedHandles: string[]
  gate: LoaderHoldingCostGateResult
}

export async function runRealCordisLoaderHoldingCostPreflight(
  input: RealCordisLoaderPreflightInput,
): Promise<RealCordisLoaderPreflightOutput> {
  const policy = validateHoldingCostPolicy(input.policy ?? DEFAULT_HOLDING_COST_POLICY)
  const baselineHandles = activeHandleCounts()
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(join(input.fixtureRoot, 'package.json')).href

  let entries: string[] = []
  let gate: LoaderHoldingCostGateResult

  try {
    await ctx.plugin(Loader)
    const runtime = ctx as unknown as RealLoaderContext
    const fixtureRequire = createRequire(join(input.fixtureRoot, 'package.json'))
    runtime.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        const resolved = fixtureRequire.resolve(specifier)
        return await import(pathToFileURL(resolved).href)
      },
    }
    runtime.loader.builtins.include = Include
    runtime.loader.builtins.group = Group

    await runtime.loader.create({
      id: 'system-prompt',
      name: '@deepseek-ai/dsh-system-prompt',
      config: {},
    })
    for (const row of input.hostServiceRows ?? []) {
      await runtime.loader.create({
        id: row.id,
        name: row.name,
        config: row.config ?? {},
      })
    }
    await runtime.loader.await()

    if (runtime.systemPrompt === undefined) {
      throw new Error('real Cordis Loader preflight: systemPrompt service did not activate')
    }

    gate = await probeCandidateHoldingCost({
      assembler: runtime.systemPrompt,
      policy,
      renderPrompt: (assembly: PromptAssemblyLike) => renderPrompt(assembly as PromptAssembly),
      renderContext: (assembly: PromptAssemblyLike) =>
        renderContextSnapshot(assembly as PromptAssembly),
      ...(input.betweenAssemblies === undefined
        ? {}
        : { betweenAssemblies: input.betweenAssemblies }),
      async mountCandidate() {
        await runtime.loader.create({
          id: 'self-evolving-candidate',
          name: input.candidatePackage,
          config: { candidateId: input.candidateId, mode: input.mode },
        })
        await runtime.loader.await()
        entries = [...runtime.loader.entries()]
          .map((entry) => `${entry.options.id}:${entry.options.name}`)
          .sort(compareCodepoint)
        if (!entries.includes(`self-evolving-candidate:${input.candidatePackage}`)) {
          throw new Error(
            `real Cordis Loader preflight: candidate row did not activate (${input.candidatePackage})`,
          )
        }
      },
    })
  } finally {
    await ctx.fiber.dispose()
  }

  const afterHandles = activeHandleCounts()
  const leakedHandles = leakedHandleDelta(baselineHandles, afterHandles)
  if (leakedHandles.length > 0) {
    throw new Error(
      `real Cordis Loader preflight: leaked handles beyond baseline after unload: ${leakedHandles.join(',')}`,
    )
  }

  return {
    candidateId: input.candidateId,
    candidatePackage: input.candidatePackage,
    mode: input.mode,
    entries,
    leakedHandles,
    gate,
  }
}
