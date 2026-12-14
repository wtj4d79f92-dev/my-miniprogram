/**
 * 活动资讯回归测试
 *
 * 覆盖两类不可退化的产品约束：
 * 1. 资讯是底部第三个独立 Tab，位于「广场」和「我的」之间；
 * 2. 普通用户只有公开读取接口，发布 / 编辑 / 删除只存在于管理员接口。
 */
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const errors = []
const passed = []

function log(ok, message) {
  if (ok) passed.push(message)
  else errors.push(message)
}

function readJSON(relative) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relative), 'utf8'))
}

function exists(relative) {
  return fs.existsSync(path.join(ROOT, relative))
}

function createWxStub() {
  const storage = {}
  return {
    storage,
    getStorageSync(key) {
      return Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : ''
    },
    setStorageSync(key, value) {
      storage[key] = value
    },
    removeStorageSync(key) {
      delete storage[key]
    },
    showToast() {},
  }
}

async function runMockFlow() {
  const storage = {}
  global.wx = {
    getStorageSync(key) {
      return Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : ''
    },
    setStorageSync(key, value) {
      storage[key] = value
    },
    removeStorageSync(key) {
      delete storage[key]
    },
    showToast() {},
  }
  const globalData = { user: null }
  global.getApp = () => ({
    globalData,
    setUser(user) {
      globalData.user = user
    },
  })
  global.Behavior = (options) => options

  const config = require(path.join(ROOT, 'services/config'))
  config.useMock = true
  config.mockDelay = 0
  const api = require(path.join(ROOT, 'services/api'))

  if (
    typeof api.articles !== 'function' ||
    typeof api.articleDetail !== 'function' ||
    typeof api.adminArticles !== 'function' ||
    typeof api.adminArticleSave !== 'function' ||
    typeof api.adminArticleDelete !== 'function'
  ) {
    log(false, '活动资讯：公开读取与管理员管理接口必须同时存在')
    return
  }

  const denied = await api.adminArticleSave({
    form: { title: '未登录不能发布', summary: '', content: '正文', cover: '' },
  }).then(() => null, (err) => err)
  log(!!denied && denied.code === 'UNAUTHORIZED', '活动资讯：未登录不能发布文章')

  const user = await api.login({ phone: '13800002222' })
  globalData.user = user
  const created = await api.adminArticleSave({
    form: {
      title: '秋日徒步活动指南',
      summary: '路线、装备与安全提醒',
      content: '这是一篇由管理员发布的完整活动资讯正文。',
      contentHtml: '<p>这是一篇由管理员发布的完整活动资讯正文。</p>',
      cover: '',
    },
  })
  log(
    !!created && created.title === '秋日徒步活动指南' && created.status === 'published',
    '活动资讯：管理员可以发布并立即对外展示'
  )

  const publicList = await api.articles({ pageIndex: 0, pageSize: 10 })
  log(
    publicList.list.length === 1 &&
      publicList.list[0].id === created.id &&
      publicList.total === 1 &&
      publicList.list[0].authorName === '官方小助手',
    '活动资讯：公开列表只返回已发布文章'
  )

  const detail = await api.articleDetail(created.id, { countView: true })
  log(
    detail &&
      detail.content.indexOf('管理员发布') > -1 &&
      detail.contentHtml === '<p>这是一篇由管理员发布的完整活动资讯正文。</p>' &&
      detail.viewCount === 1,
    '活动资讯：正文富文本随详情保存并可读，浏览数递增'
  )

  const updated = await api.adminArticleSave({
    id: created.id,
    form: {
      title: '秋日徒步活动指南（更新）',
      summary: '新版摘要',
      content: '更新后的活动资讯正文。',
      cover: '',
    },
  })
  const afterUpdate = await api.articles({ pageIndex: 0, pageSize: 10 })
  log(
    updated.id === created.id &&
      afterUpdate.list.length === 1 &&
      afterUpdate.list[0].title === '秋日徒步活动指南（更新）',
    '活动资讯：管理员编辑后公开列表立即显示新内容'
  )

  if (typeof api.adminArticlePin !== 'function') {
    log(false, '活动资讯：管理员接口支持置顶和取消置顶文章')
  } else {
    const first = await api.adminArticleSave({
      form: {
        title: '较早发布的置顶指南',
        summary: '',
        content: '第一篇资讯正文',
        cover: '',
      },
    })
    const second = await api.adminArticleSave({
      form: {
        title: '较新发布的普通指南',
        summary: '',
        content: '第二篇资讯正文',
        cover: '',
      },
    })
    storage.admin_articles = storage.admin_articles.map((item) => {
      if (item.id === first.id) {
        return Object.assign({}, item, { createTime: 1000, updateTime: 1000 })
      }
      if (item.id === second.id) {
        return Object.assign({}, item, { createTime: 2000, updateTime: 2000 })
      }
      return Object.assign({}, item, { createTime: 500, updateTime: 500 })
    })

    const originalNow = Date.now
    let pinnedFirst
    let pinnedSecond
    try {
      Date.now = () => 100000
      pinnedFirst = await api.adminArticlePin(first.id, true)
      Date.now = originalNow
      const publicAfterFirstPin = await api.articles({
        pageIndex: 0,
        pageSize: 10,
        keyword: '指南',
      })
      const adminAfterFirstPin = await api.adminArticles({ pageIndex: 0, pageSize: 10 })
      log(
        pinnedFirst.isPinned === true &&
          pinnedFirst.pinTime === 100000 &&
          publicAfterFirstPin.list[0].id === first.id &&
          adminAfterFirstPin.list[0].id === first.id,
        '活动资讯：置顶文章优先展示在公开与管理列表'
      )

      Date.now = () => 200000
      pinnedSecond = await api.adminArticlePin(second.id, true)
      Date.now = originalNow
      const publicAfterSecondPin = await api.articles({
        pageIndex: 0,
        pageSize: 10,
        keyword: '指南',
      })
      log(
        pinnedSecond.pinTime === 200000 &&
          publicAfterSecondPin.list[0].id === second.id &&
          publicAfterSecondPin.list[1].id === first.id,
        '活动资讯：多篇置顶按最近置顶时间倒序'
      )

      const unpinnedSecond = await api.adminArticlePin(second.id, false)
      await api.adminArticlePin(first.id, false)
      const publicAfterUnpin = await api.articles({
        pageIndex: 0,
        pageSize: 10,
        keyword: '指南',
      })
      log(
        unpinnedSecond.isPinned === false &&
          unpinnedSecond.pinTime === 0 &&
          publicAfterUnpin.list[0].id === second.id &&
          publicAfterUnpin.list[1].id === first.id,
        '活动资讯：取消置顶后恢复原有发布时间排序'
      )
    } finally {
      Date.now = originalNow
    }
    await api.adminArticleDelete(first.id)
    await api.adminArticleDelete(second.id)
  }

  const removed = await api.adminArticleDelete(created.id)
  const afterDelete = await api.articles({ pageIndex: 0, pageSize: 10 })
  log(
    removed && removed.removed === true && afterDelete.list.length === 0,
    '活动资讯：管理员删除后文章不再对外展示'
  )

  storage.admin_articles = [
    {
      id: 'route_sheet_fixture',
      _id: 'route_sheet_fixture',
      status: 'published',
      isPinned: false,
      pinTime: 0,
      viewCount: 0,
      title: '成都周边徒步路线大全',
      summary: '包含路线、难度、导航与攻略链接',
      content: '共 2 条路线',
      contentHtml: '',
      cover: '',
      createTime: 3000,
      updateTime: 3000,
      spreadsheet: {
        columns: [
          { key: 'city', title: '城市', width: 11.4609 },
          { key: 'routeName', title: '路线名称', width: 26.7109 },
          { key: 'guideUrl', title: '攻略链接', width: 53.9727 },
        ],
        rows: [
          ['彭州市', '杨家山', 'https://mp.weixin.qq.com/s/route-demo'],
          ['大邑县', '大鹏村', ''],
        ],
      },
    },
  ]
  const routeSearch = await api.articles({
    pageIndex: 0,
    pageSize: 10,
    keyword: '杨家山',
  })
  log(
    routeSearch.total === 1 && routeSearch.list[0].spreadsheet === undefined,
    '活动资讯：表格资讯可从路线名称搜索到，列表响应不携带整张表格'
  )
  const routeDetail = await api.articleDetail('route_sheet_fixture')
  log(
    routeDetail &&
      routeDetail.spreadsheet &&
      routeDetail.spreadsheet.rows.length === 2 &&
      routeDetail.spreadsheet.rowCount === 2,
    '活动资讯：表格资讯详情返回完整表格视图数据'
  )
  storage.admin_articles = []
  return api
}

async function runAdminManagerFlow(api) {
  const componentPath = path.join(ROOT, 'components/article-manager/index.js')
  if (!fs.existsSync(componentPath)) {
    log(false, '活动资讯：审核后台存在管理员管理组件')
    return
  }
  const definitions = []
  const previousComponent = global.Component
  global.Component = (options) => definitions.push(options)
  delete require.cache[require.resolve(componentPath)]
  require(componentPath)
  global.Component = previousComponent
  const definition = definitions[0]
  if (!definition) {
    log(false, '活动资讯：管理员管理组件可以注册')
    return
  }
  const ctx = Object.assign({}, definition.methods || {})
  ctx.data = JSON.parse(JSON.stringify(definition.data || {}))
  ctx.setData = function setData(patch) {
    Object.assign(this.data, patch)
  }

  await ctx.open()
  log(ctx.data.show === true && Array.isArray(ctx.data.list), '活动资讯后台：审核人可以打开管理列表')
  ctx.openEditor()
  ctx.onTitleInput({ detail: { value: '周末出行安全提醒' } })
  ctx.onSummaryInput({ detail: { value: '出发前请检查天气与装备' } })
  ctx.onContentInput({ detail: { value: '关注天气变化，携带必要装备，并按计划返回。' } })
  await ctx.save()
  log(
    ctx.data.showEditor === false &&
      ctx.data.list.some((item) => item.title === '周末出行安全提醒'),
    '活动资讯后台：管理员填写表单后完成发布并刷新列表'
  )

  if (typeof ctx.togglePin !== 'function') {
    log(false, '活动资讯后台：管理列表支持置顶和取消置顶文章')
  } else {
    const target = ctx.data.list.filter((item) => item.title === '周末出行安全提醒')[0]
    await ctx.togglePin({ currentTarget: { dataset: { id: target.id } } })
    const pinned = ctx.data.list.filter((item) => item.id === target.id)[0]
    await ctx.togglePin({ currentTarget: { dataset: { id: target.id } } })
    const unpinned = ctx.data.list.filter((item) => item.id === target.id)[0]
    log(
      pinned && pinned.isPinned === true && unpinned && unpinned.isPinned === false,
      '活动资讯后台：管理列表支持置顶和取消置顶文章'
    )
  }

  await ctx.openEditor()
  ctx.editorContext = {
    getContents(options) {
      options.success({
        html: '<p>图文路线说明</p><img src="https://cdn.test/inline.jpg">',
        text: '图文路线说明',
        delta: { ops: [] },
      })
    },
  }
  ctx.previewUrlToFileID = {
    'https://cdn.test/inline.jpg': 'cloud://inline.jpg',
  }
  ctx.onTitleInput({ detail: { value: '图文路线说明' } })
  await ctx.save()
  const richArticle = ctx.data.list.filter((item) => item.title === '图文路线说明')[0]
  log(
    !!richArticle &&
      richArticle.content === '图文路线说明' &&
      richArticle.contentHtml.indexOf('<img src="cloud://inline.jpg"') > -1,
    '活动资讯后台：保存正文时读取富文本并把预览图片换回云文件 ID'
  )

  const originalImport = api.adminArticleImport
  let importedUrl = ''
  let importedHtml = ''
  api.adminArticleImport = (url) => {
    importedUrl = url
    return Promise.resolve({
      title: '公众号路线文章',
      summary: '从公众号导入的摘要',
      contentHtml:
        '<p>公众号正文</p><img src="https://tmp.test/imported-body.jpg">',
      media: {
        'cloud://imported-body.jpg': { url: 'https://tmp.test/imported-body.jpg' },
      },
    })
  }
  global.wx.getClipboardData = (options) => {
    options.success({
      data: '公众号路线文章 https://mp.weixin.qq.com/s/import-demo',
    })
  }
  await ctx.openEditor()
  ctx.editorContext = {
    setContents(options) {
      importedHtml = options.html
      if (options.success) options.success()
    },
  }
  await ctx.importWechatArticle()
  log(
    importedUrl === 'https://mp.weixin.qq.com/s/import-demo' &&
      ctx.data.form.title === '公众号路线文章' &&
      ctx.data.form.summary === '从公众号导入的摘要' &&
      ctx.data.form.content === '公众号正文' &&
      ctx.data.contentCount === 5 &&
      importedHtml === '<p>公众号正文</p><img src="https://tmp.test/imported-body.jpg">' &&
      ctx.previewUrlToFileID['https://tmp.test/imported-body.jpg'] ===
        'cloud://imported-body.jpg',
    '活动资讯后台：读取剪贴板文章链接并回填标题、摘要和图文正文'
  )
  api.adminArticleImport = originalImport
  delete global.wx.getClipboardData
}

function checkArticleDetailSpreadsheetAction() {
  const pagePath = path.join(ROOT, 'pages/article/detail/index.js')
  const pageOptions = []
  const copied = []
  const originalPage = global.Page
  const originalWx = global.wx
  global.Page = (options) => pageOptions.push(options)
  global.wx = {
    setClipboardData(options) {
      copied.push(options && options.data)
      if (options && options.success) options.success({})
    },
    showToast() {},
  }
  delete require.cache[require.resolve(pagePath)]
  require(pagePath)
  global.Page = originalPage
  const page = pageOptions[0]
  if (!page || typeof page.onSpreadsheetCellTap !== 'function') {
    global.wx = originalWx
    log(false, '活动资讯详情：攻略链接单元格支持点击复制')
    return
  }
  page.onSpreadsheetCellTap({
    currentTarget: { dataset: { url: 'https://mp.weixin.qq.com/s/route-demo' } },
  })
  page.onSpreadsheetCellTap({ currentTarget: { dataset: { url: '' } } })
  log(
    copied.length === 1 && copied[0] === 'https://mp.weixin.qq.com/s/route-demo',
    '活动资讯详情：点击表格里的攻略链接会复制地址，空白单元格不响应'
  )
  global.wx = originalWx
}

async function run() {
  const appJson = readJSON('app.json')
  const tabList = (appJson.tabBar && appJson.tabBar.list) || []
  log(
    tabList.length === 4 &&
      tabList[2].pagePath === 'pages/article/index' &&
      tabList[2].text === '活动资讯',
    '活动资讯：底部导航新增第三个「活动资讯」Tab'
  )
  log(
    appJson.pages.indexOf('pages/article/index') > -1 &&
      appJson.pages.indexOf('pages/article/detail/index') > -1,
    '活动资讯：列表与详情页已经注册'
  )
  ;['js', 'json', 'wxml', 'wxss'].forEach((ext) => {
    log(exists(`pages/article/index.${ext}`), `活动资讯：列表页文件存在 ${ext}`)
    log(exists(`pages/article/detail/index.${ext}`), `活动资讯：详情页文件存在 ${ext}`)
  })
  const articleUtilPath = path.join(ROOT, 'utils/article.js')
  if (!fs.existsSync(articleUtilPath)) {
    log(false, '活动资讯：前后端共用的展示字段补全工具存在')
  } else {
    const {
      decorateArticle,
      plainTextToArticleHtml,
      articleEditorHtml,
      restoreArticleHtmlSources,
      constrainArticleHtmlImages,
      extractWechatArticleUrl,
      articleHtmlToPlainText,
    } = require(articleUtilPath)
    const formatted = decorateArticle({
      id: 'article_fixture',
      title: '固定样例',
      createTime: new Date(2026, 10, 10, 12, 0).getTime(),
      viewCount: 3,
      author: { nickName: '资讯编辑' },
    })
    log(
      formatted.authorName === '官方小助手' &&
        formatted.authorText === '官' &&
        formatted.timeText.indexOf('11月10日') > -1,
      '活动资讯：发布者统一展示为官方小助手'
    )
    const withMedia = decorateArticle(
      { id: 'media_fixture', title: '媒体样例', cover: 'cloud://article-cover.jpg' },
      { 'cloud://article-cover.jpg': { url: 'https://cdn.test/article-cover.jpg' } }
    )
    log(
      withMedia.coverUrl === 'https://cdn.test/article-cover.jpg',
      '活动资讯：管理端把云存储封面换成可访问地址'
    )

    if (
      typeof plainTextToArticleHtml !== 'function' ||
      typeof articleEditorHtml !== 'function' ||
      typeof restoreArticleHtmlSources !== 'function' ||
      typeof constrainArticleHtmlImages !== 'function' ||
      typeof extractWechatArticleUrl !== 'function' ||
      typeof articleHtmlToPlainText !== 'function'
    ) {
      log(false, '活动资讯：正文富文本需要纯文本兼容、编辑器预览和保存时媒体地址还原')
    } else {
      const plainHtml = plainTextToArticleHtml('第一行\n第二行 <继续>')
      log(
        plainHtml === '<p>第一行</p><p>第二行 &lt;继续&gt;</p>',
        '活动资讯：旧版纯文本正文可安全转换成富文本'
      )

      const media = {
        'cloud://article-body.jpg': { url: 'https://cdn.test/article-body.jpg' },
      }
      const editorHtml = articleEditorHtml(
        {
          content: '正文',
          contentHtml: '<p>正文</p><img src="cloud://article-body.jpg">',
        },
        media
      )
      log(
        editorHtml === '<p>正文</p><img src="https://cdn.test/article-body.jpg">',
        '活动资讯：编辑已有富文本时正文图片可预览'
      )
      log(
        restoreArticleHtmlSources(
          '<p>正文</p><img src="https://cdn.test/article-body.jpg">',
          { 'https://cdn.test/article-body.jpg': 'cloud://article-body.jpg' }
        ) === '<p>正文</p><img src="cloud://article-body.jpg">',
        '活动资讯：正文图片保存时换回云存储文件 ID'
      )
      log(
        constrainArticleHtmlImages('<p>正文</p><img src="https://cdn.test/body.jpg">') ===
          '<p>正文</p><img src="https://cdn.test/body.jpg" style="max-width:100%;height:auto;display:block;margin:18px 0;border-radius:8px;">',
        '活动资讯：详情正文图片宽度不溢出且高度按比例缩放'
      )
      log(
        extractWechatArticleUrl(
          '一篇公众号文章\nhttps://mp.weixin.qq.com/s/AbCdEf?scene=1&from=timeline'
        ) === 'https://mp.weixin.qq.com/s/AbCdEf?scene=1&from=timeline',
        '活动资讯：从剪贴板分享文案中识别公众号文章链接'
      )
      log(
        extractWechatArticleUrl('https://mp.weixin.qq.com.evil.test/s/AbCdEf') === '',
        '活动资讯：公众号导入拒绝伪造域名链接'
      )
      log(
        articleHtmlToPlainText(
          '<p>第一段</p><p>第二段 <strong>重点</strong></p><img src="https://cdn.test/img.jpg">'
        ) === '第一段\n第二段 重点',
        '活动资讯：公众号回填后可从正文 HTML 恢复纯文本计数'
      )

      const sheetArticle = decorateArticle({
        id: 'route_sheet_fixture',
        title: '成都周边徒步路线大全',
        spreadsheet: {
          columns: [
            { key: 'city', title: '城市', width: 11.4609 },
            { key: 'routeName', title: '路线名称', width: 26.7109 },
            { key: 'guideUrl', title: '攻略链接', width: 53.9727 },
          ],
          rows: [
            ['彭州市', '杨家山', 'https://mp.weixin.qq.com/s/route-demo'],
            ['大邑县', '大鹏村', ''],
          ],
        },
      })
      const sheet = sheetArticle && sheetArticle.spreadsheet
      log(
        !!sheet &&
          sheet.columns.length === 3 &&
          sheet.columns[0].width === 189 &&
          sheet.columns[1].width === 441 &&
          sheet.columns[2].width === 891 &&
          sheet.totalWidth === 1521 &&
          sheet.rows.length === 2 &&
          sheet.rows[0].cells[1].text === '杨家山' &&
          sheet.rows[0].cells[2].url === 'https://mp.weixin.qq.com/s/route-demo' &&
          sheet.rows[1].cells[2].url === '' &&
          sheet.rowCount === 2,
        '活动资讯：表格正文按原列宽比例转换成可渲染的单元格和可点击链接'
      )
    }
  }

  const routeImportPath = path.join(ROOT, 'scripts/import-route-xlsx.js')
  if (!fs.existsSync(routeImportPath)) {
    log(false, '路线表格导入：转换脚本必须存在')
  } else {
    const { buildRouteArticle, parseSharedStrings } = require(routeImportPath)
    const imported = buildRouteArticle({
      sourceFile: '成都周边徒步路线大全（持续更新ing）.xlsx',
      sheetName: '徒步路线表',
      widths: [11.4609, 26.7109, 21.7109, 14.7031, 17.2734, 16.7344, 17.4023, 35.7109, 10.7109, 53.9727],
      rows: [
        ['那远山Pro', '', '', '', '', '', '', '', '', ''],
        ['*数据来源于网络以及个人探索汇总，出行前请在网上搜索最新动态消息', '', '', '', '', '', '', '', '', ''],
        ['城市', '路线名称', '难度', '长度（km）', '累计爬升（m）', '预计耗时（h）', '最高海拔（m）', '导航地点', '更新时间', '攻略链接'],
        ['彭州市', '杨家山', '🌟', '5.28', '541', '4.5', '1072', '花园村党群服务中心', '20261207', 'https://mp.weixin.qq.com/s/route-demo'],
        ['大邑县', '大鹏村', '🌟🌟', '6.39', '404', '5', '1130', '大鹏鲸柏古树公园', '20261122', ''],
      ],
      hyperlinks: {
        J4: 'https://mp.weixin.qq.com/s/route-demo',
      },
      now: 1765728000000,
    })
    const importedRows = imported && imported.spreadsheet && imported.spreadsheet.rows
    const importedColumns = imported && imported.spreadsheet && imported.spreadsheet.columns
    const serialized = JSON.stringify(imported)
    log(
      !!imported &&
        imported._id === 'official_chengdu_hiking_routes' &&
        imported.title === '成都周边徒步路线大全（持续更新ing）' &&
        importedColumns.length === 10 &&
        importedColumns[0].width === 11.4609 &&
        importedRows.length === 2 &&
        importedRows[0][1] === '杨家山' &&
        importedRows[0][2] === '🌟' &&
        importedRows[0][3] === 5.28 &&
        importedRows[0][9] === 'https://mp.weixin.qq.com/s/route-demo' &&
        serialized.indexOf('那远山Pro') === -1 &&
        serialized.indexOf('数据来源于网络') === -1,
      '路线表格导入：自动识别表头并剔除文件原有的标题与来源说明'
    )
    const shared = parseSharedStrings(
      '<sst><si xmlns="http://example.test"><r><t>那远山Pro</t></r></si><si><t>城市</t></si></sst>'
    )
    log(
      Array.isArray(shared) && shared[0] === '那远山Pro' && shared[1] === '城市',
      '路线表格导入：首个共享字符串带 XML 命名空间时仍保持正确行序'
    )
  }

  const cloudArticleMediaPath = path.join(
    ROOT,
    'cloudfunctions/activity/lib/article-media.js'
  )
  if (!fs.existsSync(cloudArticleMediaPath)) {
    log(false, '活动资讯：云端需要解析正文富文本中的云存储图片')
  } else {
    const { collectArticleMediaFileIDs, resolveArticleHtmlMedia } = require(cloudArticleMediaPath)
    const html = '<p>路线</p><img src="cloud://body-a.jpg"><img src="https://cdn.test/keep.jpg">'
    const ids = collectArticleMediaFileIDs({
      cover: 'cloud://cover.jpg',
      contentHtml: html,
    })
    log(
      ids.length === 2 &&
        ids.indexOf('cloud://cover.jpg') > -1 &&
        ids.indexOf('cloud://body-a.jpg') > -1,
      '活动资讯：云端一次收集封面和正文里的云图片'
    )
    log(
      resolveArticleHtmlMedia(html, {
        'cloud://body-a.jpg': { url: 'https://cdn.test/body-a.jpg' },
      }) ===
        '<p>路线</p><img src="https://cdn.test/body-a.jpg"><img src="https://cdn.test/keep.jpg">',
      '活动资讯：详情下发前替换正文云图片地址'
    )
  }

  const articleImportPath = path.join(ROOT, 'cloudfunctions/admin/lib/article-import.js')
  if (!fs.existsSync(articleImportPath)) {
    log(false, '活动资讯：云函数需要解析公众号文章正文与图片')
  } else {
    const {
      parseWechatArticleHtml,
      replaceImportedArticleImageSources,
      mapWithConcurrency,
      isAllowedWechatImageUrl,
    } = require(articleImportPath)
    const fixture = `
      <html><head>
        <meta property="og:description" content="路线、装备与安全提醒">
      </head><body>
        <h1 id="activity-name">周末 <strong>徒步</strong> 指南 &amp; 提醒</h1>
        <div id="js_content">
          <section>第一段正文</section>
          <mp-style-type data-value=".rich_media_content{}">.rich_media_content{}</mp-style-type>
          <p>第二段 <strong>重点</strong></p>
          <p><img data-src="//mmbiz.qpic.cn/demo/one.jpg" src="data:image/gif;base64,R0lGOD"></p>
          <script>alert('xss')</script>
        </div>
      </body></html>
    `
    const parsed = parseWechatArticleHtml(fixture, 'https://mp.weixin.qq.com/s/demo')
    log(
      parsed.title === '周末 徒步 指南 & 提醒' &&
        parsed.summary === '路线、装备与安全提醒' &&
        parsed.contentHtml ===
          '<p>第一段正文</p><p>第二段 <strong>重点</strong></p><p><img src="https://mmbiz.qpic.cn/demo/one.jpg"></p>' &&
        parsed.imageUrls.length === 1,
      '活动资讯：公众号 HTML 可提取标题、摘要、正文和懒加载图片'
    )
    log(
      replaceImportedArticleImageSources(
        parsed.contentHtml,
        { 'https://mmbiz.qpic.cn/demo/one.jpg': 'cloud://body-one.jpg' }
      ) ===
        '<p>第一段正文</p><p>第二段 <strong>重点</strong></p><p><img src="cloud://body-one.jpg"></p>',
      '活动资讯：公众号正文图片转存后替换为云存储文件 ID'
    )
    if (typeof mapWithConcurrency !== 'function') {
      log(false, '活动资讯：公众号多图转存需要限制并发，避免云函数超时')
    } else {
      let active = 0
      let maxActive = 0
      const results = await mapWithConcurrency([1, 2, 3, 4], 2, (value) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        return Promise.resolve().then(() => {
          active -= 1
          return value * 2
        })
      })
      log(
        maxActive === 2 && results.join(',') === '2,4,6,8',
        '活动资讯：公众号多图转存保持顺序且最多两张并发'
      )
    }
    log(
      isAllowedWechatImageUrl('https://mmbiz.qpic.cn/demo/one.jpg') === true &&
        isAllowedWechatImageUrl('https://mmbiz.qpic.cn.evil.test/one.jpg') === false &&
        isAllowedWechatImageUrl('http://127.0.0.1/private.jpg') === false,
      '活动资讯：公众号图片转存只允许微信图片 CDN'
    )
  }

  const api = await runMockFlow()
  if (api) await runAdminManagerFlow(api)
  checkArticleDetailSpreadsheetAction()
}

run()
  .catch((error) => {
    log(false, `活动资讯测试执行异常：${error && error.stack ? error.stack.split('\n')[0] : error}`)
  })
  .then(() => {
    console.log(`\n通过 ${passed.length} 项，失败 ${errors.length} 项\n`)
    if (errors.length) {
      console.log('失败项：')
      errors.forEach((item) => console.log(`  ✗ ${item}`))
    } else {
      console.log('✅ 活动资讯检查全部通过')
    }
    process.exitCode = errors.length ? 1 : 0
  })
