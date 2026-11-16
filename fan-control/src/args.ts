// Drops options from a command line, in both "--name value" and "--name=value" forms. Restart
// uses it so a --profile or --curve from the first start doesn't undo a profile chosen since.
export function withoutOptions(args: string[], drop: { withValue: string[]; flags: string[] }): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') {
      out.push(...args.slice(i))
      break
    }
    const [name, inline] = arg.startsWith('--') ? [arg.slice(2).split('=', 1)[0]!, arg.includes('=')] : ['', false]
    if (drop.withValue.includes(name)) {
      if (!inline) i++ // its value is the next argument
      continue
    }
    if (drop.flags.includes(name)) continue
    out.push(arg)
  }
  return out
}
