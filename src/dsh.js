import { guardSchema, schemas } from './artifacts.js'
import { childPrompt, guardInstructions, instructions } from './prompts.js'
import { addFeedback, initialize, runResearch, status } from './sciflow.js'
import { knowledgeClient } from './long-term.js'
import { runStageDAG } from './scidag.js'

export const name = 'aingstrom-autosci'
export const inject = ['commands', 'subagents', 'workingDirectory']

const success = text => ({ kind: 'success', text })
const failure = text => ({ kind: 'error', text })
const presetFor = stage => ['literature', 'experiment'].includes(stage) ? `autosci-${stage}` : 'autosci'

const stopMessages = {
  done: 'Research complete. Manuscript and review are in .autosci/vault/active_memory.json.',
  step_budget: 'Step budget reached. Run /autosci run to resume.',
  form: 'The artifact failed form or evidence-file validation.',
  content: 'Trust Guard returned an invalid result or could not review the artifact.',
  content_blocked: 'Trust Guard blocked the artifact. Findings are recorded in Active Memory quarantine.',
  cancelled: 'Research was cancelled. Accepted artifacts were retained.',
  execution: 'The stage agent did not complete. Check the child session, model route and tool settings.',
}

async function child(ctx, parent, role, preset, instruction, schema, context, phase) {
  const signal = AbortSignal.any([phase.signal, AbortSignal.timeout(10 * 60 * 1000)])
  const activation = await ctx.subagents.startActivation({
    provider: 'spawn',
    parent,
    agentPreset: preset,
    label: `AutoSci ${role}`,
    cwd: role === 'experiment' ? phase.experimentDir : phase.workspace,
    signal,
    maxDepth: 1,
    delivery: 'caller',
    outputSchema: schema,
    prompt: [{ type: 'text', text: childPrompt(instruction, context, role === 'experiment' ? phase : {}) }],
  })
  const cancel = () => { void activation.dispose().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) cancel()
  try {
    const result = await activation.result
    signal.throwIfAborted()
    if (result.stopReason !== 'completed' || result.structured === undefined) {
      throw new Error('AutoSci child did not submit a complete artifact')
    }
    return result.structured
  } finally {
    signal.removeEventListener('abort', cancel)
    await activation.dispose()
  }
}

export function apply(ctx) {
  ctx.commands.register({
    name: 'autosci',
    description: 'Initialize, run or inspect an AutoSci research project',
    input: { hint: 'init <question> | run [--dag] | sync | status | feedback <reviewer comments>' },
    recordInput: false,
    async handler({ agent, rawInput, signal }) {
      const [action, ...rest] = rawInput.trim().split(/\s+/)
      const text = rawInput.trim().slice(action.length).trim()
      try {
        const workspace = await ctx.workingDirectory.ensure(agent, signal)
        switch (action) {
          case 'init':
            await initialize(workspace, text)
            return success('AutoSci initialized. Run /autosci run to start.')
          case 'status': {
            const state = await status(workspace)
            const lastFailure = state.events.findLast(entry => entry.type === 'failure')
            return success(`Stage: ${state.stage}. Accepted artifacts: ${state.history.length}. Last failure: ${lastFailure?.action ?? 'none'}.`)
          }
          case 'feedback':
            await addFeedback(workspace, text)
            return success('Reviewer feedback recorded. Run /autosci run to respond.')
          case 'sync': {
            const knowledge = await knowledgeClient(workspace)
            if (!knowledge) return failure('Configure the local AutoSci knowledge service first.')
            await knowledge.sync(await status(workspace), signal)
            return success('Current accepted evidence synchronized.')
          }
          case 'run': {
            if (rest.length && !(rest.length === 1 && rest[0] === '--dag')) return failure('Use /autosci run [--dag].')
            if (!agent.model.current()) return failure('Select a model in DSH before starting AutoSci.')
            const knowledge = await knowledgeClient(workspace)
            let syncFailed = false
            let searchFailed = false
            let operatorDAG
            const { state, stop } = await runResearch(workspace, {
              signal,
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
                  return { longTermEvidence: await knowledge.search(projectId, query, signal) }
                } catch {
                  signal.throwIfAborted()
                  searchFailed = true
                  return {}
                }
              },
              async produce(context, phase) {
                const { stage } = context
                operatorDAG = rest.length ? await runStageDAG(context, {
                  signal, trace: phase.trace,
                  invoke: (op, instruction, schema, input) =>
                    child(ctx, agent, `dag-${op}`, 'autosci', instruction, schema, input, phase),
                }) : undefined
                const instruction = instructions[stage] +
                  '\nUse long-term evidence as leads. Index primary sources in this project before citing them. If supplied, treat Operator DAG proposals as advisory and resolve their evidence-backed blockers before accepting a manuscript.'
                return child(ctx, agent, stage, presetFor(stage), instruction, schemas[stage], {
                  ...context, ...(operatorDAG ? { operatorDAG } : {}),
                }, phase)
              },
              review(context, phase) {
                const preset = context.stage === 'literature' ? 'autosci-literature' : 'autosci'
                return child(ctx, agent, 'trust-guard', preset, guardInstructions, guardSchema, {
                  ...context, ...(operatorDAG ? { operatorDAG } : {}),
                }, phase)
              },
            })
            const message = `${stopMessages[stop]} Current stage: ${state.stage}.` +
              (syncFailed ? ' Knowledge sync pending. Retry with /autosci sync.' : '') +
              (searchFailed ? ' Long-term search was unavailable during this run.' : '')
            return ['done', 'step_budget', 'cancelled'].includes(stop) ? success(message) : failure(message)
          }
          default:
            return success('Use /autosci init <question>, /autosci run [--dag], /autosci sync, /autosci status or /autosci feedback <comments>.')
        }
      } catch (error) {
        if (error instanceof SyntaxError) return failure('Active Memory could not be parsed.')
        if (error?.code) return failure('AutoSci could not access the project workspace.')
        return failure(error instanceof Error ? error.message : 'AutoSci failed.')
      }
    },
  })
}
