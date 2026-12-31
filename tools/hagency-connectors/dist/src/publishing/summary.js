import { gitRecords } from '../platform/git.js';
const previewLimit = 100;
export async function changeSummary(root, base, tree, target, signal) {
    const changes = [];
    let changeCount = 0, action;
    await gitRecords(['diff', '--name-status', '--no-renames', '-z', base, tree, '--', target.managedPrefix, ...target.auxiliaryFiles], root, record => {
        if (!action) {
            action = record;
            return;
        }
        if (changeCount < previewLimit)
            changes.push({ path: record, action: action === 'D' ? 'delete' : action === 'A' ? 'add' : 'update' });
        changeCount++;
        action = undefined;
    }, signal);
    return { changes, changeCount };
}
export async function statusSummary(root) {
    const lines = [];
    let statusCount = 0;
    // Disable rename detection so each NUL record describes exactly one path.
    await gitRecords(['status', '--porcelain=v1', '--no-renames', '--untracked-files=all', '-z'], root, record => {
        if (statusCount < previewLimit)
            lines.push(record.slice(0, 3) + JSON.stringify(record.slice(3)));
        statusCount++;
    });
    return { status: lines.join('\n'), statusCount };
}
//# sourceMappingURL=summary.js.map