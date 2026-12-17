'use strict'
// Why this file exists: the runner's socket protocol (a 4-byte big-endian length, then JSON) is spoken by two programs, the runner's server and the API's
// client. One definition means they cannot drift apart, and the API can use it without loading the judge itself (server.js pulls in the whole core).

// a request is one frame; 4 MB is far above a 200 KB set of files plus the judge file and canvas the API sends
const MAX_FRAME = 4 * 1024 * 1024

const frame = (obj) => {
  const body = Buffer.from(JSON.stringify(obj))
  const head = Buffer.alloc(4)
  head.writeUInt32BE(body.length)
  return Buffer.concat([head, body])
}

// Why one reader for both sides: the length-prefix checks (too big, not whole yet) are the part that must agree. push(chunk) returns
// { tooLarge: true } once the bytes or the declared length pass `max`, null while the frame is not whole, else { body } (a Buffer).
const createFrameReader = (max) => {
  const chunks = []
  let size = 0
  return {
    push(chunk) {
      chunks.push(chunk)
      size += chunk.length
      if (size > max + 4) return { tooLarge: true }
      const buf = Buffer.concat(chunks)
      if (buf.length < 4) return null
      const len = buf.readUInt32BE(0)
      if (len > max) return { tooLarge: true }
      if (buf.length < 4 + len) return null
      return { body: buf.subarray(4, 4 + len) }
    }
  }
}

module.exports = { frame, createFrameReader, MAX_FRAME }
