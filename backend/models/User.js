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
})

module.exports = mongoose.model('User', userSchema)
