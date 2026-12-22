'use strict'
// Test kind `growth` (H-G11). Why: a store that fits today's data may not fit the data after the problem's time span (3 years of
// new links). The data after the horizon is the records the problem starts with plus its growth, times the record size; each
// store the drawing has must be able to hold it. This is arithmetic on the problem and the drawing, so it needs no engine and
// runs even on a drawing whose paths are broken.
// A key-value or wide-column table (it grows by adding partitions, and its throughput is judged elsewhere) and an object store
// have no documented size ceiling, so they fit; the test then reports "no ceiling" for it instead of staying silent.
// Every store is judged against ALL the data: the drawing does not say which store holds which entity, and the cautious reading is
// the one that cannot pass a store that is too small. A problem where two stores split the data says so in hld.yaml (a generic skip).
const { capacityOf } = require('../../load')
const { pass, fail, skip } = require('../outcome')

// Why these units: the capacity file states sizes in TiB (2^40 bytes, the cloud docs' tebibytes) and GB (10^9, the docs' gigabytes)
const TIB = 2 ** 40
const GB = 1e9
// Why a table: which capacity limit says "how much data can this kind hold"; a store kind not listed has no documented ceiling
const SIZE_LIMITS = Object.freeze({
  sql_database: { limit: 'max_storage_tib', bytes: TIB },
  document_store: { limit: 'max_collection_size_tib', bytes: TIB },
  search: { limit: 'storage_gb_per_unit', bytes: GB },
})

// Why a closed list: without object_store a drawing that keeps its data in one would be told it "has no store"
const DATA_ROLES = new Set(['db', 'search', 'object_store'])

module.exports = {
  id: 'growth',
  defaultStage: 'headroom',
  // Why false: nothing here uses a path, so a drawing with a path problem can still be asked
  needsCleanShape: false,
  paramsSchema: {},
  run(ctx) {
    const { data } = ctx.spec
    const bytes = data.entities.reduce((sum, e) => sum + (e.initialRecords + e.growthPerDay * data.horizonDays) * e.recordBytes, 0)
    const stores = []
    for (const p of ctx.design.parts) {
      // Why these roles: they are the parts that keep the data (an object store too, 21 section 13, row 74); a cache holds a hot
      // copy and a queue holds messages briefly
      if (p.capKind === null || !DATA_ROLES.has(p.role)) continue
      const row = SIZE_LIMITS[p.capKind]
      if (row === undefined) {
        stores.push({ part: p.id, capacityBytes: null, fits: true })
        continue
      }
      const cap = capacityOf(ctx.capacity, p.capKind, row.limit, p.sizes)
      stores.push({ part: p.id, capacityBytes: cap.total * row.bytes, fits: bytes <= cap.total * row.bytes })
    }
    const view = { horizonDays: data.horizonDays, bytes, stores }
    if (stores.length === 0) return skip('The drawing has no store for the data.')
    const tooSmall = stores.filter((s) => !s.fits)
    if (tooSmall.length === 0) return pass(view)
    return fail(`The data after the problem's time span does not fit ${tooSmall.map((s) => s.part).join(', ')}`, `After ${data.horizonDays} days the data is ${Math.round(bytes / GB)} GB, more than ${tooSmall.map((s) => `${s.part} can hold (${Math.round(s.capacityBytes / GB)} GB)`).join(', ')}.`, view)
  },
}
