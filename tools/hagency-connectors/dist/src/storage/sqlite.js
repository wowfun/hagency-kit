import { existsSync } from 'node:fs';
import { DatabaseSync, backup } from 'node:sqlite';
/** Small synchronous storage boundary; nested transactions use savepoints. */
export default class Database {
    connection;
    sequence = 0;
    constructor(path, options = {}) {
        if (options.fileMustExist && path !== ':memory:' && !existsSync(path))
            throw new Error('Database file does not exist: ' + path);
        this.connection = new DatabaseSync(path, {
            readOnly: options.readonly ?? false,
            enableForeignKeyConstraints: true,
        });
        this.connection.exec('PRAGMA busy_timeout=5000');
    }
    get inTransaction() {
        return this.connection.isTransaction;
    }
    exec(sql) {
        this.connection.exec(sql);
        return this;
    }
    close() {
        this.connection.close();
    }
    prepare(sql) {
        return new Statement(this.connection.prepare(sql));
    }
    pragma(sql, options) {
        const rows = this.prepare('PRAGMA ' + sql).all();
        return options?.simple ? Object.values(rows[0] ?? {})[0] : rows;
    }
    transaction(fn) {
        const wrap = (mode) => ((...args) => {
            const nested = this.inTransaction, point = 'hgcn_' + ++this.sequence;
            this.exec(nested ? 'SAVEPOINT ' + point : 'BEGIN ' + mode);
            try {
                const value = fn(...args);
                if (value instanceof Promise)
                    throw new TypeError('SQLite transactions must be synchronous');
                this.exec(nested ? 'RELEASE ' + point : 'COMMIT');
                return value;
            }
            catch (error) {
                if (this.inTransaction)
                    this.exec(nested ? 'ROLLBACK TO ' + point + '; RELEASE ' + point : 'ROLLBACK');
                throw error;
            }
        });
        return Object.assign(wrap('IMMEDIATE'), {
            immediate: wrap('IMMEDIATE'),
            deferred: wrap('DEFERRED'),
            exclusive: wrap('EXCLUSIVE'),
        });
    }
    async backup(path) {
        // Node 24.12 / early 26 resolve backup outside a callback scope
        // (nodejs/node#65666). Keep a bounded event-loop wakeup while it is pending.
        const wakeup = setInterval(() => { }, 10);
        try {
            await backup(this.connection, path);
        }
        finally {
            clearInterval(wakeup);
        }
    }
}
export class Statement {
    native;
    constructor(native) {
        this.native = native;
    }
    run(...args) {
        const result = this.native.run(...args);
        return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
    }
    row(row) {
        return Object.fromEntries(Object.entries(row).map(([key, value]) => [
            key,
            value instanceof Uint8Array ? Buffer.from(value) : value,
        ]));
    }
    get(...args) {
        const row = this.native.get(...args);
        return row && this.row(row);
    }
    all(...args) {
        return this.native.all(...args).map((row) => this.row(row));
    }
    *iterate(...args) {
        for (const row of this.native.iterate(...args))
            yield this.row(row);
    }
}
// The namespace keeps database/statement types at the adapter boundary.
//# sourceMappingURL=sqlite.js.map