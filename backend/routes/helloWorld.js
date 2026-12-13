// routes: decide which URL goes to which controller
const express = require('express')
const { getHelloWorld } = require('../controllers/helloWorldController')

const router = express.Router()

// public health-style route, no auth
router.get('/', getHelloWorld)

module.exports = router
