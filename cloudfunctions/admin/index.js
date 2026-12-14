// 旷行吖 · 活动审核云函数
// 统一 action 路由，与前端 services/api.js 的 adminApi 一一对应。
// 约定：失败返回 { code, message }，成功直接返回业务数据。
//
// 权限模型：审核人白名单有两处来源，优先级从高到低
//   1. 云函数环境变量 ADMIN_OPENIDS（逗号分隔）——用于在还没有任何审核人时引导第一位管理员
//   2. 数据库 admins 集合（每行一个 { openid, name }）——日常增删审核人只改这里
// 小程序端的入口显隐只影响体验，真正的权限判断全部在这里用云函数上下文的 OPENID 完成。
const cloud = require('wx-server-sdk')
const http = require('http')
const https = require('https')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command

const { chinaWeekdayOf, fail, text, num, limitRange, withId } = require('./lib/helper')
const { PENDING, APPROVED, REJECTED, approvedWhere, auditStatusOf } = require('./lib/audit')
const { collectFileIDs, resolveMedia } = require('./lib/media')
const {
  collectArticleMediaFileIDs,
  resolveArticleHtmlMedia,
} = require('./lib/article-media')
const {
  parseWechatArticleHtml,
  normalizeWechatArticleUrl,
  replaceImportedArticleImageSources,
  mapWithConcurrency,
  isAllowedWechatImageUrl,
} = require('./lib/article-import')
// 线路词库：linesImport 把内置词库整份写进 lines 集合，见 scripts/extract-lines.js
const { LINE_LIBRARY, LINE_LIBRARY_VERSION } = require('./lib/lines')

const activities = db.collection('activities')
const articles = db.collection('articles')
const auditLogs = db.collection('activity_audits')
const admins = db.collection('admins')
const users = db.collection('users')
const homeOrganizers = db.collection('home_organizers')
const lines = db.collection('lines')

const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 50
const MAX_REMARK = 200
const LOG_LIMIT = 30
const HOME_ORGANIZER_LIMIT = 10
const HOME_ORGANIZER_LINK_LIMIT = 5
const HOME_ORGANIZER_DOC = 'slots'
const USER_ID_MAX = 20
/** 线路词库写库并发度：几百条小记录分批写，避免一次 set 太多把云函数拖超时 */
const LINE_IMPORT_BATCH = 20
const MIGRATE_BATCH = 100
const ARTICLE_PAGE_SIZE = 20
const ARTICLE_PAGE_MAX = 50
const ARTICLE_QUERY_LIMIT = 500
const ARTICLE_TITLE_MAX = 60
const ARTICLE_SUMMARY_MAX = 120
const ARTICLE_CONTENT_MAX = 10000
const ARTICLE_CONTENT_HTML_MAX = 50000
const ARTICLE_COVER_MAX = 500
const ARTICLE_IMPORT_MAX_IMAGES = 30
const ARTICLE_IMPORT_TEXT_BYTES = 8 * 1024 * 1024
const ARTICLE_IMPORT_IMAGE_BYTES = 12 * 1024 * 1024
const ARTICLE_IMPORT_TIMEOUT_MS = 15000

/** 管理端列表只展示审核需要的字段：joinedPeople 这类大数组不带出来，避免响应体过大 */
const LIST_FIELDS = {
  title: true,
  type: true,
  typeName: true,
  types: true,
  typeNames: true,
  emoji: true,
  color: true,
  bg: true,
  cover: true,
  // 审核时要核对活动二维码，列表里也带上，弹层先展示、详情接口再补齐完整字段
  groupQrCode: true,
  desc: true,
  location: true,
  city: true,
  startTime: true,
  endTime: true,
  feeMode: true,
  fee: true,
  // 非 AA 制活动的费用说明（纯文本，平台不参与资金流转）；fee 只为兼容历史数据保留
  feeNote: true,
  maxPeople: true,
  joinedCount: true,
  tags: true,
  status: true,
  organizer: true,
  createTime: true,
  auditStatus: true,
  auditRemark: true,
  auditTime: true,
  auditBy: true,
  submitTime: true,
  machineCheck: true,
  machineReview: true,
  machinePending: true,
}

/* ------------------------------ 权限 ------------------------------ */

/** 环境变量里的审核人，用于冷启动引导 */
function envAdminIds() {
  return String(process.env.ADMIN_OPENIDS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

/** 返回审核人记录（环境变量命中时合成一条）；非审核人返回 null */
async function findAdmin(openid) {
  if (!openid) return null
  if (envAdminIds().indexOf(openid) > -1) return { openid, name: '环境变量管理员' }
  try {
    const res = await admins.where({ openid }).limit(1).get()
    return (res.data && res.data[0]) || null
  } catch (e) {
    // admins 集合不存在时按「无权限」处理，而不是抛错
    return null
  }
}

function adminName(admin) {
  return text((admin && admin.name) || '', 30) || '审核管理员'
}

function articleAuthor(admin) {
  const name = adminName(admin)
  return {
    nickName: name,
    avatarColor: '#00B578',
    avatarUrl: '',
    avatarText: name.slice(0, 1),
  }
}

function requestBuffer(url, maxBytes, redirectCount) {
  const target = String(url || '')
  const redirects = Number(redirectCount) || 0
  return new Promise((resolve, reject) => {
    let parsed
    try {
      parsed = new URL(target)
    } catch (e) {
      reject(new Error('图片或文章地址无效'))
      return
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      reject(new Error('仅支持 http / https 地址'))
      return
    }
    const client = parsed.protocol === 'http:' ? http : https
    const req = client.get(
      target,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger',
          Accept: '*/*',
          'Accept-Encoding': 'identity',
          Referer: 'https://mp.weixin.qq.com/',
        },
      },
      (res) => {
        const status = Number(res.statusCode) || 0
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume()
          if (redirects >= 5) {
            reject(new Error('文章跳转次数过多'))
            return
          }
          resolve(
            requestBuffer(
              new URL(res.headers.location, target).toString(),
              maxBytes,
              redirects + 1
            )
          )
          return
        }
        if (status < 200 || status >= 300) {
          res.resume()
          reject(new Error(`文章或图片请求失败（${status || '网络异常'}）`))
          return
        }
        const chunks = []
        let size = 0
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > maxBytes) {
            req.destroy(new Error('公众号内容过大，无法导入'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          resolve({
            buffer: Buffer.concat(chunks),
            contentType: String(res.headers['content-type'] || ''),
            finalUrl: target,
          })
        })
      }
    )
    req.setTimeout(ARTICLE_IMPORT_TIMEOUT_MS, () => {
      req.destroy(new Error('公众号读取超时，请稍后重试'))
    })
    req.on('error', reject)
  })
}

function importedImageExtension(contentType, url) {
  const type = String(contentType || '').toLowerCase()
  if (type.indexOf('png') > -1) return 'png'
  if (type.indexOf('webp') > -1) return 'webp'
  if (type.indexOf('gif') > -1) return 'gif'
  let pathname = ''
  try {
    pathname = new URL(url).pathname
  } catch (e) {
    pathname = ''
  }
  const ext = (pathname.match(/\.([a-zA-Z0-9]+)$/) || [])[1]
  return ext && ['jpg', 'jpeg', 'png', 'webp', 'gif'].indexOf(ext.toLowerCase()) > -1
    ? ext.toLowerCase()
    : 'jpg'
}

async function storeImportedImages(imageUrls) {
  const source = (imageUrls || []).slice(0, ARTICLE_IMPORT_MAX_IMAGES)
  const urlToFileID = {}
  const stored = await mapWithConcurrency(source, 4, async (imageUrl, index) => {
    if (!isAllowedWechatImageUrl(imageUrl)) return ''
    try {
      const image = await requestBuffer(imageUrl, ARTICLE_IMPORT_IMAGE_BYTES, 0)
      if (!image.buffer.length) return ''
      const ext = importedImageExtension(image.contentType, image.finalUrl)
      const uploaded = await cloud.uploadFile({
        cloudPath: `articles/imported/${Date.now()}-${index}-${Math.floor(
          Math.random() * 100000
        )}.${ext}`,
        fileContent: image.buffer,
      })
      if (uploaded && uploaded.fileID) {
        urlToFileID[imageUrl] = uploaded.fileID
        return uploaded.fileID
      }
    } catch (e) {
      console.warn('[admin] 公众号正文图片转存失败，已保留原图地址', imageUrl, e)
    }
    return ''
  })
  return { urlToFileID, imageCount: stored.filter(Boolean).length }
}

async function articleImport(event) {
  const url = normalizeWechatArticleUrl(event && event.url)
  if (!url) return fail('INVALID_PARAM', '请复制有效的公众号文章链接')
  let page
  try {
    page = await requestBuffer(url, ARTICLE_IMPORT_TEXT_BYTES, 0)
  } catch (e) {
    return fail('IMPORT_FAILED', (e && e.message) || '公众号文章读取失败')
  }
  const parsed = parseWechatArticleHtml(page.buffer.toString('utf8'), url)
  if (!parsed.contentHtml) return fail('IMPORT_FAILED', '没有读取到公众号正文')
  const stored = await storeImportedImages(parsed.imageUrls)
  const contentHtml = replaceImportedArticleImageSources(
    parsed.contentHtml,
    stored.urlToFileID
  ).slice(0, ARTICLE_CONTENT_HTML_MAX)
  const media = await resolveMedia(
    Object.keys(stored.urlToFileID).map((key) => stored.urlToFileID[key])
  )
  return {
    sourceUrl: url,
    title: parsed.title || '公众号文章',
    summary: parsed.summary || '',
    contentHtml: resolveArticleHtmlMedia(contentHtml, media),
    media,
    imageCount: stored.imageCount,
    skippedImageCount: Math.max(0, parsed.imageUrls.length - stored.imageCount),
  }
}

function normalizeArticleForm(form) {
  const source = form || {}
  return {
    title: text(source.title, ARTICLE_TITLE_MAX),
    summary: text(source.summary, ARTICLE_SUMMARY_MAX),
    content: text(source.content, ARTICLE_CONTENT_MAX),
    contentHtml: text(source.contentHtml, ARTICLE_CONTENT_HTML_MAX),
    cover: text(source.cover, ARTICLE_COVER_MAX),
  }
}

function publicAdminArticle(doc, includeSpreadsheet) {
  if (!doc) return null
  const item = withId(doc)
  delete item.adminOpenid
  item.viewCount = Math.max(0, Number(item.viewCount) || 0)
  item.isPinned = item.isPinned === true
  item.pinTime = item.isPinned ? Math.max(0, Number(item.pinTime) || 0) : 0
  if (includeSpreadsheet === false) delete item.spreadsheet
  return item
}

/** 置顶优先：多篇置顶按最近置顶时间倒序，普通文章继续按更新时间倒序 */
function compareAdminArticleOrder(a, b) {
  const aPinned = !!(a && a.isPinned === true)
  const bPinned = !!(b && b.isPinned === true)
  if (aPinned !== bPinned) return aPinned ? -1 : 1
  if (aPinned) {
    const pinDiff = (Number(b.pinTime) || 0) - (Number(a.pinTime) || 0)
    if (pinDiff) return pinDiff
  }
  const aTime = Number(a && (a.updateTime || a.createTime)) || 0
  const bTime = Number(b && (b.updateTime || b.createTime)) || 0
  return bTime - aTime
}

async function listArticles(event) {
  const query = event || {}
  const pageIndex = Math.max(0, Math.floor(num(query.pageIndex, 0)))
  const pageSize = limitRange(Math.floor(num(query.pageSize, ARTICLE_PAGE_SIZE)), 1, ARTICLE_PAGE_MAX)
  const start = pageIndex * pageSize
  const keyword = text(query.keyword, 60).toLowerCase()
  const res = await articles.orderBy('updateTime', 'desc').limit(ARTICLE_QUERY_LIMIT).get()
  const matched = (res.data || [])
    .filter((doc) => {
      if (!keyword) return true
      const content = [doc.title, doc.summary].filter(Boolean).join('\n').toLowerCase()
      return content.indexOf(keyword) > -1
    })
    .sort(compareAdminArticleOrder)
  const pageRows = matched.slice(start, start + pageSize)
  return {
    list: pageRows.map((doc) => publicAdminArticle(doc, false)),
    total: matched.length,
    hasMore: start + pageSize < matched.length,
    media: await resolveMedia(collectFileIDs(pageRows)),
  }
}

async function articleDetail(event) {
  const id = text(event && event.id, 64)
  if (!id) return fail('INVALID_PARAM', '缺少资讯 id')
  try {
    const res = await articles.doc(id).get()
    const item = publicAdminArticle(res.data, true)
    if (item) {
      const media = await resolveMedia(collectArticleMediaFileIDs(res.data))
      item.media = media
      item.contentHtml = resolveArticleHtmlMedia(item.contentHtml, media)
    }
    return item || fail('NOT_FOUND', '资讯不存在')
  } catch (e) {
    return fail('NOT_FOUND', '资讯不存在')
  }
}

async function articleSave(event, openid, admin) {
  const id = text(event && event.id, 64)
  const form = normalizeArticleForm(event && event.form)
  if (!form.title) return fail('INVALID_PARAM', '请填写资讯标题')
  if (!form.content) return fail('INVALID_PARAM', '请填写资讯正文')
  const now = Date.now()
  const fields = Object.assign({}, form, {
    status: 'published',
    updateTime: now,
    adminOpenid: openid || '',
  })
  let saved = null
  if (id) {
    let existing = null
    try {
      existing = (await articles.doc(id).get()).data || null
    } catch (e) {
      return fail('NOT_FOUND', '资讯不存在')
    }
    await articles.doc(id).update({
      data: Object.assign(fields, {
        createTime: existing.createTime || now,
        viewCount: Math.max(0, Number(existing.viewCount) || 0),
        author: articleAuthor(admin),
      }),
    })
    saved = (await articles.doc(id).get()).data
  } else {
    const created = Object.assign(
      {
        createTime: now,
        isPinned: false,
        pinTime: 0,
        viewCount: 0,
        author: articleAuthor(admin),
      },
      fields
    )
    const res = await articles.add({ data: created })
    saved = Object.assign({ _id: res._id }, created)
  }
  return publicAdminArticle(saved)
}

async function articlePin(event) {
  const id = text(event && event.id, 64)
  if (!id) return fail('INVALID_PARAM', '请选择要操作的资讯')
  let existing = null
  try {
    existing = (await articles.doc(id).get()).data || null
  } catch (e) {
    return fail('NOT_FOUND', '资讯不存在')
  }
  if (!existing) return fail('NOT_FOUND', '资讯不存在')
  const pinned = !!(event && event.pinned === true)
  const pinTime = pinned
    ? existing.isPinned === true && Number(existing.pinTime) > 0
      ? Number(existing.pinTime)
      : Date.now()
    : 0
  await articles.doc(id).update({
    data: { isPinned: pinned, pinTime },
  })
  const saved = (await articles.doc(id).get()).data
  return publicAdminArticle(saved)
}

async function articleDelete(event) {
  const id = text(event && event.id, 64)
  if (!id) return fail('INVALID_PARAM', '请选择要删除的资讯')
  try {
    await articles.doc(id).get()
  } catch (e) {
    return fail('NOT_FOUND', '资讯不存在')
  }
  await articles.doc(id).remove()
  return { id, removed: true }
}

/**
 * 当前身份：小程序端用它决定是否展示「活动审核」入口。
 * 无论有没有权限都返回自己的 openid —— 第一位管理员就是靠它填进 ADMIN_OPENIDS 的。
 */
async function whoami(event, openid) {
  const admin = await findAdmin(openid)
  return { openid: openid || '', isAdmin: !!admin, name: admin ? adminName(admin) : '' }
}

/* ------------------------------ 首页主办方坑位 ------------------------------ */

/** 后台为 10 个坑位保存主账号，并为每个主账号保存最多 5 个关联发布账号。 */
function normalizeOrganizerUserIds(input) {
  const source = Array.isArray(input) ? input : []
  const userIds = []
  for (let i = 0; i < HOME_ORGANIZER_LIMIT; i += 1) {
    const raw = text(source[i], USER_ID_MAX)
    const value = raw ? Number(raw) : 0
    userIds.push(Number.isSafeInteger(value) && value > 0 ? value : 0)
  }
  return userIds
}

function normalizeLinkedUserIds(input) {
  const source = Array.isArray(input) ? input : []
  return Array.from({ length: HOME_ORGANIZER_LIMIT }, (_, index) => {
    const slot = Array.isArray(source[index]) ? source[index] : []
    return slot
      .slice(0, HOME_ORGANIZER_LINK_LIMIT)
      .map((value) => Number(value))
      .filter((value) => Number.isSafeInteger(value) && value > 0)
  })
}

async function readOrganizerConfig() {
  try {
    const res = await homeOrganizers.doc(HOME_ORGANIZER_DOC).get()
    const data = (res && res.data) || {}
    return {
      userIds: normalizeOrganizerUserIds(data.userIds),
      linkedUserIds: normalizeLinkedUserIds(data.linkedUserIds),
    }
  } catch (e) {
    return {
      userIds: normalizeOrganizerUserIds([]),
      linkedUserIds: normalizeLinkedUserIds([]),
    }
  }
}

/** 审核台配置态：保留数字 userId 供运营修改，同时补上昵称头像便于核对配的是谁。 */
async function organizerSlots() {
  const config = await readOrganizerConfig()
  const ids = config.userIds
    .filter(Boolean)
    .concat(config.linkedUserIds.reduce((list, slot) => list.concat(slot), []))
  let byUserId = {}
  if (ids.length) {
    const res = await users
      .where({ userId: _.in(Array.from(new Set(ids))) })
      .limit(HOME_ORGANIZER_LIMIT * (HOME_ORGANIZER_LINK_LIMIT + 1))
      .get()
    byUserId = (res.data || []).reduce((map, user) => {
      if (user && user.userId) map[user.userId] = user
      return map
    }, {})
  }
  const slots = config.userIds.map((userId, index) => {
    const user = byUserId[userId] || null
    const nickName = text(user && user.nickName, 30)
    return {
      slot: index + 1,
      userId: userId || 0,
      linkedUserIds: config.linkedUserIds[index],
      linkedAccounts: config.linkedUserIds[index].map((linkedUserId) => {
        const linked = byUserId[linkedUserId] || null
        const linkedName = text(linked && linked.nickName, 30)
        return {
          userId: linkedUserId,
          found: !!linked,
          nickName: linkedName,
        }
      }),
      found: !!user,
      nickName,
      avatarUrl: text(user && user.avatarUrl, 500),
      avatarColor: text(user && user.avatarColor, 30) || '#4ECDC4',
      avatarText: text(user && user.avatarText, 2) || nickName.slice(0, 1) || '待',
    }
  })
  const media = await resolveMedia(slots.map((item) => item.avatarUrl))
  slots.forEach((item) => {
    const entry = media[item.avatarUrl]
    if (entry && entry.url) item.avatarUrl = entry.url
  })
  return { slots }
}

async function saveOrganizers(event, openid, admin) {
  const source = Array.isArray(event && event.userIds) ? event.userIds : []
  for (let i = 0; i < Math.min(source.length, HOME_ORGANIZER_LIMIT); i += 1) {
    const raw = text(source[i], USER_ID_MAX)
    const value = raw ? Number(raw) : 0
    if (raw && (!Number.isSafeInteger(value) || value <= 0)) {
      return fail('INVALID_PARAM', `第 ${i + 1} 个坑位请填写正整数用户 ID`)
    }
  }
  const userIds = normalizeOrganizerUserIds(source)
  const linkedSource = Array.isArray(event && event.linkedUserIds) ? event.linkedUserIds : []
  const linkedUserIds = []
  for (let i = 0; i < HOME_ORGANIZER_LIMIT; i += 1) {
    const rawSlot = Array.isArray(linkedSource[i]) ? linkedSource[i] : []
    const slot = rawSlot
      .map((value) => text(value, USER_ID_MAX))
      .filter(Boolean)
    if (slot.length > HOME_ORGANIZER_LINK_LIMIT) {
      return fail('INVALID_PARAM', `坑位 ${i + 1} 最多关联 ${HOME_ORGANIZER_LINK_LIMIT} 个账号`)
    }
    const parsed = []
    for (let j = 0; j < slot.length; j += 1) {
      const value = Number(slot[j])
      if (!Number.isSafeInteger(value) || value <= 0) {
        return fail('INVALID_PARAM', `坑位 ${i + 1} 第 ${j + 1} 个关联账号请填写正整数用户 ID`)
      }
      parsed.push(value)
    }
    if (parsed.length && !userIds[i]) {
      return fail('INVALID_PARAM', `坑位 ${i + 1} 请先填写主账号`)
    }
    linkedUserIds.push(parsed)
  }

  const filled = userIds
    .map((value, index) => ({ value, index, kind: 'primary' }))
    .concat(
      linkedUserIds.reduce(
        (list, slot, slotIndex) =>
          list.concat(
            slot.map((value, linkIndex) => ({ value, index: slotIndex, linkIndex, kind: 'linked' }))
          ),
        []
      )
    )
    .filter((item) => item.value)
  const seen = {}
  for (let i = 0; i < filled.length; i += 1) {
    const item = filled[i]
    if (seen[item.value]) return fail('INVALID_PARAM', '同一个用户不能重复配置到多个账号位置')
    seen[item.value] = true
  }

  if (filled.length) {
    const res = await users
      .where({ userId: _.in(filled.map((item) => item.value)) })
      .limit(HOME_ORGANIZER_LIMIT * (HOME_ORGANIZER_LINK_LIMIT + 1))
      .get()
    const found = (res.data || []).reduce((map, user) => {
      if (user && user.userId) map[user.userId] = true
      return map
    }, {})
    const missing = filled.filter((item) => !found[item.value])
    if (missing.length) {
      const positions = Array.from(new Set(missing.map((item) => item.index + 1))).join('、')
      return fail('NOT_FOUND', `第 ${positions} 个坑位存在找不到的用户 ID`)
    }
  }

  await homeOrganizers.doc(HOME_ORGANIZER_DOC).set({
    data: {
      userIds,
      linkedUserIds,
      updateTime: Date.now(),
      updateBy: adminName(admin),
    },
  })
  const saved = await organizerSlots()
  return { ok: true, slots: saved.slots }
}

/* ------------------------------ 审核列表 ------------------------------ */

/** 按审核状态组装查询条件：all 不加条件，approved 兼容没有 auditStatus 字段的历史数据 */
function statusWhere(status) {
  if (status === PENDING) return { auditStatus: PENDING }
  if (status === REJECTED) return { auditStatus: REJECTED }
  if (status === APPROVED) return { auditStatus: approvedWhere(_) }
  return {}
}

async function stats() {
  const [pending, approved, rejected, total] = await Promise.all([
    activities.where(statusWhere(PENDING)).count(),
    activities.where(statusWhere(APPROVED)).count(),
    activities.where(statusWhere(REJECTED)).count(),
    activities.count(),
  ])
  return {
    pending: pending.total,
    approved: approved.total,
    rejected: rejected.total,
    total: total.total,
  }
}

/**
 * 待审 / 已审列表：按提交审核时间倒序，历史数据没有 auditTime 时退化成发布时间。
 * 支持 status（all/pending/approved/rejected）与 keyword（标题、地点、发起人昵称）。
 */
async function list(event) {
  const query = event || {}
  const status = ['all', PENDING, APPROVED, REJECTED].indexOf(query.status) > -1 ? query.status : PENDING
  const pageIndex = Math.max(0, Math.floor(num(query.pageIndex, 0)))
  const pageSize = limitRange(Math.floor(num(query.pageSize, DEFAULT_PAGE_SIZE)), 1, MAX_PAGE_SIZE)
  const start = pageIndex * pageSize

  const conditions = []
  const base = statusWhere(status)
  if (Object.keys(base).length) conditions.push(base)
  const keyword = text(query.keyword, 30)
  if (keyword) {
    const reg = db.RegExp({ regexp: keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), options: 'i' })
    // 地点地址不展示在审核台，但审核人按地址关键词（如「双流」）也要能搜到
    conditions.push(
      _.or([{ title: reg }, { location: reg }, { locationAddress: reg }, { 'organizer.nickName': reg }])
    )
  }
  // 条件为空（全部页签且无关键字）时直接查整个集合
  let target = activities
  if (conditions.length === 1) target = activities.where(conditions[0])
  else if (conditions.length > 1) target = activities.where(_.and(conditions))

  const [listRes, countRes, statsRes] = await Promise.all([
    // 按提交审核时间倒序：编辑重提的活动会重新排到待审队列最前
    target.orderBy('submitTime', 'desc').skip(start).limit(pageSize).field(LIST_FIELDS).get(),
    target.count(),
    stats(),
  ])

  const rows = listRes.data.map((doc) => {
    const item = withId(doc)
    item.auditStatus = auditStatusOf(doc)
    return item
  })

  return {
    list: rows,
    total: countRes.total,
    hasMore: start + pageSize < countRes.total,
    stats: statsRes,
    // 封面 / 二维码的临时链接：审核人和发起人往往不是同一个微信号，
    // 客户端直接渲染 cloud:// 会被云存储权限拦下，这里用管理员身份统一换好
    media: await resolveMedia(collectFileIDs(listRes.data)),
  }
}

/** 单条活动详情：审核时需要看到完整介绍与活动二维码 */
async function detail(event) {
  const id = text(event && event.id, 64)
  if (!id) return fail('INVALID_PARAM', '缺少活动 id')
  try {
    const res = await activities.doc(id).get()
    const item = withId(res.data)
    if (item) item.auditStatus = auditStatusOf(res.data)
    if (item) item.media = await resolveMedia(collectFileIDs([res.data]))
    return item || fail('NOT_FOUND', '活动不存在')
  } catch (e) {
    return fail('NOT_FOUND', '活动不存在')
  }
}

/* ------------------------------ 审核动作 ------------------------------ */

/** 审核日志写入失败不影响审核结果本身，单独兜住异常 */
async function writeLog(data) {
  try {
    await auditLogs.add({ data })
  } catch (e) {
    console.error('[admin] 审核日志写入失败', e)
  }
}

async function getActivity(id) {
  if (!id) return null
  try {
    const res = await activities.doc(id).get()
    return res.data || null
  } catch (e) {
    return null
  }
}

/** 审核通过：活动随即在首页与广场可见 */
async function approve(event, openid, admin) {
  const id = text(event && event.id, 64)
  if (!id) return fail('INVALID_PARAM', '缺少活动 id')
  const doc = await getActivity(id)
  if (!doc) return fail('NOT_FOUND', '活动不存在')

  const from = auditStatusOf(doc)
  if (from === APPROVED) return fail('AUDIT_DONE', '该活动已通过审核')

  const now = Date.now()
  await activities.doc(id).update({
    data: {
      auditStatus: APPROVED,
      auditRemark: '',
      auditTime: now,
      auditBy: adminName(admin),
    },
  })
  await writeLog({
    activityId: id,
    title: doc.title || '',
    action: APPROVED,
    from,
    to: APPROVED,
    remark: '',
    adminOpenid: openid || '',
    adminName: adminName(admin),
    createTime: now,
  })
  return { id, auditStatus: APPROVED, auditTime: now }
}

/** 审核驳回：必须填写原因，发起人会在「我的发布」里看到它 */
async function reject(event, openid, admin) {
  const id = text(event && event.id, 64)
  if (!id) return fail('INVALID_PARAM', '缺少活动 id')
  const remark = text(event && event.remark, MAX_REMARK)
  if (!remark) return fail('INVALID_PARAM', '请填写驳回原因')

  const doc = await getActivity(id)
  if (!doc) return fail('NOT_FOUND', '活动不存在')

  const from = auditStatusOf(doc)
  const now = Date.now()
  await activities.doc(id).update({
    data: {
      auditStatus: REJECTED,
      auditRemark: remark,
      auditTime: now,
      auditBy: adminName(admin),
    },
  })
  await writeLog({
    activityId: id,
    title: doc.title || '',
    action: REJECTED,
    from,
    to: REJECTED,
    remark,
    adminOpenid: openid || '',
    adminName: adminName(admin),
    createTime: now,
  })
  return { id, auditStatus: REJECTED, auditRemark: remark, auditTime: now }
}

/* ------------------------------ 运维辅助 ------------------------------ */

/** 审核记录：默认最近 30 条，可按活动 id 过滤 */
async function logs(event) {
  const activityId = text(event && event.activityId, 64)
  const query = activityId ? auditLogs.where({ activityId }) : auditLogs
  try {
    const res = await query.orderBy('createTime', 'desc').limit(LOG_LIMIT).get()
    return { list: res.data.map(withId) }
  } catch (e) {
    // 集合不存在（还没产生过审核动作）时返回空列表
    return { list: [] }
  }
}

/**
 * 历史数据迁移：给审核能力上线前发布的活动补 approved，并修复按 UTC 计算错的集合星期。
 * 配合 activity 云函数里 nin 的写法，迁移前后前台可见范围完全一致，属于可重复执行的安全操作。
 */
async function repairStartWeekdays() {
  let weekdayUpdated = 0
  let offset = 0
  for (;;) {
    const res = await activities
      .where({ startTime: _.gt(0) })
      .orderBy('_id', 'asc')
      .skip(offset)
      .field({ startTime: true, startWeekday: true })
      .limit(MIGRATE_BATCH)
      .get()
    const rows = (res && res.data) || []
    for (let i = 0; i < rows.length; i += 1) {
      const expected = chinaWeekdayOf(rows[i].startTime)
      if (rows[i].startWeekday === expected) continue
      await activities.doc(rows[i]._id).update({ data: { startWeekday: expected } })
      weekdayUpdated += 1
    }
    offset += rows.length
    if (rows.length < MIGRATE_BATCH) break
  }
  return weekdayUpdated
}

async function migrate(event, openid, admin) {
  const res = await activities.where({ auditStatus: _.exists(false) }).update({
    data: { auditStatus: APPROVED, auditTime: Date.now(), auditBy: adminName(admin) },
  })
  const updated = (res.stats && res.stats.updated) || 0
  const weekdayUpdated = await repairStartWeekdays()
  if (updated || weekdayUpdated) {
    await writeLog({
      activityId: '',
      title: '',
      action: 'migrate',
      from: '',
      to: APPROVED,
      remark: `历史数据补审核状态 ${updated} 条，修复星期字段 ${weekdayUpdated} 条`,
      adminOpenid: openid || '',
      adminName: adminName(admin),
      createTime: Date.now(),
    })
  }
  return { updated, weekdayUpdated }
}

/* ------------------------------ 路由 ------------------------------ */

/**
 * 导入线路词库：把内置词库（lib/lines.js，由 scripts/extract-lines.js 从线路表生成）
 * 整份写进 lines 集合，doc(_id).set() 不存在则创建、存在则整份覆盖，所以可以反复执行，
 * 词库更新后（重跑生成脚本 → 重新部署云函数）再调一次即可对齐。
 *
 * 也可以不用这个接口：云开发控制台 → 数据库 → lines 集合 → 导入 scripts/seed/lines.json，
 * 两条路径写进去的数据完全一样。
 */
async function linesImport(event, openid, admin) {
  let saved = 0
  for (let i = 0; i < LINE_LIBRARY.length; i += LINE_IMPORT_BATCH) {
    const chunk = LINE_LIBRARY.slice(i, i + LINE_IMPORT_BATCH)
    await Promise.all(
      chunk.map((item) =>
        // 文档 id 就是线路 id（line_001 这种），data 里不能再带 _id：云端不允许改 _id 字段
        lines.doc(item.id).set({ data: Object.assign({}, item) })
      )
    )
    saved += chunk.length
  }
  if (saved) {
    await writeLog({
      activityId: '',
      title: '',
      action: 'linesImport',
      from: '',
      to: 'lines',
      remark: `导入线路词库 ${saved} 条（版本 ${LINE_LIBRARY_VERSION}）`,
      adminOpenid: openid || '',
      adminName: adminName(admin),
      createTime: Date.now(),
    })
  }
  return { saved, total: LINE_LIBRARY.length, version: LINE_LIBRARY_VERSION }
}

/** whoami 之外的 action 全部要求审核人身份 */
const ACTIONS = {
  whoami,
  articles: listArticles,
  articleDetail,
  articleSave,
  articlePin,
  articleDelete,
  articleImport,
  organizers: organizerSlots,
  saveOrganizers,
  list,
  detail,
  approve,
  reject,
  logs,
  migrate,
  linesImport,
}

exports.main = async (event) => {
  const payload = event || {}
  const action = payload.action || ''
  const { OPENID } = cloud.getWXContext()
  const handler = ACTIONS[action]
  if (!handler) return fail('UNKNOWN_ACTION', `未知操作：${action}`)

  try {
    if (action === 'whoami') return await handler(payload, OPENID, null)
    const admin = await findAdmin(OPENID)
    if (!admin) return fail('FORBIDDEN', '无审核权限')
    return await handler(payload, OPENID, admin)
  } catch (err) {
    console.error(`[admin] ${action} 执行失败`, err)
    return fail('SERVER_ERROR', '服务异常，请稍后重试')
  }
}
