/**
 * One-shot real Cordis Loader prefix-stability and static holding-cost (h_c) gate.
 *
 * Compares request-assembly snapshots before vs after mounting a candidate
 * plugin and across two consecutive no-op assemblies:
 *   1. Statically measures the candidate's added system-prompt and inline
 *      tool-schema footprint h_c (UTF-8 bytes and estimated tokens).
 *   2. Rejects fail-closed if consecutive no-op assemblies mutate the static
 *      prefix bytes (busting KV Prefix Cache) or if h_c exceeds the ceiling
 *      configured in budget-model.json / admission policy.
 *
 * Uses ASCII/codepoint deterministic ordering everywhere — never localeCompare.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { canonicalV011, digestV011 } from './v011/contract.js'

export interface HoldingCostPolicy {
  /** Maximum static candidate holding cost h_c in UTF-8 bytes. */
  maxHoldingCostBytes: number
  /** Maximum static candidate holding cost h_c in estimated tokens. */
  maxHoldingCostTokens: number
  /** Deterministic UTF-8 bytes-per-token divisor for static h_c estimation. */
  bytesPerTokenEstimate: number
  /** Prefix-cache effective holding-cost discount factor alpha_c in [0, 1]. */
  prefixCacheAlpha: number
}

export const DEFAULT_HOLDING_COST_POLICY: HoldingCostPolicy = {
  maxHoldingCostBytes: 8192,
  maxHoldingCostTokens: 2048,
  bytesPerTokenEstimate: 4,
  prefixCacheAlpha: 0.1,
}

export type LoaderHoldingCostRejectClassification =
  'LOADER_PREFIX_INSTABILITY_REJECT' | 'LOADER_HOLDING_COST_REJECT'

export interface AssembledPromptSectionLike {
  readonly name: string
  readonly text: string | ((context: Record<string, unknown>) => string)
}

export interface AssembledToolSchemaLike {
  readonly name: string
  readonly description?: string | undefined
  readonly parameters?: unknown
}

export interface PromptAssemblyLike {
  readonly sections: readonly AssembledPromptSectionLike[]
  readonly contexts?: readonly AssembledPromptSectionLike[] | undefined
  readonly tools?: readonly AssembledToolSchemaLike[] | undefined
  readonly variables?: Readonly<Record<string, string | undefined>> | undefined
}

export interface SystemPromptAssemblerLike {
  assemble(context?: Record<string, unknown>): Promise<PromptAssemblyLike>
}

export interface RequestAssemblySnapshot {
  systemPromptText: string
  systemPromptBytes: number
  systemPromptDigest: `sha256:${string}`
  sectionNames: string[]
  sectionBytesByName: Record<string, number>
  sectionDigestsByName: Record<string, `sha256:${string}`>
  contextText: string
  contextBytes: number
  contextDigest: `sha256:${string}`
  wireContexts: string
  contextNames: string[]
  contextBytesByName: Record<string, number>
  contextDigestsByName: Record<string, `sha256:${string}`>
  toolSchemasCanonical: string
  wireToolSchemas: string
  toolSchemaBytes: number
  toolSchemasDigest: `sha256:${string}`
  wireToolSchemasDigest: `sha256:${string}`
  toolNames: string[]
  toolBytesByName: Record<string, number>
  toolDigestsByName: Record<string, `sha256:${string}`>
  staticPrefixBytes: Uint8Array
  staticPrefixByteLength: number
  staticPrefixDigest: `sha256:${string}`
}

export interface HoldingCostMeasurement {
  addedSystemPromptBytes: number
  addedContextBytes: number
  addedToolSchemaBytes: number
  holdingCostBytes: number
  holdingCostTokens: number
  addedSections: string[]
  addedContexts: string[]
  addedTools: string[]
  prefixStable: boolean
  systemPromptStable: boolean
  contextStable: boolean
  toolSchemasStable: boolean
  firstDiffByteOffset: number | null
  baselinePrefixDigest: `sha256:${string}`
  turn1PrefixDigest: `sha256:${string}`
  turn2PrefixDigest: `sha256:${string}`
}

export interface LoaderHoldingCostGateAdmitted {
  admitted: true
  classification: null
  reason: null
  measurement: HoldingCostMeasurement
  policy: HoldingCostPolicy
  policyDigest: `sha256:${string}`
}

export interface LoaderHoldingCostGateRejected {
  admitted: false
  classification: LoaderHoldingCostRejectClassification
  reason: string
  measurement: HoldingCostMeasurement
  policy: HoldingCostPolicy
  policyDigest: `sha256:${string}`
}

export type LoaderHoldingCostGateResult =
  LoaderHoldingCostGateAdmitted | LoaderHoldingCostGateRejected

/** Deterministic UTF-16 code-unit comparator (never localeCompare). */
export function compareCodepoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function sha256(bytes: string | Uint8Array): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

export function validateHoldingCostPolicy(value: unknown): HoldingCostPolicy {
  if (!isRecord(value)) {
    throw new Error('holding-cost policy: expected a plain object')
  }
  const maxHoldingCostBytes = value['maxHoldingCostBytes']
  const maxHoldingCostTokens = value['maxHoldingCostTokens']
  const bytesPerTokenEstimate = value['bytesPerTokenEstimate']
  const prefixCacheAlpha = value['prefixCacheAlpha']

  if (!isPositiveSafeInteger(maxHoldingCostBytes)) {
    throw new Error('holding-cost policy: maxHoldingCostBytes must be a positive safe integer')
  }
  if (!isPositiveSafeInteger(maxHoldingCostTokens)) {
    throw new Error('holding-cost policy: maxHoldingCostTokens must be a positive safe integer')
  }
  if (!isPositiveSafeInteger(bytesPerTokenEstimate)) {
    throw new Error('holding-cost policy: bytesPerTokenEstimate must be a positive safe integer')
  }
  if (
    typeof prefixCacheAlpha !== 'number' ||
    !Number.isFinite(prefixCacheAlpha) ||
    prefixCacheAlpha < 0 ||
    prefixCacheAlpha > 1 ||
    Object.is(prefixCacheAlpha, -0)
  ) {
    throw new Error('holding-cost policy: prefixCacheAlpha must be finite and within [0, 1]')
  }
  return {
    maxHoldingCostBytes,
    maxHoldingCostTokens,
    bytesPerTokenEstimate,
    prefixCacheAlpha,
  }
}

export function holdingCostPolicyDigest(policy: HoldingCostPolicy): `sha256:${string}` {
  return digestV011(canonicalV011(validateHoldingCostPolicy(policy)))
}

export function parseHoldingCostPolicyFromBudgetModel(budgetModel: unknown): HoldingCostPolicy {
  if (!isRecord(budgetModel) || !Object.hasOwn(budgetModel, 'holdingCostPolicy')) {
    throw new Error('holding-cost policy: budget model lacks holdingCostPolicy')
  }
  return validateHoldingCostPolicy(budgetModel['holdingCostPolicy'])
}

export async function loadHoldingCostPolicyFromBudgetFile(
  budgetModelPath: string,
): Promise<HoldingCostPolicy> {
  const raw = await readFile(budgetModelPath, 'utf8')
  return parseHoldingCostPolicyFromBudgetModel(JSON.parse(raw) as unknown)
}

const VARIABLE_NAME = /^[a-z][a-z0-9_]*$/
const GROUP_AT = /^\{\{([^{}]*)\}\}/

function resolveEntryText(
  entry: AssembledPromptSectionLike,
  assembleContext: Record<string, unknown> = {},
): string {
  return typeof entry.text === 'function' ? entry.text(assembleContext) : entry.text
}

function interpolatePromptEntryText(
  entry: AssembledPromptSectionLike,
  variables: Readonly<Record<string, string | undefined>> = {},
  kind: 'section' | 'context' = 'section',
  assembleContext: Record<string, unknown> = {},
): string {
  const text = resolveEntryText(entry, assembleContext)
  let result = ''
  let last = 0
  for (let open = text.indexOf('{{'); open >= 0; open = text.indexOf('{{', last)) {
    const group = GROUP_AT.exec(text.slice(open))
    if (group === null) {
      if (text.indexOf('}}', open + 2) >= 0) {
        throw new Error(
          `malformed prompt variable reference at "${text.slice(open, open + 16)}…" in ${kind} "${entry.name}"`,
        )
      }
      result += text.slice(last, open + 2)
      last = open + 2
      continue
    }
    const name = group[0].slice(2, -2)
    if (!VARIABLE_NAME.test(name)) {
      throw new Error(
        `malformed prompt variable reference "{{${name}}}" in ${kind} "${entry.name}"`,
      )
    }
    if (!Object.hasOwn(variables, name)) {
      const known = Object.keys(variables).sort(compareCodepoint)
      throw new Error(
        `unknown prompt variable "{{${name}}}" in ${kind} "${entry.name}"; registered variables: ${known.length > 0 ? known.join(', ') : '(none)'}`,
      )
    }
    const value = variables[name]
    if (value === undefined) {
      throw new Error(
        `prompt variable "{{${name}}}" has no value for this assembly (${kind} "${entry.name}")`,
      )
    }
    result += text.slice(last, open) + value
    last = open + group[0].length
  }
  return result + text.slice(last)
}

/**
 * Interpolate strict `{{variable}}` references identically to
 * `@deepseek-ai/dsh-system-prompt`'s `renderPrompt`.
 */
export function interpolatePromptSectionText(
  section: AssembledPromptSectionLike,
  variables: Readonly<Record<string, string | undefined>> = {},
): string {
  return interpolatePromptEntryText(section, variables, 'section')
}

export function renderAssembledSystemPrompt(assembly: PromptAssemblyLike): string {
  const variables = assembly.variables ?? {}
  return assembly.sections
    .map((section) => interpolatePromptEntryText(section, variables, 'section'))
    .filter((text) => text.length > 0)
    .join('\n\n')
}

/**
 * Render non-empty dynamic `assembly.contexts` entries identically to
 * `@deepseek-ai/dsh-system-prompt`'s `renderContextSections`.
 */
export function renderAssembledContextSections(
  assembly: PromptAssemblyLike,
  assembleContext: Record<string, unknown> = {},
): Array<{ name: string; text: string }> {
  const variables = assembly.variables ?? {}
  return (assembly.contexts ?? [])
    .map((context) => ({
      name: context.name,
      text: interpolatePromptEntryText(context, variables, 'context', assembleContext),
    }))
    .filter((section) => section.text.length > 0)
}

/**
 * Render the durable user-role dynamic context snapshot identically to
 * `@deepseek-ai/dsh-system-prompt`'s `renderContextSnapshot` / `joinContextSections`.
 */
export function renderAssembledContextSnapshot(
  assembly: PromptAssemblyLike,
  assembleContext: Record<string, unknown> = {},
): string {
  const sections = renderAssembledContextSections(assembly, assembleContext)
  const body = sections.map((section) => section.text).join('\n\n')
  if (body.length === 0) return ''
  return `Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n${body}`
}

/**
 * Serialize inline tool schemas in exact wire order (preserving both array
 * ordering and nested object property insertion order) so wire-level mutations
 * across consecutive turns cannot hide behind key-sorted canonical JSON.
 */
export function serializeWireInlineToolSchemas(
  tools: readonly AssembledToolSchemaLike[] | undefined,
): string {
  if (tools === undefined || tools.length === 0) return ''
  return JSON.stringify(
    tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? null,
    })),
  )
}

export function canonicalizeInlineToolSchemas(
  tools: readonly AssembledToolSchemaLike[] | undefined,
): {
  canonical: string
  toolNames: string[]
  toolBytesByName: Record<string, number>
  toolDigestsByName: Record<string, `sha256:${string}`>
} {
  if (tools === undefined || tools.length === 0) {
    return {
      canonical: '',
      toolNames: [],
      toolBytesByName: {},
      toolDigestsByName: {},
    }
  }
  const normalized = tools
    .map((tool) => {
      const entry = {
        name: tool.name,
        description: tool.description ?? '',
        parameters: tool.parameters ?? null,
      }
      return { name: tool.name, entry, serialized: canonicalV011(entry) }
    })
    .sort((left, right) => {
      const byName = compareCodepoint(left.name, right.name)
      return byName !== 0 ? byName : compareCodepoint(left.serialized, right.serialized)
    })

  const toolNames: string[] = []
  const toolBytesByName: Record<string, number> = {}
  const toolDigestsByName: Record<string, `sha256:${string}`> = {}
  for (const item of normalized) {
    toolNames.push(item.name)
    const byteLen = Buffer.byteLength(item.serialized, 'utf8')
    toolBytesByName[item.name] = (toolBytesByName[item.name] ?? 0) + byteLen
    const prevDigest = toolDigestsByName[item.name]
    toolDigestsByName[item.name] =
      prevDigest === undefined
        ? sha256(item.serialized)
        : sha256(`${prevDigest}\n${item.serialized}`)
  }

  return {
    canonical: canonicalV011(normalized.map((item) => item.entry)),
    toolNames,
    toolBytesByName,
    toolDigestsByName,
  }
}

export interface SnapshotPromptAssemblyOptions {
  assembleContext?: Record<string, unknown>
  renderPrompt?: (assembly: PromptAssemblyLike) => string
  renderContext?: (assembly: PromptAssemblyLike) => string
}

export function snapshotPromptAssembly(
  assembly: PromptAssemblyLike,
  options?: SnapshotPromptAssemblyOptions,
): RequestAssemblySnapshot {
  const variables = assembly.variables ?? {}
  const assembleContext = options?.assembleContext ?? {}
  const resolvedSections = assembly.sections.map((section) => ({
    name: section.name,
    text: resolveEntryText(section, assembleContext),
  }))
  const resolvedContexts = (assembly.contexts ?? []).map((context) => ({
    name: context.name,
    text: resolveEntryText(context, assembleContext),
  }))
  const resolvedAssembly: PromptAssemblyLike = {
    ...assembly,
    sections: resolvedSections,
    contexts: resolvedContexts,
  }

  const systemPromptText =
    options?.renderPrompt !== undefined
      ? options.renderPrompt(resolvedAssembly)
      : renderAssembledSystemPrompt(resolvedAssembly)
  const systemPromptBytes = Buffer.byteLength(systemPromptText, 'utf8')
  const systemPromptDigest = sha256(systemPromptText)

  const sectionBytesByName: Record<string, number> = {}
  const sectionDigestsByName: Record<string, `sha256:${string}`> = {}
  for (const section of resolvedSections) {
    const renderedSection = interpolatePromptEntryText(
      section,
      variables,
      'section',
      assembleContext,
    )
    sectionBytesByName[section.name] =
      (sectionBytesByName[section.name] ?? 0) + Buffer.byteLength(renderedSection, 'utf8')
    const prevDigest = sectionDigestsByName[section.name]
    sectionDigestsByName[section.name] =
      prevDigest === undefined
        ? sha256(renderedSection)
        : sha256(`${prevDigest}\n${renderedSection}`)
  }
  const sectionNames = Object.keys(sectionBytesByName).sort(compareCodepoint)

  const contextText =
    options?.renderContext !== undefined
      ? options.renderContext(resolvedAssembly)
      : renderAssembledContextSnapshot(resolvedAssembly, assembleContext)
  const contextBytes = Buffer.byteLength(contextText, 'utf8')

  const renderedOrderedContexts: Array<{ name: string; text: string }> = []
  const contextBytesByName: Record<string, number> = {}
  const contextDigestsByName: Record<string, `sha256:${string}`> = {}
  for (const context of resolvedContexts) {
    const renderedContext = interpolatePromptEntryText(
      context,
      variables,
      'context',
      assembleContext,
    )
    renderedOrderedContexts.push({ name: context.name, text: renderedContext })
    contextBytesByName[context.name] =
      (contextBytesByName[context.name] ?? 0) + Buffer.byteLength(renderedContext, 'utf8')
    const prevDigest = contextDigestsByName[context.name]
    contextDigestsByName[context.name] =
      prevDigest === undefined
        ? sha256(renderedContext)
        : sha256(`${prevDigest}\n${renderedContext}`)
  }
  const contextNames = Object.keys(contextBytesByName).sort(compareCodepoint)
  const wireContexts =
    renderedOrderedContexts.length === 0 ? '' : JSON.stringify(renderedOrderedContexts)
  const contextDigest = sha256(`${contextText}\n${wireContexts}`)

  const tools = canonicalizeInlineToolSchemas(assembly.tools)
  const wireToolSchemas = serializeWireInlineToolSchemas(assembly.tools)
  const toolSchemaBytes = Buffer.byteLength(tools.canonical, 'utf8')
  const toolSchemasDigest = sha256(tools.canonical)
  const wireToolSchemasDigest = sha256(wireToolSchemas)

  const prefixParts = [systemPromptText]
  if (contextText.length > 0 || wireContexts.length > 0) {
    prefixParts.push('--DSH_DYNAMIC_CONTEXT--', contextText, wireContexts)
  }
  prefixParts.push('--DSH_STATIC_TOOLS--', wireToolSchemas)
  const prefixText = prefixParts.join('\n')
  const staticPrefixBytes = Uint8Array.from(Buffer.from(prefixText, 'utf8'))

  return {
    systemPromptText,
    systemPromptBytes,
    systemPromptDigest,
    sectionNames,
    sectionBytesByName,
    sectionDigestsByName,
    contextText,
    contextBytes,
    contextDigest,
    wireContexts,
    contextNames,
    contextBytesByName,
    contextDigestsByName,
    toolSchemasCanonical: tools.canonical,
    wireToolSchemas,
    toolSchemaBytes,
    toolSchemasDigest,
    wireToolSchemasDigest,
    toolNames: tools.toolNames,
    toolBytesByName: tools.toolBytesByName,
    toolDigestsByName: tools.toolDigestsByName,
    staticPrefixBytes,
    staticPrefixByteLength: staticPrefixBytes.byteLength,
    staticPrefixDigest: sha256(staticPrefixBytes),
  }
}

export async function captureRequestAssemblySnapshot(
  assembler: SystemPromptAssemblerLike,
  options?: SnapshotPromptAssemblyOptions,
): Promise<RequestAssemblySnapshot> {
  const assembly = await assembler.assemble(options?.assembleContext)
  return snapshotPromptAssembly(assembly, options)
}

export function findFirstDiffByteOffset(left: Uint8Array, right: Uint8Array): number | null {
  const commonLength = Math.min(left.byteLength, right.byteLength)
  for (let index = 0; index < commonLength; index += 1) {
    if (left[index] !== right[index]) return index
  }
  if (left.byteLength !== right.byteLength) return commonLength
  return null
}

export function evaluateLoaderHoldingCostGate(input: {
  before: RequestAssemblySnapshot
  afterTurn1: RequestAssemblySnapshot
  afterTurn2: RequestAssemblySnapshot
  policy?: HoldingCostPolicy
}): LoaderHoldingCostGateResult {
  const policy = validateHoldingCostPolicy(input.policy ?? DEFAULT_HOLDING_COST_POLICY)
  const policyDigest = holdingCostPolicyDigest(policy)

  const firstDiffByteOffset = findFirstDiffByteOffset(
    input.afterTurn1.staticPrefixBytes,
    input.afterTurn2.staticPrefixBytes,
  )
  const systemPromptStable =
    input.afterTurn1.systemPromptDigest === input.afterTurn2.systemPromptDigest
  const contextStable =
    input.afterTurn1.contextDigest === input.afterTurn2.contextDigest &&
    input.afterTurn1.wireContexts === input.afterTurn2.wireContexts
  const toolSchemasStable =
    input.afterTurn1.toolSchemasDigest === input.afterTurn2.toolSchemasDigest &&
    input.afterTurn1.wireToolSchemasDigest === input.afterTurn2.wireToolSchemasDigest
  const prefixStable =
    firstDiffByteOffset === null && systemPromptStable && contextStable && toolSchemasStable

  const addedSections = input.afterTurn1.sectionNames
    .filter(
      (name) =>
        input.before.sectionDigestsByName[name] !== input.afterTurn1.sectionDigestsByName[name],
    )
    .sort(compareCodepoint)
  let contributedSectionBytes = 0
  for (const name of addedSections) {
    const afterBytes = input.afterTurn1.sectionBytesByName[name] ?? 0
    const beforeBytes = input.before.sectionBytesByName[name] ?? 0
    if (afterBytes > beforeBytes) contributedSectionBytes += afterBytes - beforeBytes
  }
  const netSystemPromptDelta = Math.max(
    0,
    input.afterTurn1.systemPromptBytes - input.before.systemPromptBytes,
  )
  const addedSystemPromptBytes = Math.max(netSystemPromptDelta, contributedSectionBytes)

  const addedContexts = input.afterTurn1.contextNames
    .filter(
      (name) =>
        input.before.contextDigestsByName[name] !== input.afterTurn1.contextDigestsByName[name],
    )
    .sort(compareCodepoint)
  let contributedContextBytes = 0
  for (const name of addedContexts) {
    const afterBytes = input.afterTurn1.contextBytesByName[name] ?? 0
    const beforeBytes = input.before.contextBytesByName[name] ?? 0
    if (afterBytes > beforeBytes) contributedContextBytes += afterBytes - beforeBytes
  }
  const netContextDelta = Math.max(0, input.afterTurn1.contextBytes - input.before.contextBytes)
  const addedContextBytes = Math.max(netContextDelta, contributedContextBytes)

  const addedTools = input.afterTurn1.toolNames
    .filter(
      (name) => input.before.toolDigestsByName[name] !== input.afterTurn1.toolDigestsByName[name],
    )
    .sort(compareCodepoint)
  let contributedToolBytes = 0
  for (const name of new Set(addedTools)) {
    const afterBytes = input.afterTurn1.toolBytesByName[name] ?? 0
    const beforeBytes = input.before.toolBytesByName[name] ?? 0
    if (afterBytes > beforeBytes) contributedToolBytes += afterBytes - beforeBytes
  }
  const netToolSchemaDelta = Math.max(
    0,
    input.afterTurn1.toolSchemaBytes - input.before.toolSchemaBytes,
  )
  const addedToolSchemaBytes = Math.max(netToolSchemaDelta, contributedToolBytes)

  const holdingCostBytes = addedSystemPromptBytes + addedContextBytes + addedToolSchemaBytes
  const holdingCostTokens =
    holdingCostBytes === 0 ? 0 : Math.ceil(holdingCostBytes / policy.bytesPerTokenEstimate)

  const measurement: HoldingCostMeasurement = {
    addedSystemPromptBytes,
    addedContextBytes,
    addedToolSchemaBytes,
    holdingCostBytes,
    holdingCostTokens,
    addedSections,
    addedContexts,
    addedTools: [...new Set(addedTools)].sort(compareCodepoint),
    prefixStable,
    systemPromptStable,
    contextStable,
    toolSchemasStable,
    firstDiffByteOffset,
    baselinePrefixDigest: input.before.staticPrefixDigest,
    turn1PrefixDigest: input.afterTurn1.staticPrefixDigest,
    turn2PrefixDigest: input.afterTurn2.staticPrefixDigest,
  }

  if (!prefixStable) {
    return {
      admitted: false,
      classification: 'LOADER_PREFIX_INSTABILITY_REJECT',
      reason: `candidate mutated static cached prefix across two consecutive no-op assemblies (firstDiffByteOffset=${String(firstDiffByteOffset)}, turn1=${measurement.turn1PrefixDigest}, turn2=${measurement.turn2PrefixDigest})`,
      measurement,
      policy,
      policyDigest,
    }
  }

  if (
    holdingCostBytes > policy.maxHoldingCostBytes ||
    holdingCostTokens > policy.maxHoldingCostTokens
  ) {
    return {
      admitted: false,
      classification: 'LOADER_HOLDING_COST_REJECT',
      reason: `candidate static holding cost h_c (${holdingCostBytes}B / ~${holdingCostTokens} tokens) exceeds ceiling (${policy.maxHoldingCostBytes}B / ${policy.maxHoldingCostTokens} tokens)`,
      measurement,
      policy,
      policyDigest,
    }
  }

  return {
    admitted: true,
    classification: null,
    reason: null,
    measurement,
    policy,
    policyDigest,
  }
}

export async function probeCandidateHoldingCost(input: {
  assembler: SystemPromptAssemblerLike
  mountCandidate: () => Promise<void>
  policy?: HoldingCostPolicy
  renderPrompt?: (assembly: PromptAssemblyLike) => string
  renderContext?: (assembly: PromptAssemblyLike) => string
  betweenAssemblies?: () => Promise<void>
}): Promise<LoaderHoldingCostGateResult> {
  const policy = validateHoldingCostPolicy(input.policy ?? DEFAULT_HOLDING_COST_POLICY)
  const snapshotOpts: SnapshotPromptAssemblyOptions | undefined =
    input.renderPrompt === undefined && input.renderContext === undefined
      ? undefined
      : {
          ...(input.renderPrompt === undefined ? {} : { renderPrompt: input.renderPrompt }),
          ...(input.renderContext === undefined ? {} : { renderContext: input.renderContext }),
        }

  const before = await captureRequestAssemblySnapshot(input.assembler, snapshotOpts)
  await input.mountCandidate()
  const afterTurn1 = await captureRequestAssemblySnapshot(input.assembler, snapshotOpts)
  if (input.betweenAssemblies !== undefined) {
    await input.betweenAssemblies()
  } else {
    await new Promise<void>((resolveDelay) => {
      setTimeout(resolveDelay, 5)
    })
  }
  const afterTurn2 = await captureRequestAssemblySnapshot(input.assembler, snapshotOpts)

  return evaluateLoaderHoldingCostGate({
    before,
    afterTurn1,
    afterTurn2,
    policy,
  })
}
