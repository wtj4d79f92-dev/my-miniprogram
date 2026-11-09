const assert = require('assert')
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const memory = {}

global.wx = {
  getStorageSync(key) {
    return Object.prototype.hasOwnProperty.call(memory, key) ? memory[key] : ''
  },
  setStorageSync(key, value) {
    memory[key] = value
  },
  removeStorageSync(key) {
    delete memory[key]
  },
  setStorage({ key, data }) {
    memory[key] = data
  },
}

const config = require(path.join(ROOT, 'services/config'))
config.useMock = true
config.mockDelay = 0
const api = require(path.join(ROOT, 'services/api'))

function loadDetailPage() {
  const pages = []
  const originBehavior = global.Behavior
  const originPage = global.Page
  global.Behavior = (options) => options
  global.Page = (options) => pages.push(options)
  const file = path.join(ROOT, 'pages/activity/detail/index.js')
  delete require.cache[file]
  require(file)
  global.Behavior = originBehavior
  global.Page = originPage
  return pages[0]
}

function testNewPageRequestsViewCount() {
  const originGetApp = global.getApp
  global.getApp = () => ({
    globalData: {
      user: null,
      city: '',
      locationDenied: false,
    },
  })
  const page = loadDetailPage()
  const calls = []
  const context = {
    data: Object.assign({}, page.data),
    setData(patch) {
      Object.assign(this.data, patch)
    },
    loadDetail(options) {
      calls.push(options)
      return Promise.resolve()
    },
  }

  page.onLoad.call(context, { id: 'mock_act_1' })
  global.getApp = originGetApp

  assert.strictEqual(calls.length, 1, '打开详情页应加载一次活动详情')
  assert.strictEqual(calls[0] && calls[0].countView, true, '打开详情页时应要求服务端累计浏览次数')
}

function testRetryKeepsViewCount() {
  const page = loadDetailPage()
  const calls = []
  const context = {
    data: Object.assign({}, page.data, { id: 'mock_act_1' }),
    setData(patch) {
      Object.assign(this.data, patch)
    },
    loadDetail(options) {
      calls.push(options)
      return Promise.resolve()
    },
  }

  page.retryLoad.call(context)

  assert.strictEqual(calls.length, 1, '重试应重新加载活动详情')
  assert.strictEqual(calls[0] && calls[0].countView, true, '首次加载失败后重试成功仍应计入本次打开')
}

function testLegacyActivityShowsZeroViews() {
  const decorated = api.decorate({
    id: 'legacy_activity',
    type: 'hiking',
    title: '历史活动',
    location: '浙江省杭州市 西湖',
    startTime: Date.now() + 86400000,
    endTime: Date.now() + 90000000,
    joinedPeople: [],
    joinedCount: 0,
    maxPeople: 10,
    tags: [],
    status: 'recruiting',
    auditStatus: 'approved',
  })

  assert.strictEqual(decorated.viewCount, 0, '没有浏览次数字段的历史活动应按 0 次展示')
}

function testViewsAreVisibleInListAndDetail() {
  const cardTemplate = fs.readFileSync(
    path.join(ROOT, 'components/activity-card/index.wxml'),
    'utf8'
  )
  const detailTemplate = fs.readFileSync(
    path.join(ROOT, 'pages/activity/detail/index.wxml'),
    'utf8'
  )

  assert.match(
    cardTemplate,
    /class="act-view-icon"[\s\S]*src="\{\{viewIcon\}\}"[\s\S]*\{\{act\.viewCount\}\}\s*次/,
    '活动列表卡片应用线性眼睛图标展示浏览次数'
  )
  assert.doesNotMatch(
    cardTemplate,
    /浏览\s*\{\{act\.viewCount\}\}/,
    '活动列表卡片不应再显示「浏览」文字'
  )
  assert.match(
    detailTemplate,
    /浏览次数[\s\S]*\{\{activity\.viewCount\}\}[\s\S]*次/,
    '活动详情信息区应展示浏览次数'
  )
}

function testCardProvidesLinearEyeIcon() {
  const components = []
  const originComponent = global.Component
  global.Component = (options) => components.push(options)
  const file = path.join(ROOT, 'components/activity-card/index.js')
  delete require.cache[file]
  require(file)
  global.Component = originComponent

  const icon = components[0] && components[0].data && components[0].data.viewIcon
  const svg = icon ? decodeURIComponent(icon) : ''
  assert.match(svg, /stroke="#828c98"/, '线性眼睛应沿用列表次要文字的灰色')
  assert.match(svg, /<path d="M2\.8 12[\s\S]*<circle cx="12" cy="12" r="3\.1"/, '线性眼睛应包含眼眶与瞳孔')
}

async function run() {
  const first = await api.detail('mock_act_1', { countView: true })
  assert.strictEqual(first.viewCount, 1, '首次打开活动详情应把浏览次数加到 1')

  const second = await api.detail('mock_act_1', { countView: true })
  assert.strictEqual(second.viewCount, 2, '同一用户再次打开也应继续累计浏览次数')

  const plain = await api.detail('mock_act_1')
  assert.strictEqual(plain.viewCount, 2, '普通读取活动数据不应额外增加浏览次数')

  testNewPageRequestsViewCount()
  testRetryKeepsViewCount()
  testLegacyActivityShowsZeroViews()
  testViewsAreVisibleInListAndDetail()
  testCardProvidesLinearEyeIcon()

  console.log('活动浏览次数测试通过')
}

run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
