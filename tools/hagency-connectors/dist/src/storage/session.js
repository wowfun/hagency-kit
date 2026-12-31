import { DatabaseSession } from './database.js';
export function openDatabase(path, options = {}) { return new DatabaseSession(path, options); }
export { QuotaDeferred } from './database.js';
//# sourceMappingURL=session.js.map