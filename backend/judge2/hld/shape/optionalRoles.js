'use strict'
// Why its own file: a cache or a CDN is an improvement, not a need. A drawing without one is still a complete answer, so a row for
// it is dropped quietly. Both the costs step and placement ask, and neither may import the other.
const OPTIONAL_ROLES = new Set(['cache', 'cdn'])

module.exports = { OPTIONAL_ROLES }
