'use strict'

const { realImport, realRequire } = require('real-require')
const { workerData, parentPort } = require('worker_threads')
const { StringDecoder } = require('string_decoder')
const { WRITE_INDEX, READ_INDEX, SEQ_INDEX } = require('./indexes')
const { waitDiff } = require('./wait')

const {
  dataBuf,
  filename,
  stateBuf
} = workerData

let destination
const flushQueue = []
let flushing = false

const state = new Int32Array(stateBuf)
const data = Buffer.from(dataBuf)
const decoder = new StringDecoder('utf8')

// Keep the event loop alive - Atomics.waitAsync promises don't prevent worker exit
const keepAlive = setInterval(() => {}, 60 * 60 * 1000)

function onParentPortMessage (msg) {
  if (!msg || msg.code !== 'FLUSH' || msg.context !== 'thread-stream') {
    return
  }

  flushQueue.push(msg.id)
  processFlushQueue()
}

function processFlushQueue () {
  if (flushing || !destination) {
    return
  }

  const id = flushQueue.shift()
  if (id === undefined) {
    return
  }

  flushing = true
  flushDestination((err) => {
    flushing = false

    if (err) {
      parentPort.postMessage({
        code: 'ERROR',
        err
      })
      return
    }

    parentPort.postMessage({
      code: 'FLUSHED',
      context: 'thread-stream',
      id
    })

    processFlushQueue()
  })
}

function flushDestination (cb) {
  if (typeof destination?.flush === 'function') {
    if (destination.flush.length === 0) {
      try {
        const result = destination.flush()
        if (result && typeof result.then === 'function') {
          result.then(() => cb(), cb)
        } else {
          cb()
        }
      } catch (err) {
        cb(err)
      }
      return
    }

    let done = false
    const onDone = (err) => {
      if (done) {
        return
      }
      done = true
      cb(err)
    }

    try {
      const result = destination.flush(onDone)
      if (result && typeof result.then === 'function') {
        result.then(() => onDone(), onDone)
      }
    } catch (err) {
      onDone(err)
    }
    return
  }

  if (typeof destination?.flushSync === 'function') {
    try {
      destination.flushSync()
      cb()
    } catch (err) {
      cb(err)
    }
    return
  }

  if (destination?.writableNeedDrain && !destination?.writableEnded) {
    destination.once('drain', cb)
    return
  }

  cb()
}

async function start () {
  let worker
  try {
    worker = (await realImport(filename))
  } catch (error) {
    // A yarn user that tries to start a ThreadStream for an external module
    // provides a filename pointing to a zip file.
    // eg. require.resolve('pino-elasticsearch') // returns /foo/pino-elasticsearch-npm-6.1.0-0c03079478-6915435172.zip/bar.js
    // The `import` will fail to try to load it.
    // This catch block executes the `require` fallback to load the module correctly.
    // In fact, yarn modifies the `require` function to manage the zipped path.
    // More details at https://github.com/pinojs/pino/pull/1113
    // The error codes may change based on the node.js version (ENOTDIR > 12, ERR_MODULE_NOT_FOUND <= 12 )
    const code = error?.code
    if ((code === 'ENOTDIR' || code === 'ERR_MODULE_NOT_FOUND') &&
     filename.startsWith('file://')) {
      worker = realRequire(decodeURIComponent(filename.replace('file://', '')))
    } else if (code === 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING') {
      // When bundled with pkg and using node v20+, an ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING error is thrown when called with realImport
      // More info at: https://github.com/pinojs/thread-stream/issues/143
      try {
        worker = realRequire(decodeURIComponent(filename.replace(process.platform === 'win32' ? 'file:///' : 'file://', '')))
      } catch (requireError) {
        if (
          requireError?.code === 'MODULE_NOT_FOUND' ||
          requireError?.code === 'ERR_REQUIRE_ESM' ||
          requireError?.code === 'ERR_REQUIRE_ASYNC_MODULE'
        ) {
          throw error
        }
        throw requireError
      }
    } else if (
      (
        code === 'ERR_UNKNOWN_FILE_EXTENSION' ||
        code === 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING' ||
        code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'
      ) &&
      (filename.endsWith('.ts') || filename.endsWith('.cts'))
    ) {
      // Native TypeScript import failed (type stripping disabled, node_modules, or unsupported syntax).
      // Fall back to ts-node for TypeScript files.
      try {
        if (!process[Symbol.for('ts-node.register.instance')]) {
          realRequire('ts-node/register')
        } else if (process.env.TS_NODE_DEV) {
          realRequire('ts-node-dev')
        }
        worker = realRequire(decodeURIComponent(filename.replace(process.platform === 'win32' ? 'file:///' : 'file://', '')))
      } catch {
        throw error
      }
    } else {
      throw error
    }
  }

  // Depending on how the default export is performed, and on how the code is
  // transpiled, we may find cases of two nested "default" objects.
  // See https://github.com/pinojs/pino/issues/1243#issuecomment-982774762
  if (typeof worker === 'object') worker = worker.default
  if (typeof worker === 'object') worker = worker.default

  destination = await worker(workerData.workerData)

  destination.on('error', function (err) {
    Atomics.store(state, WRITE_INDEX, -2)
    Atomics.notify(state, WRITE_INDEX)

    Atomics.store(state, READ_INDEX, -2)
    Atomics.notify(state, READ_INDEX)

    parentPort.postMessage({
      code: 'ERROR',
      err
    })
  })

  destination.on('close', function () {
    // process._rawDebug('worker close emitted')
    const end = Atomics.load(state, WRITE_INDEX)
    Atomics.store(state, READ_INDEX, end)
    Atomics.notify(state, READ_INDEX)
    clearInterval(keepAlive)
    setImmediate(() => {
      process.exit(0)
    })
  })

  processFlushQueue()
}

// No .catch() handler,
// in case there is an error it goes
// to unhandledRejection
start().then(function () {
  parentPort.on('message', onParentPortMessage)

  parentPort.postMessage({
    code: 'READY'
  })

  process.nextTick(run)
})

function readState () {
  while (true) {
    const seq = Atomics.load(state, SEQ_INDEX)

    if ((seq & 1) !== 0) {
      continue
    }

    const current = Atomics.load(state, READ_INDEX)
    const end = Atomics.load(state, WRITE_INDEX)

    if (seq === Atomics.load(state, SEQ_INDEX)) {
      return { current, end, seq }
    }
  }
}

function run () {
  const { current, end, seq } = readState()

  // process._rawDebug(`pre state ${current} ${end}`)

  if (end === current) {
    waitDiff(state, SEQ_INDEX, seq, Infinity, run)
    return
  }

  // process._rawDebug(`post state ${current} ${end}`)

  if (end === -1) {
    // process._rawDebug('end')
    const remaining = decoder.end()
    if (remaining.length > 0) {
      destination.write(remaining)
    }
    destination.end()
    return
  }

  const toWrite = decoder.write(data.subarray(current, end))
  // process._rawDebug('worker writing: ' + toWrite)

  const res = destination.write(toWrite)

  if (res) {
    Atomics.store(state, READ_INDEX, end)
    Atomics.notify(state, READ_INDEX)
    setImmediate(run)
  } else {
    destination.once('drain', function () {
      Atomics.store(state, READ_INDEX, end)
      Atomics.notify(state, READ_INDEX)
      run()
    })
  }
}

process.on('unhandledRejection', function (err) {
  parentPort.postMessage({
    code: 'ERROR',
    err
  })
  process.exit(1)
})

process.on('uncaughtException', function (err) {
  parentPort.postMessage({
    code: 'ERROR',
    err
  })
  process.exit(1)
})

process.once('exit', exitCode => {
  if (exitCode !== 0) {
    process.exit(exitCode)
    return
  }
  if (destination?.writableNeedDrain && !destination?.writableEnded) {
    parentPort.postMessage({
      code: 'WARNING',
      err: new Error('ThreadStream: process exited before destination stream was drained. this may indicate that the destination stream try to write to a another missing stream')
    })
  }

  process.exit(0)
})
