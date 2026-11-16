// Lets a second start reach the running instance: "flydigi-fan --profile Quiet" (or
// --settings, which opens the settings page) writes a
// request next to the config file, and the running instance takes it within a second and
// deletes it, which tells the sender it was done. A file rather than a socket or named pipe:
// on Windows the instance usually runs elevated, and a pipe it creates can't be written to by
// a normal shell. A file in the user's config folder can.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CONFIG_PATH } from './config'

export const REQUEST_PATH = join(dirname(CONFIG_PATH), 'request.json')
const POLL_MS = 100

export interface Request {
  profile?: string // switch to it
  settings?: boolean // open the settings page
}

// Resolves true once the running instance has taken the request. On timeout the request is
// withdrawn, so it isn't acted on later by surprise.
export async function sendRequest(request: Request, timeoutMs: number): Promise<boolean> {
  mkdirSync(dirname(REQUEST_PATH), { recursive: true })
  // Renamed into place, so the instance never reads half a file.
  const tmp = `${REQUEST_PATH}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(request) + '\n')
  renameSync(tmp, REQUEST_PATH)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await Bun.sleep(POLL_MS)
    if (!existsSync(REQUEST_PATH)) return true
  }
  rmSync(REQUEST_PATH, { force: true })
  return false
}

// The pending request, removed so it's taken once. A broken one is dropped and reported.
export function takeRequest(): Request | undefined {
  if (!existsSync(REQUEST_PATH)) return undefined
  let text: string
  try {
    text = readFileSync(REQUEST_PATH, 'utf8')
  } catch {
    return undefined
  }
  rmSync(REQUEST_PATH, { force: true })
  let request: unknown
  try {
    request = JSON.parse(text)
  } catch {
    throw new Error(`Ignored a request that isn't valid JSON: ${text.trim()}`)
  }
  const { profile, settings } = (request ?? {}) as Request
  if (typeof profile !== 'string' && settings !== true) throw new Error(`Ignored a request with nothing to do: ${text.trim()}`)
  return { profile: typeof profile === 'string' ? profile : undefined, settings: settings === true || undefined }
}
