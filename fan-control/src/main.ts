// Drives the cooler's fan from CPU and GPU temperatures. On exit it puts the cooler to sleep
// and drops the Bluetooth link.
import { parseArgs } from 'node:util'
import { Cooler, message, sleep } from './cooler'
import { spawn } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { withoutOptions } from './args'
import {
  CONFIG_PATH,
  DEFAULT_PROFILE,
  configStamp,
  ensureConfig,
  findProfile,
  saveGearLeds,
  saveProfileCurve,
  savedGearLeds,
  savedGears,
  saveProfiles,
  savedProfiles,
  selectProfile,
  type Gears,
  type Profile,
  type Profiles,
} from './config'
import { sendRequest, takeRequest, type Request } from './control'
import { DEFAULT_CURVE, formatCurve, parseCurve, rpmFor, type Curve } from './curve'
import { claimInstance, type Instance } from './instance'
import { openPath } from './open'
import { powerSource } from './power'
import { MAX_RPM, MIN_RPM, SUPPLY_MAX_GEAR, SUPPLY_MAX_RPM, SUPPLY_NAMES, lockedGears } from './protocol'
import { detectSensors, hottest } from './sensors'
import { startTray, type MenuItem, type Tray } from './tray'
import type { ConfigData } from './web/api'
import { Conflict, settingsServer } from './web/server'

const HELP = `Usage: flydigi-fan [options]

Connects to a Flydigi BS2 / BS2 Pro / BS3 cooler over Bluetooth and sets its fan speed from
the hotter of the CPU and GPU. Below the curve's first temperature it turns the cooler off by
disconnecting, and reconnects once it's warm again. On battery the laptop is taken to be off
the cooler: it leaves the cooler off and stops looking for it until mains power is back.
Ctrl+C (or SIGTERM) turns the cooler off and disconnects.

The curves are kept as named profiles in ${CONFIG_PATH},
which it reloads when the file changes. A tray icon shows where the temperature sits on the
curve. Its menu switches between the profiles and the cooler's fixed gears, toggles the light
strip and gear LEDs, forces the cooler off, lets it run on battery, opens the config file,
restarts and quits.

Started while it's already running, with --profile or --save, it switches the running one to
that profile and exits; with --settings, it opens the running one's settings page.

Options:
  --profile <name>      Use this profile from the config file, and keep it chosen. Without it:
                        the profile chosen last
  --curve <t:rpm,...>   Temperature (°C) to RPM points, 1300–4000 RPM, for this run only. Without
                        a config file the profile is ${DEFAULT_PROFILE}, ${DEFAULT_CURVE}
  --save                Save --curve as the profile (--profile, else the chosen one), then use it
  --settings            Open the settings page, where the profiles and curves can be edited
  --interval <s>        Seconds between temperature reads (default 2)
  --down-delay <s>      Seconds the fan waits before slowing down (default 10). A profile's
                        own downDelay wins
  --off-delay <s>       Seconds it has to stay below the curve before turning off (default 30).
                        A profile's own offDelay wins
  --name <name>         Exact Bluetooth name of the cooler (default: anything like "FlyDigi BS2PRO")
  --cpu <path,...>      CPU temperature files in millidegrees, instead of auto-detection
  --gpu <path,...>      GPU temperature files in millidegrees, instead of auto-detection
  --verbose             Print every reading, not only speed changes
  --no-tray             Don't show a tray icon
  -h, --help            Show this help

Env: COOLER_NAME works like --name.`

// Resent this often even when nothing changed, so a button press on the cooler, which leaves
// custom-speed mode, doesn't stick.
const REFRESH_MS = 30_000
const RETRY_MS = 5_000
const SCAN_SECONDS = 10
// Room for the slow-down, standby and disconnect, each of which can wait on a reply.
const SHUTDOWN_TIMEOUT_MS = 8_000
// Share of the tray ring shown at the lowest speed.
const RING_MIN = 0.05
// How often the config file and the request file are checked: a stat of each.
const CONTROL_MS = 1_000
// How long a second start waits for the running instance to take its request.
const REQUEST_TIMEOUT_MS = 5_000
// The Bluetooth library leaks a D-Bus connection (3 sockets) on every scan. Past fd 1023 its
// select() aborts the process (glibc's FD_SETSIZE check), so restart well before that: while
// the cooler isn't connected, at the first limit; at the second, even if that turns it off.
const RESTART_FDS = 512
const RESTART_FDS_ANYWAY = 896

const { values: args } = parseArgs({
  options: {
    profile: { type: 'string' },
    curve: { type: 'string' },
    save: { type: 'boolean', default: false },
    settings: { type: 'boolean', default: false },
    interval: { type: 'string', default: '2' },
    'down-delay': { type: 'string', default: '10' },
    'off-delay': { type: 'string', default: '30' },
    name: { type: 'string', default: process.env.COOLER_NAME },
    cpu: { type: 'string' },
    gpu: { type: 'string' },
    verbose: { type: 'boolean', default: false },
    'no-tray': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
})

const log = (text: string) => console.log(`${new Date().toLocaleTimeString()} ${text}`)
// Read now, for Restart. On Linux, Bun reads it from /proc/self/exe on first use, and once a
// rebuild has replaced the file that says ".../flydigi-fan (deleted)", which can't be started.
// Read before that, it's the path, which then holds the new build.
const EXEC_PATH = process.execPath
const fail = (text: string): never => {
  console.error(text)
  process.exit(1)
}
const seconds = (text: string, flag: string) => {
  const v = Number(text)
  if (!Number.isFinite(v) || v < 0) fail(`--${flag} must be a number of seconds`)
  return v * 1000
}
const deg = (t: number | undefined) => (t === undefined ? '–' : `${Math.round(t)}°C`)

if (args.help) {
  console.log(HELP)
  process.exit(0)
}

const profileNames = (profiles: Profiles) => profiles.list.map((p) => p.name).join(', ')
const missingProfile = (profiles: Profiles) =>
  profiles.missing && log(`No profile named "${profiles.missing}" in ${CONFIG_PATH}, using ${profiles.selected}`)

let profiles: Profiles = { list: [], selected: DEFAULT_PROFILE }
let custom: Curve | undefined // a --curve without --save, used until a profile is chosen
let sensors: Awaited<ReturnType<typeof detectSensors>> = { cpu: [], gpu: [] }
let gearLeds = true // saved, because the cooler can't report it
let gears: Gears | undefined // gear speeds to write to the cooler, from the config
let instance: Instance | undefined
try {
  gearLeds = savedGearLeds()
  gears = savedGears()
  if (args.save && !args.curve) throw new Error('--save needs --curve')
  if (args.curve && args.profile && !args.save) throw new Error('--curve with --profile needs --save, which saves the curve as that profile')
  const curveArg = args.curve ? parseCurve(args.curve) : undefined
  profiles = savedProfiles()
  if (curveArg && args.save) {
    const name = args.profile ? (findProfile(profiles, args.profile)?.name ?? args.profile) : profiles.selected
    saveProfileCurve(name, curveArg)
    profiles = savedProfiles()
    log(`Saved the curve as profile ${name} in ${CONFIG_PATH}`)
  } else if (args.profile) {
    const profile = findProfile(profiles, args.profile)
    if (!profile) throw new Error(`No profile named "${args.profile}" in ${CONFIG_PATH}. Profiles: ${profileNames(profiles)}`)
    selectProfile(profile.name)
    profiles = { ...profiles, selected: profile.name, missing: undefined }
  } else {
    custom = curveArg
    missingProfile(profiles)
  }
  // After saving, so a second start can still save a profile and switch the running one to it.
  instance = await claimInstance()
  if (!instance) {
    const switching = args.save || args.profile !== undefined
    if (!switching && !args.settings) {
      throw new Error(
        args.curve
          ? 'Already running. Add --save to save the curve as a profile and switch it to that.'
          : 'Already running. Quit it from its tray menu first, switch its profile with --profile, or open its --settings.',
      )
    }
    const request: Request = { profile: switching ? profiles.selected : undefined, settings: args.settings || undefined }
    if (!(await sendRequest(request, REQUEST_TIMEOUT_MS))) {
      throw new Error(
        `${switching ? 'Saved, but the' : 'The'} running instance didn't answer within ${REQUEST_TIMEOUT_MS / 1000} s. ` +
          `An older version only picks ${switching ? 'it up on Restart (tray menu)' : 'up --settings once restarted'}.`,
      )
    }
    if (switching) log(`Switched the running instance to profile ${profiles.selected}`)
    if (args.settings) log('Asked the running instance to open its settings page')
    process.exit(0)
  }
  sensors = await detectSensors(args.cpu, args.gpu, log)
} catch (err) {
  fail(message(err))
}
const intervalMs = Math.max(500, seconds(args.interval, 'interval'))
const downDelayMs = seconds(args['down-delay'], 'down-delay')
const offDelayMs = seconds(args['off-delay'], 'off-delay')
const onMains = await powerSource()
if (!sensors.cpu.length && !sensors.gpu.length) fail('No CPU or GPU temperature sensor found. Pass --cpu or --gpu.')
log(`CPU sensor: ${sensors.cpu.map((s) => s.name).join(', ') || 'none'}`)
log(`GPU sensor: ${sensors.gpu.map((s) => s.name).join(', ') || 'none'}`)

// The curve and delays in use: a profile's, or the --curve one (no name) with the flags' delays.
interface Active {
  name?: string
  curve: Curve
  downDelayMs: number
  offDelayMs: number
}
const activeFor = (p: Profile): Active => ({
  name: p.name,
  curve: p.curve,
  downDelayMs: p.downDelay === undefined ? downDelayMs : p.downDelay * 1000,
  offDelayMs: p.offDelay === undefined ? offDelayMs : p.offDelay * 1000,
})
const describe = (a: Active) =>
  `${a.name ? `Profile ${a.name}` : 'Custom curve'}: ${a.curve.map(([t, r]) => `${t}°C ${r}`).join(' → ')} RPM, ` +
  `off below ${a.curve[0]![0]}°C`
let active: Active = custom
  ? { curve: custom, downDelayMs, offDelayMs }
  : activeFor(findProfile(profiles, profiles.selected)!)
// Below the curve's first point, the cooler is off.
let offBelow = active.curve[0]![0]
// The saved choice last seen in the file: only a change to it switches profiles on reload,
// so editing a curve doesn't pull the fan out of a gear.
let profileSeen = profiles.selected
let configSeen = configStamp()
log(describe(active))

// Matches "FlyDigi BS2PRO" and similar unless a name is given.
const wanted = args.name
const match = wanted ? (name: string) => name === wanted : (name: string) => /flydigi|^bs[123]/i.test(name)

let stopping = false
let applied: number | undefined // RPM the cooler was last told
let appliedAt = 0
let lowerSince: number | undefined
let maxRpm = MAX_RPM
let off = false // turned off (cold or forced), so stay disconnected
let everOn = false
let coldSince: number | undefined
let forceOff = false // from the tray menu, never saved
let onBattery = false
let runOnBattery = false // from the tray menu, never saved
let reading: { cpu?: number; gpu?: number; temp?: number } = {}

// 'curve' follows the active profile's curve; a gear hands the speed to the cooler. Always
// starts on the curve: gears aren't saved.
type Mode = 'curve' | 1 | 2 | 3 | 4
const GEARS = [1, 2, 3, 4] as const
let mode: Mode = 'curve'
let gearApplied: number | undefined // gear the cooler was last told
let gearAppliedAt = 0
let gearRpm: number[] | undefined // per gear, from the cooler
let gearsTried: string | undefined // the gear speeds last written, so a cooler that won't take them isn't written again
let supplyLevel: number | undefined
const refusedGears = new Set<number>() // refused since connecting
let stripOn: boolean | undefined // read from the cooler

const cooler = new Cooler(match, SCAN_SECONDS, () => {
  applied = undefined
  gearApplied = undefined
  if (!stopping) log('Cooler disconnected. Reconnecting…')
})

async function connect() {
  log('Scanning for the cooler…')
  try {
    await cooler.connect()
  } catch (err) {
    const hint = /timed out/i.test(message(err)) ? ' If this keeps happening, pair the cooler first.' : ''
    log(`Connect failed: ${message(err)}.${hint}`)
    return false
  }
  if (stopping) return false
  log(`Connected to ${cooler.name}`)
  applied = undefined
  gearApplied = undefined
  refusedGears.clear()
  await cooler.wake().catch(() => {})
  gearRpm = (await cooler.gearSpeeds().catch(() => undefined)) ?? gearRpm
  await syncGears()
  await park()
  await readSupply()
  stripOn = await cooler.strip().catch(() => undefined)
  await cooler.setGearLeds(gearLeds).catch((err) => log(`Gear LEDs: ${message(err)}`))
  return true
}

// In a gear, applyGear picks the gear right after, and turnOff parks it on the way out.
async function park() {
  if (mode !== 'curve') return
  await cooler
    .park()
    .then((saved) => {
      if (!saved) return
      applied = undefined // selecting a gear left custom-speed mode
      log(`Saved gear 1${gearRpm?.[0] ? ` (${gearRpm[0]} RPM)` : ''} on the cooler, for when it wakes`)
    })
    .catch((err) => log(`Couldn't save gear 1 on the cooler: ${message(err)}`))
}

// Writes the gears the config names where the cooler's speed differs, gear 4 first. Each is a
// flash write and switches the cooler to that gear, so the speed or gear is sent again after.
async function syncGears() {
  const wanted = gears
  const have = gearRpm
  if (!wanted || !have) return
  const key = JSON.stringify(wanted)
  const changes = [4, 3, 2, 1].filter((gear) => wanted[gear - 1] !== have[gear - 1])
  if (gearsTried === key || !changes.length) return
  gearsTried = key
  try {
    for (const gear of changes) await cooler.setGearSpeed(gear, wanted[gear - 1]!)
  } catch (err) {
    log(`Gear speeds: ${message(err)}`)
  }
  applied = undefined
  gearApplied = undefined
  gearRpm = (await cooler.gearSpeeds().catch(() => undefined)) ?? have
  log(`Gear speeds: ${gearRpm.join(' / ')} RPM`)
  warnLockedGears()
}

const supplyName = () => SUPPLY_NAMES[supplyLevel ?? 0] ?? `supply level ${supplyLevel}`

// The supply limits gears by number, not speed, so a gear can be slow enough for the supply
// and still refused. Said once per supply and gear speeds.
let lockedWarned: string | undefined
function warnLockedGears() {
  if (!gearRpm || !supplyLevel) return
  const key = `${supplyLevel}:${gearRpm.join(',')}`
  if (key === lockedWarned) return
  lockedWarned = key
  for (const gear of lockedGears(gearRpm, supplyLevel)) {
    log(
      `Warning: gear ${gear} is ${gearRpm[gear - 1]} RPM, which the ${supplyName()} supply can run, but the cooler doesn't ` +
        `allow gear ${gear} on it. Put that speed on gear ${SUPPLY_MAX_GEAR[supplyLevel]} or lower to use it.`,
    )
  }
}

// A gear is out when the power supply doesn't allow it, or the cooler refused it. The firmware
// goes by the gear, not its speed (see warnLockedGears). One faster than the supply can run is
// still allowed, and runs at the supply's top speed.
function supportedGear(gear: number) {
  if (refusedGears.has(gear)) return false
  return gear <= (SUPPLY_MAX_GEAR[supplyLevel ?? 0] ?? 4)
}

const modeName = () => (mode === 'curve' ? (active.name ?? 'Custom curve') : `Gear ${mode}`)

function setMode(next: Mode, why?: string) {
  if (next === mode) return
  mode = next
  applied = undefined
  gearApplied = undefined
  lowerSince = undefined
  log(`Mode: ${modeName()}${why ? ` (${why})` : ''}`)
}

// Takes effect at once: the new curve's speed is sent on the next tick, without the down delay.
function setActive(next: Active) {
  const same =
    next.name === active.name &&
    formatCurve(next.curve) === formatCurve(active.curve) &&
    next.downDelayMs === active.downDelayMs &&
    next.offDelayMs === active.offDelayMs
  if (same) return
  active = next
  offBelow = next.curve[0]![0]
  applied = undefined
  lowerSince = undefined
  log(describe(next))
}

// Whoever switches has already saved it as the chosen profile: the tray, a second start, or
// an edit to the file.
function switchProfile(profile: Profile) {
  custom = undefined
  profileSeen = profile.name
  setActive(activeFor(profile))
  setMode('curve')
}

// Edits to the file apply without a restart. A broken file is reported once and the settings
// in use are kept.
function reloadConfig() {
  const stamp = configStamp()
  if (stamp === configSeen) return false
  configSeen = stamp
  let next: Profiles
  let leds: boolean
  let nextGears: Gears | undefined
  try {
    next = savedProfiles()
    leds = savedGearLeds()
    nextGears = savedGears()
  } catch (err) {
    log(`Config not reloaded: ${message(err)}`)
    return false
  }
  profiles = next
  missingProfile(next)
  const chosen = findProfile(next, next.selected)!
  if (next.selected !== profileSeen) switchProfile(chosen)
  else if (active.name !== undefined) {
    // The profile in use may have been edited, or removed: then the chosen one takes over,
    // in whatever mode is on.
    setActive(activeFor(findProfile(next, active.name) ?? chosen))
  }
  if (leds !== gearLeds) {
    gearLeds = leds
    log(`Gear LEDs: ${gearLeds ? 'on' : 'off'}`)
    if (cooler.connected) cooler.setGearLeds(gearLeds).catch((err) => log(`Gear LEDs: ${message(err)}`))
  }
  // Written on the next tick, or on connect.
  if (JSON.stringify(nextGears) !== JSON.stringify(gears)) {
    gears = nextGears
    gearsTried = undefined
  }
  return true // the menu lists the profiles, which may have changed
}

// A second start asking to switch profile (see ./control).
function handleRequest() {
  let request
  try {
    request = takeRequest()
  } catch (err) {
    log(message(err))
    return false
  }
  if (!request) return false
  if (request.settings) openSettings()
  if (request.profile === undefined) return false
  const profile = findProfile(profiles, request.profile)
  if (!profile) {
    log(`Asked to switch to profile "${request.profile}", which isn't in ${CONFIG_PATH}`)
    return false
  }
  switchProfile(profile)
  return true
}

// The config file as the settings page edits it. The stamp is taken before reading, so an edit
// in between shows up as a conflict rather than being lost.
function configData(): ConfigData {
  const stamp = configStamp()
  const { list, selected } = savedProfiles()
  return {
    stamp,
    selected,
    profiles: list.map((p) => ({ name: p.name, curve: formatCurve(p.curve), downDelay: p.downDelay, offDelay: p.offDelay })),
    defaults: { downDelay: downDelayMs / 1000, offDelay: offDelayMs / 1000 },
  }
}

// The settings page edits the config file, and the reload above applies what it saves, the
// same as an edit by hand.
const settings = settingsServer(
  {
    live: () => ({ ...reading, status: statusText(), profile: mode === 'curve' ? active.name : undefined, stamp: configStamp() }),
    config: configData,
    save: (data) => {
      if (data?.stamp !== configStamp()) throw new Conflict(`${CONFIG_PATH} changed since the page read it`)
      if (!Array.isArray(data.profiles)) throw new Error('No profiles to save')
      saveProfiles(data.profiles, data.selected)
      if (reloadConfig()) {
        updateTray()
        wakeLoop()
      }
      return configData()
    },
  },
  log,
)

function openSettings() {
  openPath(settings.open(), log)
}

// The firmware clamps the speed to what the power supply allows; clamp here too so the
// requested and actual speeds agree.
async function readSupply() {
  const level = await cooler.supply().catch(() => undefined)
  if (level === undefined) return
  const max = SUPPLY_MAX_RPM[level] ?? MAX_RPM
  if (max !== maxRpm) log(`Power supply: ${SUPPLY_NAMES[level] ?? level}, max ${max} RPM`)
  maxRpm = max
  supplyLevel = level
  warnLockedGears()
  if (mode !== 'curve' && !supportedGear(mode)) setMode('curve', `the power supply doesn't allow gear ${mode}`)
}

async function tick() {
  // On battery the laptop is normally off the cooler: no readings and no scanning. A cooler
  // still connected (unplugged while on it) is turned off. Back on mains, the code below
  // turns it on again like after a cold spell.
  const battery = !onMains()
  if (battery !== onBattery) {
    onBattery = battery
    log(battery ? `On battery${runOnBattery ? '' : ': leaving the cooler off'}` : 'On mains power')
  }
  if (battery && !runOnBattery) {
    reading = {}
    coldSince = undefined
    if (cooler.connected) return powerOff('On battery, cooler off')
    off = true
    return true
  }

  const [cpu, gpu] = await Promise.all([hottest(sensors.cpu), hottest(sensors.gpu)])
  const temps = [cpu, gpu].filter((t) => t !== undefined)
  const temp = temps.length ? Math.max(...temps) : undefined
  // No reading at all: run flat out rather than guess.
  const target = Math.min(temp === undefined ? MAX_RPM : rpmFor(active.curve, temp), maxRpm)
  const now = Date.now()
  const cold = temp !== undefined && temp < offBelow
  reading = { cpu, gpu, temp }
  if (args.verbose) log(`CPU ${deg(cpu)}  GPU ${deg(gpu)}  target ${forceOff || cold ? 'off' : `${target} RPM`}`)

  if (forceOff) return off || powerOff(`CPU ${deg(cpu)}  GPU ${deg(gpu)}  force off, cooler off`)
  if (mode !== 'curve') {
    // A gear ignores the temperature, so it also wakes a cooler that was off for being cold.
    coldSince = undefined
    if (off) {
      off = false
      log(`Gear ${mode}: turning the cooler on`)
    }
  } else if (cold) {
    coldSince ??= now
    // At startup it goes off right away; while running, only once it has stayed cold.
    if (!off && (!everOn || now - coldSince >= active.offDelayMs)) {
      return powerOff(`CPU ${deg(cpu)}  GPU ${deg(gpu)}  < ${offBelow}°C, cooler off`)
    }
    if (off) return true
  } else {
    coldSince = undefined
    if (off) {
      off = false
      log(`CPU ${deg(cpu)}  GPU ${deg(gpu)}  ≥ ${offBelow}°C, turning the cooler on`)
    }
  }

  const tickMode = mode
  if (!cooler.connected && !(await connect())) return false
  // Connecting takes seconds; if the menu changed things meanwhile, start over with fresh state.
  if (stopping || forceOff || mode !== tickMode) return true
  // Gear speeds changed in the config while connected.
  await syncGears()
  await park()
  if (mode !== 'curve') return applyGear(mode, now)

  // Speed up at once; slow down only once the lower target has held for the down delay.
  let rpm = target
  if (applied !== undefined && target < applied) {
    lowerSince ??= now
    if (now - lowerSince < active.downDelayMs) rpm = applied
  } else lowerSince = undefined
  if (rpm === applied && now - appliedAt < REFRESH_MS) return true

  if (now - appliedAt >= REFRESH_MS) await readSupply()
  rpm = Math.min(rpm, maxRpm)
  try {
    await cooler.setSpeed(rpm)
  } catch (err) {
    log(`Set speed failed: ${message(err)}`)
    return true
  }
  if (rpm !== applied) log(`CPU ${deg(cpu)}  GPU ${deg(gpu)}  → ${rpm} RPM`)
  if (rpm === target) lowerSince = undefined
  applied = rpm
  appliedAt = now
  gearApplied = undefined
  everOn = true
  return true
}

// Resent every REFRESH_MS like the custom speed, in case the cooler's button changed it.
async function applyGear(gear: number, now: number) {
  if (gearApplied === gear && now - gearAppliedAt < REFRESH_MS) return true
  if (now - gearAppliedAt >= REFRESH_MS) await readSupply()
  if (mode !== gear) return true // readSupply fell back to the curve
  try {
    await cooler.selectGear(gear)
  } catch (err) {
    log(message(err))
    if (/too weak/.test(message(err))) {
      refusedGears.add(gear)
      setMode('curve', 'gear refused')
    }
    return true
  }
  if (gearApplied !== gear) log(`Gear ${gear}${gearRpm?.[gear - 1] ? ` → ${gearRpm[gear - 1]} RPM` : ''}`)
  gearApplied = gear
  gearAppliedAt = now
  applied = undefined // the curve re-enters custom speed when chosen again
  everOn = true
  return true
}

// Connects first if needed: a cooler left awake by an earlier run only sleeps once auto
// standby is set and the link drops.
async function powerOff(why: string) {
  if (!cooler.connected && !(await connect())) return false
  if (stopping) return true
  try {
    await cooler.turnOff()
  } catch (err) {
    cooler.disconnect()
    log(`Turn off failed (${message(err)}), disconnected`)
  }
  off = true
  applied = undefined
  gearApplied = undefined
  log(why)
  return true
}

// The tray tooltip's status, also shown on the settings page.
function statusText() {
  const gearSpeed = mode === 'curve' ? undefined : gearRpm?.[mode - 1]
  return forceOff
    ? 'Off (forced)'
    : onBattery && !runOnBattery
      ? 'Off: on battery'
    : off
      ? `${modeName()} · off below ${offBelow}°C`
      : !cooler.connected
        ? 'Connecting…'
        : mode !== 'curve'
          ? `Gear ${mode}${gearSpeed ? ` · ${gearSpeed} RPM` : ''}`
          : applied !== undefined
            ? `${modeName()} · ${applied} RPM`
            : 'Starting…'
}

function updateTray() {
  if (!tray) return
  const { cpu, gpu, temp } = reading
  const gearSpeed = mode === 'curve' ? undefined : gearRpm?.[mode - 1]
  const status = statusText()
  let fill: number
  if (mode !== 'curve') {
    // A gear has no curve: show its speed on the cooler's range instead.
    fill = gearSpeed ? (gearSpeed - MIN_RPM) / (MAX_RPM - MIN_RPM) : 0.5
  } else {
    // Where the temperature sits on the curve, from its first point to its last.
    const first = active.curve[0]![0]
    const last = active.curve[active.curve.length - 1]![0]
    fill = temp === undefined ? 1 : last > first ? (temp - first) / (last - first) : 1
  }
  // A running fan always shows a sliver of ring, even at the lowest speed.
  const progress = RING_MIN + (1 - RING_MIN) * Math.min(1, Math.max(0, fill))
  tray.update({
    progress,
    off: forceOff || off || !cooler.connected,
    tooltip: `CPU ${deg(cpu)} · GPU ${deg(gpu)} · ${status}`,
    menu: buildMenu(),
  })
}

// Menu clicks: change the state, then let the loop act on it right away.
function menuAction(fn: () => void) {
  return () => {
    if (stopping) return
    fn()
    updateTray()
    wakeLoop()
  }
}

function buildMenu(): MenuItem[] {
  // ⚠ on a gear the supply doesn't allow although it could run its speed (see warnLockedGears).
  const locked = gearRpm && supplyLevel ? lockedGears(gearRpm, supplyLevel) : []
  const gearLabel = (gear: number) => {
    const rpm = gearRpm?.[gear - 1]
    const label = rpm ? `Gear ${gear} · ${rpm} RPM` : `Gear ${gear}`
    return locked.includes(gear) ? `⚠ ${label}` : label
  }
  return [
    {
      kind: 'submenu',
      label: `Mode: ${modeName()}`,
      items: [
        // Only while a --curve without --save is in use: once a profile is chosen, it's gone.
        ...(active.name === undefined
          ? [
              {
                kind: 'radio',
                label: 'Custom curve',
                checked: mode === 'curve',
                onClick: menuAction(() => setMode('curve')),
              } satisfies MenuItem,
            ]
          : []),
        ...profiles.list.map(
          (profile): MenuItem => ({
            kind: 'radio',
            label: profile.name,
            checked: mode === 'curve' && active.name === profile.name,
            onClick: menuAction(() => {
              try {
                selectProfile(profile.name)
              } catch (err) {
                log(`Couldn't save the profile choice: ${message(err)}`)
              }
              switchProfile(profile)
            }),
          }),
        ),
        { kind: 'separator' },
        ...GEARS.map(
          (gear): MenuItem => ({
            kind: 'radio',
            label: gearLabel(gear),
            checked: mode === gear,
            enabled: supportedGear(gear),
            onClick: menuAction(() => setMode(gear)),
          }),
        ),
      ],
    },
    {
      kind: 'check',
      label: 'Light strip',
      checked: stripOn ?? false,
      enabled: cooler.connected && stripOn !== undefined,
      onClick: menuAction(() => {
        const on = !stripOn
        cooler
          .setStrip(on)
          .then(() => {
            stripOn = on
            log(`Light strip: ${on ? 'on' : 'off'}`)
            updateTray()
          })
          .catch((err) => log(`Light strip: ${message(err)}`))
      }),
    },
    {
      kind: 'check',
      label: 'Gear LEDs',
      checked: gearLeds,
      onClick: menuAction(() => {
        gearLeds = !gearLeds
        log(`Gear LEDs: ${gearLeds ? 'on' : 'off'}`)
        try {
          saveGearLeds(gearLeds)
        } catch (err) {
          log(`Couldn't save the gear LED setting: ${message(err)}`)
        }
        // Not connected: connect() applies the saved setting.
        if (cooler.connected) cooler.setGearLeds(gearLeds).catch((err) => log(`Gear LEDs: ${message(err)}`))
      }),
    },
    {
      kind: 'check',
      label: 'Force off',
      checked: forceOff,
      onClick: menuAction(() => {
        forceOff = !forceOff
        log(`Force off: ${forceOff ? 'on' : 'off'}`)
      }),
    },
    {
      kind: 'check',
      label: 'Run on battery',
      checked: runOnBattery,
      onClick: menuAction(() => {
        runOnBattery = !runOnBattery
        log(`Run on battery: ${runOnBattery ? 'on' : 'off'}`)
      }),
    },
    { kind: 'separator' },
    { kind: 'action', label: 'Settings…', onClick: openSettings },
    {
      kind: 'action',
      label: 'Open config file',
      onClick: () => {
        try {
          ensureConfig(profiles)
        } catch (err) {
          log(`Couldn't create ${CONFIG_PATH}: ${message(err)}`)
        }
        openPath(CONFIG_PATH, log)
      },
    },
    { kind: 'action', label: 'Restart', onClick: () => void (stopping || shutdown('Restart', true)) },
    { kind: 'action', label: 'Quit', onClick: () => void (stopping || shutdown('Quit')) },
  ]
}

let wakeLoop = () => {}
const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    wakeLoop = () => {
      clearTimeout(timer)
      resolve()
    }
  })

const tray: Tray | undefined = args['no-tray'] ? undefined : await startTray(log)
// The first tick can spend seconds connecting; show the menu before that.
updateTray()
if (args.settings) openSettings()

// Open file descriptors, where /proc says (Linux). Undefined elsewhere.
function openFds() {
  try {
    return readdirSync('/proc/self/fd').length
  } catch {
    return undefined
  }
}

// Checked after each tick, so before the next scan. A restart now costs nothing while the cooler
// is off or not yet found: the new process picks it up on its first tick.
function leakedTooMuch() {
  const fds = openFds()
  if (fds === undefined || fds < (cooler.connected ? RESTART_FDS_ANYWAY : RESTART_FDS)) return false
  log(`${fds} files open, leaked by the Bluetooth library: restarting`)
  return true
}

async function run() {
  while (!stopping) {
    const started = Date.now()
    let ok = true
    try {
      ok = await tick()
    } catch (err) {
      log(`Error: ${message(err)}`)
    }
    updateTray()
    if (stopping) break
    // shutdown() waits for this loop, so start it and leave.
    if (leakedTooMuch()) {
      void shutdown('Restart', true)
      break
    }
    await pause(ok ? Math.max(0, intervalMs - (Date.now() - started)) : RETRY_MS)
  }
}

const loop = run()

// Picks up edits to the config file and requests from a second start, while the loop may be
// mid-tick (as menu clicks do).
const control = setInterval(() => {
  if (stopping) return
  const reloaded = reloadConfig()
  const switched = handleRequest()
  if (reloaded || switched) {
    updateTray()
    wakeLoop()
  }
}, CONTROL_MS)

// Same arguments as this run. In a compiled executable argv[1] is the embedded entry point
// (/$bunfs/...), which execPath already is; from source it's the script, which bun needs.
// --profile and --curve --save are already saved, and a --curve without --save is gone once a
// profile is chosen: they're left out, so the new process starts on the profile chosen last.
// So is --settings, or every Restart would open the page.
async function relaunch() {
  const compiled = process.argv[1]?.startsWith('/$bunfs/') || process.argv[1]?.startsWith('B:/~BUN/')
  const given = process.argv.slice(2)
  const kept = withoutOptions(given, custom ? { withValue: [], flags: ['settings'] } : { withValue: ['profile', 'curve'], flags: ['save', 'settings'] })
  const argv = [...(compiled ? [] : process.argv.slice(1, 2)), ...kept]
  const child = spawn(EXEC_PATH, argv, { stdio: 'inherit', detached: true })
  // A failed spawn has no PID, and says why in an 'error' event right after.
  if (child.pid === undefined) {
    const why = await Promise.race([
      new Promise<string>((resolve) => child.once('error', (err) => resolve(err.message))),
      sleep(1_000).then(() => 'unknown error'),
    ])
    log(`Restart failed, couldn't start ${EXEC_PATH}: ${why}`)
    return false
  }
  child.unref()
  log(`Restarted as PID ${child.pid}`)
  return true
}

async function shutdown(signal: string, restart = false) {
  if (stopping) {
    console.log('Forced exit')
    process.exit(1)
  }
  stopping = true
  clearInterval(control)
  settings.stop()
  log(`${signal}: turning the cooler off… (again to force)`)
  wakeLoop()
  // A scan or connect in flight finishes first, so it can't open a link after we've left.
  await loop
  try {
    await Promise.race([cooler.turnOff(), sleep(SHUTDOWN_TIMEOUT_MS).then(() => Promise.reject(new Error('timed out')))])
    log('Cooler off and disconnected')
  } catch (err) {
    cooler.disconnect()
    log(`Turn off failed (${message(err)}), disconnected`)
  }
  tray?.close()
  // Before relaunching, or the new process would find this one still running.
  instance?.release()
  if (restart && !(await relaunch())) process.exit(1)
  process.exit(0)
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => void shutdown(signal))
