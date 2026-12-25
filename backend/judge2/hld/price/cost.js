'use strict'
// Why this file exists: the meter above the canvas and the judge's result must show the same "about $ / month" for the same drawing
// (22 section 10, H9b), so the sum is one pure function that both call. It takes the drawing (DesignGraph: parts with kind and
// units), the work the problem asks of each part (DeclaredCosts, after the routes are known) and the problem's traffic and data,
// plus the PriceTable, and returns the monthly total with a breakdown per part. It reads no file, no clock and no random number,
// and imports nothing but its own table module, so the browser bundle runs it as it is.
// It is information only: nothing in the verdict reads it (22 section 10, H9b).
//
// What the quantities are:
//   * hours: a month is `hours_per_month` (730), the same as AWS's own calculator
//   * units: from the drawing, as the judge counts them (copies, nodes, shards, shards x (1 + replicas)), so a bigger drawing costs more
//   * operations: the problem's peak rate for each endpoint x the hld.yaml count for the part, for the month, at
//     `average_share_of_peak` of the peak (the problem gives the evening peak only; see the table's note)
//   * data: records x record size today (initial_records), in GB of 2^30 bytes
const GIB = 2 ** 30
const SECONDS_PER_HOUR = 3600

// Why cents: a meter shows cents, and rounding each part first makes the parts add up to the total the reader sees
const cents = (x) => Math.round(x * 100) / 100

// Why a function: which table row a part is billed by is one question with one answer, used here and by the table test.
// A client is a caller drawn outside the system; an external service has a row of its own; any other kind is the part's capacity kind,
// and a part whose kind has no capacity row (a graph database today) has none, so it is reported, never counted as free.
function priceKindOf(part) {
  if (part.route === 'source') return 'client'
  if (part.capKind !== null) return part.capKind
  if (part.role === 'external') return 'external_service'
  return null
}

// Why per (part, op): a line asks "how many operations of these names reach this part", and the costs list that per endpoint
// and row. Why two sums: a table billed in request units charges a big item several times (the row's `work`, the engine's own
// demand), while one billed per document or request charges each call once (the row's `count`).
function opsPerSecond(costs, spec) {
  const rate = new Map(spec.endpoints.map((e) => [e.key, e.peakRps]))
  const byPart = new Map()
  for (const c of costs) {
    for (const row of c.rows) {
      // Why left out: bytes through a balancer are no operation of their own, and counting them would bill the call twice
      if (row.volume) continue
      let ops = byPart.get(row.part)
      if (!ops) byPart.set(row.part, (ops = new Map()))
      let sum = ops.get(row.op)
      if (!sum) ops.set(row.op, (sum = { calls: 0, units: 0 }))
      const r = rate.get(c.endpoint) ?? 0
      sum.calls += r * row.count
      sum.units += r * row.work
    }
  }
  return byPart
}

// Why summed over the entities: a problem may keep several (links and clicks); each part that stores data is billed for all of
// them, because the drawing does not say which entity a store holds (a simplification, written in the table's notes)
function storedGb(spec) {
  return spec.data.entities.reduce((sum, e) => sum + (e.initialRecords * e.recordBytes) / GIB, 0)
}

// Why one function per line: the lines of a row are independent, and a reviewer reads the five ways to bill in one place
function priceLine(line, part, ctx) {
  const base = { id: line.id, bill: line.bill, usd: line.usd, quantity: null, monthly: null, status: 'counted' }
  // a charge that cannot be computed is listed with its price and left out of the total
  if (line.bill === 'not_counted') return { ...base, status: 'not_counted' }
  // a price that was never read: no number, so nothing is added (and the part says it is not priced)
  if (line.usd === null) return { ...base, status: 'not_read' }
  let quantity
  switch (line.bill) {
    case 'unit_hour':
      quantity = part.units * ctx.hours
      break
    case 'part_hour':
      quantity = ctx.hours
      break
    case 'part_month':
      quantity = 1
      break
    case 'ops': {
      const ops = ctx.opsOf.get(part.id)
      let perSecond = 0
      for (const [op, sum] of ops ?? []) if (line.ops === null || line.ops.includes(op)) perSecond += line.requestUnits ? sum.units : sum.calls
      quantity = (perSecond * ctx.averageShare * ctx.hours * SECONDS_PER_HOUR) / line.perOps
      break
    }
    case 'gb_month':
      // shards split the data and replicas copy it, so a disk per node holds the data once per copy, not once per node
      quantity = ctx.gb * (line.copies === 'units' ? part.units / (part.sizes?.shards ?? 1) : 1)
      break
    default:
      throw new RangeError(`unknown bill "${line.bill}"`)
  }
  return { ...base, quantity, monthly: line.usd * quantity }
}

// Why the status words: a screen shows "priced" as a number, "partial" as "at least $X", and "unpriced" as "no price yet", so the
// words are the contract with the web meter. `free` is a part that is not the reader's bill.
function pricePart(part, table, ctx) {
  const kind = priceKindOf(part)
  const row = kind === null ? null : table.kinds[kind]
  const out = { id: part.id, kind: part.kind, priceKind: kind, service: row?.service ?? null, source: row?.source ?? null, units: part.units, usd: null, status: 'unpriced', lines: [] }
  if (row === null || row === undefined) return out
  if (row.free) return { ...out, usd: 0, status: 'free' }
  const lines = row.lines.map((l) => priceLine(l, part, ctx))
  const counted = lines.filter((l) => l.status === 'counted')
  const complete = counted.length === lines.length && lines.length > 0
  // a part with nothing computable has no number; showing $0 would say "free"
  const usd = counted.length === 0 ? null : cents(counted.reduce((sum, l) => sum + l.monthly, 0))
  return { ...out, usd, status: usd === null ? 'unpriced' : complete ? 'priced' : 'partial', lines }
}

// Why these inputs: `design` and `costs` are what the judge already builds for a drawing (load/designGraph.js, costs/index.js),
// `spec` is the ProblemSpec (traffic and data), `table` is buildPriceTable's result. Nothing here is a drawing file or a store.
function priceDesign({ design, costs, spec }, table) {
  const ctx = {
    hours: table.hoursPerMonth,
    averageShare: table.averageShareOfPeak,
    opsOf: opsPerSecond(costs, spec),
    gb: storedGb(spec),
  }
  const parts = design.parts.map((p) => pricePart(p, table, ctx))
  const total = cents(parts.reduce((sum, p) => sum + (p.usd ?? 0), 0))
  return {
    cloud: table.cloud,
    region: table.region,
    readOn: table.readOn,
    label: table.label,
    currency: table.currency,
    total,
    // Why: "complete" is the only honest way to say the total is not a lower bound; a screen writes "at least" when it is false
    complete: parts.every((p) => p.status === 'priced' || p.status === 'free'),
    parts,
  }
}

module.exports = { priceDesign, priceKindOf }
