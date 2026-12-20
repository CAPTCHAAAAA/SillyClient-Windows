const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');

function loadTsModule(relPath, mocks = {}) {
  const fullPath = path.join(ROOT, relPath);
  const source = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: fullPath,
  }).outputText;
  const mod = { exports: {} };
  const localRequire = (spec) => {
    if (Object.prototype.hasOwnProperty.call(mocks, spec)) return mocks[spec];
    if (spec.startsWith('.')) {
      const base = path.resolve(path.dirname(fullPath), spec);
      for (const candidate of [`${base}.ts`, path.join(base, 'index.ts')]) {
        if (fs.existsSync(candidate)) {
          return loadTsModule(path.relative(ROOT, candidate), mocks);
        }
      }
    }
    return require(spec);
  };
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', transpiled);
  fn(localRequire, mod, mod.exports, fullPath, path.dirname(fullPath));
  return mod.exports;
}

test('renameWithRetries recovers from transient EPERM/EBUSY and preserves code on exhaustion (#28)', async () => {
  const utils = loadTsModule('src/runtime/utils.ts', { electron: { net: {} } });
  let attempts = 0;
  await utils.renameWithRetries('a', 'b', {
    retryDelaysMs: [1, 1, 1],
    renameImpl: async () => {
      attempts += 1;
      if (attempts < 3) {
        const err = new Error('EPERM: operation not permitted');
        err.code = 'EPERM';
        throw err;
      }
    },
  });
  assert.equal(attempts, 3);

  await assert.rejects(
    () => utils.renameWithRetries('a', 'b', {
      retryDelaysMs: [1, 1],
      contextLabel: '展平解压目录',
      renameImpl: async () => {
        const err = new Error('EPERM: busy');
        err.code = 'EPERM';
        throw err;
      },
    }),
    (err) => err.code === 'EPERM' && /展平解压目录失败（EPERM）/.test(err.message),
  );
});

test('mkdirWithRetries surfaces actionable Chinese guidance while preserving EPERM code (#30)', async () => {
  const utils = loadTsModule('src/runtime/utils.ts', { electron: { net: {} } });
  await assert.rejects(
    () => utils.mkdirWithRetries('C:\\Program Files\\Blocked', {
      recursive: true,
      retryDelaysMs: [1],
      mkdirImpl: async () => {
        const err = new Error('EPERM: operation not permitted, mkdir');
        err.code = 'EPERM';
        throw err;
      },
    }),
    (err) => err.code === 'EPERM' && /受控文件夹访问/.test(err.message),
  );
});

test('serverLaunchArguments validates maxOldSpaceSizeMb and applyNodeMemoryLimitEnv composes with git-bridge', () => {
  const workflow = loadTsModule('src/provision-workflow.ts', {
    electron: { app: { getPath: () => os.tmpdir() }, net: {} },
  });
  assert.doesNotThrow(() => workflow.serverLaunchArguments(8000, { maxOldSpaceSizeMb: 0 }));
  assert.doesNotThrow(() => workflow.serverLaunchArguments(8000, { maxOldSpaceSizeMb: 4096 }));
  assert.doesNotThrow(() => workflow.serverLaunchArguments(8000, { maxOldSpaceSizeMb: 16384 }));
  assert.throws(() => workflow.serverLaunchArguments(8000, { maxOldSpaceSizeMb: 256 }), /Invalid maxOldSpaceSizeMb/);
  assert.throws(() => workflow.serverLaunchArguments(8000, { maxOldSpaceSizeMb: 32768 }), /Invalid maxOldSpaceSizeMb/);
  assert.throws(() => workflow.serverLaunchArguments(8000, { maxOldSpaceSizeMb: 1024.5 }), /Invalid maxOldSpaceSizeMb/);

  const proc = loadTsModule('src/runtime/process.ts', {
    electron: { app: { getPath: () => os.tmpdir() } },
  });
  const env = proc.applyGitBridgeEnv(
    proc.applyNodeMemoryLimitEnv({ NODE_OPTIONS: '--max-old-space-size=1024' }, 6144),
    path.join(ROOT, 'resources', 'git-bridge'),
  );
  assert.match(env.NODE_OPTIONS, /^--max-old-space-size=6144 --require="/);
  assert.equal((env.NODE_OPTIONS.match(/--max-old-space-size=/g) || []).length, 1);
});

test('git-bridge-preload.cjs does not eagerly load isomorphic-git at server cold start (#21/#22)', () => {
  const preload = path.join(ROOT, 'resources', 'git-bridge', 'git-bridge-preload.cjs');
  const out = execFileSync(
    process.execPath,
    [
      '--require',
      preload,
      '-e',
      'console.log(JSON.stringify({ loaded: Object.keys(require.cache).filter(k => k.includes("isomorphic-git")).length }));',
    ],
    { encoding: 'utf8' },
  );
  assert.deepEqual(JSON.parse(out.trim()), { loaded: 0 });
});

test('git-bridge-preload.cjs coexists with third-party async Module.register() hooks on Node 22.16+', () => {
  const preload = path.join(ROOT, 'resources', 'git-bridge', 'git-bridge-preload.cjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-git-bridge-mix-'));
  try {
    const loaderPath = path.join(tmpDir, 'third-party-loader.mjs');
    const samplePath = path.join(tmpDir, 'sample.mjs');
    fs.writeFileSync(
      loaderPath,
      'export async function resolve(s, c, n) { return n(s, c); }\nexport async function load(u, c, n) { return n(u, c); }\n',
    );
    fs.writeFileSync(samplePath, 'export const ok = "coexist";\n');
    const loaderUrl = require('node:url').pathToFileURL(loaderPath).href;
    const sampleUrl = require('node:url').pathToFileURL(samplePath).href;
    const out = execFileSync(
      process.execPath,
      [
        '--require',
        preload,
        '--input-type=module',
        '-e',
        `
        import simpleGit, { CheckRepoActions } from 'simple-git';
        import http from 'isomorphic-git/http/node';
        import { register } from 'node:module';
        register(${JSON.stringify(loaderUrl)});
        const m = await import(${JSON.stringify(sampleUrl)});
        console.log(JSON.stringify({ sg: typeof simpleGit, root: CheckRepoActions.IS_REPO_ROOT, http: typeof http.request, ok: m.ok }));
        `,
      ],
      { encoding: 'utf8', env: { ...process.env, SILLYCLIENT_GIT_BRIDGE_DIR: path.dirname(preload) } },
    );
    assert.deepEqual(JSON.parse(out.trim()), { sg: 'function', root: 'root', http: 'function', ok: 'coexist' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pickMeaningfulStartupError extracts real headline error instead of trailing stack frame (#33/#35)', () => {
  const workflow = loadTsModule('src/provision-workflow.ts', {
    electron: { app: { getPath: () => os.tmpdir() }, net: {} },
    './runtime/paths': {},
    './runtime/utils': {},
    './runtime/process': {},
    './runtime/operations': {},
    './runtime/cleanup': {},
    './runtime/instance-store': {},
    './runtime/instance-config': {},
    './runtime/migration': {},
    './runtime/preinstalled-extensions': {},
    './runtime/companion-presets': {},
    './runtime/storage-service': {},
  });
  const picked = workflow.pickMeaningfulStartupError([
    'Uncaught exception: Error: listen EACCES: permission denied 127.0.0.1:8000',
    '    at Server.setupListenHandle [as _listen2] (node:net:1908:16)',
    '    at async file:///C:/Users/demo/SillyTavern/server.js:12:1',
  ]);
  assert.match(picked, /listen EACCES/);
  assert.ok(!picked.startsWith('at async'));
});

test('summarizeNpmError skips trailing debug log boilerplate and retains real error code (#47)', () => {
  const proc = loadTsModule('src/runtime/process.ts', {
    './paths': { getNodeExe: () => process.execPath, getNpmCli: () => '', logsDir: os.tmpdir() },
    './process-supervisor': { ProcessSupervisor: class {} },
    './operations': { checkSignal: () => {}, delay: async () => {}, OperationCancelledError: Error },
    './logs': { createLineSink: () => ({ write() {}, end() {} }), RotatingLog: class {} },
  });
  const summary = proc.summarizeNpmError(
    [
      'npm error code ECONNRESET',
      'npm error syscall read',
      'npm error errno ECONNRESET',
      'npm error network request to https://registry.npmjs.org/foo failed, reason: read ECONNRESET',
      'npm error A complete log of this run can be found in: C:\\Users\\demo\\npm-cache\\_logs\\debug.log',
    ].join('\n'),
    1,
  );
  assert.match(summary, /code ECONNRESET/);
  assert.ok(!summary.includes('A complete log of this run'));
});

test('fresh install startup failure preserves installed files and returns real startup error (#48/#34)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-fresh-fail-'));
  try {
    const serverDir = path.join(tmpDir, 'inst1');
    const archivePath = path.join(tmpDir, 'source.zip');
    fs.writeFileSync(archivePath, 'zip');
    const notifications = [];
    const workflow = loadTsModule('src/provision-workflow.ts', {
      electron: { app: { getPath: () => os.tmpdir() }, net: {} },
      './runtime/paths': {
        ensureDirs: () => {},
        tmpDir,
        normalizeInstanceId: (id) => id,
        serverDirFor: () => serverDir,
      },
      './runtime/utils': {
        unzipToDir: async (_src, dest) => {
          fs.writeFileSync(path.join(dest, 'server.js'), '// server');
          fs.writeFileSync(path.join(dest, 'package.json'), '{"name":"st","version":"1.19.1"}');
          fs.mkdirSync(path.join(dest, 'node_modules'), { recursive: true });
        },
        mkdirWithRetries: async (d, opts) => { fs.mkdirSync(d, { recursive: Boolean(opts?.recursive) }); },
        renameWithRetries: async (a, b) => { fs.renameSync(a, b); },
        removeDirWithRetries: async (d) => { fs.rmSync(d, { recursive: true, force: true }); },
        writeText: (p, text) => { fs.writeFileSync(p, text); },
        downloadFile: async () => {},
      },
      './runtime/process': {
        runNpmInstall: async () => {},
        startServer: (dir, _id, _port, onLog, onExit) => {
          // Simulate SillyTavern creating runtime files then crashing with code=0
          fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
          fs.writeFileSync(path.join(dir, 'data', 'settings.json'), '{}');
          onLog('Uncaught exception: Error: synthetic startup failure', 'error');
          onLog('    at async file:///C:/demo/server.js:1:1', 'error');
          onExit(0);
        },
        isServerRunning: () => false,
        activeProcessDirectories: () => [],
      },
      './runtime/operations': { checkSignal: () => {}, delay: async () => {} },
      './runtime/cleanup': { assertPlainPath: async (p) => fs.lstatSync(p) },
      './runtime/instance-store': {
        listInstanceRecords: () => [],
        getInstanceRecord: () => undefined,
        resolveExistingInstanceDirectory: () => serverDir,
      },
      './runtime/instance-config': {
        writeInstanceConfig: (dir) => { fs.writeFileSync(path.join(dir, 'config.yaml'), 'port: 8000\n'); },
      },
      './runtime/migration': {
        directoryContentIdentity: async () => 'initial-identity',
      },
      './runtime/preinstalled-extensions': {},
      './runtime/companion-presets': {},
      './runtime/storage-service': { invalidateDirectorySize: () => {} },
    });
    const res = await workflow.executeProvisionWorkflow(
      { instanceId: 'inst1', port: 8000, localZipPath: archivePath, installPath: serverDir, installPathMode: 'exact' },
      { instanceId: 'inst1', operationId: 'op-1', signal: new AbortController().signal, check: () => {} },
      {
        notify: (type, payload) => notifications.push({ type, payload }),
        getCurrentOperationId: () => 'op-1',
        stopCurrentServerInternal: async () => {},
        onServerStarted: () => {},
        onServerExited: () => {},
        onServerReady: () => {},
      },
    );
    assert.equal(res.ready, false);
    assert.match(res.error || '', /synthetic startup failure/);
    assert.ok(!(res.error || '').includes('contents changed'));
    assert.ok(fs.existsSync(path.join(serverDir, 'server.js')));
    assert.ok(fs.existsSync(path.join(serverDir, 'config.yaml')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
