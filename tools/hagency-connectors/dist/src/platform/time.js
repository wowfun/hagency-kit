import { setTimeout } from 'node:timers/promises';
export const nowIso = () => new Date().toISOString();
export const sleep = (ms, signal) => setTimeout(ms, undefined, { signal });
//# sourceMappingURL=time.js.map