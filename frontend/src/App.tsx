import { useState, useEffect, useRef, useMemo } from 'react'

type Deployment = {
  id: string
  git_url: string
  status: string
  url: string | null
  created_at: string
}

const STATUS_META: Record<string, { color: string; label: string; pulse?: boolean }> = {
  pending:  { color: 'var(--text-muted)', label: 'Queued',    pulse: true },
  cloning:  { color: 'var(--amber)',      label: 'Cloning',   pulse: true },
  building: { color: 'var(--amber)',      label: 'Building',  pulse: true },
  starting: { color: 'var(--amber)',      label: 'Starting',  pulse: true },
  running:  { color: 'var(--green)',      label: 'Ready' },
  failed:   { color: 'var(--red)',        label: 'Failed' },
}

function StatusDot({ status, size = 8 }: { status: string; size?: number }) {
  const meta = STATUS_META[status] ?? STATUS_META.pending
  return (
    <span
      className={meta.pulse ? 'pulse' : ''}
      style={{
        display: 'inline-block',
        width: size,
        height: size,
        borderRadius: '50%',
        background: meta.color,
        flexShrink: 0,
        boxShadow: meta.pulse ? `0 0 0 3px ${meta.color}22` : undefined,
      }}
    />
  )
}

function StatusLabel({ status }: { status: string }) {
  const meta = STATUS_META[status] ?? STATUS_META.pending
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--text-secondary)', fontSize: 13 }}>
      <StatusDot status={status} />
      {meta.label}
    </span>
  )
}

// "https://github.com/Elijah-hash7/TomSkid" -> "Elijah-hash7/TomSkid"
function parseRepo(gitUrl: string): { owner: string; repo: string; full: string } {
  const cleaned = gitUrl.replace(/\.git$/, '').replace(/^https?:\/\/[^/]+\//, '')
  const [owner = '', repo = ''] = cleaned.split('/')
  return { owner, repo, full: `${owner}/${repo}` }
}

function timeAgo(iso: string): string {
  const then = new Date(iso.endsWith('Z') ? iso : iso + 'Z').getTime()
  const diff = Math.max(0, Date.now() - then)
  const s = Math.floor(diff / 1000)
  if (s < 5)    return 'just now'
  if (s < 60)   return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60)   return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24)   return `${h}h ago`
  const d = Math.floor(h / 24)
  return `${d}d ago`
}

const ICON = {
  triangle: (
    <svg width="14" height="14" viewBox="0 0 76 65" fill="currentColor"><path d="M37.5274 0L75.0548 65H0L37.5274 0Z"/></svg>
  ),
  external: (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M7 7h10v10"/><path d="M7 17 17 7"/>
    </svg>
  ),
  trash: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6 18 20a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
    </svg>
  ),
  settings: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3"/>
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>
    </svg>
  ),
}

export default function App() {
  const [gitUrl, setGitUrl]           = useState('')
  const [envVars, setEnvVars]         = useState('')
  const [showEnv, setShowEnv]         = useState(false)
  const [submitting, setSubmitting]   = useState(false)
  const [deployments, setDeployments] = useState<Deployment[]>([])
  const [selectedId, setSelectedId]   = useState<string | null>(null)
  const [logs, setLogs]               = useState<string[]>([])
  const [streaming, setStreaming]     = useState(false)
  const [, setTick]                   = useState(0) // force re-render so timeAgo updates

  const esRef      = useRef<EventSource | null>(null)
  const logsEndRef = useRef<HTMLDivElement>(null)

  // Tick every 30s so "2m ago" labels stay fresh.
  useEffect(() => {
    const t = setInterval(() => setTick(x => x + 1), 30_000)
    return () => clearInterval(t)
  }, [])

  // Poll deployments every 2s so status badges stay live.
  useEffect(() => {
    function load() {
      fetch('/deployments').then(r => r.json()).then(setDeployments).catch(() => {})
    }
    load()
    const t = setInterval(load, 2000)
    return () => clearInterval(t)
  }, [])

  // Open SSE log stream whenever the selected deployment changes.
  useEffect(() => {
    if (esRef.current) { esRef.current.close(); esRef.current = null }
    setLogs([])
    setStreaming(false)

    if (!selectedId) return

    setStreaming(true)
    const es = new EventSource(`/deployments/${selectedId}/logs/stream`)
    esRef.current = es

    es.onmessage = (e) => setLogs(prev => [...prev, e.data])

    // "done" fires when the build pipeline finishes. On success we keep the
    // connection open so container logs keep streaming. On failure we close.
    es.addEventListener('done', (e: MessageEvent) => {
      setStreaming(false)
      if (e.data === 'failed') es.close()
    })

    es.onerror = () => { setStreaming(false); es.close() }
    return () => es.close()
  }, [selectedId])

  // Auto-scroll logs to bottom as new lines come in.
  useEffect(() => {
    logsEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [logs])

  async function deploy() {
    const url = gitUrl.trim()
    if (!url || submitting) return
    setSubmitting(true)
    try {
      const res = await fetch('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gitUrl: url, env: envVars }),
      })
      const dep: Deployment = await res.json()
      setGitUrl('')
      setEnvVars('')
      setShowEnv(false)
      setSelectedId(dep.id)
    } finally {
      setSubmitting(false)
    }
  }

  async function remove(id: string) {
    if (!confirm('Delete this deployment? The container, image, and logs will all be removed.')) return
    setDeployments(prev => prev.filter(d => d.id !== id))
    if (selectedId === id) setSelectedId(null)
    await fetch(`/deployments/${id}`, { method: 'DELETE' }).catch(() => {})
  }

  const selected = useMemo(
    () => deployments.find(d => d.id === selectedId) ?? null,
    [deployments, selectedId]
  )

  return (
    <>
      {/* ── Top bar ────────────────────────────────────────────────── */}
      <header style={{
        display: 'flex', alignItems: 'center', gap: 14,
        padding: '12px 20px',
        borderBottom: '1px solid var(--border)',
        background: 'var(--bg-elevated)',
        flexShrink: 0,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingRight: 6 }}>
          <span style={{ color: 'var(--text-primary)' }}>{ICON.triangle}</span>
          <span style={{ fontWeight: 600, fontSize: 15, letterSpacing: -0.2 }}>deployKit</span>
        </div>

        <div style={{ width: 1, height: 22, background: 'var(--border)' }} />

        <input
          value={gitUrl}
          onChange={e => setGitUrl(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && deploy()}
          placeholder="https://github.com/user/repo"
          style={{ flex: 1, padding: '8px 12px', fontSize: 13 }}
        />

        <button
          onClick={() => setShowEnv(s => !s)}
          title="Add environment variables"
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 6,
            padding: '7px 12px',
            background: showEnv ? 'var(--bg-hover)' : 'transparent',
            color: 'var(--text-secondary)',
            border: '1px solid var(--border-strong)',
            borderRadius: 'var(--radius-sm)',
            fontSize: 13,
          }}
          onMouseEnter={e => { e.currentTarget.style.background = 'var(--bg-hover)'; e.currentTarget.style.color = 'var(--text-primary)' }}
          onMouseLeave={e => { e.currentTarget.style.background = showEnv ? 'var(--bg-hover)' : 'transparent'; e.currentTarget.style.color = 'var(--text-secondary)' }}
        >
          {ICON.settings}
          Env
          {envVars.trim() && (
            <span style={{ display: 'inline-block', width: 6, height: 6, borderRadius: '50%', background: 'var(--green)' }} />
          )}
        </button>

        <button
          onClick={deploy}
          disabled={submitting || !gitUrl.trim()}
          style={{
            padding: '8px 16px',
            background: 'var(--accent)',
            color: 'var(--accent-fg)',
            borderRadius: 'var(--radius-sm)',
            fontSize: 13,
            fontWeight: 500,
            opacity: (!gitUrl.trim() || submitting) ? 0.4 : 1,
          }}
          onMouseEnter={e => { if (!e.currentTarget.disabled) e.currentTarget.style.background = 'var(--accent-hover)' }}
          onMouseLeave={e => { e.currentTarget.style.background = 'var(--accent)' }}
        >
          {submitting ? 'Deploying…' : 'Deploy'}
        </button>
      </header>

      {/* Env textarea drawer */}
      {showEnv && (
        <div style={{
          padding: '14px 20px',
          background: 'var(--bg-elevated)',
          borderBottom: '1px solid var(--border)',
          flexShrink: 0,
        }}>
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8 }}>
            Environment variables — one <code style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>KEY=VALUE</code> per line. Lines starting with <code style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>#</code> are ignored.
          </div>
          <textarea
            value={envVars}
            onChange={e => setEnvVars(e.target.value)}
            placeholder={'DATABASE_URL=postgres://...\nAPI_KEY=sk-...\n# secret note: these stay in the deployKit DB'}
            spellCheck={false}
            rows={5}
            style={{
              width: '100%',
              padding: '10px 12px',
              fontFamily: 'var(--font-mono)',
              fontSize: 12.5,
              lineHeight: 1.6,
              resize: 'vertical',
            }}
          />
        </div>
      )}

      {/* ── Body ──────────────────────────────────────────────────── */}
      <div style={{ flex: 1, display: 'flex', overflow: 'hidden', minHeight: 0 }}>

        {/* Left: deployment list */}
        <aside style={{
          width: 320,
          borderRight: '1px solid var(--border)',
          background: 'var(--bg-elevated)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}>
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '12px 16px',
            borderBottom: '1px solid var(--border)',
          }}>
            <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: 0.6 }}>
              Deployments
            </span>
            <span style={{ fontSize: 12, color: 'var(--text-faint)', fontFamily: 'var(--font-mono)' }}>
              {deployments.length}
            </span>
          </div>

          <div style={{ flex: 1, overflowY: 'auto' }}>
            {deployments.length === 0 && (
              <div style={{ padding: 28, textAlign: 'center', color: 'var(--text-faint)', fontSize: 13 }}>
                <div style={{ fontSize: 28, marginBottom: 8 }}>○</div>
                <div>No deployments yet.</div>
                <div style={{ marginTop: 4, fontSize: 12 }}>Paste a repo URL above to begin.</div>
              </div>
            )}

            {deployments.map(dep => {
              const repo = parseRepo(dep.git_url)
              const isSelected = dep.id === selectedId
              return (
                <div
                  key={dep.id}
                  onClick={() => setSelectedId(dep.id)}
                  style={{
                    position: 'relative',
                    padding: '12px 16px',
                    borderBottom: '1px solid var(--border)',
                    cursor: 'pointer',
                    background: isSelected ? 'var(--bg-hover)' : 'transparent',
                    borderLeft: `2px solid ${isSelected ? 'var(--accent)' : 'transparent'}`,
                    transition: 'background-color 120ms ease, border-color 120ms ease',
                  }}
                  onMouseEnter={e => { if (!isSelected) e.currentTarget.style.background = 'var(--bg-subtle)' }}
                  onMouseLeave={e => { if (!isSelected) e.currentTarget.style.background = 'transparent' }}
                >
                  <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{
                        fontSize: 13.5, fontWeight: 500, color: 'var(--text-primary)',
                        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                      }}>
                        {repo.repo || repo.full || dep.git_url}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                        {repo.owner}
                      </div>
                    </div>

                    <button
                      onClick={e => { e.stopPropagation(); remove(dep.id) }}
                      title="Delete"
                      style={{
                        padding: 4,
                        color: 'var(--text-faint)',
                        borderRadius: 4,
                        display: 'flex',
                      }}
                      onMouseEnter={e => { e.currentTarget.style.background = '#3a1010'; e.currentTarget.style.color = 'var(--red)' }}
                      onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = 'var(--text-faint)' }}
                    >
                      {ICON.trash}
                    </button>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 }}>
                    <StatusLabel status={dep.status} />
                    <span style={{ color: 'var(--text-faint)' }}>·</span>
                    <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      {timeAgo(dep.created_at)}
                    </span>
                  </div>
                </div>
              )
            })}
          </div>
        </aside>

        {/* Right: log panel */}
        <main style={{ flex: 1, display: 'flex', flexDirection: 'column', background: 'var(--bg-base)', overflow: 'hidden' }}>
          {!selectedId && (
            <div style={{
              flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
              color: 'var(--text-faint)', fontSize: 13,
            }}>
              <div style={{ textAlign: 'center' }}>
                <div style={{ fontSize: 28, marginBottom: 12, color: 'var(--text-faint)' }}>{ICON.triangle}</div>
                <div>Select a deployment to view logs.</div>
              </div>
            </div>
          )}

          {selectedId && selected && (
            <>
              {/* Detail header */}
              <div style={{
                padding: '14px 24px',
                borderBottom: '1px solid var(--border)',
                background: 'var(--bg-elevated)',
                display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <StatusDot status={selected.status} size={10} />
                  <span style={{ fontSize: 14, fontWeight: 600 }}>
                    {STATUS_META[selected.status]?.label ?? selected.status}
                  </span>
                </div>

                <div style={{ width: 1, height: 18, background: 'var(--border)' }} />

                <div style={{ fontSize: 13, color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
                  {parseRepo(selected.git_url).full}
                </div>

                {selected.url && (
                  <a
                    href={selected.url}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 6,
                      padding: '5px 10px',
                      fontSize: 12.5,
                      color: 'var(--text-primary)',
                      background: 'var(--bg-subtle)',
                      border: '1px solid var(--border-strong)',
                      borderRadius: 'var(--radius-sm)',
                      fontFamily: 'var(--font-mono)',
                    }}
                  >
                    {selected.url}
                    {ICON.external}
                  </a>
                )}

                <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 14 }}>
                  {streaming && (
                    <span style={{
                      display: 'inline-flex', alignItems: 'center', gap: 6,
                      fontSize: 12, color: 'var(--amber)',
                    }}>
                      <span className="pulse" style={{
                        width: 6, height: 6, borderRadius: '50%', background: 'var(--amber)',
                      }} />
                      Live
                    </span>
                  )}
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    {timeAgo(selected.created_at)}
                  </span>
                </div>
              </div>

              {/* Logs */}
              <div style={{
                flex: 1,
                overflowY: 'auto',
                padding: '16px 24px',
                fontFamily: 'var(--font-mono)',
                fontSize: 12.5,
                lineHeight: 1.7,
              }}>
                {logs.length === 0 && (
                  <div style={{ color: 'var(--text-faint)' }}>
                    Waiting for logs…
                  </div>
                )}
                {logs.map((line, i) => (
                  <div key={i} style={{ display: 'flex', gap: 14 }}>
                    <span style={{ color: 'var(--text-faint)', userSelect: 'none', minWidth: 28, textAlign: 'right' }}>
                      {i + 1}
                    </span>
                    <span style={{
                      color: 'var(--text-primary)',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                      flex: 1,
                    }}>
                      {line}
                    </span>
                  </div>
                ))}
                <div ref={logsEndRef} />
              </div>
            </>
          )}
        </main>
      </div>
    </>
  )
}
