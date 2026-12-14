const HTML_IMAGE_SRC_PATTERN = /(<img\b[^>]*\bsrc=)(["'])([^"']+)\2/gi

function collectArticleMediaFileIDs(item) {
  if (!item) return []
  const ids = []
  const push = (value) => {
    const fileID = String(value || '')
    if (fileID.indexOf('cloud://') !== 0 || ids.indexOf(fileID) > -1) return
    ids.push(fileID)
  }
  push(item.cover)
  const html = String(item.contentHtml || '')
  let match = HTML_IMAGE_SRC_PATTERN.exec(html)
  while (match) {
    push(match[3])
    match = HTML_IMAGE_SRC_PATTERN.exec(html)
  }
  HTML_IMAGE_SRC_PATTERN.lastIndex = 0
  return ids
}

function resolveArticleHtmlMedia(html, media) {
  const mapping = media || {}
  return String(html || '').replace(
    HTML_IMAGE_SRC_PATTERN,
    (match, prefix, quote, src) => {
      const entry = mapping[src]
      return entry && entry.url ? `${prefix}${quote}${entry.url}${quote}` : match
    }
  )
}

module.exports = { collectArticleMediaFileIDs, resolveArticleHtmlMedia }
