// 统一服务层：Mock 与云开发模式接口签名完全一致，通过 config.useMock 切换
const config = require('./config')
const { KEYS, getStorage, setStorage, removeStorage } = require('../utils/storage')
const {
  activityTypeFields,
  activityHasType,
  normalizeActivityTypes,
  supportsTags,
  supportsMetrics,
  tagName,
} = require('../utils/dict')
const { matchCity, normalizeCity, singleCityKey } = require('../utils/cities')
const { delay, deepClone, formatCardDate, formatCardDateTime, WEEKDAY_TEXT } = require('../utils/util')
const { LOCATION_MAX, ADDRESS_MAX } = require('../utils/location')
// 线路词库：发布页按标题自动填「难度 / 全程长度 / 累计爬升」用（云端以 lines 集合为准）
const { LINE_LIBRARY } = require('../utils/lines')
const audit = require('../utils/audit')
const { decorateArticle } = require('../utils/article')
// 默认昵称 / 默认头像配色：与云端 cloudfunctions/activity/lib/nickname.js 同一份口径
const { randomNickName, avatarColorOf, isDefaultNick } = require('../utils/nickname')
// 展示期：发布满 7 天的活动对外按「已关闭」处理（与云函数 lib/expire.js 同一口径）
const expire = require('../utils/expire')
const mock = require('./mock')

function fail(code, message) {
  return Promise.reject(mock.error(code, message))
}

/**
 * Mock 记录 ID：前缀 + 时间戳 + 自增序号。
 *
 * 只用 `Date.now()` 时，同一毫秒里连着建两条记录会撞成同一个 id（Mock 延迟是 0，机器忙时尤其容易），
 * 之后按 id 改期 / 报名 / 编辑会串到另一条记录上——`scripts/validate.js` 的展示期用例就是这么偶发红的。
 */
let mockIdSeq = 0
function mockId(prefix) {
  mockIdSeq += 1
  return `${prefix}_${Date.now()}_${mockIdSeq}`
}

function withDelay(data) {
  return delay(config.mockDelay).then(() => data)
}

/** 活动资讯字段清洗：与 admin 云函数的 normalizeArticleForm 保持同一套上限 */
function mockArticleFields(form) {
  const source = form || {}
  return {
    title: String(source.title || '').trim().slice(0, 60),
    summary: String(source.summary || '').trim().slice(0, 120),
    content: String(source.content || '').trim().slice(0, 10000),
    contentHtml: String(source.contentHtml || '').trim().slice(0, 50000),
    cover: String(source.cover || '').trim().slice(0, 500),
  }
}

/** 活动资讯对外结构：不暴露管理员 openid，列表不携带整张表格 */
function publicArticle(item, includeContent, includeSpreadsheet) {
  if (!item) return null
  const article = deepClone(item)
  const content = article.content || ''
  const contentHtml = article.contentHtml || ''
  delete article.adminOpenid
  article.content = includeContent ? content : ''
  article.contentHtml = includeContent ? contentHtml : ''
  if (!includeContent || includeSpreadsheet === false) delete article.spreadsheet
  return decorateArticle(article)
}

/** 列表搜索：普通正文之外，也要能按表格里的城市 / 路线 / 导航地点命中 */
function articleSearchText(item) {
  const article = item || {}
  const parts = [article.title, article.summary, article.content]
  const sheet = article.spreadsheet
  if (sheet && Array.isArray(sheet.rows)) {
    sheet.rows.forEach((row) => {
      if (!Array.isArray(row)) return
      row.forEach((value) => {
        if (value !== null && value !== undefined && value !== '') parts.push(String(value))
      })
    })
  }
  return parts.filter(Boolean).join('\n').toLowerCase()
}

/** 置顶优先：多篇置顶按最近一次置顶时间倒序，其余文章沿用各自的业务排序 */
function comparePinnedArticles(a, b) {
  const aPinned = !!(a && a.isPinned === true)
  const bPinned = !!(b && b.isPinned === true)
  if (aPinned !== bPinned) return aPinned ? -1 : 1
  if (aPinned) return (Number(b.pinTime) || 0) - (Number(a.pinTime) || 0)
  return 0
}

/** Mock 模式的坐标清洗：与云函数 helper 的 coord、前端 usableCoord 同一口径 */
function mockCoord(value, kind) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 0
  const min = kind === 'lat' ? 3 : 73
  const max = kind === 'lat' ? 54 : 136
  return parsed >= min && parsed <= max ? parsed : 0
}

/** Mock 模式：表单 -> 活动字段，发布与编辑共用（云模式对应云函数的 normalizeForm） */
function mockFormFields(form) {
  const typeFields = activityTypeFields(form)
  const types = typeFields.types
  return Object.assign({}, typeFields, {
    title: String(form.title || '').slice(0, 30),
    cover: form.cover || '',
    groupQrCode: form.groupQrCode || '',
    desc: String(form.desc || '').slice(0, 500),
    location: String(form.location || '').slice(0, LOCATION_MAX),
    // 地图选点带上来的完整地址不展示，只参与城市匹配（手输时退回地点文本本身）
    locationAddress: String(form.locationAddress || '').slice(0, ADDRESS_MAX),
    // 地图选点带上来的坐标不展示，详情页 / 广场卡片点地址时用它调起导航（手输时是 0）
    locationLat: mockCoord(form.locationLat, 'lat'),
    locationLng: mockCoord(form.locationLng, 'lng'),
    // 地址里认不出城市（手输「双流区润和路附近」这类缺省市的短地址）时退回发布者当前城市，
    // 否则 city 为空，按城市筛选时这条活动永远查不到；省份 / 全国这种落不到单城的提示不采用
    city: matchCity(form.locationAddress || form.location) || singleCityKey(form.cityHint),
    startTime: form.startTime,
    // 只有用户明确选择或 OCR 明确识别出钟点才存 true；旧数据缺少字段按未明确处理
    startTimeHasClock: form.startTimeHasClock === true,
    endTime: form.endTime,
    startWeekday: new Date(form.startTime).getDay(),
    difficulty: types.some((key) => supportsMetrics(key)) ? form.difficulty || 0 : 0,
    distance: types.some((key) => supportsMetrics(key)) ? form.distance || 0 : 0,
    elevationGain: types.some((key) => supportsMetrics(key)) ? form.elevationGain || 0 : 0,
    // 费用只做信息说明：AA 制 / 非 AA 制由发起人选择，非 AA 制附一段文字说明，平台不参与任何资金流转
    feeMode: form.feeMode === 'nonAA' || form.feeMode === 'fixed' ? 'nonAA' : 'aa',
    feeNote: form.feeMode === 'nonAA' || form.feeMode === 'fixed' ? form.feeNote || '' : '',
    maxPeople: form.maxPeople || 10,
    tags: types.some((key) => supportsTags(key)) ? form.tags || [] : [],
  })
}

/**
 * Mock 模式的内容安全模拟：命中关键词即视为违规 / 疑似，方便本地验证拦截与审核台标记。
 * 云端这一段的真实实现在 cloudfunctions/activity/lib/contentCheck.js。
 */
const MOCK_RISKY_WORDS = ['违规', '赌博', '代刷', '外挂']
const MOCK_REVIEW_WORDS = ['疑似', '兼职']
/**
 * Mock 里用文件名模拟二维码识别的几种情况（云端用 img.scanQRCode 真实识别）：
 * noqrcode 图里没码 / notwechat 不是微信二维码 / personqr 个人微信二维码，其余视为群邀请码。
 */
const MOCK_QR_NO_CODE = 'noqrcode'
const MOCK_QR_NOT_WECHAT = 'notwechat'
const MOCK_QR_PERSONAL = 'personqr'
/** Mock 二维码文字识别：文件名带 ocrtext 时返回一段模拟文字，其余按「没识别到文字」处理 */
const MOCK_QR_TEXT_FLAG = 'ocrtext'
const MOCK_QR_OCR_TEXT =
  '集合时间：周六 7:30，地铁口 A 口集合\n' +
  '进群要求：报名后扫码进群，进群请备注昵称\n' +
  '装备：登山鞋、饮用水、雨具，全程约 8 公里'

/** 举报原因候选：与云端 activity 云函数的 REPORT_REASONS 保持一致 */
const REPORT_REASONS = ['虚假信息或诈骗', '违法违规内容', '侵权或盗用他人内容', '广告骚扰', '其他']

/** 留言长度上限与删除状态：与云端 lib/helper.js 的 LIMITS.comment、COMMENT_REMOVED 一致 */
const MOCK_COMMENT_MAX = 200
const MOCK_COMMENT_REMOVED = 'removed'

/** 参与者判定：发起人或已报名的人，活动留言只对他们开放（与云端 isParticipant 同一口径） */
function mockIsParticipant(activity, openid) {
  if (!activity || !openid) return false
  const organizer = activity.organizer || {}
  if (organizer.openid === openid) return true
  return (activity.joinedPeople || []).some((member) => member && member.openid === openid)
}

function mockIsOrganizer(activity, openid) {
  return !!activity && !!activity.organizer && activity.organizer.openid === openid
}

/** 留言对外结构：抹掉 openid，只留 isMine / canRemove 两个判断（与云端 publicComment 一致） */
function mockPublicComment(record, openid, canRemoveAll) {
  const item = Object.assign({}, record)
  delete item.openid
  delete item.removedBy
  delete item.removeTime
  delete item.machineSuggest
  delete item.status
  item.isMine = !!openid && record.openid === openid
  item.canRemove = !!(item.isMine || canRemoveAll)
  // 回复关系（与云端 publicComment 同一口径）：parentId 是所属一级留言，
  // replyToId / replyToName 是直接回复的那条留言与作者昵称快照，统一成字符串
  item.parentId = String(record.parentId || '')
  item.replyToId = String(record.replyToId || '')
  item.replyToName = String(record.replyToName || '')
  return item
}

/** 站内通知对外结构：抹掉收发双方 openid，只留展示需要的快照（与云端 publicNotification 一致） */
function mockPublicNotification(record) {
  const source = record || {}
  const nickName = String(source.fromNickName || '微信用户')
  return {
    id: source.id,
    type: source.type || 'comment',
    activityId: source.activityId || '',
    activityTitle: source.activityTitle || '',
    commentId: source.commentId || '',
    content: source.content || '',
    read: !!source.read,
    createTime: source.createTime || 0,
    from: {
      nickName,
      avatarColor: source.fromAvatarColor || '#4ECDC4',
      avatarUrl: source.fromAvatarUrl || '',
      avatarText: source.fromAvatarText || nickName.slice(0, 1),
    },
  }
}

/**
 * 留言 / 回复产生的站内通知（与云端 notifyForComment 同一套规则）：
 * 一级留言通知活动发起人，回复通知被回复那条留言的作者；自己给自己留言不通知。
 */
function mockNotifyForComment(activity, comment, user, target) {
  const toOpenid = target
    ? String(target.openid || '')
    : String((activity.organizer && activity.organizer.openid) || '')
  if (!toOpenid || toOpenid === user.openid) return
  const list = mock.notificationList()
  list.push({
    id: mockId('mock_notify'),
    toOpenid,
    type: target ? 'reply' : 'comment',
    // 发送者快照：openid 只落库用于清理，展示与下拉都只用昵称头像与活动 id
    fromOpenid: user.openid,
    fromNickName: user.nickName,
    fromAvatarColor: user.avatarColor,
    fromAvatarUrl: user.avatarUrl || '',
    fromAvatarText: user.avatarText,
    activityId: activity.id || activity._id || '',
    activityTitle: activity.title || '',
    commentId: comment.id,
    content: comment.content,
    read: false,
    createTime: comment.createTime,
  })
  mock.saveNotifications(list)
}

/** Mock 版文本送检：命中违规词视为不通，供昵称这类短文本复用 */
function mockTextRisky(content) {
  const value = String(content || '')
  if (!value) return false
  return MOCK_RISKY_WORDS.some((word) => value.indexOf(word) > -1)
}

/**
 * 活动二维码识别：与云端 lib/contentCheck.js 的 checkQrCode 同一套结论。
 * Mock 不做真实识别，默认视为「识别到微信群邀请码」，只有文件名带关键词时才模拟别的结论。
 */
function mockQrCodeCheck(file) {
  const value = String(file || '')
  const base = { kind: '', kindName: '', typeName: '', content: '', time: Date.now() }
  if (!value) {
    // 选填：没上传给 skipped，既不是「识别失败」也不算识别通过（与云端 lib/contentCheck.js 同一套结论）
    return Object.assign(base, { status: 'skipped', ok: false, message: '未上传活动二维码（选填，不影响发布）' })
  }
  if (value.indexOf(MOCK_QR_NO_CODE) > -1) {
    return Object.assign(base, { status: 'not-qrcode', ok: false, message: '这张图里没有识别到二维码' })
  }
  if (value.indexOf(MOCK_QR_NOT_WECHAT) > -1) {
    return Object.assign(base, {
      status: 'not-wechat',
      ok: false,
      typeName: 'QR_CODE',
      content: 'https://pay.example.com/mock',
      message: '识别到码，但不是微信群邀请码或个人微信二维码',
    })
  }
  if (value.indexOf(MOCK_QR_PERSONAL) > -1) {
    return Object.assign(base, {
      status: 'ok',
      ok: true,
      kind: 'personal',
      kindName: '个人微信二维码',
      typeName: 'QR_CODE',
      content: 'https://u.wechat.com/mockpersonal',
      message: '识别到个人微信二维码',
    })
  }
  return Object.assign(base, {
    status: 'ok',
    ok: true,
    kind: 'group',
    kindName: '微信群邀请码',
    typeName: 'QR_CODE',
    content: 'https://weixin.qq.com/g/mockgroup',
    message: '识别到微信群邀请链接',
  })
}

function mockMachineCheck(form) {
  const content = [form.title, form.location, form.desc].filter(Boolean).join('\n')
  const risky = MOCK_RISKY_WORDS.some((word) => content.indexOf(word) > -1)
  const review = MOCK_REVIEW_WORDS.some((word) => content.indexOf(word) > -1)
  const suggest = risky ? 'risky' : review ? 'review' : 'pass'
  return {
    blocked: risky,
    text: { suggest, label: risky ? 20001 : 0, traceId: '', time: Date.now(), failed: false },
    // Mock 模式没有云存储文件，图片检测恒为空
    images: [],
    qrcode: mockQrCodeCheck(form.groupQrCode),
    checkedAt: Date.now(),
  }
}

/**
 * 机审放行判定：与云端两个云函数里的 lib/autoAudit.js 同一套规则。
 * Mock 的封面 / 二维码是本机临时路径，没有可送检的图片，所以看文本结论 + 二维码识别结论；
 * 文本疑似（review）留在待审队列交给人工；二维码识别出「不是微信二维码」时直接驳回，见 mockQrReject。
 */
function mockAutoAudit(machine) {
  // 活动二维码选填：没上传（skipped）不拦放行，上传了才要求是微信二维码
  const qrcodeOk = machine.qrcode && (machine.qrcode.ok || machine.qrcode.status === 'skipped')
  if (machine.text.suggest !== 'pass' || machine.text.failed || !qrcodeOk) {
    return { auditStatus: 'pending', auditRemark: '', auditTime: 0, auditBy: '' }
  }
  return { auditStatus: 'approved', auditRemark: '', auditTime: Date.now(), auditBy: '内容安全检测' }
}

/** 识别到的不是微信二维码时的驳回原因，与云端 lib/contentCheck.js 的 QR_REJECT_REMARK 一致 */
const QR_REJECT_REMARK = '活动二维码上传有误，请重新上传微信群二维码或个人微信二维码'

/**
 * 二维码识别结论明确「不是微信二维码」：直接驳回，不进人工队列。
 * 接口异常 / 没结论（failed）不驳回，交给人工复核（与云端 qrRejectPatch 同一套规则）。
 */
function mockQrReject(machine) {
  const status = (machine && machine.qrcode && machine.qrcode.status) || ''
  if (status !== 'not-qrcode' && status !== 'not-wechat') return {}
  return { auditStatus: 'rejected', auditRemark: QR_REJECT_REMARK, auditTime: Date.now(), auditBy: '内容安全检测' }
}

/** 云开发模式：统一 action 路由 */
function callCloud(action, payload) {
  return new Promise((resolve, reject) => {
    wx.cloud.callFunction({
      name: 'activity',
      data: Object.assign({ action }, payload || {}),
      success: (res) => {
        const result = res && res.result
        if (result && result.code) {
          const err = new Error(result.message || '操作失败')
          err.code = result.code
          reject(err)
          return
        }
        resolve(result)
      },
      fail: (error) => {
        const err = new Error('网络异常，请稍后重试')
        err.code = 'NETWORK_ERROR'
        // 原始错误（errCode / errMsg）留着排查：能区分「网络不通」和「云开发不允许未登录访问」
        // 这类被云函数安全规则拦下的调用（见 README「分享到朋友圈（单页模式）」）
        err.raw = error
        reject(err)
      },
    })
  })
}

/** 审核云函数：失败结构与 activity 云函数保持一致 */
function callAdmin(action, payload) {
  return new Promise((resolve, reject) => {
    wx.cloud.callFunction({
      name: 'admin',
      data: Object.assign({ action }, payload || {}),
      success: (res) => {
        const result = res && res.result
        if (result && result.code) {
          const err = new Error(result.message || '操作失败')
          err.code = result.code
          reject(err)
          return
        }
        resolve(result)
      },
      fail: (error) => {
        const err = new Error('网络异常，请稍后重试')
        err.code = 'NETWORK_ERROR'
        err.raw = error
        reject(err)
      },
    })
  })
}

/* ------------------------------ Mock 实现 ------------------------------ */

const mockApi = {
  articles(params) {
    const query = params || {}
    const pageIndex = Math.max(0, Math.floor(Number(query.pageIndex) || 0))
    const pageSize = Math.min(50, Math.max(1, Math.floor(Number(query.pageSize) || 10)))
    const keyword = String(query.keyword || '').trim().toLowerCase()
    let list = mock
      .articleList()
      .filter((item) => item.status === 'published')
      .slice()
      .sort(
        (a, b) =>
          comparePinnedArticles(a, b) ||
          (Number(b.createTime) || 0) - (Number(a.createTime) || 0)
      )
    if (keyword) {
      list = list.filter((item) => {
        return articleSearchText(item).indexOf(keyword) > -1
      })
    }
    const total = list.length
    const start = pageIndex * pageSize
    return withDelay({
      list: list.slice(start, start + pageSize).map((item) => publicArticle(item, false)),
      total,
      hasMore: start + pageSize < total,
    })
  },

  articleDetail(id, options) {
    const article = mock.findArticle(id)
    if (!article || article.status !== 'published') return withDelay(null)
    let current = article
    if (options && options.countView) {
      const list = mock.articleList().map((item) => {
        if (item.id !== article.id && item._id !== article.id) return item
        current = Object.assign({}, item, { viewCount: Math.max(0, Number(item.viewCount) || 0) + 1 })
        return current
      })
      mock.saveArticleList(list)
    }
    return withDelay(publicArticle(current, true))
  },

  home(payload) {
    const city = (payload && payload.city) || ''
    // 首页只推荐未关闭的活动：已关闭的活动只在广场保留关闭当天
    const list = mock.cityFilter(mock.homeVisibleActivities(), city)
    const hotList = list
      .slice()
      .sort((a, b) => b.joinedCount - a.joinedCount)
      .slice(0, 6)
    const newestList = list
      .slice()
      .sort((a, b) => b.createTime - a.createTime)
      .slice(0, 3)
    return withDelay({
      banners: deepClone(mock.DEFAULT_BANNERS),
      hotList,
      newestList,
      organizerSlots: mock
        .homeOrganizerSlots()
        .filter((item) => item.found)
        .map((item) => {
          const member = mock.memberOf(item.user)
          delete member.openid
          return Object.assign(member, { slot: item.slot })
        }),
      empty: list.length === 0,
    })
  },

  organizer(hostSlot) {
    const slot = Math.floor(Number(hostSlot) || 0)
    const item = mock.homeOrganizerSlots().filter((row) => row.slot === slot && row.found)[0]
    if (!item) return withDelay(null)
    const member = mock.memberOf(item.user)
    const current = mock.currentUser()
    delete member.openid
    return withDelay(
      Object.assign(member, {
        slot,
        coverUrl: item.user.organizerCover || '',
        isOwner: !!current && current.openid === item.user.openid,
      })
    )
  },

  updateOrganizerCover(hostSlot, cover) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const slot = Math.floor(Number(hostSlot) || 0)
    if (slot <= 0) return fail('INVALID_PARAM', '主办方主页不存在')
    if (mock.homeOrganizerOpenidAt(slot) !== user.openid) {
      return fail('FORBIDDEN', '只能编辑自己的主办方主页')
    }
    const organizerCover = String(cover || '').trim()
    const merged = Object.assign({}, user, { organizerCover })
    setStorage(KEYS.user, merged)
    return withDelay({ coverUrl: organizerCover })
  },

  list(params) {
    const query = params || {}
    const pageIndex = query.pageIndex || 0
    const pageSize = query.pageSize || 10
    const sort = query.sort || 'time'
    const keyword = String(query.keyword || '').trim().toLowerCase()

    // 公开列表：审核中 / 未通过的活动不出现在广场；
    // 已关闭的活动只在关闭当天展示，第二天起从广场消失
    // 对外归一后再排序：集合时间已过、库里还没关闭的活动按「已关闭」处理，和云端一样沉底
    let list = mock
      .visibleActivities()
      .filter((item) => mock.squareVisible(item))
      .map((item) => expire.applyAutoClose(item))
    if (query.city) {
      list = mock.cityFilter(list, query.city)
    }
    if (query.type && query.type !== 'all') {
      list = list.filter((item) => activityHasType(item, query.type))
    }
    if (typeof query.weekday === 'number' && query.weekday >= 0) {
      list = list.filter((item) => item.startWeekday === query.weekday)
    }
    // date 传的是当天 00:00 的时间戳，云函数用同一口径做了范围查询
    if (query.date > 0) {
      const dayStart = Number(query.date)
      const dayEnd = dayStart + 86400000
      list = list.filter((item) => item.startTime >= dayStart && item.startTime < dayEnd)
    }
    if (keyword) {
      list = list.filter(
        (item) =>
          String(item.title).toLowerCase().indexOf(keyword) > -1 ||
          String(item.location).toLowerCase().indexOf(keyword) > -1 ||
          // 地址不展示，但要能被搜到，用户按「双流」这类关键词也能找到活动
          String(item.locationAddress || '').toLowerCase().indexOf(keyword) > -1
      )
    }
    if (Number(query.hostSlot) > 0) {
      const organizerOpenids = mock.homeOrganizerOpenidsAt(query.hostSlot)
      list = list.filter(
        (item) =>
          !!item.organizer && organizerOpenids.indexOf(item.organizer.openid) > -1
      )
    }

    // 已关闭的活动沉底：无论按哪个维度排序，都排在未关闭活动之后
    const closedLast = (a, b) => (a.status === 'closed' ? 1 : 0) - (b.status === 'closed' ? 1 : 0)
    if (sort === 'hot') {
      list.sort((a, b) => closedLast(a, b) || b.joinedCount - a.joinedCount)
    } else if (sort === 'latest') {
      list.sort((a, b) => closedLast(a, b) || b.createTime - a.createTime)
    } else {
      list.sort((a, b) => closedLast(a, b) || a.startTime - b.startTime)
    }

    const total = list.length
    const start = pageIndex * pageSize
    const pageList = list.slice(start, start + pageSize)
    return withDelay({
      list: pageList,
      hasMore: start + pageSize < total,
      total,
    })
  },

  detail(id, options) {
    const activity = mock.findActivity(id)
    if (!activity) return withDelay(null)
    const user = mock.currentUser()
    const isOrganizer = !!user && activity.organizer.openid === user.openid
    // 审核中 / 未通过的活动只有发起人自己能预览，其他人按「不存在」处理
    if (!audit.isApproved(activity) && !isOrganizer) return withDelay(null)
    const result = deepClone(activity)
    result.viewCount = Math.max(0, Number(result.viewCount) || 0)
    if (options && options.countView) {
      result.viewCount = mock.saveViewCount(activity.id, result.viewCount + 1)
    }
    // 过了展示期 / 集合时间的活动对外按「已关闭」下发（与云函数 publicActivity 同口径）
    expire.applyAutoClose(result)
    result.joined = !!user && result.joinedPeople.some((item) => item.openid === user.openid)
    result.isOrganizer = isOrganizer
    result.full = result.joinedCount >= result.maxPeople
    return withDelay(result)
  },

  /**
   * 线路词库：Mock 模式直接用内置词库（与云端 lines 集合同一份数据）。
   * 发布页只用它做标题匹配，返回整份列表即可。
   */
  lines() {
    return withDelay(deepClone(LINE_LIBRARY))
  },

  /**
   * 用户沉淀的线路强度：Mock 用本地缓存模拟云端 line_stats 集合，
   * 排序与对外结构（不返回原始样本）都跟云端 listLineStats 保持一致。
   */
  lineStats() {
    const list = mock
      .lineStatsList()
      .slice()
      .sort((a, b) => (Number(b.learnCount) || 0) - (Number(a.learnCount) || 0))
      .map(mock.publicLineStat)
    return withDelay(deepClone(list))
  },

  create(payload) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const form = (payload && payload.form) || {}
    if (Number(form.startTime) <= Date.now()) {
      return fail('INVALID_PARAM', '集合时间必须晚于当前时间')
    }
    const machine = mockMachineCheck(form)
    if (machine.blocked) return fail('CONTENT_RISKY', '内容未通过安全检测，请修改后重新提交')
    const audit = mockAutoAudit(machine)
    const reject = mockQrReject(machine)
    const id = mockId('mock_act')
    const activity = Object.assign(mockFormFields(form), {
      id,
      _id: id,
      joinedPeople: [],
      joinedCount: 0,
      viewCount: 0,
      organizer: mock.memberOf(user),
      createTime: Date.now(),
      status: 'recruiting',
      closeTime: 0,
      submitTime: Date.now(),
      machineCheck: { text: machine.text, images: machine.images, qrcode: machine.qrcode, checkedAt: machine.checkedAt },
      machineReview: machine.text.suggest === 'review',
      machinePending: false,
      miniQrCode: '',
      // 审核结论：二维码不通过直接驳回，其次机审通过直接放行，其余进人工队列（与云端同一套规则）
    }, audit, reject)
    const published = getStorage(KEYS.published, []) || []
    published.unshift(activity)
    setStorage(KEYS.published, published)
    // 发布成功顺带沉淀强度数据：与云端 create 里的 learnLineStat 同一时机、同一口径
    mock.learnLineStat(activity)
    return withDelay(activity)
  },

  /** 编辑：仅发起人可改，改动后重新进入审核（与云端 update 行为一致） */
  update(payload) {
    const params = payload || {}
    const id = params.id || ''
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const activity = mock.findActivity(id)
    if (!activity) return fail('NOT_FOUND', '活动不存在或已下架')
    if (activity.organizer.openid !== user.openid) return fail('FORBIDDEN', '仅发起人可修改')
    if (expire.isExpired(activity)) {
      return fail('ACTIVITY_EXPIRED', '活动发布已超过 7 天，已自动关闭，无法修改，请重新发布')
    }

    const machine = mockMachineCheck(params.form || {})
    if (machine.blocked) return fail('CONTENT_RISKY', '内容未通过安全检测，请修改后重新提交')

    const audit = mockAutoAudit(machine)
    const reject = mockQrReject(machine)
    const patch = Object.assign(mockFormFields(params.form || {}), {
      submitTime: Date.now(),
      machineCheck: { text: machine.text, images: machine.images, qrcode: machine.qrcode, checkedAt: machine.checkedAt },
      machineReview: machine.text.suggest === 'review',
      machinePending: false,
    }, audit, reject)
    const published = getStorage(KEYS.published, []) || []
    const index = published.findIndex((item) => item.id === id)
    if (index > -1) {
      published[index] = Object.assign({}, published[index], patch)
      setStorage(KEYS.published, published)
      // 编辑也是一次「用户确认过的强度数据」，与云端 update 一样重新沉淀一条
      mock.learnLineStat(published[index])
    }
    // 审核结果存在独立的覆盖表里，重提时同步覆盖掉上一次的审核结论（机审通过则直接放行）
    mock.saveAudit(id, Object.assign({ submitTime: Date.now() }, audit, reject))
    return withDelay(deepClone(mock.findActivity(id)))
  },

  join(id) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const activity = mock.findActivity(id)
    if (!activity) return fail('NOT_FOUND', '活动不存在或已下架')
    if (!audit.isApproved(activity)) return fail('AUDIT_PENDING', '活动审核通过后才能报名')
    if (expire.isExpired(activity)) {
      return fail('ACTIVITY_EXPIRED', '活动发布已超过 7 天，已自动关闭，无法报名')
    }
    if (expire.isPastStart(activity)) {
      return fail('ACTIVITY_STARTED', '活动集合时间已过，已自动关闭，无法报名')
    }
    if (activity.status === 'closed') return fail('ACTIVITY_CLOSED', '活动已关闭，无法报名')
    const already = activity.joinedPeople.some((item) => item.openid === user.openid)
    if (already) return withDelay(deepClone(activity))
    if (activity.joinedCount >= activity.maxPeople) return fail('ACTIVITY_FULL', '活动已满员')

    const joinMap = getStorage(mock.MOCK_JOIN_MAP, {}) || {}
    const members = (joinMap[id] || []).concat([mock.memberOf(user)])
    joinMap[id] = members
    setStorage(mock.MOCK_JOIN_MAP, joinMap)

    const joined = getStorage(KEYS.joined, []) || []
    if (joined.indexOf(id) === -1) {
      joined.push(id)
      setStorage(KEYS.joined, joined)
    }
    const updated = mock.findActivity(id)
    updated.joined = true
    return withDelay(deepClone(updated))
  },

  quit(id) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const joinMap = getStorage(mock.MOCK_JOIN_MAP, {}) || {}
    const members = joinMap[id] || []
    joinMap[id] = members.filter((item) => item.openid !== user.openid)
    setStorage(mock.MOCK_JOIN_MAP, joinMap)

    const joined = (getStorage(KEYS.joined, []) || []).filter((item) => item !== id)
    setStorage(KEYS.joined, joined)

    // 发起人自己报名后退出，同样需要清理基础数据里的记录
    const published = getStorage(KEYS.published, []) || []
    const index = published.findIndex((item) => item.id === id)
    if (index > -1) {
      published[index].joinedPeople = (published[index].joinedPeople || []).filter(
        (item) => item.openid !== user.openid
      )
      published[index].joinedCount = published[index].joinedPeople.length
      setStorage(KEYS.published, published)
    }
    const updated = mock.findActivity(id)
    if (updated) updated.joined = false
    return withDelay(deepClone(updated))
  },

  toggle(id) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const activity = mock.findActivity(id)
    if (!activity) return fail('NOT_FOUND', '活动不存在或已下架')
    if (activity.organizer.openid !== user.openid) return fail('FORBIDDEN', '仅发起人可操作')
    if (!audit.isApproved(activity)) return fail('AUDIT_PENDING', '活动审核通过后才能开启或关闭')
    if (expire.isExpired(activity)) {
      return fail('ACTIVITY_EXPIRED', '活动发布已超过 7 天，已自动关闭，无法重新打开')
    }
    if (expire.isPastStart(activity)) {
      return fail('ACTIVITY_STARTED', '活动集合时间已过，已自动关闭，无法重新打开')
    }
    const nextStatus = activity.status === 'closed' ? 'recruiting' : 'closed'
    // 关闭时记录关闭时间，广场据此只保留关闭当天；重新打开时归零
    const nextCloseTime = nextStatus === 'closed' ? Date.now() : 0

    const published = getStorage(KEYS.published, []) || []
    const index = published.findIndex((item) => item.id === id)
    if (index > -1) {
      published[index].status = nextStatus
      published[index].closeTime = nextCloseTime
      setStorage(KEYS.published, published)
    }
    mock.saveStatus(id, { status: nextStatus, closeTime: nextCloseTime })

    const updated = mock.findActivity(id)
    updated.status = nextStatus
    updated.closeTime = nextCloseTime
    return withDelay(deepClone(updated))
  },

  mine(kind) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    if (kind === 'published') {
      const list = mock
        .allActivities()
        .filter((item) => item.organizer.openid === user.openid)
        .sort((a, b) => b.createTime - a.createTime)
      return withDelay(list.map((item) => expire.applyAutoClose(item)))
    }
    const joinedIds = getStorage(KEYS.joined, []) || []
    const list = mock
      .allActivities()
      .filter((item) => joinedIds.indexOf(item.id) > -1)
      .sort((a, b) => a.startTime - b.startTime)
    return withDelay(list.map((item) => expire.applyAutoClose(item)))
  },

  user() {
    return withDelay(mock.currentUser())
  },

  login(payload) {
    const params = payload || {}
    const phone = String(params.phone || '').trim()
    if (!/^1\d{10}$/.test(phone)) return fail('PHONE_REQUIRED', '请先绑定手机号后登录')
    const existed = getStorage(KEYS.user, null)
    if (existed && existed.openid) {
      // 历史版本用手机号掩码当默认昵称（等于把手机号前后各 4 位公开给其他用户），
      // 更早的版本用微信默认的「微信用户 / 微信用户 + 编号」，两类都不是用户自己起的名字，这里就地纠正
      const legacyNick =
        /^\d{3}\*{4}\d{4}$/.test(existed.nickName || '') || isDefaultNick(existed.nickName)
      const merged = Object.assign({}, existed, {
        phone,
      })
      if (legacyNick) {
        merged.nickName = randomNickName()
        merged.avatarText = merged.nickName.slice(0, 1)
      }
      setStorage(KEYS.user, merged)
      return withDelay(merged)
    }
    const counter = (getStorage(KEYS.userCounter, 0) || 0) + 1
    setStorage(KEYS.userCounter, counter)
    // 昵称对外可见（活动卡片、报名名单），不能放手机号（哪怕是掩码），
    // 随机生成一个户外调性的昵称（与云端 login 同一份口径，见 utils/nickname.js）
    const nickName = randomNickName()
    const user = {
      openid: `mock_openid_${counter}`,
      userId: counter,
      nickName,
      avatarUrl: '',
      avatarColor: avatarColorOf(counter),
      avatarText: nickName.slice(0, 1),
      phone,
      bio: '',
      createTime: Date.now(),
    }
    setStorage(KEYS.user, user)
    return withDelay(user)
  },

  updateUser(payload) {
    const userInfo = (payload && payload.userInfo) || {}
    const existed = getStorage(KEYS.user, null)
    if (!existed) return fail('UNAUTHORIZED', '请先登录')
    // 昵称会展示在活动卡片与报名名单里（对外可见的 UGC），云端同样先过内容安全再写库
    if (mockTextRisky(userInfo.nickName)) return fail('CONTENT_RISKY', '昵称包含违规内容，请修改后重试')
    // 手机号只能由手机号授权登录写入，资料编辑不接受该字段（与云端 updateUser 一致）
    const safeInfo = Object.assign({}, userInfo)
    delete safeInfo.phone
    const merged = Object.assign({}, existed, safeInfo)
    if (merged.nickName) {
      merged.avatarText = merged.avatarText || merged.nickName.slice(0, 1)
    }
    setStorage(KEYS.user, merged)

    // 同步已发布活动的发起人快照
    const published = getStorage(KEYS.published, []) || []
    let changed = false
    published.forEach((item) => {
      if (item.organizer && item.organizer.openid === merged.openid) {
        item.organizer = mock.memberOf(merged)
        changed = true
      }
    })
    if (changed) setStorage(KEYS.published, published)

    // 同步我已报名活动中的成员快照
    const joinMap = getStorage(mock.MOCK_JOIN_MAP, {}) || {}
    let joinChanged = false
    Object.keys(joinMap).forEach((key) => {
      joinMap[key] = (joinMap[key] || []).map((member) => {
        if (member.openid === merged.openid) {
          joinChanged = true
          return mock.memberOf(merged)
        }
        return member
      })
    })
    if (joinChanged) setStorage(mock.MOCK_JOIN_MAP, joinMap)
    return withDelay(merged)
  },

  qrcode(id) {
    const activity = mock.findActivity(id)
    if (!activity) return fail('NOT_FOUND', '活动不存在或已下架')
    return withDelay({ fileID: activity.miniQrCode || '' })
  },

  /** 活动二维码文字识别：Mock 不做真实 OCR，只有文件名带 ocrtext 时给一段示例文字 */
  ocrQr(fileID) {
    const value = String(fileID || '')
    if (value.indexOf(MOCK_QR_TEXT_FLAG) === -1) {
      return withDelay({ status: 'empty', ok: false, text: '', length: 0, message: '没有识别到可用的文字' })
    }
    return withDelay({
      status: 'ok',
      ok: true,
      text: MOCK_QR_OCR_TEXT,
      length: MOCK_QR_OCR_TEXT.length,
      message: '识别到图片文字',
    })
  },

  feedback(payload) {
    const content = String((payload && payload.content) || '').slice(0, 1000)
    // 反馈不公开展示，但仍是用户提交的文本；与云端 feedback 一致先过内容安全
    if (mockTextRisky(content)) return fail('CONTENT_RISKY', '反馈内容包含违规内容，请修改后重试')
    const user = mock.currentUser()
    const record = {
      id: mockId('mock_fb'),
      kind: 'feedback',
      openid: (user && user.openid) || '',
      nickName: (user && user.nickName) || '未登录用户',
      avatarUrl: (user && user.avatarUrl) || '',
      content,
      createTime: Date.now(),
      status: 'pending',
    }
    const list = getStorage(KEYS.feedback, []) || []
    list.unshift(record)
    setStorage(KEYS.feedback, list)
    return withDelay({ id: record.id, createTime: record.createTime })
  },

  /**
   * 举报活动：Mock 与云端一样把记录写进反馈列表（`kind: 'report'`），
   * 本地也能看到入口产出的内容；注销账号时会随反馈一起清掉。
   */
  report(activityId, reason, commentId) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const id = String(activityId || '')
    if (!id) return fail('NOT_FOUND', '活动不存在或已下架')
    if (REPORT_REASONS.indexOf(String(reason || '')) === -1) return fail('INVALID_PARAM', '请选择举报原因')
    const activity = mock.findActivity(id)
    if (!activity) return fail('NOT_FOUND', '活动不存在或已下架')
    // 传了 commentId 就是举报活动里的某条留言，记录里带上留言 id 与内容快照供运营复核
    const targetCommentId = String(commentId || '')
    let targetComment = null
    if (targetCommentId) {
      targetComment =
        mock
          .commentList(id)
          .filter((item) => (item.id === targetCommentId || item._id === targetCommentId) && item.status !== MOCK_COMMENT_REMOVED)[0] || null
      if (!targetComment) return fail('NOT_FOUND', '留言不存在或已删除')
    }
    const record = {
      id: mockId('mock_report'),
      kind: 'report',
      target: targetComment ? 'comment' : 'activity',
      activityId: id,
      title: activity.title || '',
      organizerOpenid: (activity.organizer && activity.organizer.openid) || '',
      commentId: targetComment ? targetCommentId : '',
      commentContent: targetComment ? targetComment.content || '' : '',
      reason: String(reason),
      openid: user.openid,
      nickName: user.nickName || '',
      status: 'pending',
      createTime: Date.now(),
    }
    const list = getStorage(KEYS.feedback, []) || []
    list.unshift(record)
    setStorage(KEYS.feedback, list)
    return withDelay({ id: record.id, status: record.status, createTime: record.createTime })
  },

  /* ------------------------- 活动留言（仅参与者可见） ------------------------- */
  // 与云端 activity 云函数的 comments / comment / commentRemove 一一对应：
  // 只有发起人与已报名的人能看能发，退出活动后失去访问，删除是保留原文的软删除。

  comments(id) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const activity = mock.findActivity(id)
    if (!activity) return fail('NOT_FOUND', '活动不存在或已下架')
    if (!mockIsParticipant(activity, user.openid)) return fail('FORBIDDEN', '加入活动后才能查看留言')
    const canRemoveAll = mockIsOrganizer(activity, user.openid)
    const list = mock
      .commentList(id)
      .filter((item) => item.status !== MOCK_COMMENT_REMOVED)
      .sort((a, b) => (a.createTime || 0) - (b.createTime || 0))
      .map((item) => mockPublicComment(item, user.openid, canRemoveAll))
    return withDelay({ list })
  },

  comment(id, content, replyToId) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const activity = mock.findActivity(id)
    if (!activity) return fail('NOT_FOUND', '活动不存在或已下架')
    if (!mockIsParticipant(activity, user.openid)) return fail('FORBIDDEN', '加入活动后才能留言')
    const value = String(content === undefined || content === null ? '' : content)
      .trim()
      .slice(0, MOCK_COMMENT_MAX)
    if (!value) return fail('INVALID_PARAM', '请填写留言内容')
    if (mockTextRisky(value)) return fail('CONTENT_RISKY', '留言包含违规内容，请修改后重试')

    // 回复：只允许回复同一活动里未删除的留言，并记下它所属的一级留言（与云端同一套规则）
    const targetId = String(replyToId || '')
    let target = null
    if (targetId) {
      target =
        mock
          .commentList(id)
          .filter((item) => (item.id === targetId || item._id === targetId) && item.status !== MOCK_COMMENT_REMOVED)[0] ||
        null
      if (!target) return fail('NOT_FOUND', '要回复的留言不存在或已删除')
    }
    const targetKey = target ? String(target.id || target._id) : ''

    const record = Object.assign(mock.memberOf(user), {
      id: mockId('mock_comment'),
      activityId: id,
      content: value,
      createTime: Date.now(),
      status: 'visible',
      parentId: target ? String(target.parentId || targetKey) : '',
      replyToId: targetKey,
      replyToName: target ? String(target.nickName || '微信用户') : '',
    })
    const list = mock.commentList(id)
    list.push(record)
    mock.saveComments(id, list)
    mockNotifyForComment(activity, record, user, target)
    return withDelay(mockPublicComment(record, user.openid, false))
  },

  commentRemove(id, commentId) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const activity = mock.findActivity(id)
    if (!activity) return fail('NOT_FOUND', '活动不存在或已下架')
    const targetId = String(commentId || '')
    if (!targetId) return fail('INVALID_PARAM', '请选择要删除的留言')
    const list = mock.commentList(id)
    const index = list.findIndex(
      (item) => (item.id === targetId || item._id === targetId) && item.status !== MOCK_COMMENT_REMOVED
    )
    if (index === -1) return fail('NOT_FOUND', '留言不存在或已删除')
    const target = list[index]
    const isAuthor = target.openid === user.openid
    const isOrganizer = mockIsOrganizer(activity, user.openid)
    if (!isAuthor && !isOrganizer) return fail('FORBIDDEN', '只能删除自己的留言')

    list[index] = Object.assign({}, target, {
      status: MOCK_COMMENT_REMOVED,
      removedBy: user.openid,
      removeTime: Date.now(),
    })
    mock.saveComments(id, list)
    return withDelay({ id: targetId, removed: true })
  },

  /* ------------------------- 站内通知（新留言 / 回复） ------------------------- */
  // 与云端 activity 云函数的 notifications / notificationUnread / notificationRead /
  // notificationReadAll 一一对应：新留言通知发起人、回复通知被回复人。

  notifications() {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const list = mock
      .notificationList()
      .filter((item) => item.toOpenid === user.openid)
      .sort((a, b) => (b.createTime || 0) - (a.createTime || 0))
    return withDelay({
      list: list.map(mockPublicNotification),
      unreadCount: list.filter((item) => !item.read).length,
    })
  },

  notificationUnread() {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const count = mock
      .notificationList()
      .filter((item) => item.toOpenid === user.openid && !item.read).length
    return withDelay({ count })
  },

  notificationRead(id) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const targetId = String(id || '')
    if (!targetId) return fail('INVALID_PARAM', '请选择要读的消息')
    const list = mock.notificationList()
    const index = list.findIndex((item) => item.id === targetId)
    if (index === -1) return fail('NOT_FOUND', '消息不存在')
    if (list[index].toOpenid !== user.openid) return fail('FORBIDDEN', '只能操作自己的消息')
    list[index] = Object.assign({}, list[index], { read: true })
    mock.saveNotifications(list)
    return withDelay({ id: targetId, read: true })
  },

  notificationReadAll() {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const list = mock
      .notificationList()
      .map((item) => (item.toOpenid === user.openid ? Object.assign({}, item, { read: true }) : item))
    mock.saveNotifications(list)
    return withDelay({ ok: true })
  },

  /** Mock 的封面 / 二维码是本机临时路径，没有云存储文件需要换临时链接 */
  media() {
    return withDelay({})
  },

  /**
   * 注销账号（Mock）：本地数据就是全部数据，一次性清空。
   * 与云端同一套口径：账号、我发布的、我报名的、我提交的反馈全部删除，
   * 别人活动报名名单里的自己也要摘掉，否则会留下一个点不进去的成员。
   */
  deleteAccount() {
    const user = getStorage(KEYS.user, null)
    if (!user || !user.openid) return fail('UNAUTHORIZED', '请先登录')

    const published = getStorage(KEYS.published, []) || []
    const publishedIds = published.map((item) => item.id)

    removeStorage(KEYS.user)
    removeStorage(KEYS.published)
    removeStorage(KEYS.joined)
    removeStorage(KEYS.feedback)
    removeStorage(KEYS.lastPhone)

    // 我发布活动的本地状态 / 审核覆盖一起清掉，避免残留数据覆盖到同 id 的活动
    const statusMap = getStorage(mock.MOCK_STATUS_MAP, {}) || {}
    const auditMap = getStorage(mock.MOCK_AUDIT_MAP, {}) || {}
    publishedIds.forEach((id) => {
      delete statusMap[id]
      delete auditMap[id]
    })
    setStorage(mock.MOCK_STATUS_MAP, statusMap)
    setStorage(mock.MOCK_AUDIT_MAP, auditMap)

    const joinMap = getStorage(mock.MOCK_JOIN_MAP, {}) || {}
    let joins = 0
    Object.keys(joinMap).forEach((id) => {
      const before = joinMap[id] || []
      const after = before.filter((member) => member.openid !== user.openid)
      if (after.length === before.length) return
      joinMap[id] = after
      joins += 1
    })
    setStorage(mock.MOCK_JOIN_MAP, joinMap)

    // 留言同样是用户产生的内容：自己发的全删，自己在别人活动下的记录一并清掉，
    // 自己发布的活动被删后，别人在那些活动里的留言也失去入口，跟着一起清
    const commentMap = getStorage(mock.MOCK_COMMENT_MAP, {}) || {}
    let commentsRemoved = 0
    Object.keys(commentMap).forEach((activityId) => {
      const before = commentMap[activityId] || []
      const after = before.filter(
        (item) => item.openid !== user.openid && publishedIds.indexOf(activityId) === -1
      )
      if (after.length === before.length) return
      commentsRemoved += before.length - after.length
      commentMap[activityId] = after
    })
    setStorage(mock.MOCK_COMMENT_MAP, commentMap)

    // 站内通知同样是用户数据：发给他的、他发出的，以及被删活动下的通知一并清掉
    const notifyList = mock.notificationList()
    const keptNotify = notifyList.filter(
      (item) =>
        item.toOpenid !== user.openid &&
        item.fromOpenid !== user.openid &&
        publishedIds.indexOf(item.activityId) === -1
    )
    const notificationsRemoved = notifyList.length - keptNotify.length
    mock.saveNotifications(keptNotify)

    return withDelay({
      ok: true,
      activities: published.length,
      joins,
      comments: commentsRemoved,
      notifications: notificationsRemoved,
    })
  },

  /* ------------------------- 本地审核（仅 Mock 模式） ------------------------- */
  // Mock 模式下把当前登录用户当作审核人，方便本地把审核链路完整跑通。
  // 云端权限判断在 cloudfunctions/admin 里，与这里互不影响。

  adminWhoami() {
    const user = mock.currentUser()
    return withDelay({ openid: (user && user.openid) || '', isAdmin: !!user, name: '本地调试管理员' })
  },

  adminArticles(params) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const query = params || {}
    const pageIndex = Math.max(0, Math.floor(Number(query.pageIndex) || 0))
    const pageSize = Math.min(50, Math.max(1, Math.floor(Number(query.pageSize) || 20)))
    const keyword = String(query.keyword || '').trim().toLowerCase()
    let list = mock
      .articleList()
      .slice()
      .sort(
        (a, b) =>
          comparePinnedArticles(a, b) ||
          (Number(b.updateTime || b.createTime) || 0) -
            (Number(a.updateTime || a.createTime) || 0)
      )
    if (keyword) {
      list = list.filter(
        (item) =>
          String(item.title || '').toLowerCase().indexOf(keyword) > -1 ||
          String(item.summary || '').toLowerCase().indexOf(keyword) > -1
      )
    }
    const total = list.length
    const start = pageIndex * pageSize
    return withDelay({
      list: list.slice(start, start + pageSize).map((item) => publicArticle(item, true, false)),
      total,
      hasMore: start + pageSize < total,
    })
  },

  adminArticleDetail(id) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const article = mock.findArticle(id)
    return withDelay(publicArticle(article, true))
  },

  adminArticleSave(payload) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const params = payload || {}
    const form = mockArticleFields(params.form || {})
    if (!form.title) return fail('INVALID_PARAM', '请填写资讯标题')
    if (!form.content) return fail('INVALID_PARAM', '请填写资讯正文')
    const id = String(params.id || '')
    const now = Date.now()
    const list = mock.articleList()
    const index = id ? list.findIndex((item) => item.id === id || item._id === id) : -1
    if (id && index === -1) return fail('NOT_FOUND', '资讯不存在')
    if (index === -1) {
      const created = Object.assign(
        {
          id: mockId('mock_article'),
          status: 'published',
          isPinned: false,
          pinTime: 0,
          viewCount: 0,
          author: mock.memberOf(user),
          adminOpenid: user.openid,
          createTime: now,
          updateTime: now,
        },
        form
      )
      created._id = created.id
      list.unshift(created)
      mock.saveArticleList(list)
      return withDelay(publicArticle(created, true))
    }
    const updated = Object.assign({}, list[index], form, {
      updateTime: now,
      status: 'published',
    })
    list[index] = updated
    mock.saveArticleList(list)
    return withDelay(publicArticle(updated, true))
  },

  adminArticlePin(id, pinned) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const target = String(id || '')
    if (!target) return fail('INVALID_PARAM', '请选择要操作的资讯')
    const list = mock.articleList()
    const index = list.findIndex((item) => item.id === target || item._id === target)
    if (index === -1) return fail('NOT_FOUND', '资讯不存在')
    const current = list[index]
    const nextPinned = pinned === true
    const pinTime = nextPinned
      ? current.isPinned === true && Number(current.pinTime) > 0
        ? Number(current.pinTime)
        : Date.now()
      : 0
    const updated = Object.assign({}, current, { isPinned: nextPinned, pinTime })
    list[index] = updated
    mock.saveArticleList(list)
    return withDelay(publicArticle(updated, true))
  },

  adminArticleDelete(id) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const target = String(id || '')
    if (!target) return fail('INVALID_PARAM', '请选择要删除的资讯')
    const list = mock.articleList()
    const next = list.filter((item) => item.id !== target && item._id !== target)
    if (next.length === list.length) return fail('NOT_FOUND', '资讯不存在')
    mock.saveArticleList(next)
    return withDelay({ id: target, removed: true })
  },

  adminArticleImport() {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    return fail('MOCK_UNSUPPORTED', '本地调试模式不支持抓取公众号，请部署云函数后使用')
  },

  adminHomeOrganizers() {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    return withDelay({
      slots: mock.homeOrganizerSlots().map((item) => {
        const member = item.user ? mock.memberOf(item.user) : null
        return {
          slot: item.slot,
          userId: item.userId || 0,
          linkedUserIds: item.linkedUserIds || [],
          linkedAccounts: (item.linkedUserIds || []).map((linkedUserId) => {
            const linked = mock.userByUserId(linkedUserId)
            const linkedMember = linked ? mock.memberOf(linked) : null
            return {
              userId: linkedUserId,
              found: !!linkedMember,
              nickName: (linkedMember && linkedMember.nickName) || '',
            }
          }),
          found: item.found,
          nickName: (member && member.nickName) || '',
          avatarUrl: (member && member.avatarUrl) || '',
          avatarColor: (member && member.avatarColor) || '#4ECDC4',
          avatarText: (member && member.avatarText) || '待',
        }
      }),
    })
  },

  adminSaveHomeOrganizers(params) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const payload = Array.isArray(params) ? { userIds: params, linkedUserIds: [] } : params || {}
    const source = Array.isArray(payload.userIds) ? payload.userIds : []
    const invalid = source
      .slice(0, 10)
      .map((value) => String(value === undefined || value === null ? '' : value).trim())
      .filter((value) => value && (!/^\d+$/.test(value) || Number(value) <= 0))
    if (invalid.length) return fail('INVALID_PARAM', '用户 ID 必须是正整数')
    const values = source.slice(0, 10).map((value) => {
      const parsed = Number(value)
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
    })
    const linkedSlotsSource = Array.isArray(payload.linkedUserIds) ? payload.linkedUserIds : []
    const linkedSlots = []
    for (let i = 0; i < 10; i += 1) {
      const slot = Array.isArray(linkedSlotsSource[i]) ? linkedSlotsSource[i] : []
      const clean = slot
        .map((value) => String(value === undefined || value === null ? '' : value).trim())
        .filter(Boolean)
      if (clean.length > 5) return fail('INVALID_PARAM', `坑位 ${i + 1} 最多关联 5 个账号`)
      const invalidLinked = clean.filter((value) => !/^\d+$/.test(value) || Number(value) <= 0)
      if (invalidLinked.length) return fail('INVALID_PARAM', '关联账号 ID 必须是正整数')
      if (clean.length && !values[i]) {
        return fail('INVALID_PARAM', `坑位 ${i + 1} 请先填写主账号`)
      }
      linkedSlots[i] = clean.map((value) => Number(value))
    }

    const all = values.filter(Boolean).concat(
      linkedSlots.reduce((list, slot) => list.concat(slot), [])
    )
    if (new Set(all).size !== all.length) {
      return fail('INVALID_PARAM', '同一个用户不能重复配置到多个账号位置')
    }
    const missing = all.filter((userId) => !mock.userByUserId(userId))
    if (missing.length) return fail('NOT_FOUND', '存在找不到的用户 ID，请检查后重试')
    mock.saveHomeOrganizerConfig({ userIds: values, linkedUserIds: linkedSlots })
    return this.adminHomeOrganizers()
  },

  adminList(params) {
    const query = params || {}
    const status = query.status || 'pending'
    const pageIndex = Math.max(0, query.pageIndex || 0)
    const pageSize = Math.max(1, query.pageSize || 20)
    const keyword = String(query.keyword || '').trim().toLowerCase()
    const all = mock.allActivities()

    let list = all.filter((item) => status === 'all' || audit.auditStatusOf(item) === status)
    if (keyword) {
      list = list.filter((item) => {
        const organizer = item.organizer || {}
        return (
          String(item.title || '').toLowerCase().indexOf(keyword) > -1 ||
          String(item.location || '').toLowerCase().indexOf(keyword) > -1 ||
          String(item.locationAddress || '').toLowerCase().indexOf(keyword) > -1 ||
          String(organizer.nickName || '').toLowerCase().indexOf(keyword) > -1
        )
      })
    }
    // 与云端一致：待审队列按提交审核时间倒序，编辑重提会重新排到最前
    list = list.slice().sort((a, b) => (b.submitTime || b.createTime) - (a.submitTime || a.createTime))

    const countOf = (value) => all.filter((item) => audit.auditStatusOf(item) === value).length
    const total = list.length
    const start = pageIndex * pageSize
    return withDelay({
      list: list.slice(start, start + pageSize),
      total,
      hasMore: start + pageSize < total,
      stats: {
        pending: countOf('pending'),
        approved: countOf('approved'),
        rejected: countOf('rejected'),
        total: all.length,
      },
      // Mock 的封面是本机临时路径，没有云存储文件需要换临时链接，保持与云端同结构
      media: {},
    })
  },

  adminDetail(id) {
    const activity = mock.findActivity(id)
    if (!activity) return withDelay(null)
    return withDelay(Object.assign(deepClone(activity), { media: {} }))
  },

  adminApprove(id) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const activity = mock.findActivity(id)
    if (!activity) return fail('NOT_FOUND', '活动不存在')
    const auditTime = Date.now()
    mock.saveAudit(id, { auditStatus: 'approved', auditRemark: '', auditTime, auditBy: '本地调试管理员' })
    return withDelay({ id, auditStatus: 'approved', auditTime })
  },

  adminReject(id, remark) {
    const user = mock.currentUser()
    if (!user) return fail('UNAUTHORIZED', '请先登录')
    const reason = String(remark || '').trim()
    if (!reason) return fail('INVALID_PARAM', '请填写驳回原因')
    const activity = mock.findActivity(id)
    if (!activity) return fail('NOT_FOUND', '活动不存在')
    const auditTime = Date.now()
    mock.saveAudit(id, {
      auditStatus: 'rejected',
      auditRemark: reason.slice(0, 200),
      auditTime,
      auditBy: '本地调试管理员',
    })
    return withDelay({ id, auditStatus: 'rejected', auditRemark: reason.slice(0, 200), auditTime })
  },
}

/* ---------------------------- 云开发实现（M5） ---------------------------- */

const cloudApi = {
  articles(params) {
    return callCloud('articles', params)
  },

  articleDetail(id, options) {
    return callCloud('articleDetail', { id, countView: !!(options && options.countView) })
  },

  home(payload) {
    return callCloud('home', payload)
  },
  organizer(hostSlot) {
    return callCloud('organizer', { hostSlot: Number(hostSlot) || 0 })
  },
  updateOrganizerCover(hostSlot, cover) {
    return callCloud('updateOrganizerCover', {
      hostSlot: Number(hostSlot) || 0,
      cover: String(cover || ''),
    })
  },
  list(params) {
    return callCloud('list', params)
  },
  detail(id, options) {
    return callCloud('detail', { id, countView: !!(options && options.countView) })
  },
  /**
   * 线路词库（数据库 lines 集合）。云端读不到集合 / 集合为空时自己会回退到内置词库；
   * 这里再兜一层网络异常：拿不到就继续用前端内置的那份，标题匹配不能因为一次网络抖动失效。
   */
  lines() {
    return callCloud('lines', {})
      .then((res) => (res && res.list && res.list.length ? res.list : deepClone(LINE_LIBRARY)))
      .catch(() => deepClone(LINE_LIBRARY))
  },
  /**
   * 用户沉淀的线路强度（数据库 line_stats 集合）。集合还没建 / 还没人沉淀时返回空数组，
   * 发布页按「只有词库这一路数据源」处理（少一路数据源只是少填几个字段，不拦发布）；
   * 网络异常时返回 null，与「云端就是空的」区分开，页面据此保留手上的那份缓存。
   */
  lineStats() {
    return callCloud('lineStats', {})
      .then((res) => (res && res.list) || [])
      .catch(() => null)
  },
  create(payload) {
    return callCloud('create', payload)
  },
  update(payload) {
    return callCloud('update', payload)
  },
  join(id) {
    return callCloud('join', { id })
  },
  quit(id) {
    return callCloud('quit', { id })
  },
  toggle(id) {
    return callCloud('toggle', { id })
  },
  mine(kind) {
    return callCloud('mine', { kind })
  },
  user() {
    return callCloud('user', {})
  },
  login(payload) {
    return callCloud('login', payload)
  },
  updateUser(payload) {
    return callCloud('updateUser', payload)
  },
  qrcode(id) {
    return callCloud('qrcode', { id })
  },
  /** 活动二维码图片文字识别：发布页选图后回填活动介绍 */
  ocrQr(fileID) {
    return callCloud('ocrQr', { fileID })
  },
  feedback(payload) {
    return callCloud('feedback', payload)
  },
  /** 举报活动：云端与意见反馈同集合（kind: 'report'），供运营复核 */
  report(id, reason, commentId) {
    return callCloud('report', { id, reason, commentId: commentId || '' })
  },

  comments(id) {
    return callCloud('comments', { id })
  },

  /** 留言；传 replyToId 即回复某条留言（见云端 addComment） */
  comment(id, content, replyToId) {
    return callCloud('comment', { id, content, replyToId: replyToId || '' })
  },

  commentRemove(id, commentId) {
    return callCloud('commentRemove', { id, commentId })
  },

  /** 我的站内通知列表（含未读数）：新留言通知发起人、回复通知被回复人 */
  notifications() {
    return callCloud('notifications', {})
  },

  /** 未读数：只给「我的」上的红点用 */
  notificationUnread() {
    return callCloud('notificationUnread', {})
  },

  notificationRead(id) {
    return callCloud('notificationRead', { id })
  },

  notificationReadAll() {
    return callCloud('notificationReadAll', {})
  },

  /** 注销账号：云端会删除账号、其发布的活动（含云存储文件）、报名记录与反馈 */
  deleteAccount() {
    return callCloud('deleteAccount', {})
  },
  /**
   * fileID -> 临时 https 地址。临时链接默认 2 小时过期，
   * 前台图片加载失败时用它按 fileID 重取一次。
   */
  media(fileIDs) {
    return callCloud('media', { fileIDs: fileIDs || [] }).then((res) => (res && res.media) || {})
  },
  adminWhoami() {
    return callAdmin('whoami', {})
  },
  adminArticles(params) {
    return callAdmin('articles', params)
  },
  adminArticleDetail(id) {
    return callAdmin('articleDetail', { id })
  },
  adminArticleSave(payload) {
    return callAdmin('articleSave', payload)
  },
  adminArticlePin(id, pinned) {
    return callAdmin('articlePin', { id, pinned: pinned === true })
  },
  adminArticleDelete(id) {
    return callAdmin('articleDelete', { id })
  },
  adminArticleImport(url) {
    return callAdmin('articleImport', { url })
  },
  adminHomeOrganizers() {
    return callAdmin('organizers', {})
  },
  adminSaveHomeOrganizers(payload) {
    const params = Array.isArray(payload) ? { userIds: payload } : payload || {}
    return callAdmin('saveOrganizers', {
      userIds: params.userIds || [],
      linkedUserIds: params.linkedUserIds || [],
    })
  },
  adminList(params) {
    return callAdmin('list', params)
  },
  adminDetail(id) {
    return callAdmin('detail', { id })
  },
  adminApprove(id) {
    return callAdmin('approve', { id })
  },
  adminReject(id, remark) {
    return callAdmin('reject', { id, remark })
  },
  adminLogs(params) {
    return callAdmin('logs', params)
  },
  adminMigrate() {
    return callAdmin('migrate', {})
  },
}

const api = config.useMock ? mockApi : cloudApi

/**
 * 费用展示文案。平台不参与任何资金流转，这里只把发起人选择的费用方式与说明原样展示：
 * - 'aa'    → 「AA制」
 * - 'nonAA' → 发起人填写的费用说明，缺失时给一句兜底文案
 * 兼容历史数据：旧版本用 feeMode 'fixed' + 数字 fee（如 30）表示「非 AA 制」。
 */
function feeTextOf(activity) {
  const item = activity || {}
  const isNonAA = item.feeMode === 'nonAA' || item.feeMode === 'fixed'
  if (!isNonAA) return 'AA制'
  const note = String(item.feeNote || '').trim()
  if (note) return note
  const legacy = Number(item.fee) || 0
  return legacy > 0 ? `人均约 ${legacy} 元，自行协商` : '费用由发起人说明'
}

/** 活动卡片展示所需的派生字段 */
function decorate(activity) {
  if (!activity) return null
  const item = deepClone(activity)
  item.dateText = item.startTime
    ? item.startTimeHasClock === true
      ? formatCardDateTime(item.startTime)
      : formatCardDate(item.startTime)
    : ''
  item.feeText = feeTextOf(item)
  item.peopleText = `${item.joinedCount}/${item.maxPeople}人`
  // 浏览计数上线前的历史活动没有该字段，统一从 0 次开始展示
  item.viewCount = Math.max(0, Number(item.viewCount) || 0)
  item.tagNames = (item.tags || []).map(tagName).filter(Boolean)
  item.periodText = item.endTime ? formatCardDateTime(item.endTime) : '待定'
  item.weekdayName = WEEKDAY_TEXT[item.startWeekday] || ''
  item.difficultyText = item.difficulty ? `${item.difficulty}★` : ''
  // 云端下发的成员快照已抹掉 openid，列表渲染改用下标生成的 key（wx:key 不能为空）
  item.avatarList = (item.joinedPeople || [])
    .slice(0, 5)
    .map((member, index) => Object.assign({}, member, { key: `avatar_${index}` }))
  // 展示期届满（发布满 7 天）/ 集合时间已过的活动按已关闭展示；
  // expired / startPassed 让文案能区分「已到期」「已过集合时间」与发起人主动关闭
  item.expired = !!item.expired || expire.isExpired(item)
  item.startPassed = !!item.startPassed || expire.isPastStart(item)
  item.isClosed = item.status === 'closed' || item.expired || item.startPassed
  item.isFull = item.joinedCount >= item.maxPeople
  item.showMetrics = normalizeActivityTypes(item).some((key) => supportsMetrics(key))
  // 全程长度 / 累计爬升为非必填，未填写（0）时详情页不展示对应行
  item.hasDistance = item.distance > 0
  item.hasElevationGain = item.elevationGain > 0
  // 审核状态：已通过时 auditText 为空，卡片仍按「招募中 / 已关闭」展示
  item.auditStatus = audit.auditStatusOf(item)
  item.auditText = audit.auditTextOf(item)
  item.auditApproved = item.auditStatus === audit.AUDIT_STATUS.APPROVED
  item.auditPending = item.auditStatus === audit.AUDIT_STATUS.PENDING
  item.auditRejected = item.auditStatus === audit.AUDIT_STATUS.REJECTED
  item.auditReason = audit.auditReasonOf(item)
  return item
}

module.exports = Object.assign({}, api, { decorate, normalizeCity })
