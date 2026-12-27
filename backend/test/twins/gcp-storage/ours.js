// Google Cloud Storage twin: our client against what fake-gcs-server answered.
const { cloudCompare } = require('../cloud')

const parts = () => [{ ...require('../../judge2LldKit').blobPart('media', 'buckets:\n  images: {}\n'), component: 'gcp.cloud-storage' }]
module.exports = { compare: cloudCompare('gcp-storage', parts) }
