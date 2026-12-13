// controller: decides what to do when a route is hit
const getHelloWorld = (req, res) => res.status(200).json({ message: 'Hello, World!' })

module.exports = { getHelloWorld }
