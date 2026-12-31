export { DatabaseSession as TestDatabase } from '../../src/storage/database.js';
export { itemWindowSql } from '../../src/storage/window-sql.js';
import { openInstance } from '../../src/storage/index.js';
/** Fixture-only escape hatch for seeding, fault injection and read-only-write rejection tests. */
export function openTestInstance(config, readonly = false) { return (readonly ? openInstance(config, true) : openInstance(config)); }
//# sourceMappingURL=database.js.map