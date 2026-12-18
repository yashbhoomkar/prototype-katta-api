// service: what a signed-out reader gets of a paid article when sign-in is required (tech.katta.cc's rule: the header, the first two
// paragraphs and the names of the sections). Pure functions, so the rule is tested without a server.

// two paragraphs and 150 words are enough to judge the article without being a way to read it
const PREVIEW_PARAGRAPHS = 2
const PREVIEW_MAX_WORDS = 150

const wordsOf = (s) => String(s || '').split(/\s+/).filter(Boolean)

// the text cut at the last sentence end inside max words (or at max words with an ellipsis when there is no sentence end that late)
// WHY: a preview that stops mid-sentence reads as a bug; cutting at a sentence keeps it a clean teaser
const cutWords = (text, max) => {
  const w = wordsOf(text)
  if (w.length <= max) return String(text || '').trim()
  const head = w.slice(0, max).join(' ')
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('? '), head.lastIndexOf('! '), /[.?!]$/.test(head) ? head.length - 1 : -1)
  return end > head.length * 0.5 ? head.slice(0, end + 1) : `${head.replace(/[,;:\s]+$/, '')}…`
}

// the first paragraphs of a body, together no longer than PREVIEW_MAX_WORDS words
const previewParagraphs = (body = []) => {
  const out = []
  let left = PREVIEW_MAX_WORDS
  for (const b of body) {
    if (!b || b.t !== 'p' || typeof b.x !== 'string' || !b.x.trim()) continue
    if (out.length >= PREVIEW_PARAGRAPHS || left <= 0) break
    const x = cutWords(b.x, left)
    out.push({ t: 'p', x })
    left -= wordsOf(x).length
  }
  return out
}

// the names of the article's sections (its h2 blocks), nothing under them: the locked table of contents
const sectionNames = (body = []) => body.filter((b) => b && b.t === 'h2' && typeof b.x === 'string').map((b) => b.x)

module.exports = { previewParagraphs, sectionNames, cutWords, PREVIEW_PARAGRAPHS, PREVIEW_MAX_WORDS }
