/** Public agent API. Import internal files only within this module. */
export { paidTask, recoverableAttempt } from './attempts.js';
export {
  assertDshNodeEngineCompatibility,
  MANAGED_DSH_VERSION,
  prepareBackend,
  REQUIRED_DSH_NODE_RANGE,
} from './backends.js';
export { budgetReport } from './budgets.js';
export { discoverFreeModels, freeModelWindow, useFreeModels } from './free-models.js';
export type { FreeModelSelection } from './free-models.js';
export { agentIdentity, artifactRepairFeedback, configuredAgent, createAgentResolver, generateBatch, generateTask, resolveAgent } from './client.js';
export { reportSkill, reportTaskSkill } from './instructions.js';
export { fixedTask, taskKey } from './tasks.js';
export type { TaskGenerator } from './tasks.js';
export { apply } from './tools/dsh-plugin.mjs';
export { previewWorkspaces, pruneWorkspaceReceipts, pruneWorkspaces } from './workspaces.js';
