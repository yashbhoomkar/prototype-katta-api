// model: the block registry shared by articles and problems, so a new block type is one entry here
const { isObject } = require('./rules')

// the block kinds the frontend knows how to render; anything else would break the page, so reject it at load
const BLOCK_TYPES = ['p', 'h3', 'list', 'code', 'figure', 'table', 'numbers', 'pitfall', 'options', 'lab']

// returns errors (not throws) so the caller can merge them with the rest of its file's errors
// where is the path to the array, like "sections[0].blocks", so each error says where to look
const validateBlocks = (blocks, where) => {
  if (!Array.isArray(blocks)) return [`${where} must be an array`]
  const errors = []
  blocks.forEach((b, j) => {
    if (!isObject(b) || !BLOCK_TYPES.includes(b.t)) errors.push(`${where}[${j}].t must be one of ${BLOCK_TYPES.join(', ')}`)
  })
  return errors
}

module.exports = { BLOCK_TYPES, validateBlocks }
