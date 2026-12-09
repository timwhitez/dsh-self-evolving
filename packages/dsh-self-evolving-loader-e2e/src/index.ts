/**
 * Public entry of the loader E2E harness. Re-exports the inventory probe and
 * the One-shot real Cordis Loader prefix-stability / static holding-cost gate.
 */
export { snapshot, render, leakedHandleDelta, activeHandleCounts } from './inventory.js'
export type { Inventory } from './inventory.js'
export {
  runRealCordisLoaderHoldingCostPreflight,
  type RealCordisLoaderPreflightInput,
  type RealCordisLoaderPreflightOutput,
} from './holding-cost-gate.js'
