/**
 * 把成都周边徒步路线 Excel 转成活动资讯导入文件。
 *
 * 用法：
 *   node scripts/import-route-xlsx.js
 *   node scripts/import-route-xlsx.js --xlsx=/path/to/路线表.xlsx
 *   node scripts/import-route-xlsx.js --out=scripts/seed/articles.json
 *
 * 产出 scripts/seed/articles.json（JSON Lines），可直接导入云数据库 articles 集合。
 * 只保留表头及其后的路线数据，原表开头的展示标题和来源说明不会进入资讯。
 */
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..')
const DEFAULT_XLSX = '/Users/a1-6/Downloads/成都周边徒步路线大全（持续更新ing）.xlsx'
const DEFAULT_OUT = path.join(ROOT, 'scripts/seed/articles.json')
const ARTICLE_ID = 'official_chengdu_hiking_routes'
const ARTICLE_TITLE = '成都周边徒步路线大全（持续更新ing）'

const COLUMN_DEFINITIONS = [
  { label: '城市', key: 'city' },
  { label: '路线名称', key: 'routeName' },
  { label: '难度', key: 'difficulty' },
  { label: '长度（km）', key: 'distanceKm' },
  { label: '累计爬升（m）', key: 'climbM' },
  { label: '预计耗时（h）', key: 'durationH' },
  { label: '最高海拔（m）', key: 'maxAltitudeM' },
  { label: '导航地点', key: 'navigation' },
  { label: '更新时间', key: 'updatedAt' },
  { label: '攻略链接', key: 'guideUrl' },
]
const NUMERIC_KEYS = {
  distanceKm: true,
  climbM: true,
  durationH: true,
  maxAltitudeM: true,
  updatedAt: true,
}
const SHEET_STYLE = {
  headerFill: '#3478F7',
  headerLastFill: '#2972F4',
  headerText: '#FFFFFF',
  headerFontSize: 11,
  cellFontSize: 11,
  gridColor: '#D9E1F2',
  align: 'center',
}

function parseArgs(argv) {
  const args = { xlsx: DEFAULT_XLSX, out: DEFAULT_OUT }
  argv.slice(2).forEach((item) => {
    const matched = /^--([^=]+)=(.*)$/.exec(item)
    if (!matched) return
    if (matched[1] === 'xlsx') args.xlsx = matched[2]
    if (matched[1] === 'out') args.out = path.resolve(ROOT, matched[2])
  })
  return args
}

function unzipEntry(xlsx, entry) {
  return execFileSync('unzip', ['-p', xlsx, entry], {
    maxBuffer: 64 * 1024 * 1024,
  }).toString('utf8')
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (match, code) =>
      String.fromCharCode(parseInt(code, 16) || 0)
    )
    .replace(/&#(\d+);/g, (match, code) => String.fromCharCode(Number(code) || 0))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function attr(tag, name) {
  const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matched = new RegExp(`\\b${escaped}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i').exec(
    String(tag || '')
  )
  return matched ? decodeEntities(matched[2]) : ''
}

function parseSharedStrings(xml) {
  const list = []
  const blocks = String(xml || '').match(/<si\b[^>]*>[\s\S]*?<\/si>/g) || []
  blocks.forEach((block) => {
    const parts = block.match(/<t\b[^>]*>[\s\S]*?<\/t>/g) || []
    list.push(
      parts
        .map((part) =>
          decodeEntities(part.replace(/^<t[^>]*>/, '').replace(/<\/t>$/, ''))
        )
        .join('')
    )
  })
  return list
}

function columnIndex(ref) {
  const letters = String(ref || '').replace(/[^A-Z]/g, '')
  let index = 0
  for (let i = 0; i < letters.length; i += 1) {
    index = index * 26 + (letters.charCodeAt(i) - 64)
  }
  return index - 1
}

function columnLetter(index) {
  let value = Number(index) + 1
  let letters = ''
  while (value > 0) {
    const remainder = (value - 1) % 26
    letters = String.fromCharCode(65 + remainder) + letters
    value = Math.floor((value - 1) / 26)
  }
  return letters
}

function parseSheet(xml, shared) {
  const rows = []
  const rowBlocks = String(xml || '').match(/<row[^>]*>[\s\S]*?<\/row>/g) || []
  rowBlocks.forEach((rowBlock) => {
    const rowNumber = Number(attr(rowBlock, 'r') || 0)
    if (!rowNumber) return
    const cells = []
    const cellBlocks = rowBlock.match(/<c[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) || []
    cellBlocks.forEach((cellBlock) => {
      const ref = attr(cellBlock, 'r')
      const type = attr(cellBlock, 't')
      let value = ''
      if (type === 's') {
        const index = Number((/<v>([\s\S]*?)<\/v>/.exec(cellBlock) || [])[1] || -1)
        value = shared[index] === undefined ? '' : shared[index]
      } else if (type === 'inlineStr') {
        const parts = cellBlock.match(/<t[^>]*>[\s\S]*?<\/t>/g) || []
        value = parts
          .map((part) =>
            decodeEntities(part.replace(/^<t[^>]*>/, '').replace(/<\/t>$/, ''))
          )
          .join('')
      } else {
        value = decodeEntities((/<v>([\s\S]*?)<\/v>/.exec(cellBlock) || [])[1] || '')
      }
      cells[columnIndex(ref)] = String(value).trim()
    })
    rows[rowNumber - 1] = cells
  })
  return rows
}

function parseColumnWidths(xml) {
  const widths = []
  const blocks = String(xml || '').match(/<col\b[^>]*\/?>/g) || []
  blocks.forEach((block) => {
    const min = Math.max(1, Number(attr(block, 'min')) || 0)
    const max = Math.min(256, Number(attr(block, 'max')) || min)
    const width = Number(attr(block, 'width'))
    if (!min || !Number.isFinite(width) || width <= 0) return
    for (let index = min; index <= max; index += 1) widths[index - 1] = width
  })
  return widths
}

function parseRelationships(xml) {
  const map = {}
  const blocks = String(xml || '').match(/<Relationship\b[^>]*\/?>/g) || []
  blocks.forEach((block) => {
    const id = attr(block, 'Id')
    const target = attr(block, 'Target')
    if (id && target) map[id] = target
  })
  return map
}

function parseHyperlinks(sheetXml, relsXml) {
  const relationships = parseRelationships(relsXml)
  const hyperlinks = {}
  const blocks = String(sheetXml || '').match(/<hyperlink\b[^>]*\/?>/g) || []
  blocks.forEach((block) => {
    const ref = attr(block, 'ref')
    const relationId = attr(block, 'r:id') || attr(block, 'id')
    const target = relationId && relationships[relationId]
    if (ref && target) hyperlinks[ref] = target
  })
  return hyperlinks
}

function parseSheetName(workbookXml) {
  const sheet = (String(workbookXml || '').match(/<sheet\b[^>]*\/?>/g) || [])[0] || ''
  return attr(sheet, 'name') || 'Sheet1'
}

function normalizeHeader(value) {
  return String(value || '').replace(/\s+/g, '').trim()
}

function findHeaderIndex(rows) {
  const required = COLUMN_DEFINITIONS.map((item) => normalizeHeader(item.label))
  for (let index = 0; index < rows.length; index += 1) {
    const row = Array.isArray(rows[index]) ? rows[index] : []
    const values = row.map(normalizeHeader)
    if (required.every((label) => values.indexOf(label) > -1)) return index
  }
  return -1
}

function keyForHeader(label, index) {
  const normalized = normalizeHeader(label)
  const matched = COLUMN_DEFINITIONS.filter(
    (item) => normalizeHeader(item.label) === normalized
  )[0]
  return matched ? matched.key : `column_${index + 1}`
}

function coerceValue(value, key) {
  const text = value === null || value === undefined ? '' : String(value).trim()
  if (!text) return ''
  if (
    NUMERIC_KEYS[key] &&
    /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text)
  ) {
    return Number(text)
  }
  return text
}

function buildRouteArticle(input) {
  const source = input || {}
  const rows = Array.isArray(source.rows) ? source.rows : []
  const headerIndex = findHeaderIndex(rows)
  if (headerIndex < 0) throw new Error('没有找到路线表表头')

  const headerRow = rows[headerIndex]
  const widths = Array.isArray(source.widths) ? source.widths : []
  const hyperlinks = source.hyperlinks || {}
  const columns = []
  const columnIndexes = []
  headerRow.forEach((rawLabel, index) => {
    const label = String(rawLabel || '').trim()
    if (!label) return
    const width = Number(widths[index])
    columns.push({
      key: keyForHeader(label, index),
      title: label,
      width: Number.isFinite(width) && width > 0 ? width : 14,
    })
    columnIndexes.push(index)
  })
  if (!columns.length) throw new Error('路线表表头为空')

  const dataRows = []
  for (let rowIndex = headerIndex + 1; rowIndex < rows.length; rowIndex += 1) {
    const row = Array.isArray(rows[rowIndex]) ? rows[rowIndex] : []
    const values = columnIndexes.map((sourceIndex, index) => {
      const coordinate = `${columnLetter(sourceIndex)}${rowIndex + 1}`
      const linked = hyperlinks[coordinate]
      if (linked) return linked
      return coerceValue(row[sourceIndex], columns[index].key)
    })
    if (values.every((value) => value === '' || value === null || value === undefined)) continue
    dataRows.push(values)
  }

  const now = Number(source.now) || Date.now()
  const sourceFile = String(source.sourceFile || path.basename(DEFAULT_XLSX))
  const sheetName = String(source.sheetName || '徒步路线表')
  const rowCount = dataRows.length
  return {
    _id: ARTICLE_ID,
    status: 'published',
    title: ARTICLE_TITLE,
    summary: `收录 ${rowCount} 条成都周边徒步路线，含难度、长度、累计爬升、预计耗时、最高海拔、导航地点和攻略链接。`,
    content: `共 ${rowCount} 条路线。点击攻略链接可复制到浏览器打开。`,
    contentHtml: '',
    cover: '',
    isPinned: false,
    pinTime: 0,
    viewCount: 0,
    author: {
      nickName: '官方小助手',
      avatarColor: '#00B578',
      avatarUrl: '',
      avatarText: '官',
    },
    adminOpenid: '',
    createTime: now,
    updateTime: now,
    spreadsheet: {
      version: 1,
      sourceFile,
      sheetName,
      columns,
      rows: dataRows,
      style: Object.assign({}, SHEET_STYLE),
    },
  }
}

function readWorkbook(xlsx) {
  const shared = parseSharedStrings(unzipEntry(xlsx, 'xl/sharedStrings.xml'))
  const sheetXml = unzipEntry(xlsx, 'xl/worksheets/sheet1.xml')
  const relsXml = unzipEntry(xlsx, 'xl/worksheets/_rels/sheet1.xml.rels')
  const workbookXml = unzipEntry(xlsx, 'xl/workbook.xml')
  return {
    sheetName: parseSheetName(workbookXml),
    rows: parseSheet(sheetXml, shared),
    widths: parseColumnWidths(sheetXml),
    hyperlinks: parseHyperlinks(sheetXml, relsXml),
  }
}

function main() {
  const args = parseArgs(process.argv)
  if (!fs.existsSync(args.xlsx)) {
    console.error(`找不到路线表：${args.xlsx}`)
    console.error('用 --xlsx=/path/to/成都周边徒步路线大全.xlsx 指定路径后重试')
    process.exitCode = 1
    return
  }
  const book = readWorkbook(args.xlsx)
  const article = buildRouteArticle({
    sourceFile: path.basename(args.xlsx),
    sheetName: book.sheetName,
    rows: book.rows,
    widths: book.widths,
    hyperlinks: book.hyperlinks,
    now: Date.now(),
  })
  fs.mkdirSync(path.dirname(args.out), { recursive: true })
  fs.writeFileSync(args.out, `${JSON.stringify(article)}\n`, 'utf8')
  const sheet = article.spreadsheet
  const linkCount = sheet.rows.reduce(
    (sum, row) => sum + row.filter((value) => /^https?:\/\//i.test(String(value || ''))).length,
    0
  )
  console.log(
    `已导入 ${sheet.rows.length} 条路线（${sheet.columns.length} 列、${linkCount} 个攻略链接）`
  )
  console.log(`  写入 ${path.relative(ROOT, args.out)}`)
  console.log('  已移除文件开头的展示标题与来源说明')
}

if (require.main === module) main()

module.exports = {
  ARTICLE_ID,
  buildRouteArticle,
  parseSharedStrings,
  parseSheet,
  parseColumnWidths,
  parseHyperlinks,
  parseSheetName,
  readWorkbook,
}
