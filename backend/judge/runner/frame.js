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

module.exports = { frame, MAX_FRAME }
