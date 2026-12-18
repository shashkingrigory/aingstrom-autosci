import { createHash } from 'node:crypto'
import { isAbsolute, relative, resolve } from 'node:path'
import { readFile, realpath, stat } from 'node:fs/promises'

export const stages = ['literature', 'ideation', 'experiment', 'writing', 'rebuttal']
export const reviewRoutes = {
  PASS: 'done',
  REVISE_EXPERIMENT: 'experiment',
  REVISE_WRITING: 'writing',
  REJECT_HYPOTHESIS: 'ideation',
}

const string = { type: 'string' }
const number = { type: 'number' }
const array = items => ({ type: 'array', items })
const object = properties => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
})

export const guardSchema = object({
  verdict: { type: 'string', enum: ['Pass', 'Warn', 'Block'] },
  findings: array(string),
})

const paper = object({
  id: string, title: string, url: string, excerpt: string, findings: string,
})
paper.properties.entities = array(object({
  kind: { type: 'string', enum: ['concept', 'method', 'foundation', 'person'] },
  name: string, quote: string,
}))

export const schemas = {
  literature: object({ papers: array(paper) }),
  ideation: object({
    hypothesis: string, rationale: string, paperIds: array(string), expectedOutcome: string,
  }),
  experiment: object({
    codePath: string, resultsPath: string, reproduction: string, methodology: string,
    baseline: string, metric: string, baselineValue: number, proposedValue: number,
  }),
  writing: object({
    title: string, abstract: string, introduction: string, method: string, results: string,
    conclusion: string, paperIds: array(string),
  }),
  rebuttal: object({
    verdict: { type: 'string', enum: Object.keys(reviewRoutes) },
    issues: array(object({ severity: { type: 'string', enum: ['blocker', 'minor'] }, text: string })),
    response: string,
  }),
}

export function validate(schema, value, field = 'artifact') {
  const invalid = () => { throw new Error(`Invalid ${field}`) }
  switch (schema.type) {
    case 'object':
      if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
      if (Object.keys(value).some(name => !Object.hasOwn(schema.properties, name))) invalid()
      for (const [name, child] of Object.entries(schema.properties)) {
        if (Object.hasOwn(value, name)) validate(child, value[name], `${field}.${name}`)
        else if (schema.required.includes(name)) throw new Error(`Missing ${field}.${name}`)
      }
      break
    case 'array':
      if (!Array.isArray(value) || value.length > 20) invalid()
      value.forEach(entry => validate(schema.items, entry, `${field}[]`))
      break
    case 'string':
      if (typeof value !== 'string' || !value.trim() || value.length > 12000 || hasSecret(value)) invalid()
      if (schema.enum && !schema.enum.includes(value)) invalid()
      break
    case 'number':
      if (!Number.isFinite(value)) invalid()
      break
  }
}

export function hasSecret(text) {
  return /sk-or-v1-[\da-z_-]{16,}|Bearer\s+[\da-z_.-]{20,}|https?:\/\/[^\s/]+:[^\s/@]+@/i.test(text)
}

async function evidenceFile(workspace, experimentDir, name, maxBytes) {
  if (isAbsolute(name) || name.includes(':')) throw new Error('Evidence path must be workspace-relative')
  const file = await realpath(resolve(workspace, name))
  const local = relative(experimentDir, file)
  if (!local || local === '..' || local.startsWith('../') || local.startsWith('..\\') || isAbsolute(local)) {
    throw new Error('Evidence must be inside the current experiment directory')
  }
  const details = await stat(file)
  if (!details.isFile() || details.size > maxBytes) throw new Error('Evidence file is invalid or too large')
  return readFile(file, 'utf8')
}

export async function verifyForm(stage, artifact, state, { workspace, experimentDir }) {
  validate(schemas[stage], artifact)
  if (stage === 'literature') {
    for (const paper of artifact.papers) {
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(paper.id)) {
        const doi = /^(?:doi:)?10\.\d{4,9}\/\S+$/i.test(paper.id)
        const key = doi ? paper.id.replace(/^doi:/i, '').toLowerCase() : paper.url
        paper.id = (doi ? 'doi-' : 'paper-') + createHash('sha256').update(key).digest('hex').slice(0, 24)
      }
    }
    const ids = new Set(artifact.papers.map(paper => paper.id))
    if (ids.size < 3 || ids.size !== artifact.papers.length ||
        new Set(artifact.papers.map(paper => paper.url)).size !== ids.size) {
      throw new Error('Literature requires at least three distinct sources')
    }
    for (const paper of artifact.papers) {
      const url = URL.parse(paper.url)
      if (url?.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid source URL')
      if (paper.entities) {
        paper.entities = paper.entities.filter(entity =>
          entity.name.length <= 240 && entity.quote.length <= 500 && paper.excerpt.includes(entity.quote),
        )
      }
    }
  }
  if (stage === 'ideation' || stage === 'writing') {
    const paperIds = new Set(state.active.literature.papers.map(paper => paper.id))
    if (artifact.paperIds.length === 0 || artifact.paperIds.some(id => !paperIds.has(id))) {
      throw new Error('Citations must refer to indexed papers')
    }
  }
  if (stage === 'experiment') {
    const code = await evidenceFile(workspace, experimentDir, artifact.codePath, 128000)
    const raw = await evidenceFile(workspace, experimentDir, artifact.resultsPath, 32000)
    if (!code.trim() || hasSecret(code) || hasSecret(raw)) throw new Error('Invalid experiment evidence')
    let results
    try { results = JSON.parse(raw) }
    catch { throw new Error('Experiment results must be valid JSON') }
    for (const name of ['baselineValue', 'proposedValue']) {
      if (results[name] !== artifact[name]) throw new Error('Reported metrics do not match the results file')
    }
    for (const name of ['baseline', 'metric']) {
      validate({ type: 'string' }, results[name], `results.${name}`)
      const description = artifact[name]
      if (description !== results[name] &&
          !(name === 'baseline' && description.startsWith(results[name] + ' '))) {
        throw new Error('Reported metrics do not match the results file')
      }
      artifact[name] = results[name]
    }
    return { code, results: Object.fromEntries(['baseline', 'metric', 'baselineValue', 'proposedValue']
      .map(name => [name, results[name]])) }
  }
  if (stage === 'rebuttal') {
    const hasBlocker = artifact.issues.some(issue => issue.severity === 'blocker')
    if ((artifact.verdict === 'PASS') === hasBlocker) {
      throw new Error('Only a review without blockers may pass')
    }
  }
  return null
}
