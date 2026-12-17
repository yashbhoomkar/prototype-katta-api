'use strict'
// Why this file exists: an SDK call that fails must reach the reader's Python code as the right kind of exception
// (a UserError they can catch, a DuplicateKeyError, an AttributeError that names the store kind), in the browser
// and on the server alike, so every failure the in-memory parts raise carries the name of its Python class.

class SdkError extends Error {
  // cls: the Python exception class that _ksdk raises for it; extra: more fields the class wants (a UserError's code)
  constructor(cls, message, extra = {}) {
    super(message)
    this.cls = cls
    this.extra = extra
  }
}

module.exports = { SdkError }
