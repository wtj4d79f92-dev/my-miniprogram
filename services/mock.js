// Mock 数据模型：活动生成器 + 本地缓存读写，操作结果落到本地存储
const { KEYS, getStorage, setStorage } = require('../utils/storage')
const { getType, DEFAULT_BANNERS, tagName } = require('../utils/dict')
const { createRandom, pickInt, deepClone, startOfDay } = require('../utils/util')
const { filterCityKeys } = require('../utils/cities')
// 线路强度沉淀：与云端 lib/line-stat.js 同一套抽取与汇总函数（跨两端的小工具，逐字镜像）
const { extractCenterWord, sampleOf, mergeStat } = require('../utils/line-stat')
// 自动关闭：展示期届满（发布满 7 天）、集合时间已过的活动从首页 / 广场消失（与云函数 lib/expire.js 同一口径）
const { isExpired, isPastStart, pastStartTimeOf } = require('../utils/expire')

const MOCK_JOIN_MAP = 'mock_join_map'
const MOCK_STATUS_MAP = 'mock_status_map'
// 浏览次数覆盖：基础种子数据每次重建，计数单独落本地存储
const MOCK_VIEW_MAP = 'mock_view_map'
// 本地审核结果覆盖：{ [活动id]: { auditStatus, auditRemark, auditTime, auditBy } }
const MOCK_AUDIT_MAP = 'mock_audit_map'
// 活动留言：{ [活动id]: 留言数组 }，与云端 activity_comments 集合同一套字段口径
const MOCK_COMMENT_MAP = 'mock_comment_map'
// 站内通知：通知数组，与云端 notifications 集合同一套字段口径
// （新留言通知发起人、回复通知被回复人，见 services/api.js 的 mockNotifyForComment）
const MOCK_NOTIFY_LIST = 'mock_notifications'
// 用户沉淀的线路强度：数组，每项一个中心词（与云端 line_stats 集合同一套字段口径）
const MOCK_LINE_STATS = 'mock_line_stats'
// 首页主办方坑位：主账号 10 个，对应坑位可再关联最多 5 个发布账号
const MOCK_HOME_ORGANIZERS = 'mock_home_organizers'
const HOME_ORGANIZER_LIMIT = 10
const HOME_ORGANIZER_LINK_LIMIT = 5
/** 关闭当天的判定精度：自然日（当天 00:00 之后关闭的活动当天还留在广场） */
const DAY_MS = 86400000

/**
 * 活动种子数据：覆盖多城市、多类型、多星期、招募中 / 已关闭。
 * 种子里的 fee 数字只用于生成一句演示用的费用说明文案（新模型下费用是纯文本，
 * 平台不收取也不代收任何资金），因此只有 0 与非 0 两种含义。
 */
const SEEDS = [
  { city: '北京', type: 'hiking', title: '香山轻装徒步 · 看层林尽染', location: '北京市海淀区 香山公园东门', difficulty: 3, distance: 12, climb: 420, fee: 0, max: 12, tags: [], day: 2, hour: 8, joined: 7 },
  { city: '北京', type: 'cycling', title: '环青海湖？不，先环雁栖湖', location: '北京市怀柔区 雁栖湖环湖路', difficulty: 0, distance: 0, climb: 0, fee: 0, max: 15, tags: [], day: 4, hour: 7, joined: 9 },
  { city: '北京', type: 'climbing', title: '慕田峪长城景区徒步', location: '北京市怀柔区 慕田峪长城景区', difficulty: 4, distance: 8, climb: 600, fee: 0, max: 10, tags: ['needPassenger'], day: 6, hour: 6, joined: 8 },
  { city: '北京', type: 'ball', title: '周三晚 篮球 5v5 缺 2 人', location: '北京市朝阳区 望京体育公园', difficulty: 0, distance: 0, climb: 0, fee: 30, max: 10, tags: [], day: 1, hour: 20, joined: 8 },
  { city: '北京', type: 'camping', title: '玉渡山露营看日出 · 自带装备', location: '北京市延庆区 玉渡山风景区', difficulty: 0, distance: 0, climb: 0, fee: 120, max: 8, tags: [], day: 3, hour: 15, joined: 4 },
  { city: '上海', type: 'running', title: '滨江夜跑 8 公里 · 配速 6 分', location: '上海市徐汇区 龙腾大道滨江步道', difficulty: 0, distance: 0, climb: 0, fee: 0, max: 20, tags: [], day: 1, hour: 19, joined: 12 },
  { city: '上海', type: 'hiking', title: '佘山轻徒步 + 天马山雷达站', location: '上海市松江区 佘山国家森林公园', difficulty: 2, distance: 10, climb: 260, fee: 0, max: 14, tags: [], day: 5, hour: 9, joined: 6 },
  { city: '上海', type: 'driving', title: '周末莫干山自驾拼车', location: '上海市闵行区 沪闵路集合点', difficulty: 0, distance: 0, climb: 0, fee: 150, max: 8, tags: ['needPassenger'], day: 6, hour: 7, joined: 5 },
  { city: '上海', type: 'swimming', title: '游泳打卡 · 自由泳 1500 米', location: '上海市浦东新区 源深游泳馆', difficulty: 0, distance: 0, climb: 0, fee: 45, max: 6, tags: [], day: 2, hour: 20, joined: 3 },
  { city: '广州', type: 'hiking', title: '火炉山穿越 · 新手友好', location: '广东省广州市 火炉山森林公园', difficulty: 2, distance: 9, climb: 300, fee: 0, max: 16, tags: [], day: 3, hour: 9, joined: 11 },
  { city: '广州', type: 'ball', title: '周六下午 羽毛球双打约战', location: '广东省广州市 天河体育中心', difficulty: 0, distance: 0, climb: 0, fee: 25, max: 8, tags: [], day: 5, hour: 14, joined: 7 },
  { city: '深圳', type: 'hiking', title: '梧桐山登顶（需体力）', location: '广东省深圳市 梧桐山北门', difficulty: 5, distance: 12, climb: 700, fee: 0, max: 12, tags: ['needOwner'], day: 7, hour: 7, joined: 10 },
  { city: '深圳', type: 'cycling', title: '深圳湾夜骑 30 公里', location: '广东省深圳市 深圳湾公园日出剧场', difficulty: 0, distance: 0, climb: 0, fee: 0, max: 20, tags: [], day: 2, hour: 19, joined: 15 },
  { city: '深圳', type: 'pet', title: '周末遛狗局 · 带毛孩子来撒欢', location: '广东省深圳市 深圳湾公园日出剧场', difficulty: 0, distance: 0, climb: 0, fee: 0, max: 12, tags: [], day: 6, hour: 10, joined: 6 },
  { city: '杭州', type: 'hiking', title: '九溪—龙井—满觉陇 慢走团', location: '浙江省杭州市 九溪公交站', difficulty: 2, distance: 11, climb: 380, fee: 0, max: 18, tags: [], day: 4, hour: 9, joined: 14 },
  { city: '杭州', type: 'camping', title: '青山湖草坪露营 · 天幕已备', location: '浙江省杭州市 青山湖国家森林公园', difficulty: 0, distance: 0, climb: 0, fee: 80, max: 10, tags: [], day: 6, hour: 14, joined: 6 },
  { city: '杭州', type: 'running', title: '西湖晨跑 10 公里', location: '浙江省杭州市 断桥残雪', difficulty: 0, distance: 0, climb: 0, fee: 0, max: 20, tags: [], day: 0, hour: 6, joined: 9 },
  { city: '成都', type: 'climbing', title: '青城后山徒步 · 溪谷清凉', location: '四川省成都市 青城后山泰安古镇', difficulty: 4, distance: 10, climb: 600, fee: 0, max: 10, tags: ['needPassenger'], day: 5, hour: 5, joined: 8 },
  { city: '成都', type: 'driving', title: '川西小环线拼车 3 天', location: '四川省成都市 天府广场集合', difficulty: 0, distance: 0, climb: 0, fee: 380, max: 8, tags: ['needPassenger', 'needOwner'], day: 8, hour: 7, joined: 6 },
  { city: '成都', type: 'ball', title: '周五晚 足球 7 人制', location: '四川省成都市 锦江区体育公园', difficulty: 0, distance: 0, climb: 0, fee: 40, max: 14, tags: [], day: 2, hour: 20, joined: 12 },
  { city: '武汉', type: 'hiking', title: '东湖绿道徒步 18 公里', location: '湖北省武汉市 东湖磨山北门', difficulty: 3, distance: 18, climb: 150, fee: 0, max: 20, tags: [], day: 3, hour: 8, joined: 13 },
  { city: '武汉', type: 'swimming', title: '泳池拉练 · 蛙泳技术交流', location: '湖北省武汉市 洪山体育馆游泳馆', difficulty: 0, distance: 0, climb: 0, fee: 35, max: 8, tags: [], day: 4, hour: 19, joined: 5 },
  { city: '西安', type: 'climbing', title: '华山北峰夜爬 · 看日出', location: '陕西省西安市 华山游客中心', difficulty: 8, distance: 16, climb: 1500, fee: 0, max: 10, tags: ['needOwner'], day: 6, hour: 18, joined: 9 },
  { city: '西安', type: 'cycling', title: '秦岭分水岭骑行挑战', location: '陕西省西安市 沣峪口', difficulty: 0, distance: 0, climb: 0, fee: 0, max: 12, tags: [], day: 7, hour: 6, joined: 7 },
  { city: '重庆', type: 'hiking', title: '缙云山狮子峰徒步', location: '重庆市北碚区 缙云山健身梯道', difficulty: 4, distance: 12, climb: 700, fee: 0, max: 14, tags: [], day: 4, hour: 8, joined: 10 },
  { city: '南京', type: 'hiking', title: '紫金山环线 · 头陀岭登顶', location: '江苏省南京市 紫金山索道口', difficulty: 3, distance: 13, climb: 480, fee: 0, max: 16, tags: [], day: 2, hour: 7, joined: 11 },
  { city: '南京', type: 'other', title: '周末桌游局 · 狼人杀开黑', location: '江苏省南京市 新街口桌游吧', difficulty: 0, distance: 0, climb: 0, fee: 50, max: 10, tags: [], day: 5, hour: 14, joined: 6 },
  { city: '长沙', type: 'hiking', title: '岳麓山—桃花岭连穿', location: '湖南省长沙市 岳麓山东门', difficulty: 3, distance: 12, climb: 520, fee: 0, max: 15, tags: [], day: 3, hour: 8, joined: 9 },
  { city: '厦门', type: 'cycling', title: '环岛路骑行 + 看日落', location: '福建省厦门市 环岛路音乐广场', difficulty: 0, distance: 0, climb: 0, fee: 0, max: 18, tags: [], day: 1, hour: 16, joined: 12 },
  { city: '厦门', type: 'camping', title: '五缘湾湿地公园野餐 · 天幕已备', location: '福建省厦门市 五缘湾湿地公园', difficulty: 0, distance: 0, climb: 0, fee: 100, max: 8, tags: [], day: 6, hour: 15, joined: 5 },
]

/** Mock 用户池：作为活动发起人 / 报名成员 */
const MOCK_USERS = [
  { openid: 'mock_u_1', userId: 1001, nickName: '山野阿宽', avatarColor: '#4ECDC4', avatarText: '山' },
  { openid: 'mock_u_2', userId: 1002, nickName: '小满去爬山', avatarColor: '#FF8E72', avatarText: '满' },
  { openid: 'mock_u_3', userId: 1003, nickName: '阿哲不卷了', avatarColor: '#45B7D1', avatarText: '哲' },
  { openid: 'mock_u_4', userId: 1004, nickName: '柠檬骑行记', avatarColor: '#F6D365', avatarText: '柠' },
  { openid: 'mock_u_5', userId: 1005, nickName: '周末不宅家', avatarColor: '#00CDAC', avatarText: '周' },
  { openid: 'mock_u_6', userId: 1006, nickName: '老K的球局', avatarColor: '#FF7D00', avatarText: 'K' },
  { openid: 'mock_u_7', userId: 1007, nickName: '一只露营猫', avatarColor: '#A8DADC', avatarText: '猫' },
  { openid: 'mock_u_8', userId: 1008, nickName: '跑者小鹿', avatarColor: '#FA709A', avatarText: '鹿' },
  { openid: 'mock_u_9', userId: 1009, nickName: '徒步的菜菜', avatarColor: '#44A08D', avatarText: '菜' },
]

const DESCS = [
  '路线成熟，节奏以能聊天为准，新人也跟得上。中途有补给点，记得带 1L 以上的水和一点能量零食。',
  'AA 组队，不收费。请自备装备与保险意识，全程听领队安排，不擅自离队。',
  '集合后先做 10 分钟热身和路线说明，视天气情况可能微调线路，出发前会在群里同步。',
  '轻松路线，主打拍照和聊天。穿运动鞋即可，欢迎带上会拍照的朋友一起。',
  '强度中等偏低，适合第一次尝试的朋友。结束后可以一起吃个饭，自愿参加。',
]

function currentUser() {
  return getStorage(KEYS.user, null)
}

function knownUsers() {
  const list = MOCK_USERS.slice()
  const current = currentUser()
  if (current && current.openid) list.unshift(current)
  allActivities().forEach((activity) => {
    const organizer = activity && activity.organizer
    if (organizer && organizer.openid) list.push(organizer)
  })
  const seen = {}
  return list.filter((user) => {
    if (!user || !user.openid || seen[user.openid]) return false
    seen[user.openid] = true
    return true
  })
}

function userByUserId(userId) {
  const value = Number(userId)
  if (!Number.isSafeInteger(value) || value <= 0) return null
  return knownUsers().filter((user) => Number(user.userId) === value)[0] || null
}

function normalizeOrganizerUserIds(input) {
  const source = Array.isArray(input) ? input : []
  return Array.from({ length: HOME_ORGANIZER_LIMIT }, (_, index) => {
    const value = Number(source[index])
    return Number.isSafeInteger(value) && value > 0 ? value : 0
  })
}

function normalizeLinkedUserIds(input) {
  const slots = Array.isArray(input) ? input : []
  return Array.from({ length: HOME_ORGANIZER_LIMIT }, (_, index) => {
    const source = Array.isArray(slots[index]) ? slots[index] : []
    return Array.from({ length: HOME_ORGANIZER_LINK_LIMIT }, (_, linkedIndex) => {
      const value = Number(source[linkedIndex])
      return Number.isSafeInteger(value) && value > 0 ? value : 0
    }).filter(Boolean)
  })
}

function homeOrganizerConfig() {
  const stored = getStorage(MOCK_HOME_ORGANIZERS, [])
  // 旧缓存直接存 10 个主账号 ID，新的结构补上 linkedUserIds，读取时保持兼容
  const source = Array.isArray(stored) ? { userIds: stored } : stored || {}
  return {
    userIds: normalizeOrganizerUserIds(source.userIds),
    linkedUserIds: normalizeLinkedUserIds(source.linkedUserIds),
  }
}

function homeOrganizerUserIds() {
  return homeOrganizerConfig().userIds
}

function homeOrganizerLinkedUserIds() {
  return homeOrganizerConfig().linkedUserIds
}

function saveHomeOrganizerConfig(input) {
  const source = input || {}
  const config = {
    userIds: normalizeOrganizerUserIds(source.userIds),
    linkedUserIds: normalizeLinkedUserIds(source.linkedUserIds),
  }
  setStorage(MOCK_HOME_ORGANIZERS, config)
  return config
}

function saveHomeOrganizerUserIds(input) {
  const source = Array.isArray(input) ? input : []
  const userIds = Array.from({ length: HOME_ORGANIZER_LIMIT }, (_, index) => {
    const value = Number(source[index])
    return Number.isSafeInteger(value) && value > 0 ? value : 0
  })
  setStorage(MOCK_HOME_ORGANIZERS, userIds)
  return userIds
}

function homeOrganizerSlots() {
  const seen = {}
  const config = homeOrganizerConfig()
  return config.userIds.map((userId, index) => {
    const user = userId && !seen[userId] ? userByUserId(userId) : null
    if (userId) seen[userId] = true
    return {
      slot: index + 1,
      userId,
      linkedUserIds: config.linkedUserIds[index],
      found: !!user,
      user,
    }
  })
}

function homeOrganizerOpenidAt(slot) {
  const index = Math.floor(Number(slot) || 0) - 1
  if (index < 0 || index >= HOME_ORGANIZER_LIMIT) return ''
  const userId = homeOrganizerUserIds()[index]
  const user = userByUserId(userId)
  return (user && user.openid) || ''
}

function homeOrganizerOpenidsAt(slot) {
  const index = Math.floor(Number(slot) || 0) - 1
  if (index < 0 || index >= HOME_ORGANIZER_LIMIT) return []
  const config = homeOrganizerConfig()
  const userIds = [config.userIds[index]].concat(config.linkedUserIds[index])
  return Array.from(
    new Set(
      userIds
        .map((userId) => userByUserId(userId))
        .filter(Boolean)
        .map((user) => user.openid)
    )
  )
}

function normalizeCityName(value) {
  return String(value || '').replace(/市$/, '')
}

/** 生成基础活动列表（稳定的伪随机，保证每次进入数据一致） */
function buildBaseActivities() {
  const random = createRandom(20260906)
  const today = startOfDay(Date.now())
  return SEEDS.map((seed, index) => {
    const type = getType(seed.type)
    const organizer = MOCK_USERS[index % MOCK_USERS.length]
    const startTime = today + seed.day * 86400000 + seed.hour * 3600000
    const endTime = startTime + 86400000
    const members = []
    const memberCount = Math.min(seed.joined, seed.max - 1)
    const offset = pickInt(0, MOCK_USERS.length - 1, random)
    for (let i = 0; i < memberCount; i += 1) {
      const user = MOCK_USERS[(offset + i) % MOCK_USERS.length]
      members.push({
        openid: user.openid,
        nickName: user.nickName,
        avatarColor: user.avatarColor,
        avatarUrl: '',
        avatarText: user.avatarText,
      })
    }
    return {
      id: `mock_act_${index + 1}`,
      _id: `mock_act_${index + 1}`,
      type: seed.type,
      types: [seed.type],
      typeNames: [type.name],
      typeName: type.name,
      emoji: type.emoji,
      color: type.color,
      bg: `linear-gradient(135deg, ${type.from} 0%, ${type.to} 100%)`,
      title: seed.title,
      cover: '',
      // Mock 基础数据中部分活动没配二维码，用于覆盖「无二维码直接 Toast」的分支
      groupQrCode: index % 3 === 0 ? 'mock://placeholder' : '',
      desc: DESCS[index % DESCS.length],
      location: seed.location,
      city: seed.city,
      startTime,
      endTime,
      startWeekday: new Date(startTime).getDay(),
      difficulty: seed.difficulty,
      distance: seed.distance,
      elevationGain: seed.climb,
      // 费用只做信息说明：非 0 的种子生成一句「人均约 X 元」的演示文案，平台不参与资金流转
      feeMode: seed.fee > 0 ? 'nonAA' : 'aa',
      feeNote: seed.fee > 0 ? `人均约 ${seed.fee} 元，现场自行分摊` : '',
      maxPeople: seed.max,
      tags: seed.tags.slice(),
      joinedPeople: members,
      joinedCount: members.length,
      viewCount: 0,
      organizer: {
        openid: organizer.openid,
        nickName: organizer.nickName,
        avatarColor: organizer.avatarColor,
        avatarUrl: '',
        avatarText: organizer.avatarText,
      },
      createTime: today + (index - 6) * 7200000,
      status: 'recruiting',
      // 关闭时间：未关闭恒为 0，广场据此判断已关闭的活动是否还在关闭当天
      closeTime: 0,
      // 种子数据视为平台既有内容，审核状态直接给已通过
      auditStatus: 'approved',
      auditRemark: '',
      auditTime: 0,
      auditBy: 'seed',
      miniQrCode: '',
    }
  })
}

/** 全部活动 = 基础数据 + 我发布的 + 本地报名 / 关闭状态覆盖 */
function allActivities() {
  const published = getStorage(KEYS.published, []) || []
  const joinMap = getStorage(MOCK_JOIN_MAP, {}) || {}
  const statusMap = getStorage(MOCK_STATUS_MAP, {}) || {}
  const auditMap = getStorage(MOCK_AUDIT_MAP, {}) || {}
  const viewMap = getStorage(MOCK_VIEW_MAP, {}) || {}
  const list = buildBaseActivities().concat(published.map((item) => deepClone(item)))
  return list.map((item) => {
    const activity = item
    const extraMembers = joinMap[activity.id] || []
    if (extraMembers.length) {
      const exists = activity.joinedPeople.map((m) => m.openid)
      extraMembers.forEach((member) => {
        if (exists.indexOf(member.openid) === -1) {
          activity.joinedPeople = activity.joinedPeople.concat([member])
          exists.push(member.openid)
        }
      })
    }
    activity.joinedCount = activity.joinedPeople.length
    const statusPatch = statusMap[activity.id]
    if (statusPatch) {
      // 兼容上线前存成字符串的旧缓存：只记了状态、没有关闭时间，按「早已关闭」处理
      if (typeof statusPatch === 'string') {
        activity.status = statusPatch
      } else {
        activity.status = statusPatch.status || 'recruiting'
        activity.closeTime = statusPatch.closeTime || 0
      }
    }
    if (auditMap[activity.id]) {
      Object.assign(activity, auditMap[activity.id])
    }
    // 历史本地活动没有浏览次数，从 0 开始兼容；计数单独持久化，种子数据重建后仍能累计
    activity.viewCount = Math.max(0, Number(viewMap[activity.id] || activity.viewCount || 0))
    // 审核能力上线前的本地缓存数据没有该字段，按已通过处理（与云函数端口径一致）
    if (activity.auditStatus !== 'pending' && activity.auditStatus !== 'rejected') {
      activity.auditStatus = 'approved'
    }
    return activity
  })
}

/** 公开可见活动：审核中 / 未通过的对其他用户不可见，与云函数端 nin 条件等价 */
function visibleActivities() {
  return allActivities().filter((item) => item.auditStatus === 'approved')
}

function findActivity(id) {
  const list = allActivities()
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].id === id || list[i]._id === id) return list[i]
  }
  return null
}

/**
 * 广场可见性：已关闭的活动只在关闭当天展示，第二天起不再展示。
 * 关闭时间缺失（上线前的旧缓存 / 旧数据）视为已过期，避免已关闭活动长期挂在广场。
 * 另外两条自动关闭规则（展示期届满、集合时间已过）都按已关闭处理，见 utils/expire.js：
 * 集合时间刚过、本地还没关闭的活动，关闭时刻取「集合那天的次日 00:00」，
 * 所以同样只在当天沉底展示一次，与线上定时任务跑过的效果一致。
 */
function squareVisible(item, now) {
  if (!item) return true
  const at = now === undefined ? Date.now() : now
  if (isExpired(item, at)) return false
  if (item.status !== 'closed') {
    // 取不到集合时间的脏数据不进广场：云端 notPastStartWhere 同样把它们挡在查询之外
    if (!(Number(item.startTime) || 0)) return false
    if (!isPastStart(item, at)) return true
    const autoClosedAt = pastStartTimeOf(item)
    const today = startOfDay(at)
    return autoClosedAt >= today && autoClosedAt < today + DAY_MS
  }
  const closedAt = Number(item.closeTime) || 0
  if (!closedAt) return false
  const today = startOfDay(at)
  return closedAt >= today && closedAt < today + DAY_MS
}

/** 首页推荐位可见：已关闭的活动只在广场保留关闭当天，不进首页热门 / 最新；两条自动关闭规则命中的也不进 */
function homeVisibleActivities() {
  return visibleActivities().filter(
    (item) =>
      item.status !== 'closed' &&
      !isExpired(item) &&
      !isPastStart(item) &&
      // 取不到集合时间的脏数据与云端一致，不进首页推荐
      (Number(item.startTime) || 0) > 0
  )
}

/** 本地状态覆盖：记录业务状态与关闭时间，重新打开时关闭时间归零 */
function saveStatus(id, patch) {
  const value = patch || {}
  const statusMap = getStorage(MOCK_STATUS_MAP, {}) || {}
  statusMap[id] = {
    status: value.status || 'recruiting',
    closeTime: value.closeTime || 0,
  }
  setStorage(MOCK_STATUS_MAP, statusMap)
}

/** 浏览次数按活动 id 单独落库，每次打开详情直接累加 */
function saveViewCount(id, count) {
  const viewMap = getStorage(MOCK_VIEW_MAP, {}) || {}
  const value = Math.max(0, Number(count) || 0)
  viewMap[id] = value
  setStorage(MOCK_VIEW_MAP, viewMap)
  return value
}

/** 本地审核结果覆盖：只写差异，基础数据保持只读 */
function saveAudit(id, patch) {
  const auditMap = getStorage(MOCK_AUDIT_MAP, {}) || {}
  auditMap[id] = Object.assign({}, auditMap[id] || {}, patch)
  setStorage(MOCK_AUDIT_MAP, auditMap)
}

function saveJoin(activityId, members) {
  const joinMap = getStorage(MOCK_JOIN_MAP, {}) || {}
  joinMap[activityId] = members
  setStorage(MOCK_JOIN_MAP, joinMap)
}

/** 某个活动下的全部留言（含已被软删除的，调用方按 status 过滤） */
function commentList(activityId) {
  const commentMap = getStorage(MOCK_COMMENT_MAP, {}) || {}
  return commentMap[activityId] || []
}

function saveComments(activityId, list) {
  const commentMap = getStorage(MOCK_COMMENT_MAP, {}) || {}
  commentMap[activityId] = list
  setStorage(MOCK_COMMENT_MAP, commentMap)
}

/** 本地站内通知列表（按写入顺序，读取方自行按时间倒序） */
function notificationList() {
  return getStorage(MOCK_NOTIFY_LIST, []) || []
}

function saveNotifications(list) {
  setStorage(MOCK_NOTIFY_LIST, list)
}

/* --------------------- 用户沉淀的线路强度（line_stats） --------------------- */

/** 本地沉淀列表：与云端 line_stats 集合同一套字段，按中心词唯一 */
function lineStatsList() {
  const list = getStorage(MOCK_LINE_STATS, [])
  return Array.isArray(list) ? list : []
}

function saveLineStats(list) {
  setStorage(MOCK_LINE_STATS, list)
}

/**
 * 发布 / 编辑活动后沉淀一条强度样本，与云端 activity 云函数的 learnLineStat 同一口径：
 * 标题抽中心词 → 三项都填了才记 → 中位数汇总。中心词抽不出来或字段没填全时什么都不做。
 */
function learnLineStat(activity) {
  const key = extractCenterWord(activity && activity.title)
  const sample = sampleOf(activity)
  if (!key || !sample) return null
  const list = lineStatsList()
  const index = list.findIndex((item) => item.key === key)
  const next = mergeStat(index > -1 ? list[index] : null, key, sample, Date.now())
  if (index > -1) list[index] = next
  else list.push(next)
  saveLineStats(list)
  return next
}

/** 对外的沉淀结构：与云端 publicLineStat 一致，只给聚合值，不回传原始样本 */
function publicLineStat(item) {
  const doc = item || {}
  return {
    key: doc.key || '',
    stars: Number(doc.stars) || 0,
    distance: Number(doc.distance) || 0,
    elevation: Number(doc.elevation) || 0,
    sampleCount: Number(doc.sampleCount) || 0,
    learnCount: Number(doc.learnCount) || 0,
    updateTime: Number(doc.updateTime) || 0,
  }
}

/* ------------------------------- 活动资讯 ------------------------------- */

function articleList() {
  const list = getStorage(KEYS.articles, [])
  return Array.isArray(list) ? list : []
}

function saveArticleList(list) {
  setStorage(KEYS.articles, Array.isArray(list) ? list : [])
}

function findArticle(id) {
  const target = String(id || '')
  if (!target) return null
  return articleList().filter((item) => item.id === target || item._id === target)[0] || null
}

function memberOf(user) {
  return {
    openid: user.openid,
    nickName: user.nickName,
    avatarColor: user.avatarColor,
    avatarUrl: user.avatarUrl || '',
    avatarText: user.avatarText,
  }
}

/** 地区筛选：空值 = 全国；城市 = 单城；省份 = 全省（口径与云函数 cityCondition 一致） */
function cityFilter(list, city) {
  const keys = filterCityKeys(city)
  if (!keys.length) return list
  return list.filter((item) => keys.indexOf(normalizeCityName(item.city)) > -1)
}

function error(code, message) {
  const err = new Error(message)
  err.code = code
  err.message = message
  return err
}

module.exports = {
  MOCK_USERS,
  MOCK_JOIN_MAP,
  MOCK_STATUS_MAP,
  MOCK_VIEW_MAP,
  MOCK_AUDIT_MAP,
  MOCK_COMMENT_MAP,
  MOCK_NOTIFY_LIST,
  MOCK_LINE_STATS,
  MOCK_HOME_ORGANIZERS,
  HOME_ORGANIZER_LIMIT,
  HOME_ORGANIZER_LINK_LIMIT,
  DEFAULT_BANNERS,
  buildBaseActivities,
  allActivities,
  visibleActivities,
  homeVisibleActivities,
  squareVisible,
  findActivity,
  saveStatus,
  saveViewCount,
  saveAudit,
  saveJoin,
  commentList,
  saveComments,
  notificationList,
  saveNotifications,
  lineStatsList,
  saveLineStats,
  learnLineStat,
  publicLineStat,
  articleList,
  saveArticleList,
  findArticle,
  userByUserId,
  homeOrganizerConfig,
  homeOrganizerSlots,
  homeOrganizerOpenidAt,
  homeOrganizerOpenidsAt,
  homeOrganizerLinkedUserIds,
  saveHomeOrganizerConfig,
  saveHomeOrganizerUserIds,
  memberOf,
  cityFilter,
  normalizeCityName,
  currentUser,
  error,
  tagName,
}
