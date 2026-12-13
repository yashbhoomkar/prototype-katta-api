// controller: decides what to do when a route is hit
// a trivial endpoint so deploys and uptime checks can tell the API is alive
const getHelloWorld = (req, res) => res.status(200).json({ message: 'Hello, World!' })

module.exports = { getHelloWorld }
