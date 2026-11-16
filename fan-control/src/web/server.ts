// The settings page, served only while it's in use: open() starts it on a random port on
// 127.0.0.1, and it stops once no page has asked for anything for IDLE_MS. The page, its
// script and its styles are bundled into the executable by the HTML import below.
//
// Any web page in the browser can send requests to 127.0.0.1, and on Windows the app runs
// elevated, so the API wants a token that only the opened link carries, the Host it's
// served on (against DNS rebinding), and the page's own Origin for a save. No CORS headers.
import page from './index.html'
import { TOKEN_HEADER, type ConfigData, type ErrorData, type LiveData, type SaveData } from './api'

const IDLE_MS = 2 * 60_000
const IDLE_CHECK_MS = 30_000

// Thrown by save() when the file changed since the page read it.
export class Conflict extends Error {}

export interface SettingsHost {
  live(): LiveData
  config(): ConfigData
  save(data: SaveData): ConfigData
}

export interface Settings {
  open(): string // the link, with its token
  stop(): void
}

export function settingsServer(host: SettingsHost, log: (text: string) => void): Settings {
  let server: ReturnType<typeof Bun.serve> | undefined
  let idle: ReturnType<typeof setInterval> | undefined
  let token = ''
  let lastSeen = 0

  const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
  const failure = (err: unknown, status: number, extra?: Partial<ErrorData>) =>
    json({ error: err instanceof Error ? err.message : String(err), ...extra } satisfies ErrorData, status)

  // Checks a request to the API, then runs it.
  const api =
    (handle: (req: Request) => unknown, write = false) =>
    async (req: Request) => {
      const origin = `http://127.0.0.1:${server!.port}`
      if (req.headers.get('host') !== `127.0.0.1:${server!.port}`) return failure('Wrong host', 403)
      if (req.headers.get(TOKEN_HEADER) !== token) return failure('Open the page from the tray menu again', 403)
      if (write && req.headers.get('origin') !== origin) return failure('Wrong origin', 403)
      lastSeen = Date.now()
      try {
        return json(await handle(req))
      } catch (err) {
        if (err instanceof Conflict) return failure(err, 409, { config: host.config() })
        return failure(err, 400)
      }
    }

  function stop() {
    if (!server) return
    clearInterval(idle)
    server.stop(true)
    server = undefined
    log('Settings page closed')
  }

  return {
    open() {
      lastSeen = Date.now() // time for the browser to open it
      if (!server) {
        token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('base64url')
        server = Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          routes: {
            '/': page,
            '/api/live': { GET: api(() => host.live()) },
            '/api/config': {
              GET: api(() => host.config()),
              PUT: api(async (req) => host.save((await req.json()) as SaveData), true),
            },
          },
          fetch: () => new Response('Not found', { status: 404 }),
        })
        idle = setInterval(() => Date.now() - lastSeen > IDLE_MS && stop(), IDLE_CHECK_MS)
      }
      const url = `http://127.0.0.1:${server.port}/?token=${token}`
      log(`Settings page: ${url}`)
      return url
    },
    stop,
  }
}
