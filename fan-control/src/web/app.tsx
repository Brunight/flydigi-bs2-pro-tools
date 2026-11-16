// The settings page: edits the profiles in the config file, with the live temperature on the
// curve. Everything is saved with one Save, which the app applies like an edit to the file.
import { render } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { formatCurve, parseCurve, rpmFor, type Curve } from '../curve'
import { MAX_RPM, MIN_RPM } from '../protocol'
import { TOKEN_HEADER, type ConfigData, type ErrorData, type LiveData, type ProfileData } from './api'

const LIVE_MS = 2_000
// The link from the tray carries it; the API refuses requests without it.
const token = new URLSearchParams(location.search).get('token') ?? ''

class ApiError extends Error {
  constructor(
    text: string,
    readonly status: number,
    readonly data?: ErrorData,
  ) {
    super(text)
  }
}

async function call<T>(path: string, init?: { method: string; body: unknown }): Promise<T> {
  const res = await fetch(path, {
    method: init?.method ?? 'GET',
    headers: { [TOKEN_HEADER]: token, ...(init ? { 'content-type': 'application/json' } : {}) },
    body: init ? JSON.stringify(init.body) : undefined,
  })
  const data = await res.json().catch(() => undefined)
  if (!res.ok) throw new ApiError(data?.error ?? `${res.status} ${res.statusText}`, res.status, data)
  return data as T
}

// A profile while it's edited: the curve as points, so the chart can move them.
interface Draft {
  name: string
  points: Curve
  downDelay?: number
  offDelay?: number
}
interface Edit {
  profiles: Draft[]
  selected: number // index of the chosen profile
}

const toEdit = (c: ConfigData): Edit => ({
  profiles: c.profiles.map((p) => ({ name: p.name, points: parseCurve(p.curve), downDelay: p.downDelay, offDelay: p.offDelay })),
  selected: Math.max(0, c.profiles.findIndex((p) => p.name === c.selected)),
})
const toProfiles = (e: Edit): ProfileData[] =>
  e.profiles.map((p) => ({ name: p.name, curve: formatCurve(p.points), downDelay: p.downDelay, offDelay: p.offDelay }))
const sameEdit = (a: Edit, b: Edit) =>
  JSON.stringify(toProfiles(a)) === JSON.stringify(toProfiles(b)) &&
  a.profiles[a.selected]?.name === b.profiles[b.selected]?.name

function problems(e: Edit): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const p of e.profiles) {
    const name = p.name.trim()
    if (!name) out.push('A profile has no name.')
    else if (seen.has(name.toLowerCase())) out.push(`Two profiles are called "${name}".`)
    seen.add(name.toLowerCase())
  }
  return out
}

function uniqueName(e: Edit, base: string) {
  const taken = new Set(e.profiles.map((p) => p.name.trim().toLowerCase()))
  if (!taken.has(base.toLowerCase())) return base
  for (let i = 2; ; i++) if (!taken.has(`${base} ${i}`.toLowerCase())) return `${base} ${i}`
}

const deg = (t: number | undefined) => (t === undefined ? '–' : `${Math.round(t)}°C`)

function App() {
  const [config, setConfig] = useState<ConfigData>()
  const [edit, setEdit] = useState<Edit>()
  const [current, setCurrent] = useState(0) // the profile shown in the editor
  const [live, setLive] = useState<LiveData>()
  const [gone, setGone] = useState(false)
  const [message, setMessage] = useState<{ text: string; kind: 'error' | 'saved' }>()
  const [conflict, setConflict] = useState<ConfigData>() // the file as it is now, edited elsewhere
  const [saving, setSaving] = useState(false)

  const dirty = !!config && !!edit && !sameEdit(edit, toEdit(config))

  const load = async () => {
    try {
      const c = await call<ConfigData>('/api/config')
      setConfig(c)
      setEdit(toEdit(c))
      setConflict(undefined)
      setCurrent((i) => Math.min(i, c.profiles.length - 1))
    } catch (err) {
      setMessage({ text: err instanceof Error ? err.message : String(err), kind: 'error' })
    }
  }

  useEffect(() => void load(), [])

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    let stopped = false
    const poll = async () => {
      try {
        setLive(await call<LiveData>('/api/live'))
        setGone(false)
      } catch {
        setGone(true)
      }
      if (!stopped) timer = setTimeout(poll, LIVE_MS)
    }
    void poll()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [])

  // The file changed elsewhere (the tray, the command line, an editor): take it in, unless
  // there are edits here, which a save would then refuse to overwrite.
  useEffect(() => {
    if (!live || !config || live.stamp === config.stamp || conflict) return
    if (dirty) call<ConfigData>('/api/config').then(setConflict, () => {})
    else void load()
  }, [live?.stamp])

  const save = async (over?: ConfigData) => {
    if (!edit || !config) return
    setSaving(true)
    setMessage(undefined)
    try {
      const c = await call<ConfigData>('/api/config', {
        method: 'PUT',
        body: { stamp: (over ?? config).stamp, selected: edit.profiles[edit.selected]!.name, profiles: toProfiles(edit) },
      })
      setConfig(c)
      setEdit(toEdit(c))
      setConflict(undefined)
      setMessage({ text: 'Saved', kind: 'saved' })
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data?.config) setConflict(err.data.config)
      else setMessage({ text: err instanceof Error ? err.message : String(err), kind: 'error' })
    } finally {
      setSaving(false)
    }
  }

  const liveText = gone
    ? 'Not connected. Open Settings from the tray again.'
    : live
      ? `CPU ${deg(live.cpu)} · GPU ${deg(live.gpu)} · ${live.status}`
      : 'Connecting…'
  const header = (
    <header>
      <h1>Fan settings</h1>
      <span class={`live${gone ? ' gone' : ''}`}>{liveText}</span>
    </header>
  )
  if (!edit || !config) {
    return (
      <>
        {header}
        <main>
          <p class={message ? 'error' : 'hint'}>{message?.text ?? 'Loading…'}</p>
        </main>
      </>
    )
  }

  const profile = edit.profiles[current]!
  const setProfile = (patch: Partial<Draft>) =>
    setEdit({ ...edit, profiles: edit.profiles.map((p, i) => (i === current ? { ...p, ...patch } : p)) })
  const addProfile = () => {
    const copy = { ...profile, name: uniqueName(edit, `${profile.name.trim() || 'Profile'} copy`) }
    setEdit({ ...edit, profiles: [...edit.profiles, copy] })
    setCurrent(edit.profiles.length)
  }
  const deleteProfile = () => {
    const profiles = edit.profiles.filter((_, i) => i !== current)
    const selected = edit.selected === current ? 0 : edit.selected > current ? edit.selected - 1 : edit.selected
    setEdit({ profiles, selected })
    setCurrent(Math.min(current, profiles.length - 1))
  }
  const issues = problems(edit)
  const delay = (key: 'downDelay' | 'offDelay') => (e: { currentTarget: HTMLInputElement }) => {
    const v = e.currentTarget.value
    setProfile({ [key]: v === '' || !Number.isFinite(Number(v)) ? undefined : Math.max(0, Number(v)) })
  }

  return (
    <>
      {header}
      <main>
        <nav class="panel profiles" aria-label="Profiles">
          {edit.profiles.map((p, i) => (
            <button class="item" aria-current={i === current} onClick={() => setCurrent(i)}>
              <span>{p.name.trim() || 'Unnamed'}</span>
              {i === edit.selected && <span class="tag">chosen</span>}
            </button>
          ))}
          <button onClick={addProfile}>Add a copy</button>
        </nav>

        <section class="panel editor">
          <div class="row">
            <input
              class="name"
              type="text"
              aria-label="Profile name"
              value={profile.name}
              onInput={(e) => setProfile({ name: e.currentTarget.value })}
            />
            <label>
              <input
                type="radio"
                name="chosen"
                checked={edit.selected === current}
                onChange={() => setEdit({ ...edit, selected: current })}
              />
              The fan follows this profile
            </label>
          </div>

          <CurveChart points={profile.points} onChange={(points) => setProfile({ points })} temp={live?.temp} />
          <p class="hint">
            Drag a point to move it, click empty space to add one, right-click or press Delete to remove one. The
            cooler is off below the first point. Arrow keys move a selected point.
          </p>
          <CurveText points={profile.points} onChange={(points) => setProfile({ points })} />

          <div class="row">
            <label>
              Slow down after
              <input
                type="number"
                min="0"
                step="1"
                value={profile.downDelay ?? ''}
                placeholder={String(config.defaults.downDelay)}
                onInput={delay('downDelay')}
              />
              s
            </label>
            <label>
              Turn off after
              <input
                type="number"
                min="0"
                step="1"
                value={profile.offDelay ?? ''}
                placeholder={String(config.defaults.offDelay)}
                onInput={delay('offDelay')}
              />
              s below the curve
            </label>
          </div>
          <p class="hint">Empty uses the app's default, shown greyed out.</p>

          <div class="row">
            <button class="danger" disabled={edit.profiles.length === 1} onClick={deleteProfile}>
              Delete this profile
            </button>
          </div>
        </section>
      </main>

      <footer>
        <span class="message">
          {conflict ? (
            <span class="error">The config file changed somewhere else since this page read it.</span>
          ) : issues.length ? (
            <span class="error">{issues.join(' ')}</span>
          ) : message ? (
            <span class={message.kind}>{message.text}</span>
          ) : dirty ? (
            <span class="hint">Unsaved changes</span>
          ) : null}
        </span>
        {conflict ? (
          <>
            <button onClick={() => void load()}>Discard mine and reload</button>
            <button class="primary" disabled={saving || !!issues.length} onClick={() => void save(conflict)}>
              Save mine over it
            </button>
          </>
        ) : (
          <>
            <button disabled={!dirty || saving} onClick={() => setEdit(toEdit(config))}>
              Revert
            </button>
            <button class="primary" disabled={!dirty || saving || !!issues.length || gone} onClick={() => void save()}>
              Save
            </button>
          </>
        )}
      </footer>
    </>
  )
}

// The curve as a chart with draggable points, and the current temperature on it.
const W = 640
const H = 300
const PAD = { left: 46, right: 14, top: 22, bottom: 30 }
const RPM_LOW = 1000 // a little room under the lowest speed
const RPM_STEP = 100

function CurveChart({ points, onChange, temp }: { points: Curve; onChange(points: Curve): void; temp?: number }) {
  const svg = useRef<SVGSVGElement>(null)
  const [drag, setDrag] = useState<number>()
  // Only grows past 20–100 °C for points outside it, so it stays put while dragging.
  const tMin = Math.min(20, Math.floor(points[0]![0] / 10) * 10)
  const tMax = Math.max(100, Math.ceil(points[points.length - 1]![0] / 10) * 10)
  const x = (t: number) => PAD.left + ((t - tMin) / (tMax - tMin)) * (W - PAD.left - PAD.right)
  const y = (r: number) => H - PAD.bottom - ((r - RPM_LOW) / (MAX_RPM - RPM_LOW)) * (H - PAD.top - PAD.bottom)
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

  // Pointer position to a snapped point, inside the chart.
  const at = (e: PointerEvent): [number, number] => {
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.current!.getScreenCTM()!.inverse())
    const t = tMin + ((p.x - PAD.left) / (W - PAD.left - PAD.right)) * (tMax - tMin)
    const r = RPM_LOW + ((H - PAD.bottom - p.y) / (H - PAD.top - PAD.bottom)) * (MAX_RPM - RPM_LOW)
    return [clamp(Math.round(t), tMin, tMax), clamp(Math.round(r / RPM_STEP) * RPM_STEP, MIN_RPM, MAX_RPM)]
  }
  // Keeps the points in order: a point can't pass its neighbours.
  const move = (i: number, t: number, r: number) => {
    const lo = i > 0 ? points[i - 1]![0] + 1 : tMin
    const hi = i < points.length - 1 ? points[i + 1]![0] - 1 : tMax
    onChange(points.map((p, j) => (j === i ? [clamp(t, lo, hi), clamp(r, MIN_RPM, MAX_RPM)] : p)))
  }
  const remove = (i: number) => points.length > 1 && onChange(points.filter((_, j) => j !== i))

  const onBackground = (e: PointerEvent) => {
    if (e.button !== 0) return
    const [t, r] = at(e)
    if (points.some(([pt]) => pt === t)) return
    const next = [...points, [t, r] as [number, number]].sort((a, b) => a[0] - b[0])
    onChange(next)
    setDrag(next.findIndex(([pt]) => pt === t))
    svg.current!.setPointerCapture(e.pointerId)
  }
  const onMove = (e: PointerEvent) => {
    if (drag === undefined) return
    const [t, r] = at(e)
    move(drag, t, r)
  }

  const first = points[0]!
  const last = points[points.length - 1]!
  const line = `M ${points.map(([t, r]) => `${x(t)} ${y(r)}`).join(' L ')} L ${x(tMax)} ${y(last[1])}`
  const tTicks: number[] = []
  for (let t = tMin; t <= tMax; t += 10) tTicks.push(t)
  const rTicks = [1500, 2000, 2500, 3000, 3500, 4000]
  const liveT = temp === undefined ? undefined : clamp(temp, tMin, tMax)

  return (
    <svg
      ref={svg}
      class="chart"
      viewBox={`0 0 ${W} ${H}`}
      role="group"
      aria-label="Fan curve"
      onPointerDown={onBackground}
      onPointerMove={onMove}
      onPointerUp={() => setDrag(undefined)}
      onPointerCancel={() => setDrag(undefined)}
    >
      <rect class="offzone" x={PAD.left} y={PAD.top} width={x(first[0]) - PAD.left} height={H - PAD.top - PAD.bottom} />
      {x(first[0]) - PAD.left > 40 && (
        <text class="offlabel" x={(PAD.left + x(first[0])) / 2} y={PAD.top + 18} text-anchor="middle">
          off
        </text>
      )}
      {tTicks.map((t) => (
        <>
          <line class="grid" x1={x(t)} x2={x(t)} y1={PAD.top} y2={H - PAD.bottom} />
          <text class="axis" x={x(t)} y={H - PAD.bottom + 16} text-anchor="middle">
            {t}°
          </text>
        </>
      ))}
      {rTicks.map((r) => (
        <>
          <line class="grid" x1={PAD.left} x2={W - PAD.right} y1={y(r)} y2={y(r)} />
          <text class="axis" x={PAD.left - 6} y={y(r) + 4} text-anchor="end">
            {r}
          </text>
        </>
      ))}
      <path class="line" d={line} />

      {liveT !== undefined && temp !== undefined && (
        <>
          <line class="liveline" x1={x(liveT)} x2={x(liveT)} y1={PAD.top - 6} y2={H - PAD.bottom} />
          <text class="livelabel" x={x(liveT) + 5} y={PAD.top - 8}>
            {deg(temp)}
            {temp < first[0] ? ' · off' : ` · ${rpmFor(points, temp)} RPM`}
          </text>
          {temp >= first[0] && <circle class="livedot" cx={x(liveT)} cy={y(rpmFor(points, temp))} r={4} />}
        </>
      )}

      {points.map(([t, r], i) => (
        <>
          <text class="pointlabel" x={x(t)} y={y(r) - 12}>
            {t}° {r}
          </text>
          <circle
            class="point"
            cx={x(t)}
            cy={y(r)}
            r={7}
            tabIndex={0}
            aria-label={`${t}°C, ${r} RPM`}
            onPointerDown={(e) => {
              e.stopPropagation()
              if (e.button !== 0) return
              setDrag(i)
              svg.current!.setPointerCapture(e.pointerId)
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              remove(i)
            }}
            onKeyDown={(e) => {
              const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, RPM_STEP], ArrowDown: [0, -RPM_STEP] }[e.key]
              if (step) {
                e.preventDefault()
                move(i, t + step[0]!, r + step[1]!)
              } else if (e.key === 'Delete' || e.key === 'Backspace') {
                e.preventDefault()
                remove(i)
              }
            }}
          />
        </>
      ))}
    </svg>
  )
}

// The same curve as text, for typing it in. Kept as typed while it parses to the same curve.
function CurveText({ points, onChange }: { points: Curve; onChange(points: Curve): void }) {
  const formatted = formatCurve(points)
  const [text, setText] = useState(formatted)
  const [error, setError] = useState<string>()
  useEffect(() => {
    let same = false
    try {
      same = formatCurve(parseCurve(text)) === formatted
    } catch {
      // Text that doesn't parse is replaced by the curve
    }
    if (!same) {
      setText(formatted)
      setError(undefined)
    }
  }, [formatted])
  return (
    <div>
      <input
        class={`curve${error ? ' bad' : ''}`}
        type="text"
        aria-label="Curve as °C:RPM points"
        spellcheck={false}
        value={text}
        onInput={(e) => {
          const value = e.currentTarget.value
          setText(value)
          try {
            onChange(parseCurve(value))
            setError(undefined)
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
          }
        }}
      />
      {error && <p class="hint error">{error}</p>}
    </div>
  )
}

render(<App />, document.getElementById('app')!)
