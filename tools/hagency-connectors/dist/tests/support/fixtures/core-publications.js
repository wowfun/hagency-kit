import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
/** Model a prior explicit archive import, preserving fixture bytes as core evidence. */
export async function snapshotPublications(config, store) {
    const directory = config.feed.directory;
    if (!directory)
        return;
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
        if (entry.isFile() && entry.name.endsWith('.md'))
            store.statement('INSERT OR REPLACE INTO feed_archive_files VALUES(?,?)').run(entry.name, await readFile(join(directory, entry.name)));
    }
}
//# sourceMappingURL=core-publications.js.map