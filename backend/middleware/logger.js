// middleware: runs before the routes on every request
// method and path only (no query, headers or cookies) so tokens never end up in logs
module.exports = (req, res, next) => {
  console.log(req.method, req.path)
  next()
}
