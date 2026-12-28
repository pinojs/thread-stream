'use strict'

const { test } = require('node:test')
const assert = require('node:assert')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { once } = require('node:events')
const ThreadStream = require('..')

function createTempDir (t) {
  const dir = mkdtempSync(join(tmpdir(), 'thread-stream-import-errors-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function createRequireSpy (dir) {
  const spyHook = join(dir, 'spy-real-require.cjs')
  const callLog = join(dir, 'require-calls.txt')
  writeFileSync(callLog, '')
  writeFileSync(spyHook, [
    '\'use strict\'',
    'const { appendFileSync } = require(\'node:fs\')',
    'const Module = require(\'node:module\')',
    'const origLoad = Module._load',
    'Module._load = function (request, parent, isMain) {',
    '  if (request === \'real-require\') {',
    '    const real = origLoad.call(this, request, parent, isMain)',
    '    return {',
    '      realImport: real.realImport,',
    '      realRequire: (id) => {',
    `        appendFileSync(${JSON.stringify(callLog)}, '1')`,
    '        return real.realRequire(id)',
    '      }',
    '    }',
    '  }',
    '  return origLoad.call(this, request, parent, isMain)',
    '}',
    ''
  ].join('\n'))
  return { spyHook, callLog }
}

async function waitForErrorAndClose (stream) {
  const errPromise = new Promise((resolve) => {
    stream.once('error', resolve)
  })
  const closePromise = new Promise((resolve) => {
    stream.once('close', resolve)
  })
  const [err] = await Promise.all([errPromise, closePromise])
  return err
}

test('ESM ReferenceError is not masked by realRequire fallback', async (t) => {
  const dir = createTempDir(t)
  const { spyHook, callLog } = createRequireSpy(dir)
  const filename = join(dir, 'ref-error.mjs')
  writeFileSync(filename, 'undeclaredVariable.foo()\nexport default function () {}\n')

  const stream = new ThreadStream({
    filename,
    workerOpts: { execArgv: ['-r', spyHook] }
  })
  const err = await waitForErrorAndClose(stream)

  assert.strictEqual(err.name, 'ReferenceError')
  assert.match(err.message, /undeclaredVariable/)
  assert.strictEqual(readFileSync(callLog, 'utf8'), '', 'realRequire must not be called on ESM ReferenceError')
})

test('ESM TypeError is not masked by realRequire fallback', async (t) => {
  const dir = createTempDir(t)
  const { spyHook, callLog } = createRequireSpy(dir)
  const filename = join(dir, 'type-error.mjs')
  writeFileSync(filename, 'const x = null\nx.foo()\nexport default function () {}\n')

  const stream = new ThreadStream({
    filename,
    workerOpts: { execArgv: ['-r', spyHook] }
  })
  const err = await waitForErrorAndClose(stream)

  assert.strictEqual(err.name, 'TypeError')
  assert.strictEqual(readFileSync(callLog, 'utf8'), '', 'realRequire must not be called on ESM TypeError')
})

test('ESM top-level await ReferenceError is not masked by ERR_REQUIRE_ASYNC_MODULE', async (t) => {
  const dir = createTempDir(t)
  const { spyHook, callLog } = createRequireSpy(dir)
  const filename = join(dir, 'tla-ref-error.mjs')
  writeFileSync(filename, 'await Promise.resolve()\nundeclaredVariable.foo()\nexport default function () {}\n')

  const stream = new ThreadStream({
    filename,
    workerOpts: { execArgv: ['-r', spyHook] }
  })
  const err = await waitForErrorAndClose(stream)

  assert.strictEqual(err.name, 'ReferenceError')
  assert.match(err.message, /undeclaredVariable/)
  assert.strictEqual(readFileSync(callLog, 'utf8'), '', 'realRequire must not be called on ESM top-level await ReferenceError')
})

test('CJS error thrown on first load is not swallowed by realRequire retry', async (t) => {
  const dir = createTempDir(t)
  const filename = join(dir, 'throw-once.cjs')
  const countFile = join(dir, 'count.txt')
  writeFileSync(filename, [
    '\'use strict\'',
    'const { appendFileSync } = require(\'node:fs\')',
    `appendFileSync(${JSON.stringify(countFile)}, '1')`,
    'if (!globalThis.__threadStreamThrowOnce) {',
    '  globalThis.__threadStreamThrowOnce = true',
    '  undeclaredVariable.foo()',
    '}',
    'const { Writable } = require(\'node:stream\')',
    'module.exports = () => new Writable({ write (c, e, cb) { cb() } })',
    ''
  ].join('\n'))

  const stream = new ThreadStream({ filename })
  let gotError = null
  const settled = new Promise((resolve) => {
    stream.once('error', (err) => {
      gotError = err
      resolve()
    })
    stream.once('ready', () => {
      stream.end()
      resolve()
    })
  })
  const closed = new Promise((resolve) => {
    stream.once('close', resolve)
  })
  await Promise.all([settled, closed])

  assert.ok(gotError, 'expected stream to emit an error instead of retrying via realRequire')
  assert.strictEqual(gotError.name, 'ReferenceError')
  assert.match(gotError.message, /undeclaredVariable/)
  assert.strictEqual(readFileSync(countFile, 'utf8'), '1')
})

test('non-object throw (null) is not masked by TypeError reading code', async (t) => {
  const dir = createTempDir(t)
  const filename = join(dir, 'throw-null.mjs')
  writeFileSync(filename, 'throw null\n')

  const stream = new ThreadStream({ filename })
  let gotError = null
  stream.once('error', (err) => {
    gotError = err
  })
  await once(stream, 'close')
  await new Promise((resolve) => setImmediate(resolve))

  assert.strictEqual(gotError, null)
  assert.strictEqual(stream.writableErrored, null)
})

test('TypeScript runtime error does not fall back to ts-node', { skip: !process.features?.typescript }, async (t) => {
  const dir = createTempDir(t)
  const { spyHook, callLog } = createRequireSpy(dir)
  const filename = join(dir, 'ref-error.cts')
  writeFileSync(filename, 'undeclaredVariable.foo()\nmodule.exports = function () {}\n')

  const stream = new ThreadStream({
    filename,
    workerOpts: { execArgv: ['-r', spyHook] }
  })
  const err = await waitForErrorAndClose(stream)

  assert.strictEqual(err.name, 'ReferenceError')
  assert.match(err.message, /undeclaredVariable/)
  assert.strictEqual(readFileSync(callLog, 'utf8'), '', 'realRequire/ts-node must not be called on TypeScript runtime error')
})

test('ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING falls back to realRequire and preserves MODULE_NOT_FOUND/ERR_REQUIRE_ESM/ERR_REQUIRE_ASYNC_MODULE fallback', async (t) => {
  const dir = createTempDir(t)
  const hook = join(dir, 'mock-real-require.cjs')
  const validWorker = join(dir, 'valid-worker.cjs')
  const refErrWorker = join(dir, 'ref-err-worker.cjs')

  writeFileSync(validWorker, [
    '\'use strict\'',
    'const { Writable } = require(\'node:stream\')',
    'module.exports = () => new Writable({ write (c, e, cb) { cb() } })',
    ''
  ].join('\n'))

  writeFileSync(refErrWorker, [
    '\'use strict\'',
    'undeclaredVariable.foo()',
    ''
  ].join('\n'))

  writeFileSync(hook, [
    '\'use strict\'',
    'const Module = require(\'node:module\')',
    'const origLoad = Module._load',
    'Module._load = function (request, parent, isMain) {',
    '  if (request === \'real-require\') {',
    '    const real = origLoad.call(this, request, parent, isMain)',
    '    const mode = process.env.MOCK_REAL_REQUIRE_MODE',
    '    return {',
    '      realImport: async () => {',
    '        const err = new TypeError(\'A dynamic import callback was not specified.\')',
    '        err.code = \'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING\'',
    '        throw err',
    '      },',
    '      realRequire: (id) => {',
    '        if (mode === \'MODULE_NOT_FOUND\' || mode === \'ERR_REQUIRE_ESM\' || mode === \'ERR_REQUIRE_ASYNC_MODULE\') {',
    '          const err = new Error(\'mock require failure\')',
    '          err.code = mode',
    '          throw err',
    '        }',
    '        return real.realRequire(id)',
    '      }',
    '    }',
    '  }',
    '  return origLoad.call(this, request, parent, isMain)',
    '}',
    ''
  ].join('\n'))

  await t.test('succeeds when realRequire loads the module', async () => {
    const stream = new ThreadStream({
      filename: validWorker,
      workerOpts: {
        execArgv: ['-r', hook],
        env: { ...process.env, MOCK_REAL_REQUIRE_MODE: 'ok' }
      }
    })
    await once(stream, 'ready')
    stream.end()
    await once(stream, 'close')
  })

  await t.test('rethrows original error on MODULE_NOT_FOUND', async () => {
    const stream = new ThreadStream({
      filename: validWorker,
      workerOpts: {
        execArgv: ['-r', hook],
        env: { ...process.env, MOCK_REAL_REQUIRE_MODE: 'MODULE_NOT_FOUND' }
      }
    })
    const err = await waitForErrorAndClose(stream)
    assert.strictEqual(err.name, 'TypeError')
    assert.strictEqual(err.message, 'A dynamic import callback was not specified.')
  })

  await t.test('rethrows original error on ERR_REQUIRE_ESM', async () => {
    const stream = new ThreadStream({
      filename: validWorker,
      workerOpts: {
        execArgv: ['-r', hook],
        env: { ...process.env, MOCK_REAL_REQUIRE_MODE: 'ERR_REQUIRE_ESM' }
      }
    })
    const err = await waitForErrorAndClose(stream)
    assert.strictEqual(err.name, 'TypeError')
    assert.strictEqual(err.message, 'A dynamic import callback was not specified.')
  })

  await t.test('rethrows original error on ERR_REQUIRE_ASYNC_MODULE', async () => {
    const stream = new ThreadStream({
      filename: validWorker,
      workerOpts: {
        execArgv: ['-r', hook],
        env: { ...process.env, MOCK_REAL_REQUIRE_MODE: 'ERR_REQUIRE_ASYNC_MODULE' }
      }
    })
    const err = await waitForErrorAndClose(stream)
    assert.strictEqual(err.name, 'TypeError')
    assert.strictEqual(err.message, 'A dynamic import callback was not specified.')
  })

  await t.test('surfaces runtime error thrown by realRequire', async () => {
    const stream = new ThreadStream({
      filename: refErrWorker,
      workerOpts: {
        execArgv: ['-r', hook],
        env: { ...process.env, MOCK_REAL_REQUIRE_MODE: 'runtime' }
      }
    })
    const err = await waitForErrorAndClose(stream)
    assert.strictEqual(err.name, 'ReferenceError')
    assert.match(err.message, /undeclaredVariable/)
  })
})
