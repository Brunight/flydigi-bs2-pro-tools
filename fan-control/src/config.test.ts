import { beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CURVE, parseCurve } from './curve'

// Shared with control.test.ts: the test files share one module cache, so ./config reads the
// folder set by whichever imports it first.
const dir = (process.env.FLYDIGI_TEST_HOME ??= mkdtempSync(join(tmpdir(), 'flydigi-fan-')))
process.env.XDG_CONFIG_HOME = dir
const {
  CONFIG_PATH,
  configStamp,
  ensureConfig,
  findProfile,
  saveGearLeds,
  saveProfileCurve,
  saveProfiles,
  DEFAULT_GEARS,
  savedGearLeds,
  savedGears,
  savedProfiles,
  selectProfile,
} = await import('./config')

const saved = () => Bun.JSONC.parse(readFileSync(CONFIG_PATH, 'utf8')) as Record<string, unknown>
const put = (config: unknown) => writeFileSync(CONFIG_PATH, JSON.stringify(config))

beforeEach(() => rmSync(CONFIG_PATH, { force: true }))

test('without a file: a Default profile with the default curve', () => {
  expect(CONFIG_PATH).toBe(join(dir, 'flydigi-fan', 'config.json'))
  expect(savedProfiles()).toEqual({
    list: [{ name: 'Default', curve: parseCurve(DEFAULT_CURVE), downDelay: undefined, offDelay: undefined }],
    selected: 'Default',
    missing: undefined,
  })
})

test('reads a config from before profiles as the Default profile', () => {
  saveGearLeds(false)
  put({ curve: '50:1300,70:3000', gearLeds: false })
  expect(savedProfiles().list.map((p) => [p.name, p.curve])).toEqual([['Default', parseCurve('50:1300,70:3000')]])
})

test('reads profiles in order, as curve strings or objects, and the chosen one', () => {
  put({
    profile: 'Loud',
    profiles: { Quiet: { curve: '62:1300,85:3000', downDelay: 30 }, Loud: '45:2000,70:4000' },
  })
  const profiles = savedProfiles()
  expect(profiles.list).toEqual([
    { name: 'Quiet', curve: parseCurve('62:1300,85:3000'), downDelay: 30, offDelay: undefined },
    { name: 'Loud', curve: parseCurve('45:2000,70:4000'), downDelay: undefined, offDelay: undefined },
  ])
  expect(profiles.selected).toBe('Loud')
  expect(findProfile(profiles, 'quiet')?.name).toBe('Quiet')
})

test('an unknown chosen profile falls back to the first, and says so', () => {
  put({ profile: 'Gone', profiles: { Quiet: '62:1300', Loud: '45:2000' } })
  expect(savedProfiles()).toMatchObject({ selected: 'Quiet', missing: 'Gone' })
})

test('saving a curve moves an old config into profiles and keeps the rest', () => {
  put({ curve: '50:1300,70:3000', gearLeds: false })
  saveProfileCurve('Quiet', parseCurve('80:3000,60:1300'))
  expect(saved()).toEqual({
    gearLeds: false,
    profile: 'Quiet',
    profiles: { Default: '50:1300,70:3000', Quiet: { curve: '60:1300,80:3000' } },
  })
  // Into an existing profile: its delays stay.
  put({ profiles: { Quiet: { curve: '60:1300', offDelay: 90 } } })
  saveProfileCurve('Quiet', parseCurve('65:1300'))
  expect(saved().profiles).toEqual({ Quiet: { curve: '65:1300', offDelay: 90 } })
})

test('choosing a profile and the gear LEDs keep the other settings', () => {
  expect(savedGearLeds()).toBe(true) // default: the cooler's own default
  put({ profiles: { Quiet: '62:1300', Loud: '45:2000' } })
  selectProfile('Loud')
  saveGearLeds(false)
  expect(saved()).toEqual({ profiles: { Quiet: '62:1300', Loud: '45:2000' }, profile: 'Loud', gearLeds: false })
  expect(savedGearLeds()).toBe(false)
})

test('ensureConfig only writes a missing file', () => {
  const profiles = { list: [{ name: 'Default', curve: parseCurve('60:2000') }], selected: 'Default' }
  ensureConfig(profiles)
  expect(saved()).toEqual({ profile: 'Default', profiles: { Default: { curve: '60:2000' } } })
  put({ profiles: { Quiet: '62:1300' } })
  ensureConfig(profiles)
  expect(saved()).toEqual({ profiles: { Quiet: '62:1300' } })
})

test('the stamp changes when the file does', () => {
  const none = configStamp()
  put({ profiles: { Quiet: '62:1300' } })
  const first = configStamp()
  expect(first).not.toBe(none)
  put({ profiles: { Quiet: '62:1300', Loud: '45:2000' } })
  expect(configStamp()).not.toBe(first)
})

test('says which file and profile are broken', () => {
  for (const [config, error] of [
    [{ curve: '50:99' }, 'profile "Default": Curve RPM 99'],
    [{ profiles: { Quiet: { curve: '60:1300', offdelay: 5 } } }, 'unknown setting "offdelay"'],
    [{ profiles: { Quiet: { offDelay: 5 } } }, 'profile "Quiet" needs a "curve"'],
    [{ profiles: { Quiet: { curve: '60:1300', downDelay: -1 } } }, '"downDelay" must be a number of seconds'],
    [{ profiles: {} }, '"profiles" is empty'],
    [{ curve: '60:1300', profiles: { Quiet: '62:1300' } }, 'both "curve" and "profiles"'],
  ] as const) {
    put(config)
    expect(() => savedProfiles()).toThrow(CONFIG_PATH)
    expect(() => savedProfiles()).toThrow(error)
  }
})

test('gear speeds: unset, a list, or some gears with the rest at factory speed', () => {
  expect(savedGears()).toBeUndefined()
  put({ gears: [1300, 1900, 2400, 3000] })
  expect(savedGears()).toEqual([1300, 1900, 2400, 3000])
  put({ gears: { '1': 1300, '4': 3000 } })
  expect(savedGears()).toEqual([1300, DEFAULT_GEARS[1], DEFAULT_GEARS[2], 3000])
  put({ gears: { '1': 'default', '3': 2800 } })
  expect(savedGears()).toEqual([DEFAULT_GEARS[0], DEFAULT_GEARS[1], 2800, DEFAULT_GEARS[3]])
  put({ gears: {} })
  expect(savedGears()).toEqual(DEFAULT_GEARS)
  put({ gears: 'default' })
  expect(savedGears()).toEqual(DEFAULT_GEARS)
  const invalid = [[1300, 1900, 2400], { '5': 1300 }, { '0': 1300 }, { '1': 1200 }, { '4': 4100 }, { '2': 1900.5 }, { '1': '1300' }, 'off']
  for (const gears of invalid) {
    put({ gears })
    expect(() => savedGears()).toThrow('"gears" must be')
  }
})

test('saving another setting keeps the gear speeds', () => {
  put({ gears: { '1': 1300 } })
  selectProfile('Default')
  saveGearLeds(false)
  expect(saved().gears).toEqual({ '1': 1300 })
})

test('comments and trailing commas: read, and kept when settings are saved', () => {
  const text = `{
  // the one the fan follows
  "profile": "Quiet",
  "profiles": {
    "Quiet": "62:1300,88:3000", // night
    "Loud": "45:1800,70:4000",
  },
  /* gear 1 is the wake-up speed */
  "gears": { "1": 1300 },
}
`
  writeFileSync(CONFIG_PATH, text)
  expect(savedProfiles().selected).toBe('Quiet')
  expect(savedGears()).toEqual([1300, DEFAULT_GEARS[1], DEFAULT_GEARS[2], DEFAULT_GEARS[3]])
  selectProfile('Loud') // tray
  saveGearLeds(false) // tray
  saveProfileCurve('Loud', parseCurve('45:1800,75:4000')) // --save
  saveProfiles(
    [
      { name: 'Quiet', curve: '62:1300,88:3000', offDelay: 60 },
      { name: 'Loud', curve: '45:1800,75:4000' },
    ],
    'Quiet',
  ) // settings page
  const out = readFileSync(CONFIG_PATH, 'utf8')
  for (const comment of ['// the one the fan follows', '// night', '/* gear 1 is the wake-up speed */']) expect(out).toContain(comment)
  expect(saved()).toEqual({
    profile: 'Quiet',
    profiles: { Quiet: { curve: '62:1300,88:3000', offDelay: 60 }, Loud: '45:1800,75:4000' },
    gears: { '1': 1300 },
    gearLeds: false,
  })
})

test('a file that does not parse is reported, and not overwritten', () => {
  writeFileSync(CONFIG_PATH, '{ "profile": "Quiet" "gearLeds": true }')
  expect(() => savedProfiles()).toThrow('comments and trailing commas are fine')
  expect(() => saveGearLeds(false)).toThrow()
  expect(readFileSync(CONFIG_PATH, 'utf8')).toBe('{ "profile": "Quiet" "gearLeds": true }')
})
