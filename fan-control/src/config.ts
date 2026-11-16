// Settings in $XDG_CONFIG_HOME/flydigi-fan/config.json (~/.config by default, %APPDATA% on
// Windows): the profiles and which one is chosen, and the gear LED setting from the tray, which
// the cooler can't report back. The running instance reloads it when it changes.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DEFAULT_CURVE, formatCurve, parseCurve, type Curve } from './curve'

const configHome =
  process.env.XDG_CONFIG_HOME ||
  (process.platform === 'win32' ? process.env.APPDATA || join(homedir(), 'AppData', 'Roaming') : join(homedir(), '.config'))
export const CONFIG_PATH = join(configHome, 'flydigi-fan', 'config.json')

// The profile a config with no "profiles" has: its old top-level "curve", or the default curve.
export const DEFAULT_PROFILE = 'Default'

// A curve string, or an object with the curve and optional delays in seconds.
type RawProfile = string | { curve?: unknown; downDelay?: unknown; offDelay?: unknown }

interface Config {
  profile?: string
  profiles?: Record<string, RawProfile>
  curve?: string // before profiles: read as the Default profile
  gearLeds?: boolean
}

export interface Profile {
  name: string
  curve: Curve
  downDelay?: number // seconds; unset falls back to --down-delay
  offDelay?: number // seconds; unset falls back to --off-delay
}

export interface Profiles {
  list: Profile[] // in the file's order
  selected: string // name of one in list
  missing?: string // "profile" named one that isn't there, so selected is the first instead
}

function read(): Config {
  let text: string
  try {
    text = readFileSync(CONFIG_PATH, 'utf8')
  } catch {
    return {}
  }
  let config: unknown
  try {
    config = JSON.parse(text)
  } catch (err) {
    throw new Error(`${CONFIG_PATH} isn't valid JSON: ${err instanceof Error ? err.message : err}`, { cause: err })
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`${CONFIG_PATH} must hold a JSON object`)
  return config as Config
}

// Merges into what's there, so saving one setting keeps the others. An undefined value
// removes its key.
function write(patch: Config) {
  const config = { ...read(), ...patch }
  mkdirSync(dirname(CONFIG_PATH), { recursive: true })
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n')
}

const PROFILE_KEYS = new Set(['curve', 'downDelay', 'offDelay'])

function parseProfile(name: string, raw: RawProfile): Profile {
  const where = `profile "${name}"`
  if (!name.trim()) throw new Error('A profile needs a name')
  const p = typeof raw === 'string' ? { curve: raw } : raw
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error(`${where} must be a curve or an object`)
  for (const key of Object.keys(p)) {
    if (!PROFILE_KEYS.has(key)) throw new Error(`${where} has an unknown setting "${key}"`)
  }
  if (typeof p.curve !== 'string') throw new Error(`${where} needs a "curve"`)
  let curve: Curve
  try {
    curve = parseCurve(p.curve)
  } catch (err) {
    throw new Error(`${where}: ${err instanceof Error ? err.message : err}`, { cause: err })
  }
  const delay = (key: 'downDelay' | 'offDelay') => {
    const v = p[key]
    if (v === undefined) return undefined
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`${where}: "${key}" must be a number of seconds`)
    return v
  }
  return { name, curve, downDelay: delay('downDelay'), offDelay: delay('offDelay') }
}

// Exact name first, then ignoring case, so "--profile quiet" finds "Quiet".
export function findProfile(profiles: Pick<Profiles, 'list'>, name: string): Profile | undefined {
  const lower = name.toLowerCase()
  return profiles.list.find((p) => p.name === name) ?? profiles.list.find((p) => p.name.toLowerCase() === lower)
}

export function savedProfiles(): Profiles {
  const config = read()
  try {
    if (config.curve !== undefined && config.profiles !== undefined) {
      throw new Error('has both "curve" and "profiles": move the curve into a profile')
    }
    if (config.profiles !== undefined && (typeof config.profiles !== 'object' || Array.isArray(config.profiles))) {
      throw new Error('"profiles" must be an object of name: profile')
    }
    const raw = config.profiles ?? { [DEFAULT_PROFILE]: config.curve ?? DEFAULT_CURVE }
    const list = Object.entries(raw).map(([name, p]) => parseProfile(name, p))
    if (!list.length) throw new Error('"profiles" is empty')
    const wanted = config.profile === undefined ? undefined : findProfile({ list }, String(config.profile))
    return {
      list,
      selected: (wanted ?? list[0]!).name,
      missing: config.profile !== undefined && !wanted ? String(config.profile) : undefined,
    }
  } catch (err) {
    throw new Error(`${CONFIG_PATH}: ${err instanceof Error ? err.message : err}`, { cause: err })
  }
}

// Sets the profile's curve, adding the profile if it's new, and chooses it. A config from
// before profiles has its curve moved into the Default profile first.
export function saveProfileCurve(name: string, curve: Curve) {
  const config = read()
  const profiles: Record<string, RawProfile> = config.profiles ?? (config.curve !== undefined ? { [DEFAULT_PROFILE]: config.curve } : {})
  const old = profiles[name]
  const text = formatCurve(curve)
  profiles[name] = old && typeof old === 'object' ? { ...old, curve: text } : old === undefined ? { curve: text } : text
  write({ profile: name, profiles, curve: undefined })
}

// Replaces every profile and the choice, from the settings page. Checked like the file is.
export function saveProfiles(profiles: { name: string; curve: string; downDelay?: number; offDelay?: number }[], selected: string) {
  if (!profiles.length) throw new Error('Keep at least one profile')
  const raw: Record<string, RawProfile> = {}
  const seen = new Set<string>()
  for (const edit of profiles) {
    if (typeof edit?.name !== 'string') throw new Error('A profile needs a name')
    const name = edit.name.trim()
    if (seen.has(name.toLowerCase())) throw new Error(`Two profiles are called "${name}"`)
    seen.add(name.toLowerCase())
    const { curve, downDelay, offDelay } = parseProfile(name, { curve: edit.curve, downDelay: edit.downDelay, offDelay: edit.offDelay })
    const text = formatCurve(curve)
    raw[name] = downDelay === undefined && offDelay === undefined ? text : { curve: text, downDelay, offDelay }
  }
  const wanted = String(selected).trim()
  const names = Object.keys(raw)
  const chosen = names.find((n) => n === wanted) ?? names.find((n) => n.toLowerCase() === wanted.toLowerCase())
  if (!chosen) throw new Error(`No profile called "${wanted}" to choose`)
  write({ profile: chosen, profiles: raw, curve: undefined })
}

export function selectProfile(name: string) {
  write({ profile: name })
}

export function savedGearLeds(): boolean {
  return read().gearLeds ?? true
}

export function saveGearLeds(on: boolean) {
  write({ gearLeds: on })
}

// So there's something to open: writes the profiles in use if the file doesn't exist yet.
export function ensureConfig(profiles: Profiles) {
  if (existsSync(CONFIG_PATH)) return
  const raw = Object.fromEntries(
    profiles.list.map((p) => [p.name, { curve: formatCurve(p.curve), downDelay: p.downDelay, offDelay: p.offDelay }]),
  )
  write({ profile: profiles.selected, profiles: raw })
}

// Changes when the file is written, replaced or removed. Cheap enough to check every second.
export function configStamp(): string {
  try {
    const { mtimeMs, size } = statSync(CONFIG_PATH)
    return `${mtimeMs}:${size}`
  } catch {
    return 'none'
  }
}
