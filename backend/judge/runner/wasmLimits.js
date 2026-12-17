'use strict'
// Why this file exists: JUDGE.md 6.1 says "Pyodide's WebAssembly memory is created with a maximum a little above
// 256 MB". Pyodide's build gives its memory a 4 GB maximum inside the .wasm file and offers no option to change it, so
// the maximum is rewritten in the binary (in memory, before it is compiled); the file in node_modules is untouched.

// reads one unsigned LEB128 number at `pos`; returns [value, bytes used]
const readLeb = (buf, pos) => {
  let result = 0
  let shift = 0
  let i = pos
  for (;;) {
    const byte = buf[i++]
    result += (byte & 0x7f) * 2 ** shift
    shift += 7
    if (!(byte & 0x80)) break
  }
  return [result, i - pos]
}

// writes `value` as an LEB128 number that is exactly `width` bytes long (a padded, non-minimal encoding is legal
// WebAssembly), so the sections after it do not move
const writeLeb = (buf, pos, value, width) => {
  let v = value
  for (let i = 0; i < width; i++) {
    const low = v % 128
    v = Math.floor(v / 128)
    buf[pos + i] = low | (i < width - 1 ? 0x80 : 0)
  }
  if (v !== 0) throw new Error('memory maximum does not fit in the space of the old one')
}

// Returns a copy of the module with every memory's maximum set to maxPages (never raised: a smaller existing maximum stays).
// Throws if the module has no memory section with a maximum, so a Pyodide update that changes the layout fails loudly in
// CI instead of silently running without the limit.
const limitMemoryMax = (bytes, maxPages) => {
  const buf = Buffer.from(bytes.buffer ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes)
  let pos = 8 // magic number and version
  while (pos < buf.length) {
    const id = buf[pos++]
    const [size, used] = readLeb(buf, pos)
    pos += used
    if (id === 5) {
      let p = pos
      const [count, cu] = readLeb(buf, p)
      p += cu
      let patched = 0
      for (let i = 0; i < count; i++) {
        const flags = buf[p++]
        const [min, mu] = readLeb(buf, p)
        p += mu
        if (flags & 1) {
          const [max, xu] = readLeb(buf, p)
          if (max > maxPages) {
            if (min > maxPages) throw new Error('the module needs more memory at start than the limit')
            writeLeb(buf, p, maxPages, xu)
          }
          p += xu
          patched += 1
        }
      }
      if (!patched) throw new Error('the memory has no maximum to lower')
      return buf
    }
    pos += size
  }
  throw new Error('no memory section in the module')
}

module.exports = { limitMemoryMax }
