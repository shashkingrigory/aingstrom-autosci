import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, relative } from 'node:path'
import { hasSecret } from './artifacts.js'

export function knowledgeSnapshot(state) {
  const { active } = state
  const accepted = stage => {
    if (!Object.hasOwn(active, stage)) return undefined
    const entry = state.history.findLast(item => item.stage === stage)
    if (['Pass', 'Warn'].includes(entry?.guard?.verdict)) return entry.guard.verdict
  }
  const literature = accepted('literature')
  const ideation = accepted('ideation')
  const experiment = accepted('experiment')
  const writing = accepted('writing')
  const papers = (literature ? active.literature.papers : []).map(({ id, title, url, excerpt, findings, entities }) => ({
    id, title, url, excerpt, findings, entities, trust: literature,
  }))
  const paperIds = new Set(papers.map(paper => paper.id))
  const artifacts = []
  if (ideation) artifacts.push({
    id: 'hypothesis', kind: 'hypothesis', trust: ideation, title: active.ideation.hypothesis,
    text: [active.ideation.rationale, active.ideation.expectedOutcome].join('\n'),
    paper_ids: active.ideation.paperIds.filter(id => paperIds.has(id)),
  })
  if (experiment) {
    const evidence = active.experiment
    artifacts.push({
      id: 'experiment', kind: 'experiment', trust: experiment, title: evidence.metric,
      text: `${evidence.methodology}\n${evidence.baseline}: ${evidence.baselineValue}; proposed: ${evidence.proposedValue}`,
      paper_ids: active.ideation?.paperIds.filter(id => paperIds.has(id)) ?? [],
      method: evidence.baseline, concept: evidence.metric,
    })
  }
  if (writing) artifacts.push({
    id: 'manuscript', kind: 'manuscript', trust: writing, title: active.writing.title,
    text: `${active.writing.abstract}\n${active.writing.conclusion}`,
    paper_ids: active.writing.paperIds.filter(id => paperIds.has(id)),
  })
  // Publish only reusable active artifacts. Peer comments, paths and discarded revisions stay local.
  return { title: state.problem, revision: state.events.length, papers, artifacts }
}

export async function knowledgeClient(workspace, env = process.env) {
  const { AUTOSCI_LTKG_URL: endpoint, AUTOSCI_LTKG_TOKEN_FILE: tokenFile } = env
  if (!endpoint && !tokenFile) return undefined
  const base = URL.parse(endpoint ?? 'http://127.0.0.1:8765')
  if (base?.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(base.hostname) ||
      base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('AutoSci knowledge URL must be a loopback HTTP origin')
  }
  if (!tokenFile || !isAbsolute(tokenFile)) throw new Error('Set an absolute path to the AutoSci knowledge token file')
  const local = relative(await realpath(workspace), await realpath(tokenFile))
  if (!isAbsolute(local) && local !== '..' && !local.startsWith('../') && !local.startsWith('..\\')) {
    throw new Error('Keep the AutoSci knowledge token file outside the research workspace')
  }
  const token = (await readFile(tokenFile, 'utf8')).trim()
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid AutoSci knowledge token file')

  async function request(path, method, data, signal) {
    const deadline = AbortSignal.timeout(30000)
    const body = JSON.stringify(data)
    if (body !== undefined && (hasSecret(body) || body.includes(token))) {
      throw new Error('Credentials cannot enter the knowledge graph')
    }
    const response = await fetch(new URL(path, base), {
      method, redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body,
    })
    if (!response.ok) throw new Error(`AutoSci knowledge service returned HTTP ${response.status}`)
    return response.json()
  }
  const draftPath = id => `/v1/evolve/drafts/${encodeURIComponent(id)}`
  return {
    sync(state, signal) {
      return request(`/v1/projects/${encodeURIComponent(state.projectId)}`, 'PUT', knowledgeSnapshot(state), signal)
    },
    async search(projectId, query, signal, diverse = false) {
      const result = await request('/v1/search', 'POST', {
        exclude_project: projectId, query, limit: 6, diverse,
      }, signal)
      return result.evidence
    },
    active: signal => request('/v1/evolve/active', 'GET', undefined, signal),
    createDraft: (proposal, signal) => request('/v1/evolve/drafts', 'POST', proposal, signal),
    inspectDraft: (id, signal) => request(draftPath(id), 'GET', undefined, signal),
    applyDraft: (id, signal) => request(`${draftPath(id)}/apply`, 'POST', undefined, signal),
    rollback: signal => request('/v1/evolve/rollback', 'POST', undefined, signal),
    record: (report, signal) => request('/v1/evolve/runs', 'POST', report, signal),
    monitor: signal => request('/v1/evolve/monitor', 'GET', undefined, signal),
    history: signal => request('/v1/evolve/history', 'GET', undefined, signal),
  }
}
