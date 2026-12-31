import Database from './sqlite.js';
export async function backupDatabase(source, destination) { const db = new Database(source, { readonly: true, fileMustExist: true }); try {
    await db.backup(destination);
}
finally {
    db.close();
} }
//# sourceMappingURL=snapshot.js.map