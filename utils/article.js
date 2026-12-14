const { formatCardDate } = require('./util')

const HTML_IMAGE_SRC_PATTERN = /(<img\b[^>]*\bsrc=)(["'])([^"']+)\2/gi
const ARTICLE_IMAGE_STYLE =
  'max-width:100%;height:auto;display:block;margin:18px 0;border-radius:8px;'
const ARTICLE_AUTHOR_NAME = '官方小助手'

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 旧版纯文本正文 -> 编辑器 / rich-text 都能消费的安全 HTML */
function plainTextToArticleHtml(content) {
  const normalized = String(content || '').replace(/\r\n?/g, '\n')
  if (!normalized) return ''
  return normalized
    .split('\n')
    .map((line) => `<p>${line ? escapeHtml(line) : '<br>'}</p>`)
    .join('')
}

/** 只处理正文里的图片地址，正文文本和其它标签保持原样 */
function replaceArticleHtmlSources(html, replacer) {
  const source = String(html || '')
  if (!source || typeof replacer !== 'function') return source
  return source.replace(HTML_IMAGE_SRC_PATTERN, (match, prefix, quote, src) => {
    const next = replacer(String(src || ''))
    return next ? `${prefix}${quote}${next}${quote}` : match
  })
}

/** 编辑器预览：优先已有富文本，历史纯文本自动转换，并把云文件 ID 换成可访问地址 */
function articleEditorHtml(item, media) {
  const article = item || {}
  const mediaMap = media || {}
  const html = String(article.contentHtml || '').trim() || plainTextToArticleHtml(article.content)
  return replaceArticleHtmlSources(html, (src) => {
    const entry = mediaMap[src]
    return (entry && entry.url) || src
  })
}

/** 保存编辑器内容：把界面使用的临时链接换回稳定的云存储文件 ID */
function restoreArticleHtmlSources(html, urlToFileID) {
  const mapping = urlToFileID || {}
  return replaceArticleHtmlSources(html, (src) => mapping[src] || src)
}

/** rich-text 不会继承外层图片尺寸样式，直接写进每个 img，避免原图按像素铺满页面 */
function constrainArticleHtmlImages(html) {
  return String(html || '').replace(/<img\b[^>]*>/gi, (tag) => {
    const styleMatch = tag.match(/\bstyle=(["'])([^"']*)\1/i)
    if (styleMatch) {
      if (/max-width\s*:/i.test(styleMatch[2])) return tag
      return tag.replace(
        styleMatch[0],
        `style=${styleMatch[1]}${styleMatch[2]};${ARTICLE_IMAGE_STYLE}${styleMatch[1]}`
      )
    }
    return `${tag.slice(0, -1)} style="${ARTICLE_IMAGE_STYLE}"${tag.slice(-1)}`
  })
}

function extractWechatArticleUrl(value) {
  const match = String(value || '').match(
    /https?:\/\/mp\.weixin\.qq\.com\/s(?:\/|\?)[^\s"'<>]+/i
  )
  if (!match) return ''
  return match[0]
    .replace(/[，。！？；、）】》]+$/g, '')
    .replace(/^http:/i, 'https:')
}

function articleHtmlToPlainText(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|h2|h3|h4|blockquote|li)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim()
}

/** 表格资讯：保留 Excel 的列宽比例与顺序，转换成列表页可直接循环的视图结构 */
function decorateArticleSpreadsheet(sheet) {
  if (!sheet || !Array.isArray(sheet.columns) || !Array.isArray(sheet.rows)) return null
  const columns = sheet.columns
    .filter((column) => column && String(column.title || column.label || '').trim())
    .map((column, index) => {
      const rawWidth = Number(column.width)
      const width = Number.isFinite(rawWidth) && rawWidth > 0 ? Math.round(rawWidth * 16.5) : 220
      return {
        key: String(column.key || `column_${index}`),
        title: String(column.title || column.label || '').trim(),
        width: Math.max(150, width),
      }
    })
  if (!columns.length) return null

  const rows = sheet.rows
    .filter((row) => Array.isArray(row))
    .map((row, rowIndex) => ({
      id: rowIndex,
      cells: columns.map((column, columnIndex) => {
        const raw = row[columnIndex]
        const value = raw === null || raw === undefined ? '' : String(raw).trim()
        return {
          key: column.key,
          text: value,
          width: column.width,
          url: /^https?:\/\//i.test(value) ? value : '',
        }
      }),
    }))
  if (!rows.length) return null

  return {
    columns,
    rows,
    totalWidth: columns.reduce((sum, column) => sum + column.width, 0),
    rowCount: rows.length,
    linkCount: rows.reduce(
      (sum, row) => sum + row.cells.filter((cell) => !!cell.url).length,
      0
    ),
  }
}

/** 活动资讯展示字段补全：Mock 与云端返回同一条渲染路径 */
function decorateArticle(item, media) {
  if (!item) return null
  const article = Object.assign({}, item)
  const mediaMap = media || article.media || {}
  const coverEntry = article.cover && mediaMap[article.cover]
  article.id = article.id || article._id || ''
  article._id = article.id
  article.viewCount = Math.max(0, Number(article.viewCount) || 0)
  article.isPinned = article.isPinned === true
  article.pinTime = article.isPinned ? Math.max(0, Number(article.pinTime) || 0) : 0
  article.timeText = formatCardDate(article.createTime)
  article.authorName = ARTICLE_AUTHOR_NAME
  article.authorText = ARTICLE_AUTHOR_NAME.slice(0, 1)
  if (coverEntry && coverEntry.url) article.coverUrl = coverEntry.url
  if (article.contentHtml) {
    article.contentHtml = constrainArticleHtmlImages(articleEditorHtml(article, mediaMap))
  }
  if (article.spreadsheet) {
    article.spreadsheet = decorateArticleSpreadsheet(article.spreadsheet)
  }
  delete article.media
  return article
}

module.exports = {
  decorateArticle,
  decorateArticleSpreadsheet,
  plainTextToArticleHtml,
  articleEditorHtml,
  restoreArticleHtmlSources,
  constrainArticleHtmlImages,
  extractWechatArticleUrl,
  articleHtmlToPlainText,
}
