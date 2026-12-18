import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import test from 'node:test'
import { apply } from '../src/dsh.js'
import { initialize } from '../src/sciflow.js'

test('a background run survives the command signal and can be stopped', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'autosci-background-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await initialize(workspace, 'Compare two retrieval algorithms.')
  const started = Promise.withResolvers()
  let handler
  apply({
    commands: { register(command) { handler = command.handler } },
    workingDirectory: { ensure: async () => workspace },
    subagents: {
      async startActivation({ signal }) {
        started.resolve(signal)
        const result = Promise.withResolvers()
        return {
          result: result.promise,
          async dispose() { result.resolve({ stopReason: 'cancelled' }) },
        }
      },
    },
  })
  const invocation = new AbortController()
  const agent = { model: { current: () => ({ provider: 'openrouter', model: 'test' }) } }
  const command = (rawInput, signal = new AbortController().signal) =>
    handler({ rawInput, signal, agent })
  assert.equal((await command('run --background', invocation.signal)).kind, 'success')
  invocation.abort()
  const childSignal = await started.promise
  assert.equal(childSignal.aborted, false)
  assert.equal((await command('run --background')).kind, 'error')
  assert.equal((await command('stop')).kind, 'success')
  assert.equal(childSignal.aborted, true)
  for (let attempt = 0; attempt < 50; attempt++) {
    const outcome = await command('status')
    if (outcome.text.includes('Background run: Research was cancelled')) return
    await setTimeout(10)
  }
  assert.fail('The background run did not record its cancellation.')
})
