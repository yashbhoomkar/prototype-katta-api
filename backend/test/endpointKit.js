// Shared by the endpoint tests (judgeEndpoints, judgePartial, judgeTry): the url-shortener judge file and its reference solution written as a small server.
// One file so the three tests judge the same design and the rewritten reference cannot drift between them.
const path = require('path')
const { loadArticles } = require('../services/articleStore')
const { loadProblems } = require('../services/problemStore')
const { loadJudges } = require('../services/judgeStore')
const url = require('./calibration/urlShortener')

const contentRoot = path.join(__dirname, '..', '..', 'content')
const judgeStore = loadJudges(path.join(contentRoot, 'judges'), loadProblems(path.join(contentRoot, 'problems'), loadArticles(path.join(contentRoot, 'articles'))))
// a fresh copy of the real url-shortener judge file, so a test that edits it cannot change another's
const judgeFile = () => structuredClone(judgeStore.bySlug.get('url-shortener').data)

// the reference's two service files as functions; the server forms below are made from them
const REDIRECT = url.SOURCES['redirect_service.py']
const LINKS = url.SOURCES['link_service.py']

// the reference written as a server: routes, other function names, the parameters of create in another order, and HTTPException with the problem's statuses
const SERVER_REDIRECT = REDIRECT.replace('import db, cache, now, UserError', 'import db, cache, now, app, HTTPException')
  .replace('def open_link(code):', '@app.get("/links/{code}")\ndef fetch_target(code):')
  .replace('UserError("not_found")', 'HTTPException(404, "not_found")')
  .replace('UserError("gone")', 'HTTPException(410, "gone")')
const SERVER_LINKS = LINKS.replace('import db, cache, new_id, now, UserError', 'import db, cache, new_id, now, app, HTTPException')
  .replace('def create_link(url, alias, expires_in_s, idempotency_key):', '@app.post("/links")\ndef make_short_link(idempotency_key, expires_in_s, alias, url):')
  .replaceAll('UserError("alias_taken")', 'HTTPException(409, "alias_taken")')
  .replaceAll('UserError("invalid_url")', 'HTTPException(400, "invalid_url")')

// the same two without the cache, for tests about a part no written code uses: the create of the reference clears the cache when it hands an expired alias over, so it uses it
const noCache = (text) => text.replace('import db, cache, new_id', 'import db, new_id').replace(/        # the cache may still hold[^\n]*\n        cache\("link_cache"\)\.delete\(code\)\n/, '')
// the two server forms without the cache
const LINKS_NO_CACHE = noCache(LINKS)
const SERVER_LINKS_NO_CACHE = noCache(SERVER_LINKS)

// the two endpoints with no code yet, as a reader leaves them while planning: a signature and a docstring, or `pass`
const STUB_REDIRECT = 'from katta import app\n\n\n@app.get("/links/{code}")\ndef fetch_target(code):\n    """show the link, or say why not"""\n'
const STUB_LINKS = 'from katta import app\n\n\n@app.post("/links")\ndef make_short_link(idempotency_key, expires_in_s, alias, url):\n    pass\n'

module.exports = { judgeFile, url, REDIRECT, LINKS, SERVER_REDIRECT, SERVER_LINKS, LINKS_NO_CACHE, SERVER_LINKS_NO_CACHE, STUB_REDIRECT, STUB_LINKS }
