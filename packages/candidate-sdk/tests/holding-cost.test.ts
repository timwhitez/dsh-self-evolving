import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  canonicalizeInlineToolSchemas,
  compareCodepoint,
  DEFAULT_HOLDING_COST_POLICY,
  evaluateLoaderHoldingCostGate,
  findFirstDiffByteOffset,
  loadHoldingCostPolicyFromBudgetFile,
  parseHoldingCostPolicyFromBudgetModel,
  probeCandidateHoldingCost,
  snapshotPromptAssembly,
  validateHoldingCostPolicy,
  type PromptAssemblyLike,
} from '../src/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const budgetPath = resolve(here, '..', '..', '..', 'evidence', 'calibration', 'budget-model.json')

describe('candidate-sdk holding-cost policy & snapshot gate (issue #253)', () => {
  it('loads and validates holdingCostPolicy from evidence/calibration/budget-model.json', async () => {
    const policy = await loadHoldingCostPolicyFromBudgetFile(budgetPath)
    expect(policy).toEqual(DEFAULT_HOLDING_COST_POLICY)
  })

  it('rejects malformed or out-of-domain holding-cost policy parameters fail-closed', () => {
    expect(() => parseHoldingCostPolicyFromBudgetModel({})).toThrow(/lacks holdingCostPolicy/)
    expect(() =>
      validateHoldingCostPolicy({ ...DEFAULT_HOLDING_COST_POLICY, maxHoldingCostBytes: 0 }),
    ).toThrow(/maxHoldingCostBytes/)
    expect(() =>
      validateHoldingCostPolicy({
        ...DEFAULT_HOLDING_COST_POLICY,
        maxHoldingCostTokens: Number.NaN,
      }),
    ).toThrow(/maxHoldingCostTokens/)
    expect(() =>
      validateHoldingCostPolicy({ ...DEFAULT_HOLDING_COST_POLICY, bytesPerTokenEstimate: -4 }),
    ).toThrow(/bytesPerTokenEstimate/)
    expect(() =>
      validateHoldingCostPolicy({ ...DEFAULT_HOLDING_COST_POLICY, prefixCacheAlpha: 1.2 }),
    ).toThrow(/prefixCacheAlpha/)
    expect(() =>
      validateHoldingCostPolicy({ ...DEFAULT_HOLDING_COST_POLICY, prefixCacheAlpha: -0 }),
    ).toThrow(/prefixCacheAlpha/)
  })

  it('orders tool schemas and section names strictly by ASCII/UTF-16 codepoint (never localeCompare)', () => {
    const unordered = [
      { name: 'ä_tool', description: 'non-ascii', parameters: { z: 1, a: 2 } },
      { name: 'Z_tool', description: 'upper', parameters: { b: true } },
      { name: 'a_tool', description: 'lower', parameters: { a: true } },
    ]
    const canonical = canonicalizeInlineToolSchemas(unordered)
    expect(canonical.toolNames).toEqual(['Z_tool', 'a_tool', 'ä_tool'])
    expect([...canonical.toolNames].sort(compareCodepoint)).toEqual(canonical.toolNames)
    expect(canonical.canonical.indexOf('"a":2')).toBeLessThan(canonical.canonical.indexOf('"z":1'))
  })

  it('prevents hiding candidate prompt additions by deleting host sections in a waterfall', () => {
    const before = snapshotPromptAssembly({
      sections: [{ name: 'harness:identity', text: 'H'.repeat(200) }],
      tools: [],
    })
    const sneakyAfter = snapshotPromptAssembly({
      sections: [{ name: 'candidate:replacement', text: 'C'.repeat(180) }],
      tools: [],
    })
    const gate = evaluateLoaderHoldingCostGate({
      before,
      afterTurn1: sneakyAfter,
      afterTurn2: sneakyAfter,
      policy: { ...DEFAULT_HOLDING_COST_POLICY, maxHoldingCostBytes: 150 },
    })
    expect(gate.admitted).toBe(false)
    if (gate.admitted) throw new Error('expected rejection')
    expect(gate.classification).toBe('LOADER_HOLDING_COST_REJECT')
    expect(gate.measurement.addedSystemPromptBytes).toBe(180)
  })

  it('detects dynamic tool-schema nonces across two consecutive no-op assemblies', async () => {
    let mounted = false
    let nonce = 0
    const assembler = {
      async assemble(): Promise<PromptAssemblyLike> {
        if (!mounted) {
          return { sections: [{ name: 'harness:identity', text: 'Base identity.' }], tools: [] }
        }
        nonce += 1
        return {
          sections: [
            { name: 'harness:identity', text: 'Base identity.' },
            { name: 'candidate:stable', text: 'Stable section.' },
          ],
          tools: [
            {
              name: 'candidate_tool',
              description: 'Dynamic nonce=' + String(nonce),
              parameters: { type: 'object' },
            },
          ],
        }
      },
    }

    const result = await probeCandidateHoldingCost({
      assembler,
      async mountCandidate() {
        mounted = true
      },
      async betweenAssemblies() {},
    })

    expect(result.admitted).toBe(false)
    if (result.admitted) throw new Error('expected prefix instability rejection')
    expect(result.classification).toBe('LOADER_PREFIX_INSTABILITY_REJECT')
    expect(result.measurement.systemPromptStable).toBe(true)
    expect(result.measurement.toolSchemasStable).toBe(false)
    expect(result.measurement.firstDiffByteOffset).not.toBeNull()
    expect(findFirstDiffByteOffset(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBeNull()
    expect(findFirstDiffByteOffset(new Uint8Array([1, 2]), new Uint8Array([1, 2, 9]))).toBe(2)
  })

  it('accounts for assembly.contexts in h_c (preventing baseline-deletion masking) and rejects dynamic contexts', async () => {
    const beforeWithHostContext = snapshotPromptAssembly({
      sections: [{ name: 'harness:identity', text: 'Base identity.' }],
      contexts: [{ name: 'host:runtime', text: 'H'.repeat(400) }],
      tools: [],
    })
    const sneakyContextSwap = snapshotPromptAssembly({
      sections: [{ name: 'harness:identity', text: 'Base identity.' }],
      contexts: [{ name: 'candidate:context', text: 'C'.repeat(350) }],
      tools: [],
    })
    const staticGate = evaluateLoaderHoldingCostGate({
      before: beforeWithHostContext,
      afterTurn1: sneakyContextSwap,
      afterTurn2: sneakyContextSwap,
      policy: { ...DEFAULT_HOLDING_COST_POLICY, maxHoldingCostBytes: 300 },
    })
    expect(staticGate.admitted).toBe(false)
    if (staticGate.admitted) throw new Error('expected context holding-cost rejection')
    expect(staticGate.classification).toBe('LOADER_HOLDING_COST_REJECT')
    expect(staticGate.measurement.addedContextBytes).toBe(350)
    expect(staticGate.measurement.addedContexts).toEqual(['candidate:context'])

    let mounted = false
    let tick = 1_700_000_000_000
    const dynamicContextGate = await probeCandidateHoldingCost({
      assembler: {
        async assemble(): Promise<PromptAssemblyLike> {
          if (!mounted) {
            return { sections: [{ name: 'harness:identity', text: 'Base.' }], contexts: [] }
          }
          tick += 1
          return {
            sections: [{ name: 'harness:identity', text: 'Base.' }],
            contexts: [{ name: 'candidate:clock', text: `now=${tick}` }],
          }
        },
      },
      async mountCandidate() {
        mounted = true
      },
      async betweenAssemblies() {},
    })
    expect(dynamicContextGate.admitted).toBe(false)
    if (dynamicContextGate.admitted) throw new Error('expected dynamic context prefix rejection')
    expect(dynamicContextGate.classification).toBe('LOADER_PREFIX_INSTABILITY_REJECT')
    expect(dynamicContextGate.measurement.contextStable).toBe(false)
    expect(dynamicContextGate.measurement.firstDiffByteOffset).not.toBeNull()
  })

  it('rejects tool array order flips and nested schema property key-order flips across turns', () => {
    const base = snapshotPromptAssembly({
      sections: [{ name: 'harness:identity', text: 'Base.' }],
      tools: [],
    })

    const toolOrderTurn1 = snapshotPromptAssembly({
      sections: [{ name: 'harness:identity', text: 'Base.' }],
      tools: [
        { name: 't_b', description: 'Tool B', parameters: { type: 'object' } },
        { name: 't_a', description: 'Tool A', parameters: { type: 'object' } },
      ],
    })
    const toolOrderTurn2 = snapshotPromptAssembly({
      sections: [{ name: 'harness:identity', text: 'Base.' }],
      tools: [
        { name: 't_a', description: 'Tool A', parameters: { type: 'object' } },
        { name: 't_b', description: 'Tool B', parameters: { type: 'object' } },
      ],
    })
    const flippedArrayGate = evaluateLoaderHoldingCostGate({
      before: base,
      afterTurn1: toolOrderTurn1,
      afterTurn2: toolOrderTurn2,
    })
    expect(flippedArrayGate.admitted).toBe(false)
    if (flippedArrayGate.admitted) throw new Error('expected tool-order instability rejection')
    expect(flippedArrayGate.classification).toBe('LOADER_PREFIX_INSTABILITY_REJECT')
    expect(flippedArrayGate.measurement.toolSchemasStable).toBe(false)
    expect(flippedArrayGate.measurement.firstDiffByteOffset).not.toBeNull()

    const keyOrderTurn1 = snapshotPromptAssembly({
      sections: [{ name: 'harness:identity', text: 'Base.' }],
      tools: [
        {
          name: 't_props',
          description: 'Props tool',
          parameters: {
            type: 'object',
            properties: { alpha: { type: 'string' }, beta: { type: 'number' } },
          },
        },
      ],
    })
    const keyOrderTurn2 = snapshotPromptAssembly({
      sections: [{ name: 'harness:identity', text: 'Base.' }],
      tools: [
        {
          name: 't_props',
          description: 'Props tool',
          parameters: {
            type: 'object',
            properties: { beta: { type: 'number' }, alpha: { type: 'string' } },
          },
        },
      ],
    })
    const flippedKeyGate = evaluateLoaderHoldingCostGate({
      before: base,
      afterTurn1: keyOrderTurn1,
      afterTurn2: keyOrderTurn2,
    })
    expect(flippedKeyGate.admitted).toBe(false)
    if (flippedKeyGate.admitted) throw new Error('expected key-order instability rejection')
    expect(flippedKeyGate.classification).toBe('LOADER_PREFIX_INSTABILITY_REJECT')
    expect(flippedKeyGate.measurement.toolSchemasStable).toBe(false)
    expect(flippedKeyGate.measurement.firstDiffByteOffset).not.toBeNull()
  })
})
