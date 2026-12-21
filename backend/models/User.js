// model: a signed-in person (created on first Google sign-in)
const mongoose = require('mongoose')

// googleSub matches the live prototype users collection (unique index already exists there); it is unique so the upsert on sign-in can never create a second row for the same person
const userSchema = new mongoose.Schema({
  googleSub: { type: String, required: true, unique: true },
  email: { type: String, required: true },
  name: { type: String },
  picture: { type: String },
  createdAt: { type: Date, default: Date.now },
  lastLoginAt: { type: Date, default: Date.now },
  // which Terms version the person accepted and when; names match the live database so a later migration is a copy
  terms: { at: { type: Date }, version: { type: String } },
  // admin flag for later; optional with no default so ordinary users carry no role
  role: { type: String },
  // true only for the one fixed test account that AUTH_DISABLED=renovate runs requests as (services/testUser.js); optional with no default so
  // real users carry no such field, and a stored row says plainly that it is a test account and never a person
  test: { type: Boolean },
})

module.exports = mongoose.model('User', userSchema)
