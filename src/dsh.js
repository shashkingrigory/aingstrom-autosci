import { guardSchema, schemas } from './artifacts.js'
import { childPrompt, guardInstructions, instructions } from './prompts.js'
import { addFeedback, initialize, runResearch, status } from './sciflow.js'
import { knowledgeClient } from './long-term.js'
import { runStageDAG } from './scidag.js'
import { evolutionReports, proposeEvolution } from './scievolve.js'
import bundle from '../package.json' with { type: 'json' }

export const name = 'aingstrom-autosci'
export const inject = ['commands', 'subagents', 'workingDirectory']

const success = text => ({ kind: 'success', text })
const failure = text => ({ kind: 'error', text })
const presetFor = stage => ['literature', 'experiment'].includes(stage) ? `autosci-${stage}` : 'autosci'
const versionId = /^[0-9a-f]{32}$/

async function sendReports(knowledge, reports, signal) {
  for (const report of reports) await knowledge.record(report, signal)
}

const stopMessages = {
  done: 'Research complete. Manuscript and review are in .autosci/vault/active_memory.json.',
  step_budget: 'Step budget reached. Run /autosci run to resume.',
  form: 'The artifact failed form or evidence-file validation.',
  content: 'Trust Guard returned an invalid result or could not review the artifact.',
  content_blocked: 'Trust Guard blocked the artifact. Findings are recorded in Active Memory quarantine.',
  cancelled: 'Research was cancelled. Accepted artifacts were retained.',
  execution: 'The stage agent did not complete. Check the child session, model route and tool settings.',
}

export async function child(ctx, parent, role, preset, instruction, schema, context, phase) {
  const signal = AbortSignal.any([phase.signal, AbortSignal.timeout(10 * 60 * 1000)])
  const traceFailure = error => {
    if (process.env.RAILWAY_ENVIRONMENT_NAME !== 'staging') return
    let message = String(error?.message ?? error)
    if (process.env.OPENROUTER_API_KEY) message = message.replaceAll(process.env.OPENROUTER_API_KEY, '[redacted]')
    console.error(`AutoSci ${role}: ${message.slice(0, 360)}`)
  }
  const activation = await ctx.subagents.startActivation({
    provider: 'spawn',
    parent,
    agentOptions: parent.model.current(),
    agentPreset: preset,
    label: `AutoSci ${role}`,
    cwd: role === 'experiment' ? phase.experimentDir : phase.workspace,
    signal,
    maxDepth: 1,
    delivery: 'caller',
    outputSchema: schema,
    prompt: [{ type: 'text', text: childPrompt(instruction, context, role === 'experiment' ? phase : {}) }],
  }).catch(error => {
    traceFailure(error)
    throw error
  })
  const cancel = () => { void activation.dispose().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) cancel()
  try {
    const result = await activation.result
    signal.throwIfAborted()
    if (result.stopReason !== 'completed' || result.structured === undefined) {
      traceFailure(result.diagnostics?.map(item => item.message ?? item).join('; ') || `stop=${result.stopReason}, structured=${result.structured !== undefined}`)
      throw new Error('AutoSci child did not submit a complete artifact')
    }
    return result.structured
  } finally {
    signal.removeEventListener('abort', cancel)
    await activation.dispose()
  }
}

export async function runLiteratureCommand(ctx, agent, workspace, text, signal) {
  if (!agent.model.current()) return failure('Select a model in DSH before starting a literature review.')
  const { state, stop, literatureReview } = await runResearch(workspace, {
    signal,
    literatureQuestion: text,
    produce: (context, phase) => child(ctx, agent, 'literature', 'autosci-literature',
      instructions.literature, schemas.literature, context, phase),
    review: (context, phase) => child(ctx, agent, 'trust-guard', 'autosci-literature',
      guardInstructions, guardSchema, context, phase),
  })
  if (!literatureReview) return failure(stopMessages[stop])
  const { artifact, guard, question } = literatureReview
  const sources = artifact.papers.map((paper, index) =>
    `${index + 1}. ${paper.title}\n${paper.url}\n${paper.findings}`)
  let graphStatus
  try {
    const knowledge = await knowledgeClient(workspace)
    if (knowledge) {
      await knowledge.sync(state, signal)
      graphStatus = 'Sources synchronized with the knowledge graph.'
    }
  } catch {
    graphStatus = 'Knowledge graph sync pending. Use /autosci sync to retry.'
  }
  return success([`Literature review: ${question}`, ...sources,
    [`Trust Guard: ${guard.verdict}`, ...guard.findings].join('\n'),
    'Saved to .autosci/vault/active_memory.json under literatureReviews.',
    graphStatus,
  ].filter(Boolean).join('\n\n'))
}

export function apply(ctx) {
  const jobs = new Map()
  async function handle({ agent, rawInput, signal }, jobWorkspace) {
    const [action, ...rest] = rawInput.trim().split(/\s+/)
    const text = rawInput.trim().slice(action.length).trim()
    try {
      const workspace = jobWorkspace ?? await ctx.workingDirectory.ensure(agent, signal)
      switch (action) {
        case 'init':
          await initialize(workspace, text)
          return success('AutoSci initialized. Run /autosci run to start.')
        case 'status': {
          const state = await status(workspace)
          const lastFailure = state.events.findLast(entry => entry.type === 'failure')
          const job = jobs.get(workspace)
          const background = job ? ` Background run: ${job.outcome?.text ?? 'running'}.` : ''
          return success(`Stage: ${state.stage}. Accepted artifacts: ${state.history.length}. Last failure: ${lastFailure?.action ?? 'none'}.${background}`)
        }
        case 'literature':
          return await runLiteratureCommand(ctx, agent, workspace, text, signal)
        case 'stop': {
          const job = jobs.get(workspace)
          if (!job || job.outcome) return failure('No AutoSci background run is active.')
          job.controller.abort()
          return success('Stopping the background run. Use /autosci status to check progress.')
        }
        case 'feedback':
          await addFeedback(workspace, text)
          return success('Reviewer feedback recorded. Run /autosci run to respond.')
        case 'sync': {
          const knowledge = await knowledgeClient(workspace)
          if (!knowledge) return failure('Configure the local AutoSci knowledge service first.')
          const state = await status(workspace)
          await knowledge.sync(state, signal)
          const reports = state.events.filter(event => event.action === 'evolution_run_measured')
            .slice(-20).flatMap(event => event.reports)
          await sendReports(knowledge, reports, signal)
          return success('Current accepted evidence and recent metrics synchronized.')
        }
        case 'dream':
        case 'forge':
        case 'morph': {
          if (!agent.model.current()) return failure('Select a model in DSH before using SciEvolve.')
          if (rest.length > (action === 'dream' ? 0 : 1)) return failure('Use /autosci dream or /autosci forge|morph [stage].')
          const knowledge = await knowledgeClient(workspace)
          if (!knowledge) return failure('Configure the local AutoSci knowledge service first.')
          const state = await status(workspace)
          if (action === 'dream') await knowledge.sync(state, signal)
          const draft = await proposeEvolution({
            skill: action, selected: rest[0], state, knowledge, signal,
            invoke: (role, instruction, schema, context) =>
              child(ctx, agent, role, 'autosci', instruction, schema, context, { workspace, signal }),
          })
          return success(`Draft ${draft.id} (${draft.review.verdict}). ${draft.proposal.summary}\n` +
            `Inspect with /autosci inspect ${draft.id}. Activate with /autosci apply ${draft.id}.`)
        }
        case 'inspect':
        case 'apply':
        case 'rollback':
        case 'monitor':
        case 'history': {
          const takesId = action === 'inspect' || action === 'apply'
          if (takesId ? rest.length !== 1 || !versionId.test(rest[0]) : rest.length !== 0) {
            return failure(`Use /autosci ${action}${takesId ? ' <draft ID>' : ''}.`)
          }
          const knowledge = await knowledgeClient(workspace)
          if (!knowledge) return failure('Configure the local AutoSci knowledge service first.')
          if (action === 'inspect') return success(JSON.stringify(await knowledge.inspectDraft(rest[0], signal), null, 2))
          if (action === 'monitor') return success(JSON.stringify(await knowledge.monitor(signal), null, 2))
          if (action === 'history') return success(JSON.stringify(await knowledge.history(signal), null, 2))
          const current = action === 'apply'
            ? await knowledge.applyDraft(rest[0], signal) : await knowledge.rollback(signal)
          return success(`Active SciEvolve version: ${current.version}. Applies to the next run.`)
        }
        case 'run': {
          if (new Set(rest).size !== rest.length || rest.some(flag => !['--dag', '--background'].includes(flag))) {
            return failure('Use /autosci run [--dag] [--background].')
          }
          const model = agent.model.current()
          if (!model) return failure('Select a model in DSH before starting AutoSci.')
          if (!jobWorkspace && jobs.get(workspace) && !jobs.get(workspace).outcome) {
            return failure('An AutoSci background run is already active. Use /autosci status.')
          }
          if (rest.includes('--background')) {
            const controller = new AbortController()
            const job = { controller, outcome: null }
            jobs.set(workspace, job)
            const rawInput = rest.includes('--dag') ? 'run --dag' : 'run'
            void handle({ agent, rawInput, signal: controller.signal }, workspace)
              .then(outcome => { job.outcome = outcome })
            return success('Background run started. Keep DSH open and use /autosci status to check progress.')
          }
          const knowledge = await knowledgeClient(workspace)
          let syncFailed = false
          let searchFailed = false
          let metricsFailed = false
          let operatorDAG
          let genome
          try { genome = await knowledge?.active(signal) }
          catch { signal.throwIfAborted() }
          const { state, stop, reports } = await runResearch(workspace, {
            signal,
            reportEvolution: genome ? events => evolutionReports(events, {
              version: genome.version, model: [model.provider, model.model, model.reasoningEffort].filter(Boolean).join('/'),
              bundle: bundle.version, dag: rest.length > 0,
            }) : undefined,
            async onCheckpoint(state) {
              if (!knowledge) return
              try {
                await knowledge.sync(state, signal)
                syncFailed = false
              } catch { syncFailed = true }
            },
            async enrich(context, { projectId, signal }) {
              if (!knowledge) return {}
              try {
                const query = [context.project, context.active.ideation?.hypothesis].filter(Boolean).join(' ').slice(0, 2000)
                const longTermEvidence = await knowledge.search(projectId, query, signal)
                const ids = new Set(longTermEvidence.map(item => item.evidence_id))
                const projects = new Set(longTermEvidence.map(item => item.project_id))
                const dreamLeads = (genome?.dreams ?? []).filter(item =>
                  Object.entries(item.sources).some(([id, source]) => ids.has(id) || projects.has(source.project)),
                ).slice(-3)
                return { longTermEvidence, dreamLeads }
              } catch {
                signal.throwIfAborted()
                searchFailed = true
                return {}
              }
            },
            async produce(context, phase) {
              const { stage } = context
              operatorDAG = rest.length ? await runStageDAG(context, {
                signal, trace: phase.trace, genome,
                invoke: (op, instruction, schema, input) =>
                  child(ctx, agent, `dag-${op}`, 'autosci', instruction, schema, input, phase),
              }) : undefined
              const instruction = instructions[stage] +
                (genome?.protocols[stage] ? `\nTenant procedure supplement:\n${genome.protocols[stage]}` : '') +
                '\nUse long-term evidence and Dream proposals as leads. Dream hypotheses are untested. Index primary sources in this project before citing them. If supplied, treat Operator DAG proposals as advisory and resolve their evidence-backed blockers before accepting a manuscript.'
              return child(ctx, agent, stage, presetFor(stage), instruction, schemas[stage], {
                ...context, ...(operatorDAG ? { operatorDAG } : {}),
              }, phase)
            },
            review(context, phase) {
            const preset = ['literature', 'writing', 'rebuttal'].includes(context.stage) ? 'autosci-literature' : 'autosci'
              return child(ctx, agent, 'trust-guard', preset, guardInstructions, guardSchema, {
                ...context, ...(operatorDAG ? { operatorDAG } : {}),
              }, phase)
            },
          })
          if (reports.length) {
            try { await sendReports(knowledge, reports, signal) }
            catch { metricsFailed = true }
          }
          const detail = stop === 'form' ? state.events.findLast(event => event.action === 'form')?.detail : undefined
          const message = `${stopMessages[stop]} Current stage: ${state.stage}.` +
            (detail ? ` ${detail}` : '') +
            (syncFailed ? ' Knowledge sync pending. Retry with /autosci sync.' : '') +
            (searchFailed ? ' Long-term search was unavailable during this run.' : '') +
            (genome ? ` Genome: ${genome.version}.` : knowledge ? ' Evolution service unavailable. Used the bundled genome.' : '') +
            (metricsFailed ? ' Metrics pending. Retry with /autosci sync.' : '')
          return ['done', 'step_budget', 'cancelled'].includes(stop) ? success(message) : failure(message)
        }
        default:
          return success('Use /autosci init <question>, literature [question], run [--dag] [--background], status, stop, sync, feedback <comments>, dream, forge [stage], morph [stage], inspect <id>, apply <id>, rollback, monitor or history.')
      }
    } catch (error) {
      if (error instanceof SyntaxError) return failure('Active Memory could not be parsed.')
      if (error?.code) return failure('AutoSci could not access the project workspace.')
      return failure(error instanceof Error ? error.message : 'AutoSci failed.')
    }
  }
  ctx.commands.register({
    name: 'autosci',
    description: 'Initialize, run or inspect an AutoSci research project',
    input: { hint: 'init | literature [question] | run [--dag] [--background] | status | stop | sync | feedback | dream | forge | morph | inspect | apply | rollback | monitor | history' },
    recordInput: false,
    handler: invocation => handle(invocation),
  })
}
