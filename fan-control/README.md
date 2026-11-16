# Flydigi cooler fan control

A single executable that keeps the cooler connected over Bluetooth and sets its fan speed
from the hotter of the CPU and GPU, following the curve of the [profile](#profiles) you chose.
Below the curve's first temperature (55 °C by default) it
turns the cooler off by disconnecting, and reconnects once it's warmer. On battery it leaves
the cooler off and stops looking for it. A tray icon shows where the temperature sits on the curve. When it exits (Ctrl+C, SIGTERM, SIGHUP), it puts
the cooler to sleep and disconnects.

Bun · TypeScript · [webbluetooth](https://github.com/thegecko/webbluetooth-rs) (BlueZ on Linux, WinRT on Windows).
Runs on Linux and Windows (x64).
The protocol and Bluetooth code are cut down from [`../debug-dashboard`](../debug-dashboard/README.md).

## Build

`--aot` and `--trim` are only in Bun canary for now (1.4.4 stable doesn't have them):

```sh
bun upgrade --canary
bun install
bun run build        # bun build --compile --aot --trim → dist/flydigi-fan (.exe on Windows)
```

`bun run start` runs it from source without building. `bun test` covers the curve, frames,
config file, switch requests and the settings page's server.

Build on the platform you're building for: `--aot` can't cross-compile. Each build only holds
its own platform's code. `--compile --target` replaces `process.platform` with the target's
value (same as `--define process.platform:'"win32"'`), the bundler folds the checks, and drops
the other platform's `import()`. So the Windows executable has no dbus-next, and the Linux one
has no Win32 code. To keep it that way, write platform checks inline next to a dynamic
`import()` (as in `src/tray/index.ts` and `src/sensors/index.ts`). A `const isWindows = …`
in between isn't folded through.

## Run

```sh
./dist/flydigi-fan
./dist/flydigi-fan --curve 60:1300,70:2400,85:4000 --save   # save it into the chosen profile, then run
./dist/flydigi-fan --curve 62:1300,85:3000 --save --profile Quiet   # add or change a profile
./dist/flydigi-fan --profile quiet                          # switch to it (the running one too)
./dist/flydigi-fan --settings                               # open the settings page (the running one's too)
./dist/flydigi-fan                                          # uses the profile chosen last
./dist/flydigi-fan --help
```

Pair the cooler first on Linux (see [`../debug-dashboard`](../debug-dashboard/README.md#pair-the-cooler-first)).
Windows connects to it without pairing.

On Windows, the CPU temperature needs administrator rights (see [Sensors](#how-it-works)).
Without them it runs on the GPU temperature alone and says so. To start it elevated at
logon without a UAC prompt, add a scheduled task from an elevated PowerShell. Use these
settings rather than plain `schtasks /create`. By default a task only starts on AC power,
stops when the laptop switches to battery, and is killed after 72 hours:

```powershell
$action = New-ScheduledTaskAction -Execute 'C:\path\to\flydigi-fan.exe'
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0
Register-ScheduledTask -TaskName 'Flydigi fan control' -Action $action -Trigger $trigger -Settings $settings -User $env:USERNAME -RunLevel Highest
```

The task runs whatever file is at that path, so it can point at `dist\flydigi-fan.exe`.
Windows locks a running executable, so quit it (tray → Quit) before `bun run build`, then
`schtasks /run /tn "Flydigi fan control"` starts the new build without logging out again.
After a tray Restart, Task Scheduler no longer tracks the process: it only watches the one it
started, which has exited. Running the task again then finds it already running and exits.

| Option | Default | |
|---|---|---|
| `--profile` | the one chosen last, else the first | Use this [profile](#profiles), and keep it chosen. Case doesn't matter. If it's already running, switches the running one and exits |
| `--curve` | | °C:RPM points, straight lines between them, 1300–4000 RPM. Below the first point the cooler is off. Without `--save` it's for this run only, as "Custom curve" in the tray |
| `--save` | | Save `--curve` as the profile named by `--profile` (added if new), else as the chosen one, and choose it. If it's already running, switches the running one and exits |
| `--settings` | | Open the [settings page](#settings-page). If it's already running, opens the running one's and exits |
| `--interval` | `2` | Seconds between reads |
| `--down-delay` | `10` | Seconds a lower speed must hold before the fan slows down. Speeding up is immediate. A profile's `downDelay` wins |
| `--off-delay` | `30` | Seconds it has to stay below the curve before turning off. A profile's `offDelay` wins |
| `--name` / `COOLER_NAME` | anything like `FlyDigi BS2PRO` | Exact Bluetooth name |
| `--cpu`, `--gpu` | auto | Comma-separated temperature files in millidegrees, like sysfs (any file works, on Windows too) |
| `--verbose` | off | Print every reading |
| `--no-tray` | | No tray icon |

## Profiles

A profile is a named curve, with its own delays if you want them. They're kept in
`~/.config/flydigi-fan/config.json` (`$XDG_CONFIG_HOME` if set; `%APPDATA%\flydigi-fan\config.json`
on Windows), with the one you chose, the tray's Gear LEDs setting and the [gear speeds](#gear-speeds):

```jsonc
{
  "profile": "Quiet",
  "profiles": {
    "Quiet": { "curve": "62:1300,75:2000,88:3000", "downDelay": 30 }, // for the night
    "Balanced": "55:1300,65:2500,75:3200,85:4000",
    "Performance": { "curve": "45:1800,60:3000,70:4000", "offDelay": 0 },
  },
  "gearLeds": true,
  /* gear 1 is also the speed it wakes at */
  "gears": { "1": 1300 },
}
```

- It's JSON with comments: `//` and `/* */` comments and trailing commas are allowed (JSONC,
  as in VS Code's settings). Other JSON5 syntax, like unquoted keys or single quotes, isn't.
- Saving a setting (tray, `--profile`, `--save`, the settings page) changes only that value
  in the file, so the comments and the layout stay. A changed value is written whole, with
  any comments inside it: a profile edited on the settings page loses the comments within its
  own `{ … }`, not the ones beside it. Renaming or reordering profiles, or adding one anywhere
  but at the end, rewrites all of `profiles`, and the comments inside it go.

- A profile is a curve string, or an object with `curve` and optionally `downDelay` and
  `offDelay` in seconds. Without them it uses `--down-delay` and `--off-delay`. The curve's last
  point is also its top speed, so a quiet profile caps the fan by ending low.
- The tray lists them in the file's order. Without a config file there's one profile,
  `Default`, with the default curve. A file from before profiles, with a top-level `curve`, reads
  as `Default` with that curve, and moves into `profiles` the first time `--save` writes one.
- The chosen profile is saved, whether you picked it in the tray, with `--profile` or with
  `--save`. Gears aren't.
- The running program checks the file every second and applies changes: a new curve for the
  profile in use, a different `profile`, added or removed profiles, Gear LEDs. Editing a curve
  doesn't leave a gear; changing `profile` does. A file that doesn't parse is reported once in
  the log, and the settings in use are kept.
- Switching profiles applies the new curve at once, without waiting for the down delay. A
  profile whose first temperature is above the current one turns the cooler off after its
  off delay, as with any cold spell.
- `--profile` and `--save` work while it's already running: the second start saves the choice,
  then leaves a `request.json` next to the config file. The running program takes it within a
  second and deletes it, which tells the second start it switched. If nothing takes it within
  5 s, the request is withdrawn and the second start says so. That's a file rather than a socket
  or named pipe because on Windows the scheduled task runs elevated, and a normal shell can't
  write to a pipe an elevated process creates.

## Gear speeds

`gears` in `config.json` sets the RPM of some or all of the cooler's gears 1–4, the ones the
tray's Gear modes and the cooler's button use. The cooler keeps them in its flash, so they stay
after the program quits, and work without it. The factory speeds are 1700 / 2400 / 3000 / 3700
(what a factory reset sets, according to the firmware).

- `{ "1": 1300, "3": 2800 }`: gears 1 and 3 at those speeds, 1300–4000 RPM each. Gears left
  out get their factory speed, so removing one from the list puts it back.
- `[1300, 1900, 2400, 3000]`: all four, gears 1–4 in order. `"default"` works in either form,
  for that gear's factory speed.
- `"default"` or `{}`: all four back to the factory speeds.
- Unset: the cooler's speeds are left as they are, whoever set them. Removing `gears` doesn't
  put the factory speeds back, so set `"default"` first. This cooler came with gear 4 at 4000
  rather than 3700: `{ "4": 4000 }`.

The power supply limits which gears can be picked, whatever their speed: the firmware refuses
gear 4 on 9 V and gears 3–4 on 5 V, and the tray greys them out. A gear faster than the supply
can run (9 V: 3300 RPM, 5 V: 2700 RPM) is still allowed, and runs at that top speed. When a gear
the supply doesn't allow is slow enough for it, like gear 4 at 3000 RPM on 9 V, the log warns
that the speed belongs on a lower gear, and the tray marks that gear with a ⚠. A faster gear 3 is the way to more speed on 9 V.

It compares them with the cooler's on connect, and when the file changes, and writes only the
gears that differ. Each write goes to the cooler's flash and switches it to that gear, so it
then saves gear 1 again for [waking](#how-it-works) and sends the speed again. The log shows the
speeds the cooler ended up with. If the cooler doesn't take them, it doesn't try again until
`gears` changes or the program restarts.

## Settings page

A web page for editing the profiles: a chart of each curve with points to drag, the same curve
as text, both delays, adding, copying, renaming and deleting profiles, and choosing the one the
fan follows. The current temperature is marked on the chart, with the speed that curve would
give it. **Settings…** in the tray opens it, or `--settings` (which also reaches a running
instance through the request file, so it works with `--no-tray`). The link is printed in the log
too.

- It saves to `config.json` with one Save, and the running program applies it the same way as
  an edit by hand. If the file changed elsewhere meanwhile (tray, `--profile`, an editor), the
  page says so and offers to reload or to save over it. Without unsaved edits it just reloads.
- The server only runs while the page is in use. It starts on a random port when the page is
  opened, and stops 2 minutes after the page last asked for anything (it asks every 2 s while
  open). It's [Preact](https://preactjs.com) in `src/web/`, bundled into the executable by
  `bun build --compile` through the HTML import in `src/web/server.ts`, about 45 KB. From
  source, `bun run start` bundles it on the fly.
- It listens on `127.0.0.1` only. Any web page in the browser can send requests there, and on
  Windows the program runs elevated, so the API also wants: the random token in the link the
  tray opens (new each time the server starts), a `Host` of exactly `127.0.0.1:<port>` against
  DNS rebinding, and the page's own `Origin` for a save. There are no CORS headers.

## Tray icon

A fan inside a ring. The ring fills clockwise from the curve's first temperature to its last
(full), and shifts green → amber → red. While the fan runs there's always a short green arc,
even at the lowest speed; the ring is empty only when the cooler is off. The fan is greyed out while the cooler is off
or not connected. The tooltip shows the CPU and GPU temperatures, the profile and the speed.

In a gear mode the ring shows the gear's speed on the cooler's 1300–4000 RPM range instead.

The menu (left or right click):

- **Mode**: each profile, which follows its curve (the chosen one at every start), plus
  **Custom curve** while a `--curve` without `--save` is in use. **Gear 1–4** hand the
  speed to the cooler's own gears, labelled with their RPM once connected. A gear ignores the
  temperature, so it also turns on a cooler that was off for being cold. Gears the power supply
  doesn't allow are greyed out (gear 4 on 9 V, gears 3–4 on 5 V, whatever their speed; see
  [Gear speeds](#gear-speeds)). One that's slow enough for the supply, like gear 4 at 3000 RPM
  on 9 V, gets a ⚠: that speed only works on a lower gear. A gear the cooler
  refuses falls back to the profile. The chosen gear is resent every 30 s, in case the cooler's
  button changed it.
- **Light strip**: on or off. Its state is read from the cooler on connect.
- **Gear LEDs**: on or off. The cooler can't report this one, so it's saved to
  `config.json` (`gearLeds`) and applied on every connect.
- **Force off**: turns the cooler off and keeps it off until unchecked, whatever the
  temperature or mode.
- **Run on battery**: drives the cooler on battery too, for when the laptop is on the cooler
  without its charger.
- **Settings…**: opens the [settings page](#settings-page) in the browser.
- **Open config file**: opens `config.json` in the default app, creating it with the
  profiles in use if it doesn't exist. Saved edits apply within a second.
- **Restart**: turns the cooler off, then starts the program again with the same options,
  minus `--profile`, `--curve`, `--save` and `--settings`: the first three are already saved, so
  it starts on the profile chosen last. A `--curve` without `--save` is kept until a profile is chosen.
- **Quit**: same as Ctrl+C, turns the cooler off and exits.

Not saved: a gear, Force off and Run on battery. Every start begins on the chosen profile, with both
unchecked.

On Linux it's a StatusNotifierItem over D-Bus ([`dbus-next`](https://github.com/dbusjs/node-dbus-next)),
which KDE, XFCE, Cinnamon and others show. GNOME needs the AppIndicator extension. With no
tray available it logs that and keeps running. The fan is light grey, made for dark panels.

On Windows it's `Shell_NotifyIconW` on a hidden window, through `bun:ffi` (`src/tray/win32.ts`),
with a native popup menu. The fan is dark grey on a light taskbar and follows theme changes.
New icons start in the taskbar's overflow; drag it out to keep it visible. Bun's event loop
doesn't run a Windows message loop, so the window's messages are pumped every 100 ms. While
the menu is open, Windows runs its own loop and the program waits for the menu to close.

Both draw the same icon, in code (`src/tray/icon.ts`) as plain pixels.

## How it works

- **Sensors**: the CPU uses `coretemp` "Package id 0", `k10temp`/`zenpower` "Tdie"/"Tctl",
  any hwmon labelled "CPU", or the `x86_pkg_temp` thermal zone. For the GPU it reads every
  source it finds and uses the hottest: `amdgpu`, `nouveau`, and hwmon labelled "GPU" (laptop
  EC drivers such as `legion_hwmon`). `nvidia-smi` is only a fallback when no EC sensor reports
  the GPU: each call costs about 1% of a core, and polling can keep the dGPU awake. Even then,
  it's skipped while the dGPU is runtime-suspended, because running it would wake the GPU.
- **Sensors on Windows**: Lenovo Legion laptops report the CPU and GPU from the EC over WMI,
  the same readings as `legion_hwmon`: `LENOVO_OTHER_METHOD.GetFeatureValue` on 2024+ models
  (IDs `0x05040000`/`0x05050000`, about 5 ms each), else `LENOVO_GAMEZONE_DATA.GetCPUTemp`/`GetGPUTemp`.
  That needs administrator rights. The WMI calls go over COM through `bun:ffi` (`src/win32/wmi.ts`), with no
  PowerShell. Other machines have no CPU temperature on Windows without a kernel driver.
  When the EC doesn't report the GPU, an NVIDIA GPU is read through NVML (`nvml.dll`,
  installed with the driver). NVML is opened and shut down for each read, about 12 ms, and
  skipped while the dGPU isn't in D0. The power state comes from the PnP manager, which
  doesn't wake the GPU.
- **Speed**: enters custom-speed mode (`0x23`) and sets the RPM (`0x21`), rounded to 100.
  If the cooler refuses because it left custom mode (button press, reconnect), it enters
  custom mode again. The speed is resent every 30 s anyway, and capped at what the power
  supply allows (5 V: 2700, 9 V: 3300).
- **Cold**: below the curve's first temperature for `--off-delay` seconds, it turns the cooler
  off the same way it does on exit (below), then stays disconnected. At or above that
  temperature it reconnects and follows the curve again. If it's already cold at startup, it connects once
  and turns the cooler off right away, so a cooler left running gets switched off too.
- **Battery**: on battery the laptop is normally off the cooler. A Bluetooth scan for a cooler
  that isn't there would only drain the battery, and so would the sensor reads. So on battery
  it turns the cooler off if it's still connected, then reads nothing and scans for nothing.
  Within one interval of mains power coming back, it carries on as after a cold spell. Power
  comes from `GetSystemPowerStatus` on Windows. On Linux it comes from `/sys/class/power_supply`:
  on battery when a system battery exists and no charger (Mains, USB-C…) is online.
- **No readings**: runs the fan at full speed.
- **Disconnects**: it reconnects on its own, retrying every 5 s.
- **One instance**: two would fight over the cooler, so a second start says it's already
  running and exits. With `--profile` or `--save` it saves first and switches the running one
  (see [Profiles](#profiles)). On Windows it's a mutex in the session, held by the running instance and
  freed if it crashes. On Linux it's a PID file in `$XDG_RUNTIME_DIR`, replaced when the
  process in it is gone. Restart releases it before starting the new process.
- **Boot**: the laptop's Bluetooth stack reconnects to the cooler on boot, before anyone logs
  in, and that wakes it. It wakes in the gear saved on the cooler, not at the last custom speed:
  custom-speed mode ends when the last host disconnects. So on its first connect of each run,
  it selects gear 1 (`0x08 01`), which is saved, before entering custom-speed mode. It does that
  while connected rather than on exit, because at shutdown BlueZ is often gone before the
  program gets to the cooler. Selecting a gear writes the cooler's flash, so it's once per run,
  and again on the way out if a tray gear was used. A gear picked with the cooler's button
  isn't noticed until the next run. Gear 1's speed is the cooler's (the log shows it); [`gears`](#gear-speeds)
  sets it.
- **Exit**: selects gear 1 if a tray gear was used, then auto standby to "when disconnected"
  (`0x0D 01`), which is saved on the cooler, then disconnects. The cooler sleeps once no host is connected, so a USB host or
  another Bluetooth connection keeps it running. Press Ctrl+C a second time to quit at once.

## Tested with

- **Cooler**: Flydigi BS2 Pro.
- **Laptop**: Lenovo Legion Pro 5i 16IAX10H (2025, Gen 10), Intel Core Ultra 9 275HX and
  NVIDIA GeForce RTX 5070 Ti Laptop GPU.
- **Linux**: CachyOS with KDE Plasma, and
  [LenovoLegionLinux](https://github.com/johnfanv2/lenovolegionlinux) for the EC sensors
  (`legion_hwmon`).
- **Windows**: Windows 11, alongside
  [Lenovo Legion Toolkit](https://github.com/LenovoLegionToolkit-Team/LenovoLegionToolkit).

## Notes

- Tested on Linux: connected, read sensors, set the speed, turned off when cold and back on
  when warm (tested with `--cpu`/`--gpu` pointed at a fake temperature file), and disconnected
  cleanly on SIGINT/SIGTERM.
- Tested on Windows, from source and as the `--aot --trim` executable: connected without
  pairing, read NVML, set the speed, turned off when cold, and turned off and disconnected
  on Ctrl+C. About 70 MB of memory and 1% of a core at the default interval. Elevated, the
  executable picked the Lenovo EC for both the CPU and the GPU.
- `patches/webbluetooth@7.1.0.patch` adds the missing `dist/uuid.js`, like in `../debug-dashboard`, and
  `dist/native.js`. `native.js` loads the native addon with a plain `require`. The stock
  napi-rs loader `require()`s a path from an env var, which stops `--trim` from removing
  unused APIs. The patched loader only covers Linux x64 (glibc) and Windows x64.
- `patches/dbus-next@0.10.2.patch` drops the optional `usocket` native addon (plain Unix
  sockets are enough), and `patches/xmlbuilder@11.0.1.patch` replaces a
  `Function.prototype.toString` check. Both stopped `--trim` from removing unused APIs.
- `--trim` still keeps some APIs, because the program loads the Bluetooth native addon.
