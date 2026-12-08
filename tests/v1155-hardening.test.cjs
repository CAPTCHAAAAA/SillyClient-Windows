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
