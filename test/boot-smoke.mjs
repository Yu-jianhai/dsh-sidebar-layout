/**
 * 无浏览器冒烟测试：用最小 DOM 桩把 lib/client.js 跑起来。
 *
 * 目的不是模拟 DSH，而是抓真会致命的那一类错误：
 *   - 模块加载契约（__ModuleLoader__.load / factory / exports.apply）
 *   - apply(ctx) 在 slots 服务可用时能否走完注册
 *   - 找到 nav 之后，偏好能否真的落到 DOM（order / display / max-height / 密度）
 *   - 卸载时能否把 DOM 还原（不留 style.order）
 *
 * 跑法：node test/boot-smoke.mjs
 */

import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

// #region 最小 DOM 桩
const NOTHING = () => null

class FakeEl {
  static rectReads = 0

  constructor(tagName, attrs = {}, options = {}) {
    this.tagName = String(tagName).toUpperCase()
    this.attributes = { ...attrs }
    this.children = []
    this.parentElement = null
    this.style = {}
    this.dataset = {}
    this.listeners = new Map()
    this.innerText = ''
    this.innerHTML = ''
    this.isConnected = options.connected !== false
    this.rect = options.rect || { top: 0, left: 0, width: 180, height: 36, right: 180, bottom: 36 }
    // 布局度量：拖拽表现层要读 offsetHeight / clientWidth / scrollY
    this.offsetWidth = this.rect.width
    this.offsetHeight = this.rect.height
    this.clientWidth = this.rect.width
    this.clientHeight = this.rect.height
    this.scrollTop = 0
    this.scrollLeft = 0
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value)
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null
  }
  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
  }
  removeAttribute(name) {
    delete this.attributes[name]
  }
  remove() {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter((child) => child !== this)
      this.parentElement = null
    }
    this.isConnected = false
  }
  appendChild(child) {
    child.parentElement = this
    child.isConnected = true
    this.children.push(child)
    return child
  }
  addEventListener(type, fn) {
    this.listeners.set(type, fn)
  }
  removeEventListener(type) {
    this.listeners.delete(type)
  }
  getBoundingClientRect() {
    FakeEl.rectReads += 1
    return this.rect
  }
  cloneNode(deep = true) {
    const copy = new FakeEl(this.tagName, { ...this.attributes }, { rect: { ...this.rect } })
    copy.style = { ...this.style }
    copy.dataset = { ...this.dataset }
    copy.className = this.className
    if (deep) {
      this.children.forEach((child) => copy.appendChild(child.cloneNode(true)))
    }
    return copy
  }
  contains(node) {
    if (node === this) return true
    return this.children.some((child) => child.contains(node))
  }
  querySelector(selector) {
    const want = String(selector).toUpperCase()
    const stack = [...this.children]
    while (stack.length) {
      const node = stack.shift()
      if (node.tagName === want) return node
      stack.push(...node.children)
    }
    return null
  }
  querySelectorAll(selector) {
    const want = String(selector).toUpperCase()
    const found = []
    const stack = [...this.children]
    while (stack.length) {
      const node = stack.shift()
      if (node.tagName === want) found.push(node)
      stack.push(...node.children)
    }
    return found
  }
  closest(selector) {
    let node = this
    const want = String(selector).toUpperCase()
    while (node) {
      if (node.tagName === want) return node
      node = node.parentElement
    }
    return null
  }
}

const STORE = new Map()
globalThis.localStorage = {
  getItem: (key) => (STORE.has(key) ? STORE.get(key) : null),
  setItem: (key, value) => STORE.set(key, String(value)),
  removeItem: (key) => STORE.delete(key),
}

const head = new FakeEl('head')
const body = new FakeEl('body')
const document_ = {
  head,
  body,
  createElement: (tag) => new FakeEl(tag),
  querySelector: NOTHING,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
}

const timers = []
const timeouts = []
const windowListeners = new Map()
const window_ = {
  document: document_,
  innerWidth: 1440,
  innerHeight: 900,
  setInterval: (fn) => {
    timers.push(fn)
    return timers.length
  },
  clearInterval: () => {},
  setTimeout: (fn) => {
    timeouts.push(fn)
    return timeouts.length
  },
  clearTimeout: () => {},
  requestAnimationFrame: (fn) => {
    fn()
    return 1
  },
  cancelAnimationFrame: () => {},
  addEventListener: (type, fn) => {
    windowListeners.set(type, fn)
  },
  removeEventListener: (type) => {
    windowListeners.delete(type)
  },
  matchMedia: () => ({ matches: false }),
  __ModuleLoader__: {
    load: (definition) => {
      window_.__def = definition
    },
  },
}

globalThis.window = window_
globalThis.document = document_
globalThis.MutationObserver = class {
  constructor(callback) {
    this.callback = callback
  }
  observe() {}
  disconnect() {}
}
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
}

globalThis.getComputedStyle = (el) => ({
  position: (el && el.style && el.style.position) || 'static',
  overflowY: 'visible',
  getPropertyValue: () => '',
})

/** 跑掉排队的一次性定时器（吸附动画的兜底倒计时就走这里） */
const flushTimeouts = () => {
  const queued = timeouts.splice(0, timeouts.length)
  queued.forEach((fn) => fn())
}
// #endregion

const ReactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: 'Fragment',
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial === undefined ? null : initial }),
  Component: class Component {
    constructor(props) {
      this.props = props
    }
    setState() {}
  },
}
const requireStub = (specifier) => {
  if (specifier === 'react') return ReactStub
  if (specifier === 'react-dom') return { createPortal: (node) => node }
  throw new Error(`unexpected require: ${specifier}`)
}

// 预置一份「已改过」的偏好，用来验证加载路径
STORE.set(
  'dsh-sidebar-layout:v1',
  JSON.stringify({ v: 1, order: [], hidden: ['plugins'], maxRows: 6, density: 'compact' }),
)

const PANELS = [
  { id: 'plugins', order: 0, label: '插件' },
  { id: 'dsh-market', order: 1, label: '插件市场' },
  { id: 'schedules', order: 10, label: '定时任务' },
  { id: 'dsh-context', order: 20, label: '上下文' },
  { id: 'task-board', order: 20, label: '任务板' },
  { id: 'skill-explorer', order: 30, label: '技能' },
  { id: 'dsh-session-progress', order: 40, label: '进度日志' },
  { id: 'dsh-ppt.workbench', order: 57, label: 'PPT 工作台' },
]

// #region 组装侧栏 DOM：root > nav > button* + 更多行；root > foot > anchor
const root = new FakeEl('div', {}, { rect: { top: 0, left: 0, width: 240, height: 900, right: 240, bottom: 900 } })
const nav = new FakeEl('nav', { 'aria-label': '全局面板' }, { rect: { top: 60, left: 0, width: 240, height: 350, right: 240, bottom: 410 } })
// 新版宿主（2026-11-13 起）：nav > div.panelEntry > button.panelRow + button.panelUnpin
const rowEls = []
const rowButtons = []
PANELS.forEach((panel, index) => {
  const top = 60 + index * 38
  const entry = new FakeEl('div', { class: 'panelEntry' }, { rect: { top, left: 0, width: 216, height: 36, right: 216, bottom: top + 36 } })
  const btn = new FakeEl('button', { 'aria-label': panel.label }, { rect: { top: top + 2, left: 0, width: 216, height: 32, right: 216, bottom: top + 34 } })
  const unpin = new FakeEl('button', { 'aria-label': `取消固定 ${panel.label}` }, { rect: { top: top + 2, left: 188, width: 28, height: 28, right: 216, bottom: top + 30 } })
  entry.appendChild(btn)
  entry.appendChild(unpin)
  nav.appendChild(entry)
  rowEls.push(entry)
  rowButtons.push(btn)
})
const moreRow = new FakeEl('button', { 'aria-haspopup': 'menu', 'aria-label': '更多' }, { rect: { top: 60 + 8 * 38, left: 0, width: 216, height: 36, right: 216, bottom: 96 + 8 * 38 } })
nav.appendChild(moreRow)
root.appendChild(nav)
const foot = new FakeEl('div')
const footWrap = new FakeEl('div')
const anchor = new FakeEl('button', { 'data-dsl-anchor': '1' }, { rect: { top: 860, left: 0, width: 28, height: 28, right: 28, bottom: 888 } })
footWrap.appendChild(anchor)
foot.appendChild(footWrap)
root.appendChild(foot)

document_.querySelector = (selector) => {
  if (selector === '[data-dsl-anchor="1"]') return anchor
  return null
}
// #endregion

const clientPath = path.resolve(import.meta.dirname, '../lib/client.js')
await import(pathToFileURL(clientPath).href)

assert.ok(window_.__def, '模块没有向 __ModuleLoader__ 注册')
assert.equal(window_.__def.id, 'dsh-sidebar-layout')
const mod = window_.__def.factory(requireStub)
assert.equal(typeof mod.apply, 'function', 'exports.apply 缺失')
assert.deepEqual(mod.inject, ['slots'], 'inject 应只依赖 slots')

const registered = []
const injected = []
let disposer = null
const ctx = {
  slots: {
    register: (options, component) => {
      registered.push({ ...options, component })
      return () => {}
    },
    inject: (slot, factory) => {
      injected.push(slot)
      const iterator = factory()
      // 真实框架会驱动 generator 走到第一个 yield，卸载时再 return()
      if (!iterator || typeof iterator.next !== 'function') return () => {}
      const first = iterator.next()
      if (first.done) return () => {}
      const dispose = first.value
      return () => {
        if (typeof dispose === 'function') {
          try {
            dispose()
          } catch {
            /* 桩不需要计较 */
          }
        }
        if (typeof iterator.return === 'function') iterator.return()
      }
    },
    entriesOfSlot: (slot) => (slot === 'sidebar.panellist' ? PANELS.map((panel) => ({ options: panel })) : []),
    entries: () => [],
    subscribe: () => () => {},
  },
  effect: (fn) => {
    disposer = fn()
  },
}

mod.apply(ctx)
assert.deepEqual(injected, ['sidebar.footer.action', 'settings.section'], '应注入两个槽')
assert.equal(registered.length, 2, '应注册底栏按钮 + 设置页')
assert.deepEqual(registered.map((item) => item.name), ['sidebar.footer.action', 'settings.section'])
assert.equal(registered[1].order, 70)

// #region 设置页必须真的画出内容（空白页 = 用户眼里的「没有设置界面」）
const collect = (node, out = { nodes: [], texts: [] }) => {
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out)
    return out
  }
  if (!node || typeof node !== 'object') {
    if (typeof node === 'string' || typeof node === 'number') out.texts.push(String(node))
    return out
  }
  out.nodes.push(node)
  for (const child of node.children || []) collect(child, out)
  return out
}

const SettingsBoundary = registered[1].component
assert.equal(typeof SettingsBoundary, 'function', '设置页应注册一个组件')

const boundary = new SettingsBoundary({ close: () => {} })
const sectionTree = boundary.render()
assert.equal(typeof sectionTree.type, 'function', '错误边界应把渲染交给内部设置页')
const pageTree = sectionTree.type(sectionTree.props || {})
const page = collect(pageTree)
const pageRoot = page.nodes.find((node) => node.props && node.props['data-dsl-settings'] === '1')
assert.ok(pageRoot, '设置页应渲染出带 data-dsl-settings 的根节点')
for (const text of ['状态', '入口（拖动排序请直接拖侧栏行尾抓手，这里用 ↑↓）', '显示上限', '紧凑密度', '恢复默认（清空全部偏好）']) {
  assert.ok(page.texts.includes(text), `设置页缺少分区标题：${text}`)
}
assert.ok(page.texts.includes('dsh-context'), '设置页应列出入口 id')
assert.ok(page.texts.includes('6 / 7 个'), '设置页应显示「当前上限 / 可见入口数」的派生文案')
assert.ok(
  page.texts.some((text) => text.startsWith('已检测到 ')),
  '找到侧栏时状态栏应显示已检测到的入口数',
)

// 渲染抛错时，必须画出错误文本而不是留空白
const broken = new SettingsBoundary({})
broken.state = { error: new Error('boom-from-test') }
const brokenTree = collect(broken.render())
assert.ok(
  brokenTree.nodes.some((node) => node.props && node.props['data-dsl-settings-error'] === '1'),
  '渲染失败时应显示兜底面板',
)
assert.ok(brokenTree.texts.join(' ').includes('boom-from-test'), '兜底面板应包含错误信息')
// #endregion

// 走一轮 tick（等价于首帧）：应该找到 nav 并把偏好写进 DOM
timers.forEach((fn) => fn())

assert.equal(nav.dataset.dsl, '1', 'nav 应被打上 data-dsl')
assert.equal(nav.dataset.dslWide, '1')
assert.equal(nav.dataset.dslDensity, 'compact', '密度应生效（宽栏）')
assert.equal(nav.dataset.dslCap, '1', '有 maxRows 时应开滚动模式')
const capHeight = Number(String(nav.style.maxHeight).replace('px', ''))
assert.ok(capHeight > 0 && capHeight < 400, `maxHeight 应被设成有限高度，实际 ${nav.style.maxHeight}`)

rowEls.forEach((row, index) => {
  const id = PANELS[index].id
  if (id === 'plugins') {
    assert.equal(row.style.display, 'none', '被隐藏的行应 display:none')
  } else {
    assert.equal(row.style.display, '', `${id} 不应被隐藏`)
  }
  assert.equal(row.style.order, String(index), `${id} 的 order 应为注册序 ${index}`)
  assert.equal(row.dataset.dslId, id, `${id} 应带上 data-dsl-id`)
})
assert.equal(moreRow.style.order, '10000', '「更多」行永远在最后')

// #region 回归：连续两次拖拽，第一次的结果不能被第二次覆盖
// 现场症状：拖好一个再拖另一个，先拖好的那个「跳回去」。
// 根因是第二个 drag 的起点索引取自 DOM 顺序（CSS order 不重排 nav.children），
// 而落点按视觉中线算，两个坐标系混用。
const dsl = window_.__dsl
assert.equal(typeof dsl.planDrag, 'function', '__dsl.planDrag 应可用于验算')
const allIds = PANELS.map((p) => p.id)

// 第一次：把最后一个（dsh-ppt.workbench）拖到最顶
const afterFirst = dsl.planDrag(allIds, allIds, 'dsh-ppt.workbench', 0)
assert.equal(afterFirst[0], 'dsh-ppt.workbench', '第一次拖拽应把目标放到首位')
assert.deepEqual(
  afterFirst.slice(1),
  allIds.filter((id) => id !== 'dsh-ppt.workbench'),
  '其余行相对顺序不变',
)

// 第二次：再把 dsh-market 拖到最顶；此时 dsh-ppt.workbench 必须留在第 2 位
const afterSecond = dsl.planDrag(afterFirst, allIds, 'dsh-market', 0)
assert.equal(afterSecond[0], 'dsh-market', '第二次拖拽的目标应到首位')
assert.equal(
  afterSecond[1],
  'dsh-ppt.workbench',
  '第一次拖好的行必须留在第 2 位（这就是「跳回去」的那个 bug）',
)

// 反向：把首位再拖到末尾，其余顺序应保持
const afterThird = dsl.planDrag(afterSecond, allIds, 'dsh-market', allIds.length - 1)
assert.equal(afterThird[afterThird.length - 1], 'dsh-market', '拖到末尾应落到最后一位')
assert.deepEqual(afterThird.slice(0, -1), afterSecond.slice(1), '其余行顺序不变')
assert.equal(new Set(afterThird).size, allIds.length, '不应丢行或重复')
// #endregion

// #region 行数上限：跟着入口数走，不让人拖到空白
const caps0 = dsl.caps()
assert.equal(caps0.entries, 7, 'plugins 被隐藏 → 可见入口 7 个')
assert.equal(caps0.limit, 7, '可拖动的最大行数 = 可见入口数')
assert.equal(caps0.stored, 6, '预置 maxRows 应为 6')
assert.equal(caps0.effective, 6, '生效行数不应超过预置值')
assert.equal(dsl.rowsFor(99), 7, '拖到超出入口数时应被夹到入口数')
assert.equal(dsl.rowsFor(1), 3, '入口够多时下限仍是 MIN_ROWS=3')

// 滚动条横向对齐的纯函数：右沿偏右 8px 时 margin 从 -12 收敛到 -4（右沿左移 8px）
assert.equal(dsl.alignMargin(-12, 8), -4, 'alignMargin(-12, 8) 应为 -4')
assert.equal(dsl.alignMargin(-12, -4), -16, 'alignMargin(-12, -4) 应为 -16')
assert.equal(dsl.alignMargin(-12, 40), 0, '过头的修正应夹到 0')
assert.equal(dsl.alignMargin(-12, -80), -48, '不应把 margin 拉到 -48 以下')
assert.equal(nav.dataset.dslCap, '1', '行数 < 入口数：应裁剪')

// 高度热区必须让开原生滚动条列，否则按住滑块往下拖会被热区截走、变成改行数
nav.offsetWidth = 228
nav.clientWidth = 223
dsl.refresh()
const hotEl = body.children.find((el) => typeof el.getAttribute === 'function' && el.getAttribute('data-dsl-hot') === '1')
assert.ok(hotEl, '应创建高度热区')
assert.equal(hotEl.dataset.capped, '1', '限高时热区应标记 capped')
const hotWidth = Number(String(hotEl.style.width).replace('px', ''))
const navBox = nav.getBoundingClientRect()
assert.ok(hotWidth <= navBox.width + 12 - 7, `热区应让开 5px 滚动条 + 2px 余量，实际宽 ${hotWidth}`)
assert.equal(hotEl.style.top, `${navBox.bottom - 1}px`, '热区只压住 nav 下沿 1px，不吃行的可点区域')

// 拖到「全部」→ 不再裁剪，也不留滚动条槽
dsl.set({ maxRows: 7 })
assert.equal(nav.dataset.dslCap, undefined, '行数 = 入口数时不该裁剪')
assert.equal(nav.style.maxHeight, '', '行数 = 入口数时不该设 maxHeight')

// 装一个新插件：窗口自动长高一行（因为之前正好是「全部」）
PANELS.push({ id: 'dsh-new', order: 90, label: '新入口' })
const newEntry = new FakeEl('div', {}, { rect: { top: 60 + 9 * 38, left: 0, width: 216, height: 36, right: 216, bottom: 96 + 9 * 38 } })
newEntry.appendChild(new FakeEl('button', { 'aria-label': '新入口' }, { rect: { top: 60 + 7 * 38 + 2, left: 0, width: 216, height: 32, right: 216, bottom: 96 + 7 * 38 } }))
newEntry.parentElement = nav
nav.children.splice(nav.children.indexOf(moreRow), 0, newEntry)
dsl.refresh()
assert.equal(dsl.state().maxRows, 8, '「全部」状态下新增入口应自动长到 8 行')
assert.equal(nav.dataset.dslCap, undefined, '自动长高后依然不裁剪')

// 反过来：主动把窗口拖得比入口少，新入口就该留在滚动区外，不偷偷改行数
dsl.set({ maxRows: 5 })
assert.equal(nav.dataset.dslCap, '1', '5 < 8 → 恢复裁剪')
PANELS.push({ id: 'dsh-extra', order: 91, label: '再加一个' })
const extraEntry = new FakeEl('div', {}, { rect: { top: 60 + 10 * 38, left: 0, width: 216, height: 36, right: 216, bottom: 96 + 10 * 38 } })
extraEntry.appendChild(new FakeEl('button', { 'aria-label': '再加一个' }, { rect: { top: 60 + 8 * 38 + 2, left: 0, width: 216, height: 32, right: 216, bottom: 96 + 8 * 38 } }))
extraEntry.parentElement = nav
nav.children.splice(nav.children.indexOf(moreRow), 0, extraEntry)
dsl.refresh()
assert.equal(dsl.state().maxRows, 5, '用户主动设的小窗口不该被自动放大')
assert.equal(dsl.caps().entries, 9, '新入口计入可见入口数（排在末尾）')
assert.equal(dsl.caps().limit, 9, '上限随入口数增长')
assert.equal(nav.dataset.dslCap, '1', '仍然裁剪')
// #endregion

// #region 拖拽表现层：纯函数 + 偏好回落 + 无残留
// 让位动画的补偿量：正数表示这一行往上走了，0 表示不需要动
assert.equal(dsl.flipDelta({ top: 100 }, { top: 80 }), 20, '上移 20px 应补 20px')
assert.equal(dsl.flipDelta({ top: 80 }, { top: 100 }), -20, '下移 20px 应补 -20px')
assert.equal(dsl.flipDelta({ top: 100 }, { top: 100.2 }), 0, '亚像素抖动应归零')
assert.equal(dsl.flipDelta(null, { top: 12 }), 0, '缺一侧数据时不做动画')

// 两个新设置项：合法值保存、非法值回落
dsl.set({ phStyle: 'dashed', snapBounce: false })
assert.equal(dsl.state().phStyle, 'dashed', '合法 phStyle 应保存')
assert.equal(dsl.state().snapBounce, false, '合法 snapBounce 应保存')
assert.equal(nav.dataset.dslPh, 'dashed', 'phStyle 应同步到 nav 供 CSS 分支')
assert.equal(nav.dataset.dslBounce, '0', 'snapBounce=false 应同步为 0')

dsl.set({ phStyle: 'rainbow', snapBounce: 'yes' })
assert.equal(dsl.state().phStyle, 'solid', '非法 phStyle 应回落 solid')
assert.equal(dsl.state().snapBounce, true, '非布尔 snapBounce 应回落 true')
assert.equal(nav.dataset.dslPh, 'solid')
assert.equal(nav.dataset.dslBounce, '1')

// 静止时不该有任何视觉对象残留
const idleDrag = dsl.drag()
assert.equal(idleDrag.active, false, '静止时不应处于拖拽状态')
assert.equal(idleDrag.card, false, '静止时不应有浮卡')
assert.equal(idleDrag.ph, false, '静止时不应有灰块')
assert.equal(
  body.children.filter((el) => el.getAttribute && el.getAttribute('data-dsl-drag-card') === '1').length,
  0,
  'body 上不应残留浮卡节点',
)
rowEls.forEach((row) => {
  assert.ok(!row.style.transform, `${row.dataset.dslId} 不应残留 transform`)
  assert.ok(!row.style.visibility, `${row.dataset.dslId} 不应残留 visibility`)
})
// #endregion

// #region 拖拽表现层：真拖一次（浮卡 / 灰块 / 让位 / 吸附落库 / Esc 取消）
const gripEl = body.children.find((el) => el.getAttribute && el.getAttribute('data-dsl-grip') === '1')
assert.ok(gripEl, '应创建拖拽抓手')
const findBody = (attr) => body.children.filter((el) => el.getAttribute && el.getAttribute(attr) === '1')
const pointerEvent = (extra) => ({
  button: 0,
  pointerId: 1,
  clientX: 20,
  preventDefault() {},
  stopPropagation() {},
  ...extra,
})

// 先把偏好恢复成「全部入口都显示、宽栏」的干净状态
dsl.set({ order: [], hidden: [], maxRows: 10, phStyle: 'solid', snapBounce: true })
nav.offsetWidth = 240
nav.clientWidth = 235
dsl.refresh()

const srcRow = rowEls[3] // dsh-context
nav.listeners.get('pointermove')(pointerEvent({ target: rowButtons[3], clientY: srcRow.rect.top + 18 }))
assert.equal(gripEl.dataset.on, '1', '悬停行内应让抓手出现在该行旁')
assert.equal(gripEl.style.left, '162px', '抓手要让开行内右侧的「取消固定」按钮（216-24-30）')

gripEl.listeners.get('pointerdown')(pointerEvent({ clientY: srcRow.rect.top + 18 }))
assert.equal(typeof windowListeners.get('pointermove'), 'function', '起拖后应挂全局 pointermove')

// 越过 4px 门槛并拖到第一行中线之上
windowListeners.get('pointermove')(pointerEvent({ clientY: rowEls[0].rect.top + 2 }))
const during = dsl.drag()
assert.equal(during.active, true, '越过门槛后应进入拖拽态')
assert.equal(during.card, true, '应出现浮卡')
assert.equal(during.ph, true, '应出现灰块')
assert.equal(findBody('data-dsl-drag-card').length, 1, '浮卡应挂在 body 上')
const phEl = root.children.find((el) => el.getAttribute && el.getAttribute('data-dsl-drag-ph') === '1')
assert.ok(phEl, '灰块应挂在 nav 的父容器上')
assert.equal(nav.children.includes(phEl), false, '灰块不能进 nav 内部（会被当成行）')
assert.equal(phEl.getAttribute('data-dsl-ph'), 'solid', '灰块形态应跟随设置')
assert.equal(srcRow.style.visibility, 'hidden', '被拖起的源行用 visibility 隐藏，避免与灰块重影')
assert.equal(srcRow.style.order, '0', '让位后源行应排到首位')

// 松手：浮卡先吸到落点，落定后才写库
windowListeners.get('pointerup')(pointerEvent({ clientY: rowEls[0].rect.top + 2 }))
assert.equal(dsl.drag().settling, true, '松手应先进入吸附')
assert.equal(dsl.state().order.length, 0, '吸附落定前不应写库')
flushTimeouts()
assert.equal(dsl.state().order[0], 'dsh-context', '吸附落定后才落库')
assert.equal(dsl.drag().card, false, '落库后浮卡应被移除')
assert.equal(dsl.drag().ph, false, '落库后灰块应被移除')
assert.equal(findBody('data-dsl-drag-card').length, 0, 'body 上不应残留浮卡')
assert.equal(root.children.some((el) => el.getAttribute && el.getAttribute('data-dsl-drag-ph') === '1'), false, '灰块应被移除')
assert.equal(srcRow.style.visibility, '', '源行应恢复可见')
assert.equal(srcRow.style.transform, '', '行上不应残留 transform')

// Esc 取消：顺序不变、不留残留
dsl.set({ order: [] })
nav.listeners.get('pointermove')(pointerEvent({ target: rowButtons[1], clientY: rowEls[1].rect.top + 18 }))
gripEl.listeners.get('pointerdown')(pointerEvent({ clientY: rowEls[1].rect.top + 18 }))
windowListeners.get('pointermove')(pointerEvent({ clientY: rowEls[4].rect.top + 30 }))
assert.equal(dsl.drag().active, true, '第二次拖拽应激活')
windowListeners.get('keydown')({ key: 'Escape', preventDefault() {} })
flushTimeouts()
assert.equal(dsl.state().order.length, 0, 'Esc 取消不应提交顺序')
assert.equal(dsl.drag().card, false, 'Esc 后不应残留浮卡')
assert.equal(dsl.drag().ph, false, 'Esc 后不应残留灰块')
// #endregion

// #region 向后兼容：旧版 nav 的直接子元素就是 button
dsl.set({ order: [], hidden: [] })
const legacyBtn = rowButtons[5]
const legacyEntry = rowEls[5]
nav.children.splice(nav.children.indexOf(legacyEntry), 1, legacyBtn)
legacyBtn.parentElement = nav
dsl.refresh()
assert.equal(legacyBtn.style.order, '5', '旧版 button 直接作 nav 子元素时也应写 order')
assert.equal(legacyBtn.dataset.dslId, 'skill-explorer', '旧版结构也应认出入口 id')
// 恢复成新版结构，后面的卸载断言仍按包装 div 检查
nav.children.splice(nav.children.indexOf(legacyBtn), 1, legacyEntry)
legacyEntry.parentElement = nav
dsl.refresh()
assert.equal(legacyEntry.style.order, '5', '换回包装结构后 order 应回到包装 div 上')
// #endregion

// 稳态 tick 不应读取布局（P1-P5 的性能契约）
{
  const steadyTick = timers[0]
  assert.equal(typeof steadyTick, 'function', '找不到 setInterval 注册的 tick')
  // 先消化前面用例积压的行变化（这一次允许 applyAll），再要求稳态零测量
  steadyTick()
  const before = FakeEl.rectReads
  for (let i = 0; i < 5; i += 1) steadyTick()
  assert.equal(FakeEl.rectReads - before, 0, '稳态 tick 不应调用 getBoundingClientRect')
}

// 卸载应还原 DOM
assert.equal(typeof disposer, 'function', 'ctx.effect 应收到一个清理函数')
disposer()
assert.equal(nav.dataset.dsl, undefined, '卸载后 data-dsl 应被移除')
assert.equal(nav.style.maxHeight, '', '卸载后 maxHeight 应被清空')
rowEls.forEach((row) => {
  assert.equal(row.style.order, '', '卸载后 order 应被清空')
  assert.equal(row.style.display, '', '卸载后 display 应被清空')
})

console.log('boot-smoke: OK（注册 / 找 nav / 落偏好 / 卸载还原 全部通过）')
