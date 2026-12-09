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
  readonly text: string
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
  toolSchemasCanonical: string
  toolSchemaBytes: number
  toolSchemasDigest: `sha256:${string}`
  toolNames: string[]
  toolBytesByName: Record<string, number>
  toolDigestsByName: Record<string, `sha256:${string}`>
  staticPrefixBytes: Uint8Array
  staticPrefixByteLength: number
  staticPrefixDigest: `sha256:${string}`
}

export interface HoldingCostMeasurement {
  addedSystemPromptBytes: number
  addedToolSchemaBytes: number
  holdingCostBytes: number
  holdingCostTokens: number
  addedSections: string[]
  addedTools: string[]
  prefixStable: boolean
  systemPromptStable: boolean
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

/**
 * Interpolate strict `{{variable}}` references identically to
 * `@deepseek-ai/dsh-system-prompt`'s `renderPrompt`.
 */
export function interpolatePromptSectionText(
  section: AssembledPromptSectionLike,
  variables: Readonly<Record<string, string | undefined>> = {},
): string {
  const text = section.text
  let result = ''
  let last = 0
  for (let open = text.indexOf('{{'); open >= 0; open = text.indexOf('{{', last)) {
    const group = GROUP_AT.exec(text.slice(open))
    if (group === null) {
      if (text.indexOf('}}', open + 2) >= 0) {
        throw new Error(
          `malformed prompt variable reference at "${text.slice(open, open + 16)}…" in section "${section.name}"`,
        )
      }
      result += text.slice(last, open + 2)
      last = open + 2
      continue
    }
    const name = group[0].slice(2, -2)
    if (!VARIABLE_NAME.test(name)) {
      throw new Error(
        `malformed prompt variable reference "{{${name}}}" in section "${section.name}"`,
      )
    }
    if (!Object.hasOwn(variables, name)) {
      const known = Object.keys(variables).sort(compareCodepoint)
      throw new Error(
        `unknown prompt variable "{{${name}}}" in section "${section.name}"; registered variables: ${known.length > 0 ? known.join(', ') : '(none)'}`,
      )
    }
    const value = variables[name]
    if (value === undefined) {
      throw new Error(
        `prompt variable "{{${name}}}" has no value for this assembly (section "${section.name}")`,
      )
    }
    result += text.slice(last, open) + value
    last = open + group[0].length
  }
  return result + text.slice(last)
}

export function renderAssembledSystemPrompt(assembly: PromptAssemblyLike): string {
  const variables = assembly.variables ?? {}
  return assembly.sections
    .map((section) => interpolatePromptSectionText(section, variables))
    .filter((text) => text.length > 0)
    .join('\n\n')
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
    toolDigestsByName[item.name] = sha256(item.serialized)
  }

  return {
    canonical: canonicalV011(normalized.map((item) => item.entry)),
    toolNames,
    toolBytesByName,
    toolDigestsByName,
  }
}

export function snapshotPromptAssembly(
  assembly: PromptAssemblyLike,
  options?: { renderPrompt?: (assembly: PromptAssemblyLike) => string },
): RequestAssemblySnapshot {
  const variables = assembly.variables ?? {}
  const systemPromptText =
    options?.renderPrompt !== undefined
      ? options.renderPrompt(assembly)
      : renderAssembledSystemPrompt(assembly)
  const systemPromptBytes = Buffer.byteLength(systemPromptText, 'utf8')
  const systemPromptDigest = sha256(systemPromptText)

  const sectionBytesByName: Record<string, number> = {}
  const sectionDigestsByName: Record<string, `sha256:${string}`> = {}
  for (const section of assembly.sections) {
    const renderedSection = interpolatePromptSectionText(section, variables)
    sectionBytesByName[section.name] = Buffer.byteLength(renderedSection, 'utf8')
    sectionDigestsByName[section.name] = sha256(renderedSection)
  }
  const sectionNames = Object.keys(sectionBytesByName).sort(compareCodepoint)

  const tools = canonicalizeInlineToolSchemas(assembly.tools)
  const toolSchemaBytes = Buffer.byteLength(tools.canonical, 'utf8')
  const toolSchemasDigest = sha256(tools.canonical)

  const prefixText = `${systemPromptText}\n--DSH_STATIC_TOOLS--\n${tools.canonical}`
  const staticPrefixBytes = Uint8Array.from(Buffer.from(prefixText, 'utf8'))

  return {
    systemPromptText,
    systemPromptBytes,
    systemPromptDigest,
    sectionNames,
    sectionBytesByName,
    sectionDigestsByName,
    toolSchemasCanonical: tools.canonical,
    toolSchemaBytes,
    toolSchemasDigest,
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
  options?: {
    assembleContext?: Record<string, unknown>
    renderPrompt?: (assembly: PromptAssemblyLike) => string
  },
): Promise<RequestAssemblySnapshot> {
  const assembly = await assembler.assemble(options?.assembleContext)
  return snapshotPromptAssembly(
    assembly,
    options?.renderPrompt === undefined ? undefined : { renderPrompt: options.renderPrompt },
  )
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
  const toolSchemasStable =
    input.afterTurn1.toolSchemasDigest === input.afterTurn2.toolSchemasDigest
  const prefixStable = firstDiffByteOffset === null && systemPromptStable && toolSchemasStable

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

  const holdingCostBytes = addedSystemPromptBytes + addedToolSchemaBytes
  const holdingCostTokens =
    holdingCostBytes === 0 ? 0 : Math.ceil(holdingCostBytes / policy.bytesPerTokenEstimate)

  const measurement: HoldingCostMeasurement = {
    addedSystemPromptBytes,
    addedToolSchemaBytes,
    holdingCostBytes,
    holdingCostTokens,
    addedSections,
    addedTools: [...new Set(addedTools)].sort(compareCodepoint),
    prefixStable,
    systemPromptStable,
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
  betweenAssemblies?: () => Promise<void>
}): Promise<LoaderHoldingCostGateResult> {
  const policy = validateHoldingCostPolicy(input.policy ?? DEFAULT_HOLDING_COST_POLICY)
  const snapshotOpts =
    input.renderPrompt === undefined ? undefined : { renderPrompt: input.renderPrompt }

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
