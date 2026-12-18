import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { addFeedback, initialize, runResearch, status } from '../src/sciflow.js'

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'autosci-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await initialize(dir, 'Does the proposed ranking improve on the baseline?')
  return dir
}

const pass = { verdict: 'Pass', findings: [] }
const literature = {
  papers: ['a', 'b', 'c'].map(id => ({
    id, title: `Source ${id}`, url: `https://example.org/${id}`,
    excerpt: 'Fixture excerpt', findings: 'Fixture finding',
  })),
}

test('standalone literature reviews use Trust Guard without advancing SciFlow', async t => {
  const dir = await workspace(t)
  const before = await status(dir)
  const pipeline = {
    literatureQuestion: 'Where has RRF been evaluated?',
    async produce(context) {
      assert.equal(context.stage, 'literature')
      assert.equal(context.project, 'Where has RRF been evaluated?')
      return literature
    },
    async review(context) {
      assert.equal(context.stage, 'literature')
      assert.equal(context.candidate.papers.length, 3)
      return pass
    },
  }
  const result = await runResearch(dir, pipeline)
  assert.equal(result.stop, 'done')
  assert.equal(result.literatureReview.artifact.papers[0].url, 'https://example.org/a')
  const blocked = await runResearch(dir, {
    ...pipeline,
    review: async () => ({ verdict: 'Block', findings: ['Source unavailable'] }),
  })
  assert.equal(blocked.stop, 'content_blocked')
  const after = await status(dir)
  assert.equal(after.problem, before.problem)
  assert.equal(after.stage, before.stage)
  assert.deepEqual(after.active, before.active)
  assert.deepEqual(after.history, before.history)
  assert.deepEqual(after.literatureReviews, [result.literatureReview])
  assert.equal(after.quarantine.length, 2)
})

async function produce({ stage }, phase, verdict = 'PASS') {
  switch (stage) {
    case 'literature': return literature
    case 'ideation': return {
      hypothesis: 'The new ranker improves recall', rationale: 'Fixture rationale',
      paperIds: ['a'], expectedOutcome: 'Higher recall',
    }
    case 'experiment': {
      const result = { baseline: 'BM25', metric: 'recall', baselineValue: 0.3, proposedValue: 0.4 }
      await writeFile(join(phase.experimentDir, 'run.js'), `console.log(${JSON.stringify(result)})`)
      await writeFile(join(phase.experimentDir, 'results.json'), JSON.stringify(result))
      return {
        ...result, methodology: 'Fixture corpus', reproduction: 'node run.js',
        codePath: phase.experimentPrefix + 'run.js', resultsPath: phase.experimentPrefix + 'results.json',
      }
    }
    case 'writing': return {
      title: 'Ranking comparison', abstract: 'We tested recall', introduction: 'Compare retrieval [a]',
      method: 'Fixture corpus', results: 'Recall: 0.3 and 0.4', conclusion: 'This sample improved', paperIds: ['a'],
    }
    case 'rebuttal': return {
      verdict, response: 'Fixture response',
      issues: verdict === 'PASS' ? [] : [{ severity: 'blocker', text: 'Revise the experiment protocol' }],
    }
  }
}

test('checks each artifact before accepting it, reruns invalidated stages, and resumes', async t => {
  const dir = await workspace(t)
  const reviewed = []
  let rebuttals = 0
  const pipeline = {
    produce(context, phase) {
      if (context.stage !== 'rebuttal') return produce(context, phase)
      return produce(context, phase, rebuttals++ ? 'PASS' : 'REVISE_EXPERIMENT')
    },
    async review(context) {
      reviewed.push(context.stage)
      if (context.stage === 'experiment') assert.equal(context.evidence.results.proposedValue, 0.4)
      return context.stage === 'writing' ? { verdict: 'Warn', findings: ['Fixture caveat'] } : pass
    },
  }
  const first = await runResearch(dir, { ...pipeline, maxSteps: 5 })
  assert.equal(first.state.stage, 'experiment')
  assert.equal(first.state.active.writing, undefined)
  assert.equal(first.state.active.rebuttal, undefined)
  const result = await runResearch(dir, pipeline)
  assert.equal(result.stop, 'done')
  assert.deepEqual(reviewed, [
    'literature', 'ideation', 'experiment', 'writing', 'rebuttal', 'experiment', 'writing', 'rebuttal',
  ])
  assert.equal(result.state.history[3].guard.verdict, 'Warn')
  assert.match(await readFile(join(dir, '.autosci', 'vault', 'failures.jsonl'), 'utf8'), /revision_requested/)
  await addFeedback(dir, 'Explain the limits of the corpus.')
  assert.equal((await status(dir)).stage, 'rebuttal')
})

test('blocks malformed and quarantines ungrounded artifacts without advancing', async t => {
  const dir = await workspace(t)
  const form = await runResearch(dir, {
    produce: () => ({ ...literature, next_stage: 'done' }),
    review: () => assert.fail('Form rejection should occur before model review'),
  })
  assert.equal(form.stop, 'form')
  const blocked = await runResearch(dir, {
    produce: () => literature,
    review: () => ({ verdict: 'Block', findings: ['Source excerpt does not support its finding'] }),
  })
  assert.equal(blocked.stop, 'content_blocked')
  assert.equal(blocked.state.stage, 'literature')
  assert.equal(blocked.state.quarantine.length, 2)
  assert.deepEqual(blocked.state.active, {})
  assert.equal(blocked.state.history.length, 0)
})

test('checks metrics against the experiment file before requesting review', async t => {
  const dir = await workspace(t)
  const result = await runResearch(dir, {
    async produce(context, phase) {
      const artifact = await produce(context, phase)
      if (context.stage === 'experiment') artifact.proposedValue = 0.99
      return artifact
    },
    review(context) {
      assert.notEqual(context.stage, 'experiment')
      return pass
    },
  })
  assert.equal(result.stop, 'form')
  assert.equal(result.state.stage, 'experiment')
})
