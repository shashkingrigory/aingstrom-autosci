import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { guardSchema, hasSecret, reviewRoutes, stages, validate, verifyForm } from './artifacts.js'

async function replace(path, data) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, data, { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}

async function project(directory) {
  const workspace = await realpath(directory)
  const local = join(workspace, '.autosci')
  const vault = join(local, 'vault')
  for (const path of [local, vault]) {
    await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
    if (await realpath(path) !== path) throw new Error('AutoSci directories must stay inside the workspace')
  }
  return { workspace, vault, file: join(vault, 'active_memory.json') }
}

async function load(file) {
  let raw
  try { raw = await readFile(file, 'utf8') }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error('Initialize the workspace with /autosci init <research question>')
    throw error
  }
  const state = JSON.parse(raw)
  if (state.version !== 1 || ![...stages, 'done'].includes(state.stage) ||
      !state.active || !Array.isArray(state.history) || !Array.isArray(state.events)) {
    throw new Error('Invalid Active Memory format')
  }
  return state
}

const jsonl = entries => entries.map(entry => JSON.stringify(entry) + '\n').join('')

async function save(project, state) {
  // Active Memory is authoritative. Both projections can be recreated on resume.
  await replace(project.file, JSON.stringify(state, null, 2) + '\n')
  await replace(join(project.vault, 'traces.jsonl'), jsonl(state.events.filter(event => event.type === 'trace')))
  await replace(join(project.vault, 'failures.jsonl'), jsonl(state.events.filter(event => event.type === 'failure')))
}

async function locked(project, task) {
  const path = join(project.vault, 'run.lock')
  let handle
  try { handle = await open(path, 'wx', 0o600) }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Another AutoSci operation holds this workspace lock')
    throw error
  }
  try {
    await handle.writeFile(String(process.pid))
    return await task()
  } finally {
    try { await handle.close() }
    finally { await unlink(path) }
  }
}

function log(state, type, action, fields = {}) {
  state.events.push({ time: new Date().toISOString(), type, stage: state.stage, action, ...fields })
}

export async function initialize(directory, problem) {
  if (typeof problem !== 'string' || !problem.trim() || problem.length > 4000 || hasSecret(problem)) {
    throw new Error('Provide a research question of 1–4000 characters without credentials')
  }
  const location = await project(directory)
  return locked(location, async () => {
    try {
      await lstat(location.file)
      throw new Error('This workspace already has an AutoSci project')
    }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    const state = {
      version: 1, projectId: randomUUID(), problem: problem.trim(), stage: 'literature',
      active: {}, history: [], quarantine: [], events: [], externalFeedback: [],
    }
    log(state, 'trace', 'initialized')
    await save(location, state)
    return state
  })
}

export async function status(directory) {
  return load((await project(directory)).file)
}

export async function addFeedback(directory, feedback) {
  if (typeof feedback !== 'string' || !feedback.trim() || feedback.length > 12000 || hasSecret(feedback)) {
    throw new Error('Provide review comments without credentials')
  }
  const location = await project(directory)
  return locked(location, async () => {
    const state = await load(location.file)
    if (state.stage !== 'rebuttal' && state.stage !== 'done') throw new Error('First create a manuscript')
    state.stage = 'rebuttal'
    state.externalFeedback.push(feedback.trim())
    delete state.active.rebuttal
    log(state, 'trace', 'external_feedback_added')
    await save(location, state)
  })
}

function reviewContext(state, artifact, evidence, retry) {
  return {
    stage: state.stage, project: state.problem, active: state.active,
    lastRebuttal: state.history.findLast(entry => entry.stage === 'rebuttal')?.artifact,
    externalFeedback: state.stage === 'rebuttal' ? state.externalFeedback.slice(-5) : [],
    lastGuardFindings: retry,
    ...(artifact === undefined ? {} : { candidate: artifact, evidence }),
  }
}

function advance(state, stage, artifact, guard) {
  const next = stage === 'rebuttal' ? reviewRoutes[artifact.verdict] : stages[stages.indexOf(stage) + 1]
  state.active[stage] = artifact
  state.history.push({ stage, artifact, guard })
  log(state, 'trace', 'artifact_accepted', { verdict: guard.verdict, next })
  if (stage === 'rebuttal' && next !== 'done') {
    log(state, 'failure', 'revision_requested', { reason: artifact.verdict, next })
    for (const invalidated of stages.slice(stages.indexOf(next))) delete state.active[invalidated]
  }
  state.stage = next
  if (next === 'done') log(state, 'trace', 'pipeline_completed')
}

export async function runResearch(directory, { produce, review, enrich, onCheckpoint, reportEvolution, signal, maxSteps = 12, literatureQuestion }) {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > 50) throw new Error('Invalid step budget')
  if (literatureQuestion !== undefined &&
      (typeof literatureQuestion !== 'string' || literatureQuestion.length > 4000 || hasSecret(literatureQuestion))) {
    throw new Error('Provide a research question of 1–4000 characters without credentials')
  }
  const literatureOnly = literatureQuestion !== undefined
  const location = await project(directory)
  return locked(location, async () => {
    const state = await load(location.file)
    const firstEvent = state.events.length
    async function finish(stop) {
      const reports = stop === 'cancelled' ? [] : reportEvolution?.(state.events.slice(firstEvent)) ?? []
      if (reports.length) {
        log(state, 'trace', 'evolution_run_measured', { stop, reports })
        await save(location, state)
      }
      return { state, stop, reports }
    }
    await onCheckpoint?.(state)
    const blockedAttempts = new Map()
    const stageContext = literatureOnly
      ? { ...state, stage: 'literature', problem: literatureQuestion.trim() || state.problem }
      : state
    const scope = literatureOnly ? { scope: 'literature_review', stage: 'literature' } : {}
    let retry = literatureOnly ? undefined : state.quarantine.findLast(entry => !entry.scope && entry.stage === state.stage)?.findings
    for (let step = 0; step < maxSteps && (literatureOnly || state.stage !== 'done'); step++) {
      if (signal?.aborted) return finish('cancelled')
      const stage = stageContext.stage
      const phase = {
        workspace: location.workspace,
        signal,
        trace: async (type, action, fields) => {
          log(state, type, action, fields)
          await save(location, state)
        },
      }
      log(state, 'trace', 'stage_started', scope)
      let artifact
      let validArtifact = false
      let literatureReview
      let gate = 'execution'
      try {
        if (stage === 'experiment') {
          const root = join(location.workspace, '.autosci', 'experiments')
          await mkdir(root, { recursive: true, mode: 0o700 })
          if (await realpath(root) !== root) throw new Error('Invalid experiment directory')
          const id = randomUUID()
          phase.experimentDir = join(root, id)
          phase.experimentPrefix = `.autosci/experiments/${id}/`
          await mkdir(phase.experimentDir, { mode: 0o700 })
        }
        const context = reviewContext(stageContext, undefined, undefined, retry)
        const enrichment = await enrich?.(context, { projectId: state.projectId, signal })
        artifact = structuredClone(await produce({ ...context, ...enrichment }, phase))
        signal?.throwIfAborted()
        gate = 'form'
        const evidence = await verifyForm(stage, artifact, state, phase)
        validArtifact = true
        gate = 'content'
        const guard = await review({ ...reviewContext(stageContext, artifact, evidence), ...enrichment }, phase)
        signal?.throwIfAborted()
        validate(guardSchema, guard, 'guard review')
        if (guard.verdict !== 'Pass' && !guard.findings.length) throw new Error('Guard findings are required')
        if (guard.verdict === 'Block') {
          retry = guard.findings
          state.quarantine.push({ stage, artifact, findings: retry, ...scope })
          log(state, 'failure', 'content_blocked', scope)
          const attempts = (blockedAttempts.get(stage) ?? 0) + 1
          blockedAttempts.set(stage, attempts)
          await save(location, state)
          if (attempts === 2) return finish('content_blocked')
          continue
        }
        if (literatureOnly) {
          literatureReview = { question: stageContext.problem, artifact, guard, time: new Date().toISOString() }
          state.literatureReviews ??= []
          state.literatureReviews.push(literatureReview)
          log(state, 'trace', 'literature_review_accepted', { ...scope, verdict: guard.verdict })
        } else {
          advance(state, stage, artifact, guard)
        }
      } catch (error) {
        if (signal?.aborted) gate = 'cancelled'
        if (gate === 'content' && validArtifact) state.quarantine.push({ stage, artifact, findings: [], ...scope })
        const detail = gate === 'form' && error instanceof Error && !error.code &&
          /^(Invalid (artifact|paper ID|source URL)|Missing artifact|Literature requires|Paper entities need|Citations must refer|Evidence must be inside|Evidence path must be|Evidence file is invalid|Invalid experiment evidence|Reported metrics do not match|Only a review without blockers)/.test(error.message)
          ? error.message : undefined
        log(state, 'failure', gate, { ...scope, ...(detail ? { detail } : {}) })
        await save(location, state)
        return finish(gate)
      }
      retry = undefined
      blockedAttempts.delete(stage)
      await save(location, state)
      if (literatureReview) return { state, stop: 'done', literatureReview }
      await onCheckpoint?.(state)
    }
    return finish(state.stage === 'done' ? 'done' : 'step_budget')
  })
}
