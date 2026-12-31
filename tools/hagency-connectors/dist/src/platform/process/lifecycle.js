import { spawn } from 'node:child_process';
export function stopAgentProcess(child) {
    if (!child.pid)
        return;
    if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        killer.on('error', () => child.kill('SIGKILL'));
        killer.unref();
    }
    else {
        try {
            process.kill(-child.pid, 'SIGKILL');
        }
        catch {
            child.kill('SIGKILL');
        }
    }
}
//# sourceMappingURL=lifecycle.js.map