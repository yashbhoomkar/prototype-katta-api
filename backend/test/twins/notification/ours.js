// Runs the notification cases (from the cloud's documentation; no product here copies our client) on our part.
const { twin, main, PARTS_PROGRAM } = require('../frontKit')

const mod = twin('notification', PARTS_PROGRAM)
module.exports = mod
if (require.main === module) main(mod, 'notification')
