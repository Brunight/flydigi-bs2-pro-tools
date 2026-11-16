import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { withoutOptions } from './args'

// Same folder as config.test.ts, which explains why.
process.env.XDG_CONFIG_HOME = process.env.FLYDIGI_TEST_HOME ??= mkdtempSync(join(tmpdir(), 'flydigi-fan-'))
const { REQUEST_PATH, sendRequest, takeRequest } = await import('./control')

test('a request is taken once, and the sender sees it was', async () => {
  expect(takeRequest()).toBeUndefined()
  const sent = sendRequest({ profile: 'Quiet' }, 2_000)
  await Bun.sleep(50)
  expect(takeRequest()).toEqual({ profile: 'Quiet', settings: undefined })
  expect(takeRequest()).toBeUndefined()
  expect(await sent).toBe(true)
})

test('a request can open the settings page instead', async () => {
  const sent = sendRequest({ settings: true }, 2_000)
  await Bun.sleep(50)
  expect(takeRequest()).toEqual({ profile: undefined, settings: true })
  expect(await sent).toBe(true)
})

test('a request nobody takes is withdrawn', async () => {
  expect(await sendRequest({ profile: 'Quiet' }, 300)).toBe(false)
  expect(existsSync(REQUEST_PATH)).toBe(false)
})

test('a broken request is dropped', () => {
  mkdirSync(dirname(REQUEST_PATH), { recursive: true })
  writeFileSync(REQUEST_PATH, '{"mode": 2}')
  expect(() => takeRequest()).toThrow('nothing to do')
  expect(existsSync(REQUEST_PATH)).toBe(false)
})

test('Restart leaves out options in both forms', () => {
  const drop = { withValue: ['profile', 'curve'], flags: ['save'] }
  expect(withoutOptions(['--profile', 'Quiet', '--interval', '3', '--curve=60:1300', '--save', '--verbose'], drop)).toEqual([
    '--interval',
    '3',
    '--verbose',
  ])
  expect(withoutOptions(['--no-tray', '--', '--profile'], drop)).toEqual(['--no-tray', '--', '--profile'])
})
