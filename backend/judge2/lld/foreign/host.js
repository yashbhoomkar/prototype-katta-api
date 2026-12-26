'use strict'
// Why this file exists: the JavaScript between Python (runtime/katta/foreign/bridge.py) and a reader's compiled C++
// program: it makes the copies, passes calls through the program's one door, and saves and restores a copy for a race.
// One file for the browser's worker and the server's runner, so both run a program the same way.
//
// It decides nothing about a design. What a call may do is checked in bridge.py; what a mistake means, too.

const PAGE = 65536
// What cpp/compile.js asks the linker for. Why checked here too: a program that could take more must not be started
const MAX_PAGES = 1024
// All copies of a design together. Why: beside Pyodide they must stay well inside the runner's 640 MB
const MAX_TOTAL_BYTES = 192 * 1024 * 1024
// How many instances there may be at one time, of all programs; the other copies rest as the little that differs (Copy.save).
// Why: the load tests ask servers of up to a few thousand copies, a request each. Why so few: a browser sets aside gigabytes of
// addresses for each memory however small it is, and one Chrome tab ran out after 59 of them
const MAX_INSTANCES = 12
const BLOCK = 4096
const DOORS = ['call', 'take', 'note', 'log']
const NEEDED = ['memory', '__stack_pointer', '_initialize', 'katta_room', 'katta_text', 'katta_start', 'katta_run']
// Why few: a judging has one program per code part, and only "Send a request" goes back to an older one
const MAX_PROGRAMS = 32

// One unsigned LEB128 number of the binary at `at.pos`, which moves on
function readNumber(bytes, at) {
  let out = 0
  for (let shift = 1; ; shift *= 128) {
    const byte = bytes[at.pos++]
    if (byte === undefined) throw new Error('the program is cut off')
    out += (byte & 127) * shift
    if (byte < 128) return out
  }
}

// The start of each section of the binary, by its number
function sections(bytes) {
  const out = {}
  const at = { pos: 8 }
  while (at.pos < bytes.length) {
    const id = bytes[at.pos++]
    const size = readNumber(bytes, at)
    if (id) out[id] = at.pos
    at.pos += size
  }
  return out
}

// How many changeable globals the program has. Why read from the binary: a race restores each of them, WebAssembly's own
// API lists only the exported ones, and one that is missed would let a paused request leave something behind.
function changeableGlobals(bytes) {
  const start = sections(bytes)[6]
  if (!start) return 0
  const at = { pos: start }
  let changeable = 0
  for (let left = readNumber(bytes, at); left > 0; left--) {
    at.pos++ // its type
    changeable += bytes[at.pos++]
    // its first value: one constant and an end. Why only these: clang writes no other
    const op = bytes[at.pos++]
    if (op === 0x41 || op === 0x42 || op === 0x23 || op === 0xd2) while (bytes[at.pos++] > 127);
    else if (op === 0x43) at.pos += 4
    else if (op === 0x44) at.pos += 8
    else if (op === 0xd0) at.pos++
    else throw new Error('the program has a global of an unknown form')
    if (bytes[at.pos++] !== 0x0b) throw new Error('the program has a global of an unknown form')
  }
  return changeable
}

// The largest size the program's memory may reach, in pages
function memoryMaximum(bytes) {
  const start = sections(bytes)[5]
  if (!start) return Infinity
  const at = { pos: start }
  if (readNumber(bytes, at) !== 1) return Infinity
  const limited = bytes[at.pos++] & 1
  readNumber(bytes, at)
  return limited ? readNumber(bytes, at) : Infinity
}

// The compiled module, or an Error. Why refused and not trusted: programs come from our compile service only, and this
// is the second lock should one ever not
function openModule(bytes) {
  const module = new WebAssembly.Module(bytes)
  const imports = WebAssembly.Module.imports(module)
  const strange = imports.find((i) => i.module !== 'katta' || i.kind !== 'function' || !DOORS.includes(i.name))
  if (strange) throw new Error(`the program asks for ${strange.module}.${strange.name}, which does not exist`)
  const exported = WebAssembly.Module.exports(module)
  const missing = NEEDED.find((name) => !exported.some((e) => e.name === name))
  if (missing) throw new Error(`the program has no ${missing}`)
  if (memoryMaximum(bytes) > MAX_PAGES) throw new Error('the program may take more memory than allowed')
  if (changeableGlobals(bytes) !== exported.filter((e) => e.kind === 'global').length) throw new Error('the program has a changeable value that cannot be put back')
  return module
}

// The reason a program gave for its end, with the reader's line where the program did not know it: a check inside the
// standard library (cpp/lines.js). Why from an Error's stack: it is the only place that tells where a program stands.
// Why no line is fine: a browser that words its stack differently (Safari) still shows the reason itself.
function withLine(reason, lines) {
  if (!lines || !reason.includes('"LibraryCheck"')) return reason
  // Why 6: an engine gives the place of the call or the one after it, and a call is six bytes
  for (const [, hex] of String(new Error().stack).matchAll(/:0x([0-9a-f]+)/g)) {
    for (let at = parseInt(hex, 16), back = 0; back <= 6; back++) {
      const found = lines[at - back]
      if (found) return JSON.stringify({ ...JSON.parse(reason), file: found[0], line: found[1] })
    }
  }
  return reason
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

// One instance of a program.
class Copy {
  constructor(host, program) {
    this.host = host
    this.program = program
    this.answer = null
    this.reason = null
    const text = (at, size) => decoder.decode(new Uint8Array(this.memory.buffer, at, size))
    this.exports = new WebAssembly.Instance(program.module, {
      katta: {
        // Why nothing may be thrown in here: C++'s catch (...) catches a JavaScript exception, and the program would go on
        call: (at, size) => {
          this.answer = null
          try {
            const answer = this.host.answer(text(at, size))
            if (typeof answer !== 'string') return -1
            this.answer = encoder.encode(answer)
            return this.answer.length
          } catch {
            return -1
          }
        },
        take: (at) => {
          if (this.answer) new Uint8Array(this.memory.buffer).set(this.answer, at)
          this.answer = null
        },
        note: (at, size) => { this.reason = withLine(text(at, size), program.lines) },
        log: (at, size) => {
          try { this.host.print(text(at, size)) } catch { /* what is printed must not decide how a request ends */ }
        },
      },
    }).exports
    this.memory = this.exports.memory
    this.globals = Object.values(this.exports).filter((e) => e instanceof WebAssembly.Global)
  }

  // Everything that can change: the memory, as the blocks that differ from the program's image, and every changeable
  // global (openModule made sure we have them all). Why blocks and not the whole: a request changes a few kilobytes, and
  // a race or a large server holds hundreds of these.
  save() {
    const words = new Int32Array(this.memory.buffer)
    const { image } = this.program
    const at = []
    for (let start = 0; start < words.length; start += BLOCK / 4) {
      for (let i = start; i < start + BLOCK / 4; i++) {
        // Why 0 past its end: the image was taken before the memory grew, and a fresh page is all zeros
        if (words[i] !== (i < image.length ? image[i] : 0)) { at.push(start); break }
      }
    }
    const data = new Int32Array(at.length * BLOCK / 4)
    at.forEach((start, k) => data.set(words.subarray(start, start + BLOCK / 4), k * BLOCK / 4))
    return { pages: words.length * 4 / PAGE, at, data, globals: this.globals.map((g) => g.value) }
  }

  // Why the rest is zeroed: a memory that has grown cannot shrink, and malloc relies on fresh pages being zeros. (The
  // program may then have more room than when it was saved. It asks for more only when its own count of what it has used
  // says so, and that count is put back with the memory.)
  restore(saved) {
    if (this.memory.buffer.byteLength < saved.pages * PAGE) this.memory.grow(saved.pages - this.memory.buffer.byteLength / PAGE)
    const words = new Int32Array(this.memory.buffer)
    words.set(this.program.image)
    words.fill(0, this.program.image.length)
    saved.at.forEach((start, k) => words.set(saved.data.subarray(k * BLOCK / 4, (k + 1) * BLOCK / 4), start))
    this.globals.forEach((g, i) => { g.value = saved.globals[i] })
  }

  // Runs one of the program's functions: "+" and the text it gave, or "-" and why it ended (an error as JSON), which is
  // its own reason if it had time to say one. Why one text and not a pair: Pyodide hands a text over by value, a list as
  // an object of JavaScript's that Python would have to free
  run(name, ...args) {
    this.reason = null
    try {
      const size = this.exports[name](...args)
      const at = this.exports.katta_text()
      return `+${decoder.decode(new Uint8Array(this.memory.buffer, at, size))}`
    } catch (err) {
      return this.stopped(err)
    }
  }

  // Why the program ended. Why the stack pointer is asked: a call too many leaves the program's own stack at address 0
  // and then looks like any other wrong address
  stopped(err, message) {
    if (this.reason) return `-${this.reason}`
    return stopped(this.exports.__stack_pointer.value < 0 ? 'RecursionLimitExceeded' : kindOf(err), message)
  }

  // The same with a text of input
  runWith(name, input, steps) {
    const bytes = encoder.encode(input)
    let at
    try {
      at = this.exports.katta_room(bytes.length)
    } catch {
      return stopped('MemoryLimitExceeded')
    }
    new Uint8Array(this.memory.buffer).set(bytes, at)
    return this.run(name, bytes.length, steps)
  }
}

const MESSAGES = Object.freeze({
  RecursionLimitExceeded: 'the request nested calls too deeply',
  MemoryLimitExceeded: 'the request ran out of memory',
  ProgramCrash: 'the program broke off: it used memory that is not its own, or an error left a destructor',
})
// Why by class and not by text: each browser words a trap differently, and all must give one answer
const kindOf = (err) => (err instanceof RangeError || /stack|recursion/i.test(String(err && err.message)) ? 'RecursionLimitExceeded' : 'ProgramCrash')

const stopped = (kind, message) => `-${JSON.stringify({ kind, message: message || MESSAGES[kind], file: null, line: null })}`

// The object Python imports as `katta_host`. All its methods take and give numbers and text only, so nothing of
// JavaScript's reaches the reader's side.
class ForeignHost {
  constructor() {
    this.programs = new Map() // hash -> { module, lines (cpp/lines.js), image, fresh, idle: instances not in use }
    // number -> { program, copy: its instance or null while it rests, saved: what it rests as, busy: runs in progress },
    // the one used last at the end
    this.copies = new Map()
    this.saves = new Map() // number -> { id, held, saved }
    this.next = 1
    this.answer = () => null
    this.print = () => {}
  }

  // programs: { file: { hash, wasm (base64), lines } } as the compiler gives them. Throws when one is not allowed.
  add(programs) {
    // Why: a judging starts here, and must not have less room for what an earlier one used. A kept "Send a request" loses nothing: its
    // copies hold their own
    while (this.dropIdle());
    for (const { hash, wasm, lines } of Object.values(programs)) {
      const known = this.programs.get(hash)
      // Why put back at the end: the oldest is dropped first, and one in use is not old
      this.programs.delete(hash)
      this.programs.set(hash, known || this.program(openModule(fromBase64(wasm)), lines))
    }
    for (const hash of this.programs.keys()) {
      if (this.programs.size <= MAX_PROGRAMS) break
      this.programs.delete(hash)
    }
  }

  // image: the memory saves are compared with, at first that of an instance nothing has run in; fresh: that moment saved
  program(module, lines = null) {
    const program = { module, lines, image: new Int32Array(0), fresh: null, idle: [] }
    const first = this.instance(program)
    program.image = new Int32Array(first.memory.buffer).slice()
    program.fresh = first.save()
    program.idle.push(first)
    return program
  }

  // Python's side of the door: answer(text) -> text or null (stop), print(text)
  connect(answer, print) {
    this.answer = answer
    this.print = print
  }

  // A new copy of program `hash`, not started yet; its number, or 0 when all copies together would hold too much.
  open(hash) {
    const program = this.programs.get(hash)
    if (!program) throw new Error('this program was not sent')
    if (this.bytes() > MAX_TOTAL_BYTES) return 0
    const id = this.next++
    this.copies.set(id, { program, copy: null, saved: program.fresh, busy: 0 })
    return id
  }

  // The copy with an instance under it. Why instances are used again: a race makes a world for each schedule, over a
  // thousand copies in one judging, and memory given back to the engine is freed only at its leisure.
  wake(id) {
    const held = this.copies.get(id)
    this.copies.delete(id)
    this.copies.set(id, held)
    if (held.copy) return held
    held.copy = held.program.idle.pop() || this.instance(held.program)
    held.copy.restore(held.saved)
    held.saved = null
    return held
  }

  // An instance of the program: one that a resting copy gives up, else a new one.
  instance(program) {
    let count = 0
    for (const { idle } of this.programs.values()) count += idle.length
    // the copies that could rest, the one used longest ago first. Why not a busy one: a request is waiting inside it for the
    // answer of the copy being woken
    const able = []
    for (const held of this.copies.values()) {
      if (!held.copy) continue
      count++
      if (!held.busy) able.push(held)
    }
    if (count >= MAX_INSTANCES) {
      // Why one of the same program first: its instance can be used at once
      const own = able.find((held) => held.program === program)
      if (own) this.rest(own)
      else if (!this.dropIdle() && able.length) {
        this.rest(able[0])
        this.dropIdle()
      }
    }
    if (program.idle.length) return program.idle.pop()
    try {
      return new Copy(this, program)
    } catch (err) {
      // Why everything given up and one more try: the browser has no room left, and what this judging can do without is all there is to free
      for (const held of able) if (held.copy) this.rest(held)
      if (program.idle.length) return program.idle.pop()
      while (this.dropIdle());
      return new Copy(this, program)
    }
  }

  // Lets one unused instance go; whether there was one
  dropIdle() {
    for (const { idle } of this.programs.values()) if (idle.pop()) return true
    return false
  }

  rest(held) {
    held.saved = held.copy.save()
    this.release(held)
  }

  // Why the grown ones are let go: an instance never gets smaller, and most programs stay at their first size
  release(held) {
    if (held.copy.memory.buffer.byteLength === held.program.image.byteLength) held.program.idle.push(held.copy)
    held.copy = null
  }

  close(id) {
    const held = this.copies.get(id)
    if (!held) return
    this.copies.delete(id)
    if (held.copy) this.release(held)
  }

  // Ends a copy that crashed, or that was made by a race's attempt that never happened. Why its instance is not used
  // again: a request that waits further out may still be running in it.
  drop(id) {
    this.copies.delete(id)
  }

  // Why counted when asked: only a program itself makes its memory larger, and it tells nobody
  bytes() {
    let total = 0
    for (const { copy, saved } of this.copies.values()) total += copy ? copy.memory.buffer.byteLength : saved.data.byteLength
    return total
  }

  // start and run answer like Copy.run
  start(id, steps) {
    return this.enter(id, (copy) => {
      // Why apart: the reader's global objects are made here, before the program can catch anything
      try {
        copy.reason = null
        copy.exports._initialize()
      } catch (err) {
        return copy.stopped(err, 'an error left a global object while the program started')
      }
      return copy.run('katta_start', steps)
    })
  }

  run(id, text, steps) {
    return this.enter(id, (copy) => copy.runWith('katta_run', text, steps))
  }

  enter(id, does) {
    const held = this.wake(id)
    held.busy++
    let out
    try {
      out = does(held.copy)
    } finally {
      held.busy--
    }
    return this.bytes() > MAX_TOTAL_BYTES ? stopped('MemoryLimitExceeded', `the copies of your design hold more than ${MAX_TOTAL_BYTES / 1024 / 1024} MiB together`) : out
  }

  // A race's save of one copy: a number to put it back with, once or more, until forget().
  save(id) {
    const at = this.next++
    const held = this.copies.get(id)
    this.saves.set(at, { id, held, saved: held.copy ? held.copy.save() : held.saved })
    return at
  }

  restore(at) {
    const { id, held, saved } = this.saves.get(at)
    // Why set again: the attempt may have crashed the copy, and to the design that never happened
    this.copies.set(id, held)
    if (held.copy) held.copy.restore(saved)
    else held.saved = saved
  }

  forget(at) {
    this.saves.delete(at)
  }
}

// Why not Buffer alone: a browser has none
const fromBase64 = (text) => (typeof Buffer === 'function' ? new Uint8Array(Buffer.from(text, 'base64')) : Uint8Array.from(atob(text), (c) => c.charCodeAt(0)))

module.exports = { ForeignHost, openModule, changeableGlobals }
