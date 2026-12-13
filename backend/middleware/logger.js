// middleware: runs before the routes on every request
module.exports = (req, res, next) => {
  console.log(req.method, req.path)
  next()
}
