// Runs the identity cases (from AWS's documentation; our client copies boto3, which only the cloud answers) on our part.
const { twin, main, PARTS_PROGRAM } = require('../frontKit')

const mod = twin('identity', PARTS_PROGRAM)
module.exports = mod
if (require.main === module) main(mod, 'identity')
