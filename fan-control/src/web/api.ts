// What the settings page and ./server send each other, as JSON.

export interface ProfileData {
  name: string
  curve: string // "55:1300,65:2500"
  downDelay?: number // seconds; unset uses the app's --down-delay
  offDelay?: number
}

export interface ConfigData {
  stamp: string // the config file's stamp when read; a save must send it back
  selected: string
  profiles: ProfileData[]
  defaults: { downDelay: number; offDelay: number } // seconds, from the command line
}

export interface SaveData {
  stamp: string
  selected: string
  profiles: ProfileData[]
}

export interface LiveData {
  cpu?: number
  gpu?: number
  temp?: number // the hotter one, which the curve follows
  status: string // as in the tray tooltip
  profile?: string // the profile the fan follows, unset for a gear or a --curve
  stamp: string // the config file's, so the page notices edits made elsewhere
}

// With a 409, the config as it is now. The page sends the token in this header.
export interface ErrorData {
  error: string
  config?: ConfigData
}
export const TOKEN_HEADER = 'x-flydigi-token'
