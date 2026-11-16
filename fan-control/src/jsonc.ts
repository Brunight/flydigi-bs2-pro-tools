// JSON with comments (JSONC: // and /* */ comments, trailing commas), edited in place so the
// comments survive: a value that changed is replaced, added or removed in the text, and the
// rest is left as it was. Bun.JSONC does the parsing; this only finds where things are.

interface Member {
  key: string
  keyStart: number
  valueStart: number
  valueEnd: number
  comma?: number // index of the comma after it
}

interface ObjectNode {
  close: number // index of its "}"
  indent: string // of its first line
  members: Member[]
}

const invalid = () => new Error('Not valid JSON with comments')

// Skips whitespace and comments.
function skip(text: string, i: number) {
  for (;;) {
    while (i < text.length && /\s/.test(text[i]!)) i++
    if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i)
      i = end < 0 ? text.length : end + 1
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2)
      if (end < 0) throw invalid()
      i = end + 2
    } else return i
  }
}

// From an opening quote to just past the closing one.
function stringEnd(text: string, i: number) {
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === '\\') j++
    else if (text[j] === '"') return j + 1
  }
  throw invalid()
}

// From the first character of a value to just past it.
function valueEnd(text: string, i: number) {
  const c = text[i]
  if (c === '"') return stringEnd(text, i)
  if (c === '{' || c === '[') {
    let depth = 0
    for (let j = i; j < text.length; ) {
      const ch = text[j]!
      if (ch === '"') j = stringEnd(text, j)
      else if (text.startsWith('//', j) || text.startsWith('/*', j)) j = skip(text, j)
      else {
        if (ch === '{' || ch === '[') depth++
        else if ((ch === '}' || ch === ']') && --depth === 0) return j + 1
        j++
      }
    }
    throw invalid()
  }
  let j = i
  while (j < text.length && !/[\s,\]}/]/.test(text[j]!)) j++
  if (j === i) throw invalid()
  return j
}

const lineStart = (text: string, i: number) => text.lastIndexOf('\n', i - 1) + 1
const indentAt = (text: string, i: number) => /^[ \t]*/.exec(text.slice(lineStart(text, i)))![0]

function parseObject(text: string, open: number): ObjectNode {
  if (text[open] !== '{') throw invalid()
  const members: Member[] = []
  let i = skip(text, open + 1)
  while (text[i] !== '}') {
    if (text[i] !== '"') throw invalid()
    const keyEnd = stringEnd(text, i)
    const member: Member = { key: JSON.parse(text.slice(i, keyEnd)), keyStart: i, valueStart: 0, valueEnd: 0 }
    let j = skip(text, keyEnd)
    if (text[j] !== ':') throw invalid()
    member.valueStart = skip(text, j + 1)
    member.valueEnd = valueEnd(text, member.valueStart)
    members.push(member)
    i = skip(text, member.valueEnd)
    if (text[i] === ',') {
      member.comma = i
      i = skip(text, i + 1)
    } else if (text[i] !== '}') throw invalid()
  }
  return { close: i, indent: indentAt(text, open), members }
}

// The last one with that key, as the parser keeps the last of duplicate keys.
const find = (node: ObjectNode, key: string) => [...node.members].reverse().find((m) => m.key === key)

// The object at that path of keys; every step is an object, as update only goes into those.
function objectAt(text: string, path: string[]) {
  let node = parseObject(text, skip(text, 0))
  for (const key of path) {
    const member = find(node, key)
    if (!member) throw invalid()
    node = parseObject(text, member.valueStart)
  }
  return node
}

// Indented like the file's own lines, two spaces per level.
const format = (value: unknown, indent: string) => JSON.stringify(value, null, 2).replace(/\n/g, `\n${indent}`)

function replaceValue(text: string, member: Member, value: unknown) {
  return text.slice(0, member.valueStart) + format(value, indentAt(text, member.keyStart)) + text.slice(member.valueEnd)
}

// Takes its comma and, when it had a line to itself, the line. A comma left on the member before
// it is a trailing comma, which is allowed. Comments around it stay.
function removeMember(text: string, member: Member) {
  let start = member.keyStart
  let end = member.comma === undefined ? member.valueEnd : member.comma + 1
  const line = lineStart(text, start)
  if (!text.slice(line, start).trim()) {
    const rest = /^[ \t]*\r?\n/.exec(text.slice(end))
    if (rest) {
      start = line
      end += rest[0].length
    }
  }
  return text.slice(0, start) + text.slice(end)
}

// At the end of the object, on its own line.
function addMember(text: string, node: ObjectNode, key: string, value: unknown) {
  const last = node.members.at(-1)
  // Like its first key, unless that one shares a line with the "{".
  const first = node.members[0]
  const ownLine = first && !text.slice(lineStart(text, first.keyStart), first.keyStart).trim()
  const indent = ownLine ? indentAt(text, first.keyStart) : `${node.indent}  `
  const member = `${JSON.stringify(key)}: ${format(value, indent)}`
  let close = node.close
  if (last && last.comma === undefined) {
    text = `${text.slice(0, last.valueEnd)},${text.slice(last.valueEnd)}`
    close++
  }
  const line = lineStart(text, close)
  if (!text.slice(line, close).trim()) return `${text.slice(0, line)}${indent}${member}\n${text.slice(line)}`
  return `${text.slice(0, close).trimEnd()}\n${indent}${member}\n${node.indent}${text.slice(close)}`
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// Goes into objects key by key while their order allows it: kept keys in the same order, new
// ones after them. Otherwise, and for anything that isn't an object, the value is replaced
// whole, with the comments inside it.
function update(text: string, path: string[], before: Record<string, unknown>, after: Record<string, unknown>) {
  const kept = Object.keys(after).filter((k) => k in before && after[k] !== undefined)
  for (const key of Object.keys(before)) {
    if (!(key in after) || after[key] === undefined) {
      const member = find(objectAt(text, path), key)
      if (member) text = removeMember(text, member)
    }
  }
  for (const key of kept) {
    const old = before[key]
    const next = after[key]
    if (same(old, next)) continue
    const inOrder = (o: Record<string, unknown>, n: Record<string, unknown>) => {
      const common = Object.keys(n).filter((k) => k in o)
      return same(common, Object.keys(o).filter((k) => k in n)) && same(Object.keys(n).slice(0, common.length), common)
    }
    if (isObject(old) && isObject(next) && inOrder(old, next)) text = update(text, [...path, key], old, next)
    else text = replaceValue(text, find(objectAt(text, path), key)!, next)
  }
  for (const key of Object.keys(after)) {
    if (key in before || after[key] === undefined) continue
    text = addMember(text, objectAt(text, path), key, after[key])
  }
  return text
}

// Sets top-level keys to these values, or removes those set to undefined, keeping the comments
// and the layout of everything that didn't change.
export function patchJsonc(text: string, patch: Record<string, unknown>) {
  const before = Bun.JSONC.parse(text)
  if (!isObject(before)) throw new Error('Not a JSON object')
  return update(text, [], before, { ...before, ...patch })
}
