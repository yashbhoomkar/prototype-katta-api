'use strict'
// Why this file exists: every loader in the HLD judge reports bad input the same way, so a caller (the Run screen, the Submit
// route, a script) can show "everything wrong at once" without parsing message text. It imports nothing, so it runs in the
// browser and in Node alike.

// Why one class with a list: a reader who fixes a drawing one error at a time gives up after the third round trip, so the
// loaders collect every problem and throw once (21 section 6.1, "all problems are listed at once").
class HldLoadError extends Error {
  // code: one of invalid_problem, invalid_hld, invalid_design, invalid_capacity, invalid_prices, invalid_yaml, missing_file;
  // problems: [{ where, message }], where names the field the way the author wrote it ("parts[2].sizes.copies")
  constructor(code, problems) {
    super(`${code}: ${problems.map((p) => `${p.where}: ${p.message}`).join('; ')}`)
    this.name = 'HldLoadError'
    this.code = code
    // frozen so a handler cannot change what another handler will show
    this.problems = Object.freeze(problems.map((p) => Object.freeze({ where: p.where, message: p.message })))
  }
}

// Why a collector: the builders add problems as they walk the input and throw once at the end, instead of returning early
// from the first one; `throwIfAny` keeps that last step in one place.
function problemList(code) {
  const list = []
  return {
    add: (where, message) => list.push({ where, message }),
    get count() {
      return list.length
    },
    throwIfAny() {
      if (list.length > 0) throw new HldLoadError(code, list)
    },
  }
}

module.exports = { HldLoadError, problemList }
