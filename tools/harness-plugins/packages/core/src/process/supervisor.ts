import { createHash, randomUUID } from 'node:crypto';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, win32 } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import type { ResolvedRuntime } from '../types.js';
import {
  detectHostEnvironment,
  windowsToWslPath,
  wslToWindowsPath,
  type HostEnvironment,
} from '../wsl/interop.js';

const execFileAsync = promisify(execFile);

const DEFAULT_STDERR_TAIL_BYTES = 16 * 1024;
const DEFAULT_EOF_GRACE_MS = 2_000;
const DEFAULT_TERM_GRACE_MS = 2_000;

export interface ProcessExitOutcome {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderrTail: string;
}

export interface SupervisedProcessSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly targetRuntime: ResolvedRuntime;
  readonly ledgerDir?: string;
  readonly eofGraceMs?: number;
  readonly termGraceMs?: number;
  readonly stderrTailBytes?: number;
  readonly hostEnv?: HostEnvironment;
}

export interface SupervisedProcess {
  readonly pid: number | undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly exited: Promise<ProcessExitOutcome>;
  getStderrTail(): string;
  dispose(options?: { readonly fast?: boolean }): Promise<void>;
}

interface LedgerRecord {
  readonly pid: number;
  readonly pgid: number;
  readonly targetRuntime: ResolvedRuntime;
  readonly procStartToken?: string;
  readonly daemonPid?: number;
  readonly daemonStartToken?: string;
  readonly createdAt: number;
}

export function readLinuxProcStartToken(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen < 0) return undefined;
    const fields = stat.slice(closeParen + 2).split(' ');
    return fields[19];
  } catch {
    return undefined;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function hasPosixProcessGroup(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function isOwningDaemonStillLive(record: Partial<LedgerRecord>): boolean {
  if (typeof record.daemonPid !== 'number' || record.daemonPid <= 0) return false;
  if (record.daemonPid === process.pid) return true;
  if (process.platform === 'linux' && typeof record.daemonStartToken === 'string') {
    return readLinuxProcStartToken(record.daemonPid) === record.daemonStartToken;
  }
  return isAlive(record.daemonPid);
}

function writeLedgerRecord(ledgerDir: string, record: LedgerRecord): string | undefined {
  try {
    mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
    const targetFile = join(ledgerDir, `${record.pid}.json`);
    const tmpFile = `${targetFile}.tmp-${process.pid}`;
    writeFileSync(tmpFile, JSON.stringify(record), { mode: 0o600 });
    renameSync(tmpFile, targetFile);
    return targetFile;
  } catch {
    return undefined;
  }
}

function removeLedgerFile(filePath: string | undefined): void {
  if (!filePath) return;
  try {
    rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup
  }
}

export function sweepOrphanedProcesses(ledgerDir: string): void {
  if (!existsSync(ledgerDir)) return;
  let files: string[];
  try {
    files = readdirSync(ledgerDir);
  } catch {
    return;
  }
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const fullPath = join(ledgerDir, file);
    let keepRecord = false;
    try {
      const record = JSON.parse(readFileSync(fullPath, 'utf8')) as Partial<LedgerRecord>;
      if (isOwningDaemonStillLive(record)) {
        keepRecord = true;
        continue;
      }
      if (
        process.platform === 'linux' &&
        typeof record.pid === 'number' &&
        record.pid > 0 &&
        typeof record.pgid === 'number' &&
        typeof record.procStartToken === 'string' &&
        record.procStartToken.length > 0
      ) {
        const currentToken = readLinuxProcStartToken(record.pid);
        if (currentToken === record.procStartToken || currentToken === undefined) {
          // Only signal `-pgid` when `pid` is either dead (`currentToken === undefined`, no recycled
          // leader) OR still matches our recorded `procStartToken`!
          if (currentToken === undefined) {
            // Leader exited; check if surviving grandchildren still occupy `-pgid` without a recycled leader.
            if (hasPosixProcessGroup(record.pgid)) {
              try {
                process.kill(-record.pgid, 'SIGKILL');
              } catch {}
            }
          } else {
            try {
              process.kill(-record.pgid, 'SIGKILL');
            } catch {}
          }
          if (hasPosixProcessGroup(record.pgid) && currentToken === record.procStartToken) {
            keepRecord = true;
          }
        }
      }
    } catch {
      // Malformed record -> remove
    } finally {
      if (!keepRecord) {
        removeLedgerFile(fullPath);
      }
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitWithTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<{ done: true; value: T } | { done: false }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ done: true as const, value })),
      new Promise<{ done: false }>((resolve) => {
        timer = setTimeout(() => resolve({ done: false }), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function raceStartupHandshake<T>(options: {
  readonly label: string;
  readonly proc: SupervisedProcess;
  readonly timeoutMs: number;
  readonly startupSignal?: AbortSignal;
  readonly onCleanupClose: () => void;
  readonly handshakeFn: () => Promise<T>;
}): Promise<T> {
  const { label, proc, timeoutMs, startupSignal, onCleanupClose, handshakeFn } = options;
  let startupTimer: NodeJS.Timeout | undefined;
  let cleanupAbort: (() => void) | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    startupTimer = setTimeout(() => {
      reject(new Error(`${label} timed out during startup handshake after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  const abortPromise = new Promise<never>((_resolve, reject) => {
    if (!startupSignal) return;
    const onAbort = (): void => {
      reject(new Error(`${label} session startup aborted by caller`));
    };
    if (startupSignal.aborted) {
      onAbort();
    } else {
      startupSignal.addEventListener('abort', onAbort, { once: true });
      cleanupAbort = () => startupSignal.removeEventListener('abort', onAbort);
    }
  });

  const earlyExitPromise = proc.exited.then((outcome) => {
    throw new Error(
      `${label} exited during startup (code=${outcome.exitCode}, signal=${outcome.signal})${
        outcome.stderrTail ? `: ${outcome.stderrTail}` : ''
      }`,
    );
  });
  earlyExitPromise.catch(() => {});

  try {
    return await Promise.race([handshakeFn(), earlyExitPromise, timeoutPromise, abortPromise]);
  } catch (err) {
    if (!startupSignal?.aborted) {
      await waitWithTimeout(proc.exited.catch(() => undefined), 300);
    }
    const stderrTail = proc.getStderrTail();
    onCleanupClose();
    await proc.dispose({ fast: true }).catch(() => {});
    const baseMsg = err instanceof Error ? err.message : String(err);
    if (stderrTail && !baseMsg.includes(stderrTail)) {
      throw new Error(`${baseMsg} (stderr: ${stderrTail})`);
    }
    throw err;
  } finally {
    if (startupTimer) clearTimeout(startupTimer);
    cleanupAbort?.();
  }
}

export async function awaitCancelSettleOrDispose(options: {
  readonly turnSettlementPromise: Promise<boolean>;
  readonly proc: SupervisedProcess;
  readonly graceMs?: number;
  readonly onForceClose: () => void;
}): Promise<boolean> {
  const { turnSettlementPromise, proc, graceMs = 1_500, onForceClose } = options;
  let timer: NodeJS.Timeout | undefined;
  let settledCleanly = false;
  try {
    settledCleanly = await Promise.race([
      turnSettlementPromise,
      proc.exited.then(() => false).catch(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), graceMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!settledCleanly) {
    onForceClose();
    await proc.dispose({ fast: true }).catch(() => {});
  }
  return settledCleanly;
}

export function quoteWinCmdExecutable(cmdPath: string): string {
  if (/[\r\n\0"&|<>^%]/.test(cmdPath)) {
    throw new Error(`Unsafe characters in Windows .cmd/.bat executable path: ${cmdPath}`);
  }
  return `"${cmdPath}"`;
}

function escapeWinCmdArgument(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error('Refusing to pass newline or NUL byte to Windows cmd.exe shim');
  }
  if (/^[a-zA-Z0-9_./:=\\-]+$/.test(arg)) {
    return arg;
  }
  let quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  quoted = quoted.replace(/[()!^"<>&|%]/g, '^$&');
  return quoted;
}

export function resolveWslCmdExePath(hostEnv: HostEnvironment): string | undefined {
  if (process.env.COMSPEC) {
    const mapped = windowsToWslPath(process.env.COMSPEC, hostEnv);
    if (existsSync(mapped)) return mapped;
  }
  const standard = `${hostEnv.windowsMountRoot}/c/Windows/System32/cmd.exe`;
  if (existsSync(standard)) return standard;
  return undefined;
}

const NPM_SHIM_BOILERPLATE = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
];

function isRegularFileSync(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Unwraps standard Windows npm `.cmd` shims that strictly forward to a native `.exe`
 * (`"%dp0%\...\foo.exe" %*`) so `win32` launches the target `.exe` directly without
 * spawning an intermediate `cmd.exe` shell.
 */
export function unwrapWindowsCmdShim(
  shimPath: string,
): { readonly command: string; readonly prefixArgs: readonly string[] } | undefined {
  if (process.platform !== 'win32') return undefined;
  if (extname(shimPath).toLowerCase() !== '.cmd') return undefined;
  let content: string;
  try {
    content = readFileSync(shimPath, 'utf8');
  } catch {
    return undefined;
  }
  const lines = content.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === NPM_SHIM_BOILERPLATE.length + 1) {
    const headerMatches = NPM_SHIM_BOILERPLATE.every((exp, i) => lines[i] === exp);
    if (headerMatches) {
      const m = /^"%dp0%\\([^"%]+\.exe)" +%\*$/.exec(lines[lines.length - 1]!);
      if (m?.[1]) {
        const exePath = win32.join(dirname(shimPath), m[1]);
        if (isRegularFileSync(exePath)) {
          return { command: exePath, prefixArgs: [] };
        }
      }
    }
  }
  return undefined;
}

const WIN32_JOB_RUNNER_CS = `
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

class Program {
  const uint CREATE_SUSPENDED = 0x00000004;
  const uint CREATE_NO_WINDOW = 0x08000000;
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  const uint SYNCHRONIZE = 0x00100000;
  const uint INFINITE = 0xFFFFFFFF;

  [StructLayout(LayoutKind.Sequential)]
  struct STARTUPINFO {
    public int cb;
    public IntPtr lpReserved, lpDesktop, lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread;
    public int dwProcessId, dwThreadId;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr g, h, i, j;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObject(IntPtr attr, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr hJob, int cls, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int len);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProc);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr hJob, uint code);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcess(string app, StringBuilder cmdLine, IntPtr pAttr, IntPtr tAttr, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr hThread);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr hProc, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr GetStdHandle(int nStdHandle);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr h);

  static string QuoteArg(string arg) {
    if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\\t', '"' }) < 0) return arg;
    var sb = new StringBuilder();
    sb.Append('"');
    int bs = 0;
    foreach (char c in arg) {
      if (c == '\\\\') { bs++; }
      else if (c == '"') { sb.Append('\\\\', bs * 2 + 1); sb.Append('"'); bs = 0; }
      else { if (bs > 0) { sb.Append('\\\\', bs); bs = 0; } sb.Append(c); }
    }
    if (bs > 0) sb.Append('\\\\', bs * 2);
    sb.Append('"');
    return sb.ToString();
  }

  static int Main(string[] args) {
    if (args.Length < 3) return 126;
    int parentPid = int.Parse(args[0]);
    bool verbatim = args[1] == "1";
    string exe = args[2];
    var cmd = new StringBuilder();
    cmd.Append(QuoteArg(exe));
    if (verbatim) {
      for (int i = 3; i < args.Length; i++) cmd.Append(' ').Append(args[i]);
    } else {
      for (int i = 3; i < args.Length; i++) cmd.Append(' ').Append(QuoteArg(args[i]));
    }

    IntPtr hJob = CreateJobObject(IntPtr.Zero, null);
    if (hJob == IntPtr.Zero) return 124;
    var limitInfo = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    limitInfo.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(hJob, 9, ref limitInfo, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));

    if (parentPid > 0) {
      IntPtr hParent = OpenProcess(SYNCHRONIZE, false, parentPid);
      if (hParent != IntPtr.Zero) {
        var watcher = new Thread(() => {
          WaitForSingleObject(hParent, INFINITE);
          TerminateJobObject(hJob, 1);
          Environment.Exit(1);
        }) { IsBackground = true };
        watcher.Start();
      }
    }

    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.dwFlags = 0x00000100;
    si.hStdInput = GetStdHandle(-10);
    si.hStdOutput = GetStdHandle(-11);
    si.hStdError = GetStdHandle(-12);

    PROCESS_INFORMATION pi;
    if (!CreateProcess(null, cmd, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, null, ref si, out pi)) {
      CloseHandle(hJob);
      return 127;
    }
    if (!AssignProcessToJobObject(hJob, pi.hProcess)) {
      TerminateJobObject(hJob, 1);
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
      CloseHandle(hJob);
      return 125;
    }
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    WaitForSingleObject(pi.hProcess, INFINITE);
    uint exitCode = 0;
    GetExitCodeProcess(pi.hProcess, out exitCode);
    CloseHandle(pi.hProcess);
    TerminateJobObject(hJob, 1);
    CloseHandle(hJob);
    return (int)exitCode;
  }
}
`;

let cachedWin32JobRunnerPath: string | null | undefined;

function ensureWin32JobRunnerExe(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  if (cachedWin32JobRunnerPath !== undefined) {
    return cachedWin32JobRunnerPath ?? undefined;
  }

  const hash = createHash('sha256').update(WIN32_JOB_RUNNER_CS).digest('hex').slice(0, 16);
  const helperDir = join(tmpdir(), 'hagency-win32-helpers');
  const exePath = join(helperDir, `job-runner-${hash}.exe`);
  if (isRegularFileSync(exePath)) {
    cachedWin32JobRunnerPath = exePath;
    return exePath;
  }

  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const cscCandidates = [
    win32.join(sysRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    win32.join(sysRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  const cscExe = cscCandidates.find((p) => isRegularFileSync(p));
  if (!cscExe) {
    cachedWin32JobRunnerPath = null;
    return undefined;
  }

  const uid = `${process.pid}-${randomUUID().slice(0, 8)}`;
  const tmpCs = join(helperDir, `job-runner-${uid}.cs`);
  const tmpExe = join(helperDir, `job-runner-${uid}.exe`);
  try {
    mkdirSync(helperDir, { recursive: true });
    writeFileSync(tmpCs, WIN32_JOB_RUNNER_CS, 'utf8');
    execFileSync(cscExe, ['/nologo', '/optimize+', `/out:${tmpExe}`, tmpCs], {
      stdio: 'ignore',
      timeout: 10_000,
      windowsHide: true,
    });
    if (!isRegularFileSync(exePath)) {
      try {
        renameSync(tmpExe, exePath);
      } catch {
        // Another concurrent worker may have published `exePath` first
      }
    }
    if (isRegularFileSync(exePath)) {
      cachedWin32JobRunnerPath = exePath;
      return exePath;
    }
  } catch {
    // Fall back gracefully if compilation fails in locked-down environments
  } finally {
    rmSync(tmpCs, { force: true });
    rmSync(tmpExe, { force: true });
  }

  cachedWin32JobRunnerPath = null;
  return undefined;
}

async function killLiveNativeWindowsTreeAsync(win32Pid: number): Promise<void> {
  if (process.platform !== 'win32') return;
  try {
    await execFileAsync('taskkill.exe', ['/PID', String(win32Pid), '/T', '/F'], {
      timeout: 3_000,
      windowsHide: true,
    });
  } catch {
    // Process already exited
  }
}

export function spawnSupervisedProcess(spec: SupervisedProcessSpec): SupervisedProcess {
  const hostEnv = spec.hostEnv ?? detectHostEnvironment();
  const usePosixProcessGroup = hostEnv.platform !== 'win32';
  const maxStderrBytes = spec.stderrTailBytes ?? DEFAULT_STDERR_TAIL_BYTES;
  const eofGraceMs = spec.eofGraceMs ?? DEFAULT_EOF_GRACE_MS;
  const termGraceMs = spec.termGraceMs ?? DEFAULT_TERM_GRACE_MS;

  let effectiveCommand = spec.command;
  let effectiveArgs = [...spec.args];

  if (hostEnv.platform === 'win32' && /\.(cmd|bat)$/i.test(effectiveCommand)) {
    const unwrapped = unwrapWindowsCmdShim(effectiveCommand);
    if (unwrapped) {
      effectiveCommand = unwrapped.command;
      effectiveArgs = [...unwrapped.prefixArgs, ...effectiveArgs];
    }
  }

  let launchCommand = effectiveCommand;
  let launchArgs = [...effectiveArgs];
  let windowsVerbatimArguments = false;
  let launchedViaWin32JobRunner = false;

  if (/\.(cmd|bat)$/i.test(effectiveCommand)) {
    if (hostEnv.platform === 'win32') {
      launchCommand = process.env.ComSpec || 'cmd.exe';
      const inner = [
        quoteWinCmdExecutable(effectiveCommand),
        ...effectiveArgs.map((a) => escapeWinCmdArgument(a)),
      ].join(' ');
      launchArgs = ['/d', '/s', '/c', `"${inner}"`];
      windowsVerbatimArguments = true;
    } else if (hostEnv.isWsl) {
      const wslCmdExe = resolveWslCmdExePath(hostEnv);
      if (wslCmdExe) {
        const winCmdTarget = wslToWindowsPath(effectiveCommand, hostEnv);
        if (/[\r\n\0"&|<>^%]/.test(winCmdTarget)) {
          throw new Error(`Unsafe characters in Windows .cmd/.bat executable path: ${winCmdTarget}`);
        }
        for (const a of effectiveArgs) {
          if (/[\r\n\0"&|<>^%!]/.test(a)) {
            throw new Error(`Unsafe cmd.exe metacharacter in WSL .cmd/.bat argument: ${a}`);
          }
        }
        launchCommand = wslCmdExe;
        launchArgs = ['/d', '/c', 'call', winCmdTarget, ...effectiveArgs];
      }
    }
  }

  if (hostEnv.platform === 'win32') {
    const jobRunnerExe = ensureWin32JobRunnerExe();
    if (jobRunnerExe) {
      const targetExe = launchCommand;
      const targetArgs = launchArgs;
      launchCommand = jobRunnerExe;
      launchArgs = [
        String(process.pid),
        windowsVerbatimArguments ? '1' : '0',
        targetExe,
        ...targetArgs,
      ];
      windowsVerbatimArguments = false;
      launchedViaWin32JobRunner = true;
    }
  }

  const spawnedAtMs = Date.now();
  const child: ChildProcess = spawn(launchCommand, launchArgs, {
    cwd: spec.cwd,
    env: { ...spec.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: usePosixProcessGroup,
    windowsHide: true,
    windowsVerbatimArguments,
  });

  if (!child.stdin || !child.stdout || !child.stderr) {
    throw new Error(`Failed to open stdio pipes for command: ${spec.command}`);
  }

  let stderrBuf: Buffer = Buffer.alloc(0);
  child.stderr.on('data', (chunk: Buffer | string) => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (stderrBuf.length + buf.length <= maxStderrBytes) {
      stderrBuf = Buffer.concat([stderrBuf, buf]);
    } else if (buf.length >= maxStderrBytes) {
      stderrBuf = buf.subarray(buf.length - maxStderrBytes);
    } else {
      const keep = maxStderrBytes - buf.length;
      stderrBuf = Buffer.concat([stderrBuf.subarray(stderrBuf.length - keep), buf]);
    }
  });

  const stderrClosed = new Promise<void>((resolve) => {
    child.stderr!.once('close', () => resolve());
    child.stderr!.once('end', () => resolve());
    child.stderr!.once('error', () => resolve());
  });

  child.stdin.on('error', () => {});
  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});

  const procStartToken = child.pid ? readLinuxProcStartToken(child.pid) : undefined;
  const daemonStartToken = readLinuxProcStartToken(process.pid);
  const ledgerFile =
    spec.ledgerDir && child.pid && procStartToken
      ? writeLedgerRecord(spec.ledgerDir, {
          pid: child.pid,
          pgid: child.pid,
          targetRuntime: spec.targetRuntime,
          procStartToken,
          daemonPid: process.pid,
          ...(daemonStartToken ? { daemonStartToken } : {}),
          createdAt: spawnedAtMs,
        })
      : undefined;

  let directChildExited = false;
  let posixGroupKnownEmpty = false;

  const isOwnedDirectPid = (pid: number): boolean => {
    if (directChildExited) return false;
    if (procStartToken !== undefined) {
      return readLinuxProcStartToken(pid) === procStartToken;
    }
    return isAlive(pid);
  };

  const isOwnedPosixGroupAlive = (pgid: number): boolean => {
    if (posixGroupKnownEmpty) return false;
    if (procStartToken !== undefined) {
      const liveLeaderToken = readLinuxProcStartToken(pgid);
      if (liveLeaderToken !== undefined && liveLeaderToken !== procStartToken) {
        posixGroupKnownEmpty = true;
        return false;
      }
    }
    if (hasPosixProcessGroup(pgid)) {
      return true;
    }
    if (isOwnedDirectPid(pgid)) {
      return true;
    }
    posixGroupKnownEmpty = true;
    return false;
  };

  const exited = new Promise<ProcessExitOutcome>((resolve, reject) => {
    child.once('error', (err) => {
      directChildExited = true;
      posixGroupKnownEmpty = true;
      removeLedgerFile(ledgerFile);
      reject(err);
    });
    child.once('close', (code, signal) => {
      directChildExited = true;
      if (usePosixProcessGroup && child.pid && !hasPosixProcessGroup(child.pid)) {
        posixGroupKnownEmpty = true;
      }
      void waitWithTimeout(stderrClosed, 1_000).finally(() => {
        if (!usePosixProcessGroup || posixGroupKnownEmpty) {
          removeLedgerFile(ledgerFile);
        }
        resolve({
          exitCode: code,
          signal,
          stderrTail: stderrBuf.toString('utf8').trim(),
        });
      });
    });
  });

  exited.catch(() => {});

  let disposePromise: Promise<void> | undefined;

  const reapPosixGroup = async (pgid: number, graceMs: number): Promise<void> => {
    if (!isOwnedPosixGroupAlive(pgid)) return;

    try {
      process.kill(-pgid, 'SIGTERM');
    } catch {
      if (!isOwnedDirectPid(pgid)) return;
      try {
        process.kill(pgid, 'SIGTERM');
      } catch {
        return;
      }
    }

    const waitDeadline = Date.now() + graceMs;
    while (Date.now() < waitDeadline) {
      if (!isOwnedPosixGroupAlive(pgid)) return;
      await sleep(20);
    }

    const killDeadline = Date.now() + 2_000;
    while (Date.now() < killDeadline) {
      if (!isOwnedPosixGroupAlive(pgid)) break;
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ESRCH' && isOwnedDirectPid(pgid)) {
          try {
            process.kill(pgid, 'SIGKILL');
          } catch {}
        }
        break;
      }
      await sleep(20);
    }
  };

  const dispose = (disposeOpts?: { readonly fast?: boolean }): Promise<void> => {
    if (disposePromise) return disposePromise;
    const effectiveEofGrace = disposeOpts?.fast ? Math.min(eofGraceMs, 100) : eofGraceMs;
    const effectiveTermGrace = disposeOpts?.fast ? Math.min(termGraceMs, 250) : termGraceMs;
    disposePromise = (async () => {
      try {
        child.stdin?.end();
      } catch {
        // Ignore already closed stdin
      }

      const pid = child.pid;
      const tier1 = await waitWithTimeout(exited.catch(() => undefined), effectiveEofGrace);

      if (pid) {
        if (usePosixProcessGroup) {
          await reapPosixGroup(
            pid,
            tier1.done ? Math.min(effectiveTermGrace, 200) : effectiveTermGrace,
          );
          if (!isOwnedPosixGroupAlive(pid)) {
            removeLedgerFile(ledgerFile);
          }
        } else if (launchedViaWin32JobRunner) {
          // When `tier1.done`, `win32-job-runner` has already called `TerminateJobObject` on exit.
          // When `!tier1.done`, killing `win32-job-runner` closes the last handle to `hJob` in the
          // NT kernel (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), synchronously terminating all descendants!
          if (!directChildExited) {
            try {
              child.kill('SIGKILL');
            } catch {}
          }
        } else if (!directChildExited) {
          await killLiveNativeWindowsTreeAsync(pid);
          try {
            child.kill('SIGKILL');
          } catch {}
        }
      }

      child.stdout?.destroy();
      child.stderr?.destroy();

      await waitWithTimeout(exited.catch(() => undefined), 1_500);
      if (!usePosixProcessGroup || !pid || !isOwnedPosixGroupAlive(pid)) {
        removeLedgerFile(ledgerFile);
      }
    })();
    return disposePromise;
  };

  return {
    pid: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    exited,
    getStderrTail: () => stderrBuf.toString('utf8').trim(),
    dispose,
  };
}
