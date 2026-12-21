// Stage 0, the gate (21-JUDGE-REWRITE.md sections 2 step 10, 7.1 and 8; 23-LLD-JUDGE-PLAN.md sections 4 and 9).
//
// Submit for LLD runs only for a design that passed Submit for HLD: the "HLD passed" record for this reader, this
// problem and this drawing's hash. Run for LLD skips the gate (it is never saved and needs no sign-in).
//
// The records come through an injected HldRecordStore (plan section 10, D): no storage code here, and this judge never
// calls the HLD judge. The store is { hashDrawing(drawing), findPassed({ userId, problem, drawingHash }),
// hasPassedProblem(userId, problem) }; gates/hldPassed.js, the one module the two judges share (D14), has exactly that
// shape, so the server passes it as it is and a test passes a hand-made record in memory.

// Why fixed texts: the screen shows them as they are (21 section 7.1 and section 2 step 10), and the reason code lets
// it offer the right button (open HLD, or sign in) without reading the words.
const REFUSALS = Object.freeze({
  signed_out: 'Sign in to Submit for LLD',
  no_record: 'Finish the HLD first',
  design_changed: 'Your design changed: Submit for HLD again',
  unreadable: 'Your drawing could not be read: Submit for HLD again',
})

// Why one shape for every refusal: the Submit route returns it before judging, and the screen reads one field
const refused = (reason) => ({ open: false, verdict: 'Refused', reason, message: REFUSALS[reason] })

// Why the record is checked again here: the store is injected, and a store that answered with another reader's or
// another drawing's record must not open the gate; equality on three fields costs nothing.
function recordMatches(record, { userId, problem, drawingHash }) {
  return Boolean(record) && String(record.userId) === String(userId) && record.problem === problem &&
    record.drawingHash === drawingHash
}

// mode: 'run' or 'submit'. canvas: the drawing the LLD screen stands for (its parts and arrows). testsVersion: the
// problem's HLD tests version now, or null. Returns { open, skipped, ... } or a refusal.
// Why a record of an older HLD tests version still opens the gate: 21 section 13 row 6 keeps old marks, labelled
// with their version; `staleTests` lets the result carry that label (Decided by Claude, owner to confirm).
async function checkGate({ mode, userId = null, problem, canvas, records = null, testsVersion = null }) {
  if (mode === 'run') return { open: true, skipped: true }
  if (mode !== 'submit') throw new TypeError(`the gate runs for 'run' or 'submit', not ${JSON.stringify(mode)}`)
  if (!records) throw new TypeError('Submit needs an HldRecordStore')
  if (userId === null || userId === undefined || userId === '') return refused('signed_out')
  let drawingHash
  try {
    drawingHash = records.hashDrawing(canvas)
  } catch (err) {
    // Why refused, not thrown: a drawing the hash cannot read cannot be the one that passed, and the reader must be
    // told what to do, not see a server error.
    if (err instanceof TypeError) return refused('unreadable')
    throw err
  }
  const key = { userId, problem, drawingHash }
  const record = await records.findPassed(key)
  if (recordMatches(record, key)) {
    return {
      open: true,
      skipped: false,
      drawingHash,
      record: { testsVersion: record.testsVersion, problemVersion: record.problemVersion ?? null, passedAt: record.passedAt },
      staleTests: testsVersion !== null && record.testsVersion !== testsVersion,
    }
  }
  // Why the second read only on a miss: telling "never passed" from "passed with another drawing" is what lets the
  // screen say "Your design changed" (21 section 2 step 10) instead of sending a reader who passed back to the start.
  return refused((await records.hasPassedProblem(userId, problem)) ? 'design_changed' : 'no_record')
}

module.exports = { checkGate, REFUSALS }
