import { expect, test } from 'bun:test'
import { patchJsonc } from './jsonc'

// Checks the edit and that the result still parses to what the patch says.
function patched(text: string, patch: Record<string, unknown>) {
  const out = patchJsonc(text, patch)
  const want = { ...(Bun.JSONC.parse(text) as object), ...patch }
  expect(Bun.JSONC.parse(out)).toEqual(JSON.parse(JSON.stringify(want)))
  return out
}

const config = `{
  // Which one the fan follows
  "profile": "Quiet",
  "profiles": {
    /* night */ "Quiet": "62:1300,88:3000",
    "Loud": { "curve": "45:1800,70:4000", "offDelay": 0 }, // games
  },
  "gearLeds": true, // the cooler can't report it
}
`

test('replaces a value and keeps every comment', () => {
  expect(patched(config, { profile: 'Loud' })).toBe(config.replace('"profile": "Quiet"', '"profile": "Loud"'))
  expect(patched(config, { gearLeds: false })).toBe(config.replace('"gearLeds": true', '"gearLeds": false'))
})

test('changes one profile without touching the others', () => {
  const profiles = { Quiet: '62:1300,90:3300', Loud: { curve: '45:1800,70:4000', offDelay: 0 } }
  expect(patched(config, { profiles })).toBe(config.replace('"62:1300,88:3000"', '"62:1300,90:3300"'))
  const delays = { Quiet: '62:1300,88:3000', Loud: { curve: '45:1800,70:4000', offDelay: 10 } }
  expect(patched(config, { profiles: delays })).toBe(config.replace('"offDelay": 0', '"offDelay": 10'))
})

test('adds keys at the end, indented like the rest', () => {
  const out = patched(config, { gears: { '1': 1300 } })
  expect(out).toContain('"gearLeds": true, // the cooler can\'t report it\n  "gears": {\n    "1": 1300\n  }\n}')
  const profiles = { Quiet: '62:1300,88:3000', Loud: { curve: '45:1800,70:4000', offDelay: 0 }, New: '50:1300' }
  expect(patched(config, { profiles })).toContain('// games\n    "New": "50:1300"\n  },')
})

test('adds a comma when the last key has none', () => {
  const text = '{\n  "a": 1 // one\n}\n'
  expect(patched(text, { b: 2 })).toBe('{\n  "a": 1, // one\n  "b": 2\n}\n')
  expect(patched('{}', { a: [1, 2] })).toBe('{\n  "a": [\n    1,\n    2\n  ]\n}')
  expect(patched('{ "a": 1 }', { b: 2 })).toBe('{ "a": 1,\n  "b": 2\n}')
})

test('removes a key with its line, and leaves the comments', () => {
  const text = '{\n  // old\n  "curve": "50:1300",\n  "profile": "Default"\n}\n'
  expect(patched(text, { curve: undefined })).toBe('{\n  // old\n  "profile": "Default"\n}\n')
  expect(patched(text, { profile: undefined })).toBe('{\n  // old\n  "curve": "50:1300",\n}\n')
  const profiles = { Loud: { curve: '45:1800,70:4000', offDelay: 0 } }
  expect(patched(config, { profiles })).not.toContain('"Quiet":')
})

test('a reordered or renamed object is written whole', () => {
  const renamed = { Silent: '62:1300,88:3000', Loud: { curve: '45:1800,70:4000', offDelay: 0 } }
  const out = patched(config, { profiles: renamed })
  expect(out).toContain('"profiles": {\n    "Silent": "62:1300,88:3000",\n    "Loud": {')
  expect(out).toContain('// Which one the fan follows') // outside it, the comments stay
})

test('comment markers and brackets inside strings are just text', () => {
  const text = '{\n  "a": "http://x/{[", /* "b": 1 */\n  "b": "}\\" //"\n}'
  expect(patched(text, { b: 'ok' })).toBe('{\n  "a": "http://x/{[", /* "b": 1 */\n  "b": "ok"\n}')
})

test('a file that is not an object is refused', () => {
  expect(() => patchJsonc('[1]', { a: 1 })).toThrow()
})
