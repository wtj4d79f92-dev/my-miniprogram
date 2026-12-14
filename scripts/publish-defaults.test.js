const assert = require('assert')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const pagePath = path.join(ROOT, 'pages/activity/publish/index.js')
const pageOptions = []
const originalBehavior = global.Behavior
const originalPage = global.Page
const originalWx = global.wx

global.wx = { showToast() {} }
global.Behavior = (options) => options
global.Page = (options) => pageOptions.push(options)
delete require.cache[pagePath]
require(pagePath)
global.Behavior = originalBehavior
global.Page = originalPage
global.wx = originalWx

function createPageContext(options) {
  const data = JSON.parse(JSON.stringify(options.data))
  return Object.assign({}, options, {
    data,
    setData(patch) {
      Object.keys(patch).forEach((key) => {
        const parts = key.split('.')
        let target = this.data
        for (let i = 0; i < parts.length - 1; i += 1) target = target[parts[i]]
        target[parts[parts.length - 1]] = patch[key]
      })
    },
  })
}

function flushAsync() {
  return new Promise((resolve) => setImmediate(resolve))
}

function testNewActivityDefaultsToAAMode() {
  const context = createPageContext(pageOptions[0])
  assert.strictEqual(
    context.data.form.feeMode,
    'aa',
    '新建活动时费用方式应默认选择 AA 制'
  )
}

function testNewActivityPrefillsKnownCurrentCity() {
  const originalGetApp = global.getApp
  const context = createPageContext(pageOptions[0])
  context.loadLineSources = () => {}
  global.getApp = () => ({ globalData: { user: null, city: '成都' } })

  try {
    context.onLoad({})
  } finally {
    global.getApp = originalGetApp
  }

  assert.strictEqual(
    context.data.form.location,
    '成都',
    '新建活动时应把已知的当前城市带入集合地点'
  )
}

async function testNewActivityDoesNotRequestImplicitLocationWhenCityIsUnknown() {
  const originalGetApp = global.getApp
  let relocateCalls = 0
  const app = {
    globalData: { user: null, city: '' },
    relocate() {
      relocateCalls += 1
      return Promise.resolve('成都')
    },
  }
  const context = createPageContext(pageOptions[0])
  context.loadLineSources = () => {}
  global.getApp = () => app

  try {
    context.onLoad({})
    await flushAsync()
  } finally {
    global.getApp = originalGetApp
  }

  assert.strictEqual(
    relocateCalls,
    0,
    '当前城市未知时，发布页不应自动请求缺少 app.json 声明权限的模糊定位'
  )
  assert.strictEqual(context.data.form.location, '', '当前城市未知时应保留空白地点供用户填写')
}

async function run() {
  testNewActivityDefaultsToAAMode()
  testNewActivityPrefillsKnownCurrentCity()
  await testNewActivityDoesNotRequestImplicitLocationWhenCityIsUnknown()
  console.log('发布默认值测试通过')
}

run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
