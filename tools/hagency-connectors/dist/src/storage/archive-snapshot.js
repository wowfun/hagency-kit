import { chmodSync } from 'node:fs';
import Database from './sqlite.js';
export class ArchiveSnapshot {
    db;
    constructor(path) {
        this.db = new Database(path);
        chmodSync(path, 0o600);
        this.db.exec('CREATE TABLE files(path TEXT PRIMARY KEY,body BLOB NOT NULL); CREATE TABLE posts(path TEXT PRIMARY KEY,source TEXT,id TEXT,day TEXT,number INTEGER,item TEXT,en TEXT,zh TEXT)');
    }
    saveFile(path, body) { this.db.prepare('INSERT INTO files VALUES (?,?)').run(path, body); }
    file(path) { return this.db.prepare('SELECT body FROM files WHERE path=?').get(path)?.body; }
    savePost(path, source, id, day, number, item, en, zh) { this.db.prepare('INSERT INTO posts VALUES (?,?,?,?,?,?,?,?)').run(path, source, id, day, number, item, en, zh); }
    removeFile(path) { this.db.prepare('DELETE FROM files WHERE path=?').run(path); }
    translations(path) { return this.db.prepare('SELECT en,zh FROM posts WHERE path=?').get(path); }
    close() { this.db.close(); }
}
//# sourceMappingURL=archive-snapshot.js.map