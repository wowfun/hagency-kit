import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { packageRoot } from '../platform/resources.js';
const directory = join(packageRoot, 'skills/connectors-report');
const skills = new Map();
async function readSkill(path) {
    let pending = skills.get(path);
    if (!pending) {
        pending = readFile(join(directory, path), 'utf8').catch(error => {
            skills.delete(path);
            if (error.code === 'ENOENT')
                throw new Error('MANUAL_ACTION: Restore the required report skill from this repository: ' + join(directory, path));
            throw error;
        });
        skills.set(path, pending);
    }
    return pending;
}
export async function reportSkill(sources) {
    const base = await readSkill('SKILL.md');
    return new Set(sources).has('hackernews') ? base + '\n\n' + await readSkill('hackernews.md') : base;
}
export async function reportTaskSkill(task) {
    if (task !== 'transcript' && task !== 'relations')
        throw new Error('Unknown fixed report task');
    return readSkill(task + '.md');
}
//# sourceMappingURL=instructions.js.map