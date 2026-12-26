'use strict'
// H-G18. Why this rule exists: every store, queue and gateway refuses an item over its own largest size, however little traffic it
// gets, so a drawing that puts such an item there would fail in real life while every rate looks fine.
const { capacityOf } = require('../load/capacity')
const { answerBytes } = require('../costs')

const KB = 1024
const MB = KB * 1024
const TIB = MB * MB
const BODY = 'Keep the body in object storage and its address here.'

// Why data in one place: each kind names its own limit in capacity.yaml, so a new kind is one row. `whole`: a part that only
// passes the call on gets no cost row with a size, so it is judged on the endpoint's whole request or answer.
const LARGEST_ITEM = Object.freeze({
  key_value_store: { limit: 'max_item_kb', unit: KB, out: BODY },
  document_store: { limit: 'max_document_kb', unit: KB, out: BODY },
  wide_column_store: { limit: 'max_row_kb', unit: KB, out: BODY },
  queue: { limit: 'max_message_kb', unit: KB, out: BODY },
  pubsub: { limit: 'max_message_kb', unit: KB, out: BODY },
  event_stream: { limit: 'max_record_kb', unit: KB, out: BODY },
  cache: { limit: 'max_value_kb', unit: KB, out: BODY },
  realtime_gateway: { limit: 'max_message_kb', unit: KB, out: 'Push a short notice and let the client fetch the body.' },
  api_gateway: { limit: 'max_payload_mb', unit: MB, whole: true, out: 'Let the client move the body straight to or from object storage with a signed address.' },
  function: { limit: 'max_sync_payload_mb', unit: MB, whole: true, out: 'Let the client move the body straight to or from object storage with a signed address.' },
  object_storage: { limit: 'max_object_tib', unit: TIB, out: 'Split it into several objects.' },
})

// Why the largest unit that fits: "500 KB" is read at a glance, a byte count is not
function sizeWords(bytes) {
  const [unit, name] = bytes >= TIB ? [TIB, 'TiB'] : bytes >= MB ? [MB, 'MB'] : [KB, 'KB']
  return `${Math.round((bytes / unit) * 10) / 10} ${name}`
}

module.exports = {
  id: 'H-G18',
  title: 'Items fit their parts',
  why: 'A part refuses an item over its largest size, however little traffic it gets.',
  severity: 'error',
  check(design, spec, derived) {
    const byId = new Map(design.parts.map((p) => [p.id, p]))
    // one finding per part, for the biggest item it is asked to take
    const worst = new Map()
    for (const c of derived.costs) {
      const whole = answerBytes(spec, c.endpoint)
      for (const row of c.rows) {
        const rule = LARGEST_ITEM[byId.get(row.part).capKind]
        if (!rule) continue
        // Why not a later row for `whole`: a function that works after the answer takes an event, not the caller's body
        const bytes = rule.whole && !row.later ? whole : (row.item ?? 0)
        if (bytes > (worst.get(row.part)?.bytes ?? 0)) worst.set(row.part, { bytes, endpoint: c.endpoint, rule })
      }
    }
    const findings = []
    for (const [id, { bytes, endpoint, rule }] of worst) {
      const part = byId.get(id)
      const max = capacityOf(derived.capacity, part.capKind, rule.limit, part.sizes).total * rule.unit
      if (bytes > max) findings.push({ code: 'item_too_big', part: id, endpoint, message: `${endpoint}: ${part.name} is asked to take an item of ${sizeWords(bytes)}, but the most it takes is ${sizeWords(max)}. ${rule.out}` })
    }
    return findings
  },
}
