'use strict'
// Why this file exists: the display name is the only thing about a reader the public ranking shows, so what it may hold is decided in one place.
const { NAME_MIN, NAME_MAX } = require('./limits')

// ASCII only, so no lookalike letters from another alphabet can copy another reader's name
const ALLOWED = new RegExp(`^[A-Za-z0-9 _-]{${NAME_MIN},${NAME_MAX}}$`)

// returns { name, key } to store, or { error } for the route to answer
const checkName = (raw) => {
  // the body is the reader's: anything but a string is refused before string methods run on it
  if (typeof raw !== 'string') return { error: 'bad_name' }
  const name = raw.trim().replace(/ +/g, ' ')
  if (!ALLOWED.test(name)) return { error: 'bad_name' }
  // "taken" ignores case and spaces (section 6), so "Ab C" cannot sit beside "abc"
  const key = name.toLowerCase().replace(/ /g, '')
  // else "a  -" style names would give a key of one or two characters
  return key.length < NAME_MIN ? { error: 'bad_name' } : { name, key }
}

module.exports = { checkName }
