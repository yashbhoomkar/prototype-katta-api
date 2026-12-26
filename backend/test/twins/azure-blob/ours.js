// Azure Blob Storage twin: our blob clients against what Azurite answered.
const { cloudCompare } = require('../cloud')

module.exports = { compare: cloudCompare('azure-blob', () => [require('../../judge2LldKit').blobPart('media', 'buckets:\n  images: {}\n')]) }
