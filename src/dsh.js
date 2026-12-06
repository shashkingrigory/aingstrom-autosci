import { guardSchema, schemas } from './artifacts.js'
import { childPrompt, guardInstructions, instructions } from './prompts.js'
import { addFeedback, initialize, runResearch, status } from './sciflow.js'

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
    input: { hint: 'init <question> | run | status | feedback <reviewer comments>' },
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
          case 'run': {
            if (rest.length) return failure('Use /autosci run without arguments.')
            if (!agent.model.current()) return failure('Select a model in DSH before starting AutoSci.')
            const { state, stop } = await runResearch(workspace, {
              signal,
              produce(context, phase) {
                const { stage } = context
                return child(ctx, agent, stage, presetFor(stage), instructions[stage], schemas[stage], context, phase)
              },
              review(context, phase) {
                const preset = context.stage === 'literature' ? 'autosci-literature' : 'autosci'
                return child(ctx, agent, 'trust-guard', preset, guardInstructions, guardSchema, context, phase)
              },
            })
            const message = `${stopMessages[stop]} Current stage: ${state.stage}.`
            return ['done', 'step_budget', 'cancelled'].includes(stop) ? success(message) : failure(message)
          }
          default:
            return success('Use /autosci init <question>, /autosci run, /autosci status or /autosci feedback <comments>.')
        }
      } catch (error) {
        if (error instanceof SyntaxError) return failure('Active Memory could not be parsed.')
        if (error?.code) return failure('AutoSci could not access the project workspace.')
        return failure(error instanceof Error ? error.message : 'AutoSci failed.')
      }
    },
  })
}
