const api = require('../../services/api')
const config = require('../../services/config')
const ui = require('../../utils/ui')
const {
  decorateArticle,
  articleEditorHtml,
  restoreArticleHtmlSources,
  extractWechatArticleUrl,
  articleHtmlToPlainText,
} = require('../../utils/article')

function uploadCover(source) {
  const path = String(source || '')
  if (!path || path.indexOf('cloud://') === 0 || path.indexOf('https://') === 0 || config.useMock) {
    return Promise.resolve(path)
  }
  const ext = (path.match(/\.([a-zA-Z0-9]+)$/) || [])[1] || 'jpg'
  return new Promise((resolve, reject) => {
    wx.cloud.uploadFile({
      cloudPath: `articles/${Date.now()}-${Math.floor(Math.random() * 100000)}.${ext}`,
      filePath: path,
      success: (res) => resolve(res.fileID),
      fail: () => reject(new Error('封面上传失败，请重试')),
    })
  })
}

function uploadInlineImage(source) {
  const path = String(source || '')
  if (!path || path.indexOf('cloud://') === 0 || path.indexOf('https://') === 0 || config.useMock) {
    return Promise.resolve({ fileID: path, url: path })
  }
  const ext = (path.match(/\.([a-zA-Z0-9]+)$/) || [])[1] || 'jpg'
  return new Promise((resolve, reject) => {
    wx.cloud.uploadFile({
      cloudPath: `articles/body-${Date.now()}-${Math.floor(Math.random() * 100000)}.${ext}`,
      filePath: path,
      success: (res) => resolve(res.fileID),
      fail: () => reject(new Error('正文图片上传失败，请重试')),
    })
  }).then((fileID) =>
    api
      .media([fileID])
      .then((media) => ({
        fileID,
        url: (media && media[fileID] && media[fileID].url) || fileID,
      }))
      .catch(() => ({ fileID, url: fileID }))
  )
}

Component({
  options: {
    styleIsolation: 'apply-shared',
  },

  data: {
    show: false,
    loading: false,
    list: [],
    total: 0,
    showEditor: false,
    editingId: '',
    submitting: false,
    pinningId: '',
    coverUploading: false,
    imageUploading: false,
    articleImporting: false,
    coverSrc: '',
    titleCount: 0,
    summaryCount: 0,
    contentCount: 0,
    form: {
      title: '',
      summary: '',
      content: '',
      contentHtml: '',
      cover: '',
    },
  },

  methods: {
    open() {
      this.setData({ show: true })
      return this.loadList()
    },

    close() {
      if (this.data.submitting) return
      this.setData({ show: false })
    },

    stop() {},

    loadList() {
      this.setData({ loading: true })
      return api
        .adminArticles({ pageIndex: 0, pageSize: 50 })
        .then((res) => {
          this.setData({
            list: ((res && res.list) || []).map((item) => decorateArticle(item, res && res.media)),
            total: (res && res.total) || 0,
            loading: false,
          })
          return null
        })
        .catch((err) => {
          this.setData({ loading: false })
          ui.toast((err && err.message) || '资讯列表加载失败')
        })
    },

    openEditor(e) {
      const id = String((e && e.currentTarget && e.currentTarget.dataset.id) || '')
      if (!id) {
        this.editorContext = null
        this.pendingEditorHtml = ''
        this.previewUrlToFileID = {}
        this.setData({
          showEditor: true,
          editingId: '',
          form: { title: '', summary: '', content: '', contentHtml: '', cover: '' },
          coverSrc: '',
          titleCount: 0,
          summaryCount: 0,
          contentCount: 0,
        })
        return Promise.resolve()
      }
      return api
        .adminArticleDetail(id)
        .then((article) => {
          if (!article) throw new Error('资讯不存在')
          const media = article.media || {}
          const previewUrlToFileID = {}
          Object.keys(media).forEach((fileID) => {
            const entry = media[fileID]
            if (entry && entry.url) previewUrlToFileID[entry.url] = fileID
          })
          const form = {
            title: article.title || '',
            summary: article.summary || '',
            content: article.content || '',
            contentHtml: article.contentHtml || '',
            cover: article.cover || '',
          }
          this.editorContext = null
          this.pendingEditorHtml = articleEditorHtml(article, media)
          this.previewUrlToFileID = previewUrlToFileID
          this.setData({
            showEditor: true,
            editingId: id,
            form,
            coverSrc: article.coverUrl || form.cover,
            titleCount: form.title.length,
            summaryCount: form.summary.length,
            contentCount: form.content.length,
          })
          return null
        })
        .catch((err) => ui.toast((err && err.message) || '资讯加载失败'))
    },

    closeEditor() {
      if (this.data.submitting) return
      this.editorContext = null
      this.pendingEditorHtml = ''
      this.setData({ showEditor: false })
    },

    onEditorReady() {
      this.createSelectorQuery()
        .select('#article-editor')
        .context((res) => {
          const context = res && res.context
          if (!context) return
          this.editorContext = context
          const html = this.pendingEditorHtml || ''
          context.setContents({
            html,
            success: () => {
              this.pendingEditorHtml = ''
            },
          })
        })
        .exec()
    },

    setEditorHtml(html) {
      const value = String(html || '')
      if (!this.editorContext) {
        this.pendingEditorHtml = value
        return
      }
      this.editorContext.setContents({
        html: value,
        success: () => {
          this.pendingEditorHtml = ''
        },
      })
    },

    onTitleInput(e) {
      const value = String(e.detail.value || '').slice(0, 60)
      this.setData({ form: Object.assign({}, this.data.form, { title: value }), titleCount: value.length })
    },

    onSummaryInput(e) {
      const value = String(e.detail.value || '').slice(0, 120)
      this.setData({ form: Object.assign({}, this.data.form, { summary: value }), summaryCount: value.length })
    },

    onContentInput(e) {
      const value = String(e.detail.value || '').slice(0, 10000)
      this.setData({ form: Object.assign({}, this.data.form, { content: value }), contentCount: value.length })
    },

    onEditorInput(e) {
      const detail = (e && e.detail) || {}
      const text = String(detail.text || '').slice(0, 10000)
      this.setData({ contentCount: text.length })
    },

    chooseCover() {
      if (this.data.coverUploading) return
      wx.chooseMedia({
        count: 1,
        mediaType: ['image'],
        success: (res) => {
          const file = res && res.tempFiles && res.tempFiles[0]
          if (!file) return
          this.setData({ coverUploading: true })
          uploadCover(file.tempFilePath)
            .then((cover) => {
              this.setData({
                form: Object.assign({}, this.data.form, { cover }),
                coverSrc: cover,
                coverUploading: false,
              })
              return null
            })
            .catch((err) => {
              this.setData({ coverUploading: false })
              ui.toast((err && err.message) || '封面上传失败')
            })
        },
      })
    },

    removeCover() {
      this.setData({ form: Object.assign({}, this.data.form, { cover: '' }), coverSrc: '' })
    },

    chooseContentImage() {
      if (this.data.imageUploading || this.data.submitting) return
      wx.chooseMedia({
        count: 1,
        mediaType: ['image'],
        success: (res) => {
          const file = res && res.tempFiles && res.tempFiles[0]
          if (!file) return
          this.setData({ imageUploading: true })
          uploadInlineImage(file.tempFilePath)
            .then((image) => {
              this.previewUrlToFileID = this.previewUrlToFileID || {}
              if (image.url && image.fileID) this.previewUrlToFileID[image.url] = image.fileID
              if (!this.editorContext) throw new Error('编辑器尚未准备完成，请稍后重试')
              this.editorContext.insertImage({
                src: image.url || image.fileID,
                success: () => this.setData({ imageUploading: false }),
                fail: () => {
                  this.setData({ imageUploading: false })
                  ui.toast('图片插入失败，请重试')
                },
              })
              return null
            })
            .catch((err) => {
              this.setData({ imageUploading: false })
              ui.toast((err && err.message) || '正文图片上传失败')
            })
        },
      })
    },

    importWechatArticle() {
      if (this.data.articleImporting || this.data.submitting) return Promise.resolve()
      return new Promise((resolve) => {
        wx.getClipboardData({
          success: (res) => resolve(String((res && res.data) || '')),
          fail: () => resolve(''),
        })
      })
        .then((clipboardText) => {
          const url = extractWechatArticleUrl(clipboardText)
          if (!url) {
            ui.toast('未识别到公众号链接，请复制文章链接后重试')
            return null
          }
          this.setData({ articleImporting: true })
          return api.adminArticleImport(url).then((article) => {
            if (!article || !article.contentHtml) throw new Error('没有读取到公众号正文')
            const form = this.data.form || {}
            const media = article.media || {}
            const previewUrlToFileID = Object.assign({}, this.previewUrlToFileID || {})
            Object.keys(media).forEach((fileID) => {
              const entry = media[fileID]
              if (entry && entry.url) previewUrlToFileID[entry.url] = fileID
            })
            this.previewUrlToFileID = previewUrlToFileID
            const content = String(
              article.content || articleHtmlToPlainText(article.contentHtml)
            ).slice(0, 10000)
            const nextForm = Object.assign({}, form, {
              title: String(article.title || form.title || '').slice(0, 60),
              summary: String(article.summary || form.summary || '').slice(0, 120),
              content,
              contentHtml: article.contentHtml,
            })
            this.setData({
              form: nextForm,
              titleCount: nextForm.title.length,
              summaryCount: nextForm.summary.length,
              contentCount: nextForm.content.length,
              articleImporting: false,
            })
            this.setEditorHtml(article.contentHtml)
            const imageText = article.imageCount ? `，已转存 ${article.imageCount} 张图片` : ''
            ui.toast(`公众号文章已导入${imageText}`, 'success')
            return article
          })
        })
        .catch((err) => {
          this.setData({ articleImporting: false })
          ui.toast((err && err.message) || '公众号文章导入失败，请稍后重试')
        })
    },

    getEditorContents() {
      const fallback = {
        html: this.data.form.contentHtml || '',
        text: this.data.form.content || '',
      }
      if (!this.editorContext) return Promise.resolve(fallback)
      return new Promise((resolve) => {
        this.editorContext.getContents({
          success: (res) => {
            resolve({
              html: String((res && res.html) || fallback.html),
              text: String((res && res.text) || fallback.text),
            })
          },
          fail: () => resolve(fallback),
        })
      })
    },

    save() {
      const form = this.data.form || {}
      const title = String(form.title || '').trim()
      if (!title) {
        ui.toast('请填写资讯标题')
        return Promise.resolve()
      }
      if (this.data.submitting) return Promise.resolve()
      this.setData({ submitting: true })
      return this.getEditorContents()
        .then((contents) => {
          const contentHtml = restoreArticleHtmlSources(
            contents.html || '',
            this.previewUrlToFileID || {}
          ).slice(0, 50000)
          const content = String(contents.text || '').trim().slice(0, 10000)
          const hasImage = /<img\b/i.test(contentHtml)
          if (!content && !hasImage) {
            this.setData({ submitting: false })
            ui.toast('请填写资讯正文')
            return null
          }
          return api.adminArticleSave({
            id: this.data.editingId,
            form: Object.assign({}, form, {
              content: content || '【图片】',
              contentHtml,
            }),
          })
        })
        .then((saved) => {
          if (!saved) return null
          this.setData({ submitting: false, showEditor: false })
          ui.toast(this.data.editingId ? '资讯已更新' : '资讯已发布', 'success')
          return this.loadList()
        })
        .catch((err) => {
          this.setData({ submitting: false })
          ui.toast((err && err.message) || '保存失败，请重试')
        })
    },

    togglePin(e) {
      const id = String((e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || '')
      if (!id || this.data.pinningId) return Promise.resolve()
      const target = (this.data.list || []).filter((item) => item.id === id)[0]
      if (!target) return Promise.resolve()
      const pinned = !target.isPinned
      this.setData({ pinningId: id })
      return api
        .adminArticlePin(id, pinned)
        .then(() => {
          this.setData({ pinningId: '' })
          ui.toast(pinned ? '资讯已置顶' : '已取消置顶', 'success')
          return this.loadList()
        })
        .catch((err) => {
          this.setData({ pinningId: '' })
          ui.toast((err && err.message) || '置顶操作失败，请重试')
        })
    },

    removeArticle(e) {
      const id = String((e.currentTarget.dataset && e.currentTarget.dataset.id) || '')
      if (!id) return Promise.resolve()
      return ui
        .confirm({
          title: '删除资讯',
          content: '删除后用户将立即看不到这篇文章，是否继续？',
          confirmText: '删除',
        })
        .then((ok) => {
          if (!ok) return null
          return api.adminArticleDelete(id).then(() => {
            ui.toast('资讯已删除', 'success')
            return this.loadList()
          })
        })
        .catch((err) => ui.toast((err && err.message) || '删除失败，请重试'))
    },
  },
})
