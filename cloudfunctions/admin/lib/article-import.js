const TRACKING_QUERY = /(?:^|[?&])(?:scene|subscene|from|isappinstalled|clicktime|enterid|ascene|devicetype|version|nettype|lang|exportkey|pass_ticket|wx_header)=[^&#]*/gi
const PLACEHOLDER_IMAGE = /^(data:|about:blank$)/i
const ALLOWED_CONTENT_TAGS = new Set([
  'p',
  'br',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'blockquote',
  'ul',
  'ol',
  'li',
  'h2',
  'h3',
  'h4',
  'img',
])
const ALLOWED_WECHAT_IMAGE_HOSTS = new Set([
  'mmbiz.qpic.cn',
  'mmbiz.qlogo.cn',
  'wx.qlogo.cn',
  'thirdwx.qlogo.cn',
  'res.wx.qq.com',
])

function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (match, code) =>
      String.fromCodePoint(parseInt(code, 16) || 0)
    )
    .replace(/&#(\d+);/g, (match, code) => String.fromCodePoint(Number(code) || 0))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
}

function attributeValue(tag, name) {
  const match = String(tag || '').match(
    new RegExp(`\\b${name}=(["'])([\\s\\S]*?)\\1`, 'i')
  )
  return match ? decodeHtmlEntities(match[2]) : ''
}

function plainText(value) {
  return decodeHtmlEntities(String(value || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function metaContent(html, property) {
  const tags = String(html || '').match(/<meta\b[^>]*>/gi) || []
  for (let i = 0; i < tags.length; i += 1) {
    const tag = tags[i]
    const key = attributeValue(tag, 'property') || attributeValue(tag, 'name')
    if (key.toLowerCase() !== property.toLowerCase()) continue
    const content = attributeValue(tag, 'content')
    if (content) return content
  }
  return ''
}

function extractElementInnerHtml(html, tagName, attributeName, attributeValueToMatch) {
  const source = String(html || '')
  const opener = new RegExp(`<${tagName}\\b[^>]*>`, 'gi')
  let match = opener.exec(source)
  while (match) {
    if (attributeValue(match[0], attributeName) === attributeValueToMatch) {
      const contentStart = match.index + match[0].length
      const tags = new RegExp(`<\\/?${tagName}\\b[^>]*>`, 'gi')
      tags.lastIndex = match.index
      let depth = 0
      let tag = tags.exec(source)
      while (tag) {
        if (/^<\//.test(tag[0])) depth -= 1
        else depth += 1
        if (depth === 0) return source.slice(contentStart, tag.index)
        tag = tags.exec(source)
      }
    }
    match = opener.exec(source)
  }
  return ''
}

function normalizeContentHtml(input) {
  let html = String(input || '')
  html = html.replace(
    /<(script|style|iframe|object|embed|video|audio|canvas|svg|noscript|mp-style-type|mpvoice|qqmusic|mp-common-videosnap|mp-common-mpaudio)\b[^>]*>[\s\S]*?<\/\1>/gi,
    ''
  )
  html = html.replace(/<!--[\s\S]*?-->/g, '')
  html = html.replace(/<(section|div|article)\b[^>]*>/gi, '<p>')
  html = html.replace(/<\/(section|div|article)>/gi, '</p>')

  html = html.replace(/<img\b[^>]*>/gi, (tag) => {
    const src =
      attributeValue(tag, 'data-src') ||
      attributeValue(tag, 'data-original') ||
      attributeValue(tag, 'src')
    if (!src || PLACEHOLDER_IMAGE.test(src)) return ''
    const normalizedSrc = src.indexOf('//') === 0 ? `https:${src}` : src
    return `<img src="${normalizedSrc.replace(/"/g, '&quot;')}">`
  })

  html = html.replace(/<([a-z][a-z0-9]*)\b[^>]*>/gi, (tag, name) => {
    const normalizedName = name.toLowerCase()
    if (normalizedName === 'img') return tag
    return ALLOWED_CONTENT_TAGS.has(normalizedName) ? `<${normalizedName}>` : ''
  })
  html = html.replace(/<\/([a-z][a-z0-9]*)>/gi, (tag, name) =>
    ALLOWED_CONTENT_TAGS.has(name.toLowerCase()) && name.toLowerCase() !== 'br'
      ? `</${name.toLowerCase()}>`
      : ''
  )
  html = html.replace(/<br\s*\/?>/gi, '<br>')
  html = html.replace(/<p>\s*<\/p>/gi, '')
  html = html.replace(/>\s+</g, '><').trim()

  if (html && !/<(?:p|img|ul|ol|blockquote|h2|h3|h4)\b/i.test(html)) {
    html = `<p>${html}</p>`
  }
  return html
}

function parseWechatArticleHtml(html, sourceUrl) {
  const source = String(html || '')
  const titleTag =
    (source.match(/<h1\b[^>]*\bid=(["'])activity-name\1[^>]*>([\s\S]*?)<\/h1>/i) || [])[0] ||
    ''
  const title =
    plainText(titleTag) ||
    metaContent(source, 'og:title') ||
    plainText((source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1])
  const content = extractElementInnerHtml(source, 'div', 'id', 'js_content')
  const contentHtml = normalizeContentHtml(content)
  const firstParagraph = plainText((contentHtml.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i) || [])[1])
  const summary = (metaContent(source, 'og:description') || firstParagraph).slice(0, 120)
  const imageUrls = []
  const imagePattern = /<img\b[^>]*\bsrc=(["'])([^"']+)\1[^>]*>/gi
  let image = imagePattern.exec(contentHtml)
  while (image) {
    if (imageUrls.indexOf(image[2]) === -1) imageUrls.push(image[2])
    image = imagePattern.exec(contentHtml)
  }
  return {
    sourceUrl: String(sourceUrl || ''),
    title: title.slice(0, 60),
    summary,
    contentHtml,
    imageUrls,
  }
}

function replaceImportedArticleImageSources(html, urlToFileID) {
  const mapping = urlToFileID || {}
  return String(html || '').replace(
    /(<img\b[^>]*\bsrc=)(["'])([^"']+)\2/gi,
    (match, prefix, quote, src) => {
      const fileID = mapping[src]
      return fileID ? `${prefix}${quote}${fileID}${quote}` : match
    }
  )
}

function normalizeWechatArticleUrl(value) {
  const match = String(value || '').match(
    /https?:\/\/mp\.weixin\.qq\.com\/s(?:\/|\?)[^\s"'<>]+/i
  )
  if (!match) return ''
  return match[0]
    .replace(/[，。！？；、）】》]+$/g, '')
    .replace(/^http:/i, 'https:')
    .replace(TRACKING_QUERY, '')
}

function isAllowedWechatImageUrl(value) {
  try {
    const parsed = new URL(String(value || ''))
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
    return ALLOWED_WECHAT_IMAGE_HOSTS.has(parsed.hostname.toLowerCase())
  } catch (e) {
    return false
  }
}

async function mapWithConcurrency(items, limit, worker) {
  const list = Array.isArray(items) ? items : []
  const concurrency = Math.max(1, Math.min(Number(limit) || 1, list.length || 1))
  const results = new Array(list.length)
  let nextIndex = 0
  const run = async () => {
    while (nextIndex < list.length) {
      const index = nextIndex
      nextIndex += 1
      results[index] = await worker(list[index], index)
    }
  }
  await Promise.all(Array.from({ length: concurrency }, run))
  return results
}

module.exports = {
  decodeHtmlEntities,
  normalizeContentHtml,
  parseWechatArticleHtml,
  replaceImportedArticleImageSources,
  normalizeWechatArticleUrl,
  mapWithConcurrency,
  isAllowedWechatImageUrl,
}
