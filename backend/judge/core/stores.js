'use strict'
// Why this file exists: JUDGE.md 3.2 and 5.3 say every store becomes a real in-memory table with the declared key,
// indexes and uniqueness, and that which operations exist depends on the store kind. The classes here are shared by
// the browser and the server, so "any other operation is an AttributeError naming the store kind" is the same in both.
const { SdkError } = require('./errors')
const { clone, deepEqual, keyOf } = require('./values')

// Which operations a store kind has (JUDGE.md 3.2 table). Anything not in the list is an AttributeError.
const FAMILY_OPS = {
  // SQL, document and graph databases: everything, including conditional update and transactions
  transactional: ['insert', 'get', 'update', 'delete', 'find', 'find_one', 'update_if', 'transaction'],
  // wide-column, search, time-series and other databases: the same without conditional update and transactions
  basic: ['insert', 'get', 'update', 'delete', 'find', 'find_one'],
  // key-value store and object storage: put, get and delete only
  kv: ['put', 'get', 'delete']
}

// Maps a store kind (a component id such as "sql-database", or a short name) to its family. An unknown kind is "other databases".
const familyOf = (kind) => {
  const k = String(kind || '').toLowerCase()
  if (/(^|-)(sql|document|graph)/.test(k) || k === 'relational') return 'transactional'
  if (/key-value|object-storage|^kv$|^object/.test(k)) return 'kv'
  return 'basic'
}

class StoreTable {
  // def: { name, fields: [{ name, hasDefault, default }], key, indexes: [], unique: [] } from the reader's schema file
  constructor(def, store) {
    this.def = def
    this.store = store
    this.rows = new Map() // key text -> row; a Map keeps insertion order, so find() results are the same every run
    this.indexed = [...new Set([...(def.indexes || []), ...(def.unique || [])])]
    // equality indexes: field -> (value text -> set of key texts); they make find() on that field a lookup instead of a scan
    this.index = new Map(this.indexed.map((f) => [f, new Map()]))
    this.fieldNames = new Set(def.fields.map((f) => f.name))
    this.uniqueSet = new Set(def.unique || [])
  }

  // Why None is not a value of a unique field: in SQL a unique column holds any number of NULLs (a nullable email, an
  // optional idempotency key), so None is "no value" and is neither checked nor indexed. A find(field=None) therefore
  // cannot use that index either (see find), or it would answer "nothing" for rows that have it.
  _unindexed(f, value) {
    return (value === null || value === undefined) && this.uniqueSet.has(f)
  }

  // every insert or update of a unique field checks this first, so uniqueness is real and not only declared
  _checkUnique(row, ownKey) {
    for (const f of this.def.unique || []) {
      if (this._unindexed(f, row[f])) continue
      const hit = this.index.get(f).get(keyOf(row[f]))
      if (hit && [...hit].some((k) => k !== ownKey)) throw new SdkError('DuplicateKeyError', `duplicate value for unique field ${this.def.name}.${f}`)
    }
  }

  _indexAdd(k, row) {
    for (const [f, map] of this.index) {
      if (this._unindexed(f, row[f])) continue
      const vk = keyOf(row[f])
      if (!map.has(vk)) map.set(vk, new Set())
      map.get(vk).add(k)
    }
  }

  _indexRemove(k, row) {
    for (const [f, map] of this.index) {
      if (this._unindexed(f, row[f])) continue // it was never added
      const vk = keyOf(row[f])
      const set = map.get(vk)
      if (set) {
        set.delete(k)
        if (set.size === 0) map.delete(vk)
      }
    }
  }

  // the one place rows are added and removed, so the indexes cannot drift from the rows
  _put(k, row) {
    this.rows.set(k, row)
    this._indexAdd(k, row)
  }

  // Why a no-op on a missing row: a rollback can replay an inverse for a row another frame has already deleted, and
  // _indexRemove(k, undefined) would crash the harness (judge_failed) instead of leaving the row deleted
  _remove(k) {
    const old = this.rows.get(k)
    if (!old) return undefined
    this._indexRemove(k, old)
    this.rows.delete(k)
    return old
  }

  // rolls back inside a transaction: the store keeps a list of inverses and plays them backwards. Why each inverse checks
  // that the row is still the one its write left: `call` can run another frame between this write and the rollback, and
  // that frame's committed delete or update must survive ("rollback undoes only this transaction's own writes that no
  // other frame has since changed", JUDGE.md 5.3)
  _undo(fn) {
    this.store.recordUndo(fn)
  }

  // every required field present (the declared ones without a default); defaults filled in
  _complete(input) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new SdkError('SchemaError', `${this.def.name}: a row must be a record or a dict`)
    const row = clone(input)
    const missing = []
    for (const f of this.def.fields) {
      if (row[f.name] === undefined) {
        if (f.hasDefault) row[f.name] = clone(f.default)
        else missing.push(f.name)
      }
    }
    if (missing.length) throw new SdkError('SchemaError', `${this.def.name}: missing field${missing.length > 1 ? 's' : ''} ${missing.join(', ')}`)
    if (row[this.def.key] === null) throw new SdkError('SchemaError', `${this.def.name}: the key ${this.def.key} must not be None`)
    return row
  }

  // insert(row): a new row; a taken key or unique value is a DuplicateKeyError
  insert(input) {
    const row = this._complete(input)
    const k = keyOf(row[this.def.key])
    if (this.rows.has(k)) throw new SdkError('DuplicateKeyError', `duplicate key ${JSON.stringify(row[this.def.key])} in ${this.def.name}`)
    this._checkUnique(row, k)
    this._put(k, row)
    this._undo(() => {
      if (this.rows.get(k) === row) this._remove(k)
    })
    return { value: clone(row), access: 'write' }
  }

  // put(row): insert or replace by key (key-value store, object storage)
  put(input) {
    const row = this._complete(input)
    const k = keyOf(row[this.def.key])
    const old = this.rows.has(k) ? this._remove(k) : undefined
    this._put(k, row)
    this._undo(() => {
      if (this.rows.get(k) !== row) return // another frame has replaced or deleted it since: its write stands
      this._remove(k)
      if (old) this._put(k, old)
    })
    return { value: clone(row), access: 'write' }
  }

  get(key) {
    const row = this.rows.get(keyOf(key))
    return { value: row ? clone(row) : null, access: 'key' }
  }

  // update(key, fields): the changed row, or null when there is no such row; the key itself cannot change
  update(key, fields) {
    const k = keyOf(key)
    const old = this.rows.get(k)
    if (!old) return { value: null, access: 'key' }
    this._checkFields(fields)
    if (fields[this.def.key] !== undefined && keyOf(fields[this.def.key]) !== k) throw new SdkError('SchemaError', `${this.def.name}: the key ${this.def.key} cannot be changed`)
    const row = { ...old, ...clone(fields) }
    this._checkUnique(row, k)
    this._remove(k)
    this._put(k, row)
    this._undo(() => {
      if (this.rows.get(k) !== row) return // another frame has updated or deleted it since: its write stands
      this._remove(k)
      this._put(k, old)
    })
    return { value: clone(row), access: 'key' }
  }

  // update_if(key, expect, fields): true when the row matched `expect` and was changed; the compare-and-set that
  // lets a design avoid lost updates without a lock
  update_if(key, expect, fields) {
    const row = this.rows.get(keyOf(key))
    this._checkFields(expect)
    this._checkFields(fields) // Why before the match: a bad `fields` is the reader's mistake whether or not the row matches
    if (!row || !Object.keys(expect).every((f) => deepEqual(row[f], expect[f]))) return { value: false, access: 'key' }
    this.update(key, fields)
    return { value: true, access: 'key' }
  }

  delete(key) {
    const k = keyOf(key)
    if (!this.rows.has(k)) return { value: false, access: 'key' }
    const old = this._remove(k)
    this._undo(() => {
      if (!this.rows.has(k)) this._put(k, old) // another frame has inserted the key again since: that row stands
    })
    return { value: true, access: 'key' }
  }

  // Why the shape is checked first: `update_if("o1", None, ...)` reaches here as null, and Object.keys(null) is a TypeError
  // that the engine reports as a bug in the judge (judge_failed) instead of the reader's own SchemaError
  _checkFields(equals) {
    if (equals === null || typeof equals !== 'object' || Array.isArray(equals)) throw new SdkError('SchemaError', `${this.def.name}: expected a dict of field values`)
    for (const f of Object.keys(equals)) {
      if (!this.fieldNames.has(f)) throw new SdkError('SchemaError', `${this.def.name} has no field ${f}`)
    }
  }

  // find(**equals): the rows whose fields equal the given values, in insertion order. The access path is reported
  // (key, unique, index or scan) because the scale stage charges a full scan as expensive (JUDGE.md 3.2, 5.4).
  find(equals) {
    this._checkFields(equals)
    const names = Object.keys(equals)
    if (names.length === 0) return { value: [...this.rows.values()].map(clone), access: 'scan' }
    let candidates
    let access = 'scan'
    if (names.includes(this.def.key)) {
      const row = this.rows.get(keyOf(equals[this.def.key]))
      candidates = row ? [row] : []
      access = 'key'
    } else {
      // the most selective usable index: a unique field first, then any indexed field
      // (a None on a unique field is not in its index, so that field cannot answer for it: the search falls back to another index or a scan)
      const usable = names.filter((f) => !this._unindexed(f, equals[f]))
      const pick = usable.find((f) => this.uniqueSet.has(f)) || usable.find((f) => this.index.has(f))
      if (pick) {
        const set = this.index.get(pick).get(keyOf(equals[pick]))
        candidates = set ? [...set].map((k) => this.rows.get(k)) : []
        access = this.uniqueSet.has(pick) ? 'unique' : 'index'
      } else {
        candidates = [...this.rows.values()]
      }
    }
    const value = candidates.filter((row) => names.every((f) => deepEqual(row[f], equals[f]))).map(clone)
    return { value, access }
  }

  find_one(equals) {
    const { value, access } = this.find(equals)
    return { value: value.length ? value[0] : null, access }
  }

  size() {
    return this.rows.size
  }
}

class Store {
  // kind: the part's store kind text; tables: [def] from the reader's schema file
  constructor(name, kind, tables) {
    this.name = name
    this.kind = kind
    this.family = familyOf(kind)
    this.tables = new Map(tables.map((def) => [def.name, new StoreTable(def, this)]))
    // the open transactions, innermost last: { owner: the frame that opened it, undo: [inverse functions] }
    this.txStack = []
    this.actor = undefined // the frame whose operation is running (see as())
  }

  ops() {
    return FAMILY_OPS[this.family]
  }

  // the AttributeError of JUDGE.md 3.2: same wording in the browser and on the server because it is built here
  checkOp(op) {
    if (!this.ops().includes(op)) throw new SdkError('AttributeError', `${this.kind} store '${this.name}' has no operation '${op}' (it has ${this.ops().join(', ')})`)
  }

  table(name) {
    const t = this.tables.get(name)
    if (!t) throw new SdkError('AttributeError', `store '${this.name}' has no table '${name}' (it has ${[...this.tables.keys()].join(', ')})`)
    return t
  }

  // Why the actor: the transactions of one store are shared by every running function, and `call` can run service B
  // inside service A's transaction. B's writes are B's own (committed as they happen), so A's rollback must not
  // undo them; the engine says which frame is writing for the duration of each operation.
  as(actor, fn) {
    const before = this.actor
    this.actor = actor
    try {
      return fn()
    } finally {
      this.actor = before
    }
  }

  // an undo is kept only by the innermost open transaction that the writing frame opened; a write by a frame with no
  // transaction of its own is not part of anyone's
  recordUndo(fn) {
    for (let i = this.txStack.length - 1; i >= 0; i--) {
      if (this.txStack[i].owner === this.actor) {
        this.txStack[i].undo.push(fn)
        return
      }
    }
  }

  // owner: the engine frame that opened the transaction (undefined for code that is not running under an engine)
  begin(owner) {
    this.checkOp('transaction')
    this.txStack.push({ owner, undo: [] })
  }

  // index of the innermost open transaction of this owner, or -1 (an owner's transactions are closed innermost first,
  // but another frame's can be open above them while a call is running)
  _find(owner) {
    for (let i = this.txStack.length - 1; i >= 0; i--) if (this.txStack[i].owner === owner) return i
    return -1
  }

  // an inner commit hands its undo list to the next transaction of the SAME owner, so rolling the outer one back also
  // undoes the inner one; with no outer transaction of its own the writes are simply committed
  commit(owner) {
    const i = this._find(owner)
    if (i < 0) return
    const [done] = this.txStack.splice(i, 1)
    const outer = this._find(owner)
    if (outer >= 0) this.txStack[outer].undo.push(...done.undo)
  }

  // replays the inverses newest first: all-or-nothing (JUDGE.md 5.3 "transaction() rolls back on an exception")
  rollback(owner) {
    const i = this._find(owner)
    if (i < 0) return
    const [tx] = this.txStack.splice(i, 1)
    for (let k = tx.undo.length - 1; k >= 0; k--) tx.undo[k]()
  }

  // a step that ended inside a transaction (a crash, a limit) must not leave half a transaction in the next step
  abortOpen() {
    while (this.txStack.length) {
      const tx = this.txStack.pop()
      for (let k = tx.undo.length - 1; k >= 0; k--) tx.undo[k]()
    }
  }
}

module.exports = { Store, familyOf, FAMILY_OPS }
