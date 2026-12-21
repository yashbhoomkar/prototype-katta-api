// controller: actions on the signed-in user's own account
const { deleteAccount } = require('../services/accountDeletion')
const { COOKIE_NAME } = require('../middleware/requireAuth')

// the exact phrase the client must send, so a stray or scripted DELETE can't wipe an account by accident
const CONFIRM_PHRASE = 'delete my account'

// cookieOptions must match the ones used at sign-in, otherwise the browser keeps the cookie
const createMeController = ({ cookieOptions }) => {
  // requireAuth has already loaded the user; deletion is permanent, so confirm comes before anything is touched
  const deleteMe = async (req, res) => {
    // WHY: the fixed test account is shared by everyone on a deployment with AUTH_DISABLED=renovate and is created once at startup; deleting it would leave every later request
    // running as a user that no longer exists, so it is refused (a real account is never marked test)
    if (req.user.test) return res.status(403).json({ error: 'test_account' })
    const { confirm } = req.body || {}
    if (confirm !== CONFIRM_PHRASE) {
      return res.status(400).json({ error: `confirm must be "${CONFIRM_PHRASE}"` })
    }
    await deleteAccount(req.user._id)
    // clear the cookie so the browser stops sending a session that can no longer match a user; 204 because there is nothing to return
    res.clearCookie(COOKIE_NAME, cookieOptions)
    res.status(204).end()
  }

  return { deleteMe }
}

module.exports = { createMeController, CONFIRM_PHRASE }
