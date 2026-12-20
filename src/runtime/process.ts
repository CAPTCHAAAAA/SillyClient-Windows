import { spawn, ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { getNodeExe, getNpmCli, logsDir } from './paths';
import { ProcessSupervisor } from './process-supervisor';
import { checkSignal, delay, OperationCancelledError } from './operations';
import { createLineSink, RotatingLog } from './logs';

let serverProcess: ChildProcess | null = null;
const supervisor = new ProcessSupervisor();
const commandControllers = new Set<AbortController>();
const pendingLogs = new Set<Promise<void>>();
const MAX_CAPTURE_LENGTH = 64 * 1024;
const CMD_EXE = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';

function getKnownGitDirs(): string[] {
  const candidates: string[] = [];
  const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const progW6432 = process.env.ProgramW6432 || 'C:\\Program Files';
  const localApp = process.env.LOCALAPPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local') : '');

  candidates.push(
    path.join(progFiles, 'Git', 'cmd'),
    path.join(progW6432, 'Git', 'cmd'),
    path.join(progFilesX86, 'Git', 'cmd'),
  );
  if (localApp) {
    candidates.push(path.join(localApp, 'Programs', 'Git', 'cmd'));
  }
  return candidates;
}

function discoverGitDirs(existingPathEntries: string[]): string[] {
  const hasGit = existingPathEntries.some((entry) => {
    try {
      return fs.existsSync(path.join(entry, 'git.exe'));
    } catch {
      return false;
    }
  });
  if (hasGit) return [];

  const found: string[] = [];
  for (const candidate of getKnownGitDirs()) {
    try {
      if (fs.existsSync(path.join(candidate, 'git.exe'))) {
        if (!existingPathEntries.some((e) => e.toLowerCase() === candidate.toLowerCase())) {
          found.push(candidate);
          break;
        }
      }
    } catch {
      // Ignore directory access errors
    }
  }
  return found;
}

export function buildEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }

  let existingPath = '';
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') {
      if (!existingPath && env[key]) {
        existingPath = env[key];
      }
      delete env[key];
    }
  }
  if (!existingPath) {
    existingPath = process.env.PATH || process.env.Path || '';
  }

  const nodeDir = path.dirname(getNodeExe());
  const pathEntries = existingPath
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);

  const discoveredGit = discoverGitDirs(pathEntries);
  for (const gitDir of discoveredGit) {
    pathEntries.push(gitDir);
  }

  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const system32 = path.join(systemRoot, 'System32');
  if (!pathEntries.some((e) => e.toLowerCase() === system32.toLowerCase())) {
    try {
      if (fs.existsSync(system32)) pathEntries.push(system32);
    } catch {
      // Ignore
    }
  }

  const finalPathEntries = [
    nodeDir,
    ...pathEntries.filter((p) => p.toLowerCase() !== nodeDir.toLowerCase()),
  ];
  env.PATH = finalPathEntries.join(path.delimiter);

  if (!env.npm_config_cache) {
    env.npm_config_cache = path.join(path.dirname(path.dirname(nodeDir)), 'usr', 'npm-cache');
  }
  if (extra) Object.assign(env, extra);
  return env;
}

export function summarizeNpmError(stderr: string, exitCode: number | null): string {
  const lines = (stderr || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^npm (?:ERR!|error)\s*(?:A complete log of this run|Log files were not written|-{2,}|$)/i.test(line))
    .filter((line) => !/^npm (?:ERR!|error)\s+[A-Za-z]:\\/.test(line))
    .filter((line) => !/^npm (?:warn|notice|http|info)\b/i.test(line));

  const codeLine = lines.find((line) => /^npm (?:ERR!|error)\s+code\s+/i.test(line));
  const detailLine = lines.find((line) =>
    /^npm (?:ERR!|error)\s+(?!code\s+|syscall\s+|errno\s+|path\s+|dest\s+)/i.test(line)
  ) || lines.find((line) => /^npm (?:ERR!|error)\s+(?:syscall|errno)\s+/i.test(line));

  const picked = [codeLine, detailLine].filter((v): v is string => Boolean(v));
  if (picked.length > 0) return picked.join(' | ').slice(0, 180);
  if (lines.length > 0) return lines[lines.length - 1].slice(0, 180);
  return `exit ${exitCode ?? 'unknown'}`;
}

export async function runNpmInstall(
  cwd: string,
  onLog: (msg: string, level?: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const lockfile = path.join(cwd, 'package-lock.json');
  if (fs.existsSync(lockfile)) {
    try {
      const lockText = fs.readFileSync(lockfile, 'utf8');
      if (lockText.includes('../..') || lockText.includes('com.sillyclient')) {
        onLog('检测到跨平台/失效依赖锁文件，已重置以确保原生依赖安装', 'info');
        fs.rmSync(lockfile, { force: true });
      }
    } catch {
      // Ignore read/cleanup errors
    }
  }
  for (const orphan of ['.sillyclient-dependencies-pending', '.sillyclient-prebuilt-lib']) {
    const orphanPath = path.join(cwd, orphan);
    if (fs.existsSync(orphanPath)) {
      try { fs.rmSync(orphanPath, { force: true }); } catch {}
    }
  }
  const registries = [
    'https://registry.npmmirror.com',
    'https://registry.npmjs.org',
  ];
  let lastErrorSummary = '';
  for (let regIdx = 0; regIdx < registries.length; regIdx++) {
    const registry = registries[regIdx];
    const maxAttempts = regIdx === 0 ? 2 : 2;
    const args = [
      getNpmCli(), 'install', '--omit=dev',
      '--registry', registry, '--prefer-offline', '--no-fund', '--no-audit',
    ];
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      checkSignal(signal);
      onLog(`npm install (${registry}, ${attempt}/${maxAttempts})`);
      onLog('正在安装依赖（首次安装或迁移约需 1-3 分钟，已下载缓存会自动复用）...', 'info');
      let elapsed = 0;
      let heartbeat: NodeJS.Timeout | null = null;
      const npmLog = (line: string, level?: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (/^npm (?:warn|notice|http|info)/i.test(trimmed)) {
          onLog(trimmed, 'info');
        } else if (/^npm ERR!|^npm error/i.test(trimmed)) {
          onLog(trimmed, 'error');
        } else {
          onLog(trimmed, level);
        }
      };
      try {
        heartbeat = setInterval(() => {
          elapsed += 10;
          onLog(`依赖安装中（已耗时 ${elapsed}s，请耐心等待）...`, 'info');
        }, 10000);
        const result = await runProcess(getNodeExe(), args, {
          cwd, timeout: 600000, signal, onLog: npmLog,
        });
        checkSignal(signal);
        if (result.code === 0) {
          onLog('npm install completed', 'success');
          return;
        }
        lastErrorSummary = summarizeNpmError(result.stderr || '', result.code);
        onLog(`npm install exited (${result.code})`, 'error');
        if (result.stderr) onLog(result.stderr.slice(-500), 'error');
        // 非网络型本地错误（磁盘满/权限/完整性）直接停止，避免盲切源
        if (result.stderr && /npm (?:ERR!|error) code (?:ENOSPC|EACCES|EPERM|EINTEGRITY|EJSONPARSE|ERESOLVE|EBADENGINE)/i.test(result.stderr)) {
          throw new Error(`npm 依赖安装失败（${lastErrorSummary.slice(0, 180)}）`);
        }
      } catch (error: any) {
        checkSignal(signal);
        if (error?.name === 'ProcessTerminationError') throw error;
        if (error instanceof Error && error.message.startsWith('npm 依赖安装失败')) throw error;
        lastErrorSummary = error?.message || String(error);
        onLog(`npm install failed: ${lastErrorSummary}`, 'error');
      } finally {
        if (heartbeat) clearInterval(heartbeat);
      }
      if (attempt < maxAttempts) await delay(2000, signal);
    }
    if (regIdx + 1 < registries.length) {
      onLog(`镜像源 ${registry} 安装失败，自动切换官方源 ${registries[regIdx + 1]}（保留缓存断点续传）...`, 'info');
    }
  }
  throw new Error(`npm install failed across configured registries${lastErrorSummary ? `: ${lastErrorSummary.slice(0, 180)}` : ''}`);
}

export function resolveGitBridgeDir(): string | null {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'git-bridge') : '',
    path.join(__dirname, '..', '..', 'resources', 'git-bridge'),
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'git-bridge-preload.cjs'))) {
        return dir;
      }
    } catch {
      // Ignore directory access errors
    }
  }
  return null;
}

export function applyGitBridgeEnv(env: Record<string, string>, bridgeDir = resolveGitBridgeDir()): Record<string, string> {
  if (!bridgeDir) return env;
  const preloadFile = path.join(bridgeDir, 'git-bridge-preload.cjs');
  if (!fs.existsSync(preloadFile)) return env;
  env.SILLYCLIENT_GIT_BRIDGE_DIR = bridgeDir;
  env.SILLYTAVERN_GIT_BRIDGE_DIR = bridgeDir;
  if (env.SILLYTAVERN_GIT_HAS_SYSTEM === undefined) {
    const pathEntries = (env.PATH || '')
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean);
    const hasGit = pathEntries.some((entry) => {
      try {
        return fs.existsSync(path.join(entry, 'git.exe'));
      } catch {
        return false;
      }
    });
    env.SILLYTAVERN_GIT_HAS_SYSTEM = hasGit ? '1' : '0';
  }
  const normalizedPreload = preloadFile.replace(/\\/g, '/');
  const requireFlag = `--require="${normalizedPreload}"`;
  const existingOptions = (env.NODE_OPTIONS || '').trim();
  if (!existingOptions.includes(normalizedPreload)) {
    env.NODE_OPTIONS = existingOptions ? `${existingOptions} ${requireFlag}` : requireFlag;
  }
  return env;
}

export function applyNodeMemoryLimitEnv(
  env: Record<string, string>,
  maxOldSpaceSizeMb?: number,
): Record<string, string> {
  if (
    typeof maxOldSpaceSizeMb === 'number'
    && Number.isInteger(maxOldSpaceSizeMb)
    && maxOldSpaceSizeMb >= 512
    && maxOldSpaceSizeMb <= 16384
  ) {
    const cleaned = (env.NODE_OPTIONS || '')
      .replace(/(?:^|\s)--max-old-space-size=\d+\b/g, '')
      .trim();
    const memoryFlag = `--max-old-space-size=${maxOldSpaceSizeMb}`;
    env.NODE_OPTIONS = cleaned ? `${cleaned} ${memoryFlag}` : memoryFlag;
  }
  return env;
}

export function startServer(
  serverDir: string,
  instanceId: string,
  port: number,
  onLog: (msg: string, level?: string) => void,
  onExit?: (code: number | null) => void,
  options: { args?: string[]; operationId?: string; maxOldSpaceSizeMb?: number } = {},
): ChildProcess {
  if (serverProcess && supervisor.owns(serverProcess)) throw new Error('Previous server is still running');
  onLog(`Starting server (port ${port})`);
  const serverEnv = applyGitBridgeEnv(
    applyNodeMemoryLimitEnv(
      buildEnv({
        NODE_ENV: 'production',
        AUTO_LAUNCH: 'false',
        NO_BROWSER: 'true',
        SILLYTAVERN_GIT_BACKEND: process.env.SILLYTAVERN_GIT_BACKEND || 'auto',
      }),
      options.maxOldSpaceSizeMb,
    ),
  );
  // Direct invocation leaves takeover scripts untouched and owns the real Node PID.
  const child = spawn(getNodeExe(), ['server.js', ...(options.args || ['--port', String(port)])], {
    cwd: serverDir,
    env: serverEnv,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProcess = child;
  supervisor.track(child, serverDir, { instanceId, operationId: options.operationId });
  const diskLog = new RotatingLog(path.join(logsDir, `${instanceId}.log`),
    (error) => onLog(`Cannot write server log: ${error.message}`, 'error'));
  const stdout = createLineSink((line) => onLog(line));
  const stderr = createLineSink((line) => onLog(line, 'error'));
  child.stdout?.on('data', (data: Buffer) => { diskLog.write(data); stdout.write(data); });
  child.stderr?.on('data', (data: Buffer) => { diskLog.write(data); stderr.write(data); });
  child.stdout?.on('error', (error) => onLog(`Server output failed: ${error.message}`, 'error'));
  child.stderr?.on('error', (error) => onLog(`Server error output failed: ${error.message}`, 'error'));
  child.once('error', (error) => onLog(`Server spawn failed: ${error.message}`, 'error'));
  child.once('close', (code) => {
    stdout.end();
    stderr.end();
    const closing = diskLog.end();
    pendingLogs.add(closing);
    closing.finally(() => pendingLogs.delete(closing)).catch(() => undefined);
    onLog(`Server exited (code=${code})`, code === 0 ? 'success' : 'error');
    if (serverProcess === child) {
      serverProcess = null;
      onExit?.(code);
    }
  });
  return child;
}

export async function stopServer(): Promise<void> {
  const child = serverProcess;
  if (!child) return;
  await supervisor.stop(child);
  if (serverProcess === child) serverProcess = null;
  await Promise.all(pendingLogs);
}

export async function stopServerForDirectory(directory: string): Promise<void> {
  await supervisor.stopDirectory(directory);
  await Promise.all(pendingLogs);
}

export async function stopAllProcesses(): Promise<void> {
  for (const controller of commandControllers) controller.abort();
  await supervisor.stopAll();
  await Promise.all(pendingLogs);
}

export function activeProcessDirectories(): string[] {
  return supervisor.activeDirectories();
}

export async function sendCommand(
  text: string,
  cwd: string,
  onLog: (msg: string, level?: string) => void,
): Promise<void> {
  const controller = new AbortController();
  commandControllers.add(controller);
  try {
    const result = await runProcess(CMD_EXE, ['/d', '/s', '/c', text], {
      cwd, timeout: 30000, signal: controller.signal, onLog,
    });
    onLog(`Command completed (code=${result.code})`, result.code === 0 ? 'success' : 'error');
  } catch (error: any) {
    onLog(`Command failed: ${error.message}`, 'error');
  } finally {
    commandControllers.delete(controller);
  }
}

export function isServerRunning(): boolean {
  return serverProcess !== null && supervisor.owns(serverProcess);
}

/** Output capture and live line buffers have fixed upper bounds. */
export function runProcess(
  cmd: string,
  args: string[],
  options: {
    cwd?: string;
    timeout?: number;
    signal?: AbortSignal;
    onLog?: (msg: string, level?: string) => void;
  },
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  checkSignal(options.signal);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: buildEnv(),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    supervisor.track(child, options.cwd || process.cwd());
    let stdout = '';
    let stderr = '';
    let failure: Error | null = null;
    let settled = false;
    let stopping: Promise<void> | null = null;
    const outLines = createLineSink((line) => options.onLog?.(line));
    const errLines = createLineSink((line) => options.onLog?.(line, 'error'));
    const stop = (error: Error) => {
      if (stopping) return;
      failure = error;
      stopping = supervisor.stop(child);
      stopping.catch((stopError) => {
        failure = stopError;
        finish(null);
      });
    };
    const abort = () => stop(new OperationCancelledError());
    const timer = options.timeout
      ? setTimeout(() => stop(new Error(`Process timeout (${options.timeout}ms)`)), options.timeout)
      : null;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      outLines.end();
      errLines.end();
      if (failure) reject(failure);
      else resolve({ stdout, stderr, code });
    };
    child.stdout?.on('data', (data: Buffer) => {
      stdout = (stdout + data.toString()).slice(-MAX_CAPTURE_LENGTH);
      outLines.write(data);
    });
    child.stderr?.on('data', (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-MAX_CAPTURE_LENGTH);
      errLines.write(data);
    });
    child.stdout?.on('error', (error) => stop(error));
    child.stderr?.on('error', (error) => stop(error));
    child.once('close', finish);
    child.once('error', (error) => {
      failure = error;
      if (!child.pid) finish(null);
      else stop(error);
    });
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
  });
}
