// server: wires the app together (env, middleware, routes, listen)
require('dotenv').config()
const express = require('express')
const logger = require('./middleware/logger')
const helloWorldRoutes = require('./routes/helloWorld')

const app = express()

app.use(express.json())
app.use(logger)

app.use('/hello-world', helloWorldRoutes)

app.use((req, res) => res.status(404).json({ error: 'Not found' }))

const port = process.env.PORT || 4000
app.listen(port, () => console.log(`Listening on port ${port}`))
