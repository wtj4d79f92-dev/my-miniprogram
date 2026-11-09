// 云函数通用工具：字段清洗、成员快照、事务读取、错误结构

const { applyAutoClose } = require('./expire')

/** 各文本字段长度上限（与前端表单校验保持一致） */
const LIMITS = {
  title: 30,
  desc: 500,
  location: 50,
  // 地图选点反查出的地址：不展示，只用于城市匹配与地址检索
  locationAddress: 100,
  // 非 AA 制活动的费用说明：纯文本，平台不参与任何资金流转
  feeNote: 60,
  nickName: 30,
  bio: 60,
  url: 500,
  feedback: 1000,
  // 活动留言：站内沟通用的短文本，够说清集合地点 / 拼车 / 装备即可
  comment: 200,
}

/** 无头像时的色块备选，与前端 utils/nickname.js 的 AVATAR_COLORS 同一份口径 */
const { AVATAR_COLORS } = require('./nickname')

const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000

/**
 * 按中国标准时间计算星期。
 *
 * 云函数运行环境可能使用 UTC；直接对用户在中国时区选择的集合时间调用 getDay()，
 * 会把周日 00:00～07:59 算成周六。先平移到 UTC+8，再读取 UTC 星期，可避免依赖运行环境时区。
 */
function chinaWeekdayOf(timestamp) {
  const shifted = new Date(Number(timestamp) + CHINA_OFFSET_MS)
  return shifted.getUTCDay()
}

/** 失败结构：前端 callCloud 见到 code 字段即判定为失败 */
function fail(code, message) {
  return { code, message }
}

/** 转字符串并去首尾空白、截断长度 */
function text(value, limit) {
  const raw = value === undefined || value === null ? '' : String(value)
  const trimmed = raw.trim()
  return limit ? trimmed.slice(0, limit) : trimmed
}

/** 转数字，非法值回退到默认值 */
function num(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function limitRange(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/**
 * 经纬度清洗：非数字或落在可导航范围之外的值一律存 0。
 *
 * 与前端 utils/location.js 的 usableCoord 同一口径（中国大致范围 lat 3~54 / lng 73~136）：
 * 存 0 表示「这个活动没有坐标」，前端点地址时改走地址文本解析，不会拿脏数据去开地图。
 * @param {*} value 前端表单带上的纬度 / 经度
 * @param {'lat' | 'lng'} kind 纬度还是经度
 */
function coord(value, kind) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 0
  const min = kind === 'lat' ? 3 : 73
  const max = kind === 'lat' ? 54 : 136
  return parsed >= min && parsed <= max ? parsed : 0
}

/** 转义正则元字符：关键字搜索走 db.RegExp，不能让用户输入当成正则 */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 报名成员 / 发起人快照：只保留展示需要的字段 */
function memberOf(user) {
  const nickName = text(user.nickName, LIMITS.nickName) || '微信用户'
  return {
    openid: user.openid,
    nickName,
    avatarColor: user.avatarColor || AVATAR_COLORS[0],
    avatarUrl: user.avatarUrl || '',
    avatarText: user.avatarText || nickName.slice(0, 1),
  }
}

/** 对外输出：补 id，隐藏运行期字段 */
function withId(doc) {
  if (!doc) return null
  const out = Object.assign({}, doc)
  out.id = doc._id
  delete out._openid
  return out
}

/**
 * 对外展示的用户快照：只保留头像 / 昵称这类展示字段。
 *
 * openid 是本小程序的微信身份标识，落库时它是「谁能操作这条数据」的依据，
 * 但对其他用户没有用途，下发出去只等于把报名者 / 发起人的身份标识给了所有客户端，
 * 也与《隐私政策》里「报名成员中的微信身份标识不会展示给其他用户」的承诺冲突。
 */
function publicMember(member) {
  const source = member || {}
  const nickName = text(source.nickName, LIMITS.nickName) || '微信用户'
  return {
    nickName,
    avatarColor: source.avatarColor || AVATAR_COLORS[0],
    avatarUrl: source.avatarUrl || '',
    avatarText: source.avatarText || nickName.slice(0, 1),
  }
}

/**
 * 对外输出的活动文档：补 id、抹掉所有人的 openid，并带上「当前用户是否已报名 / 是否发起人」。
 *
 * 身份判断必须在这里做完再脱敏：客户端拿到的是布尔标记，没拿到身份标识，
 * 既不会因为脱敏丢掉「报名 / 退出 / 关闭活动」的按钮状态，也拿不到别人的 openid。
 * @param {Object} doc 数据库里的活动文档
 * @param {string} openid 当前请求方（云函数上下文里的 OPENID，未登录为空）
 */
function publicActivity(doc, openid) {
  if (!doc) return null
  const item = withId(doc)
  const joinedPeople = doc.joinedPeople || []
  const organizer = doc.organizer || {}
  item.joined = !!openid && joinedPeople.some((member) => member && member.openid === openid)
  item.isOrganizer = !!openid && !!organizer.openid && organizer.openid === openid
  item.joinedPeople = joinedPeople.map(publicMember)
  item.organizer = publicMember(organizer)
  // 计数功能上线前的历史活动没有该字段，统一按 0 次兼容
  item.viewCount = Math.max(0, Number(doc.viewCount) || 0)
  // 过了展示期（发布满 7 天）/ 集合时间的活动对外一律按「已关闭」处理，见 lib/expire.js
  applyAutoClose(item)
  return item
}

/**
 * 留言对外输出：补 id、抹掉 openid，并带上前端渲染需要的两个判断。
 *
 * 留言的作者 openid 与活动报名者一样属于身份标识，不下发给客户端；
 * 前端只认 isMine（是不是我发的）与 canRemove（我能不能删），
 * 后者对发起人恒为 true —— 活动里的内容，发起人有权清理。
 * @param {Object} doc 数据库里的留言文档
 * @param {string} openid 当前请求方
 * @param {boolean} canRemoveAll 当前用户是不是该活动的发起人
 */
function publicComment(doc, openid, canRemoveAll) {
  const item = withId(doc)
  const nickName = text(doc.nickName, LIMITS.nickName) || '微信用户'
  // 身份标识、运营处理痕迹与机审结论都不对外下发：参与者只需要正文与「谁发的、我能不能删」
  delete item.openid
  delete item.removedBy
  delete item.removeTime
  delete item.machineSuggest
  // 列表只会返回正常展示的留言，删除状态属于服务端内部口径
  delete item.status
  item.nickName = nickName
  item.isMine = !!openid && doc.openid === openid
  item.canRemove = !!(item.isMine || canRemoveAll)
  // 回复关系：parentId 是所属的一级留言（前端据此把回复挂到对应留言下），
  // replyToId / replyToName 是这条回复直接针对的那条留言与作者昵称快照（用于「回复 @某某」）。
  // 三个字段都归一成字符串，前端不必再判 undefined。
  item.parentId = String(doc.parentId || '')
  item.replyToId = String(doc.replyToId || '')
  item.replyToName = text(doc.replyToName, LIMITS.nickName)
  return item
}

/**
 * 站内通知对外输出：补 id、抹掉收发双方的 openid。
 *
 * 通知只有收件人自己能拉取（见云函数的 notifications action），
 * 但 openid 依旧不下发 —— 前端展示只需要昵称头像快照与跳转用的活动 id。
 * @param {Object} doc 数据库里的通知文档
 */
function publicNotification(doc) {
  if (!doc) return null
  const item = {
    id: doc._id,
    type: doc.type || 'comment',
    activityId: doc.activityId || '',
    activityTitle: text(doc.activityTitle, LIMITS.title),
    commentId: doc.commentId || '',
    content: text(doc.content, LIMITS.comment),
    read: !!doc.read,
    createTime: doc.createTime || 0,
    from: {
      nickName: text(doc.fromNickName, LIMITS.nickName) || '微信用户',
      avatarColor: doc.fromAvatarColor || AVATAR_COLORS[0],
      avatarUrl: doc.fromAvatarUrl || '',
      avatarText: doc.fromAvatarText || (text(doc.fromNickName, LIMITS.nickName) || '微信用户').slice(0, 1),
    },
  }
  return item
}

/** 事务内按 id 取文档：文档不存在时 get 会抛错，统一收敛成 null */
async function txDoc(transaction, collectionName, id) {
  try {
    const res = await transaction.collection(collectionName).doc(id).get()
    return (res && res.data) || null
  } catch (e) {
    return null
  }
}

module.exports = {
  LIMITS,
  AVATAR_COLORS,
  chinaWeekdayOf,
  fail,
  text,
  num,
  limitRange,
  coord,
  escapeRegExp,
  memberOf,
  publicMember,
  publicComment,
  publicNotification,
  publicActivity,
  withId,
  txDoc,
}
