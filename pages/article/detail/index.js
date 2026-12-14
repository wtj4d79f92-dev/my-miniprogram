const api = require('../../../services/api')
const ui = require('../../../utils/ui')
const { decorateArticle } = require('../../../utils/article')

Page({
  data: {
    id: '',
    article: null,
    loading: true,
    pageScrollTop: 0,
    spreadsheetScrollLeft: 0,
  },

  onLoad(options) {
    const id = String((options && options.id) || '')
    this.setData({ id })
    if (!id) {
      this.setData({ loading: false })
      return
    }
    this.loadArticle()
  },

  loadArticle() {
    const id = this.data.id
    this.setData({ loading: true, pageScrollTop: 0, spreadsheetScrollLeft: 0 })
    return api
      .articleDetail(id, { countView: true })
      .then((article) => {
        const decorated = decorateArticle(article)
        this.setData({
          article: decorated,
          loading: false,
          pageScrollTop: 0,
          spreadsheetScrollLeft: 0,
        })
        if (decorated) {
          ui.setPageTitle(`${decorated.title} · 活动资讯`)
        }
        return null
      })
      .catch(() => {
        this.setData({ loading: false })
        ui.toast('资讯加载失败，请稍后重试')
      })
  },

  retry() {
    if (this.data.id) this.loadArticle()
  },

  onShareAppMessage() {
    const article = this.data.article
    return {
      title: (article && article.title) || '活动资讯',
      path: `/pages/article/detail/index?id=${this.data.id}`,
      imageUrl: (article && (article.coverUrl || article.cover)) || '',
    }
  },

  onSpreadsheetCellTap(e) {
    const url = String(
      (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.url) || ''
    )
    if (!/^https?:\/\//i.test(url)) return
    wx.setClipboardData({
      data: url,
      success: () => ui.toast('攻略链接已复制'),
    })
  },
})
