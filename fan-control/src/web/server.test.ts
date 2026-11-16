import { afterAll, expect, test } from 'bun:test'
import { TOKEN_HEADER, type ConfigData } from './api'
import { Conflict, settingsServer } from './server'

let stamp = 'a'
const config = (): ConfigData => ({ stamp, selected: 'Quiet', profiles: [], defaults: { downDelay: 10, offDelay: 30 } })
const logs: string[] = []
const settings = settingsServer(
  {
    live: () => ({ status: 'Off', stamp }),
    config,
    save: (data) => {
      if (data.stamp !== stamp) throw new Conflict('changed')
      if (data.selected === 'bad') throw new Error('No profile called "bad" to choose')
      stamp += 'a'
      return config()
    },
  },
  (text) => logs.push(text),
)
afterAll(() => settings.stop())

const link = new URL(settings.open())
const token = link.searchParams.get('token')!
const base = link.origin
const put = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/config`, {
    method: 'PUT',
    headers: { [TOKEN_HEADER]: token, origin: base, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

test('serves the page on 127.0.0.1, and the same link while it runs', async () => {
  expect(link.hostname).toBe('127.0.0.1')
  expect(token.length).toBeGreaterThanOrEqual(32)
  expect(settings.open()).toBe(link.href)
  const page = await fetch(base)
  expect(page.status).toBe(200)
  expect(await page.text()).toContain('<title>Flydigi fan settings</title>')
})

test('the API wants the token, and the page origin to save', async () => {
  expect((await fetch(`${base}/api/live`)).status).toBe(403)
  expect((await fetch(`${base}/api/live`, { headers: { [TOKEN_HEADER]: 'nope' } })).status).toBe(403)
  expect(await (await fetch(`${base}/api/live`, { headers: { [TOKEN_HEADER]: token } })).json()).toEqual({ status: 'Off', stamp })
  expect((await put({ stamp }, { origin: 'http://evil.example' })).status).toBe(403)
})

test('a save answers with the new config, a conflict with the current one', async () => {
  const saved = await put({ stamp, selected: 'Quiet', profiles: [] })
  expect(saved.status).toBe(200)
  expect(((await saved.json()) as ConfigData).stamp).toBe('aa')
  const stale = await put({ stamp: 'a', selected: 'Quiet', profiles: [] })
  expect(stale.status).toBe(409)
  expect(await stale.json()).toMatchObject({ error: 'changed', config: { stamp: 'aa' } })
  const bad = await put({ stamp, selected: 'bad', profiles: [] })
  expect(bad.status).toBe(400)
  expect(await bad.json()).toEqual({ error: 'No profile called "bad" to choose' })
})

test('stop closes it, and open starts it again with a new token', async () => {
  settings.stop()
  expect(fetch(`${base}/api/live`)).rejects.toThrow()
  const again = new URL(settings.open())
  expect(again.searchParams.get('token')).not.toBe(token)
})
