const api = require('../../services/api')
const ui = require('../../utils/ui')
const { decorateArticle } = require('../../utils/article')

const PAGE_SIZE = 10

Page({
  data: {
    topBarStyle: '',
    keyword: '',
    list: [],
    pageIndex: 0,
    hasMore: false,
    loading: true,
    loadingMore: false,
    refreshing: false,
  },

  onLoad() {
    this.setData({ topBarStyle: ui.getTopBarStyle() })
    this.loadList(true)
  },

  onShow() {
    if (this.getTabBar && this.getTabBar()) {
      this.getTabBar().setData({ selected: 2 })
    }
    ui.setPageTitle('活动资讯 · 旷行吖')
    if (this._loadedOnce) this.loadList(true)
    this._loadedOnce = true
  },

  onKeywordInput(e) {
    this.setData({ keyword: String(e.detail.value || '') })
  },

  onKeywordConfirm() {
    this.loadList(true)
  },

  onKeywordClear() {
    this.setData({ keyword: '' })
    this.loadList(true)
  },

  onRefresh() {
    this.setData({ refreshing: true })
    this.loadList(true)
  },

  loadMore() {
    if (!this.data.hasMore || this.data.loading || this.data.loadingMore) return
    this.loadList(false)
  },

  loadList(reset) {
    const pageIndex = reset ? 0 : this.data.pageIndex + 1
    this.setData(reset ? { loading: true } : { loadingMore: true })
    return api
      .articles({
        pageIndex,
        pageSize: PAGE_SIZE,
        keyword: this.data.keyword,
      })
      .then((res) => {
        const incoming = ((res && res.list) || []).map(decorateArticle)
        this.setData({
          list: reset ? incoming : this.data.list.concat(incoming),
          pageIndex,
          hasMore: !!(res && res.hasMore),
          loading: false,
          loadingMore: false,
          refreshing: false,
        })
        return null
      })
      .catch(() => {
        this.setData({ loading: false, loadingMore: false, refreshing: false })
        ui.toast('资讯加载失败，请稍后重试')
      })
  },

  onCardTap(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    wx.navigateTo({ url: `/pages/article/detail/index?id=${id}` })
  },
})
