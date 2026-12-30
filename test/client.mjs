/**
 * 设置页的离线渲染测试。
 *
 * 本机没有 React 可装，这里用一个最小的 hooks 渲染器替身：
 *   - 按「组件路径」保存 hook 槽位，重渲染时状态还在；
 *   - useState / useEffect / useRef / useCallback / useMemo / Fragment 都按真实语义走一遍；
 *   - 宿主 fetch 用桩，把 /overview 等接口喂进去。
 *
 * 目的不是像素级验证，而是把整棵组件树真的跑一遍：任何 undefined、
 * 拼错的字段、写坏的 props、渲染期抛错都会在这里炸出来。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

const SOURCE = readFileSync(join(import.meta.dirname, '..', 'client.js'), 'utf8')

const FRAGMENT = Symbol('Fragment')

/** 最小 React 替身。 */
function createMiniReact() {
  const instances = new Map()
  let dirty = false
  let queue = []
  let current = null

  function slot(instance) {
    const index = instance.cursor
    instance.cursor += 1
    return index
  }

  const React = {
    Fragment: FRAGMENT,
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter(c => c !== undefined) }
    },
    useState(initial) {
      const instance = current
      const index = slot(instance)
      if (!(index in instance.state)) {
        instance.state[index] = typeof initial === 'function' ? initial() : initial
      }
      const set = next => {
        const value = typeof next === 'function' ? next(instance.state[index]) : next
        if (!Object.is(value, instance.state[index])) {
          instance.state[index] = value
          dirty = true
        }
      }
      return [instance.state[index], set]
    },
    useEffect(effect, deps) {
      const instance = current
      const index = slot(instance)
      const previous = instance.deps[index]
      const changed = !previous || !deps || deps.length !== previous.length
        || deps.some((value, i) => !Object.is(value, previous[i]))
      if (changed) {
        instance.deps[index] = deps
        queue.push(() => effect())
      }
    },
    useRef(value) {
      const instance = current
      const index = slot(instance)
      if (!(index in instance.refs)) instance.refs[index] = { current: value }
      return instance.refs[index]
    },
    useCallback(fn, deps) {
      const instance = current
      const index = slot(instance)
      const previous = instance.memo[index]
      const changed = !previous || !deps || deps.length !== previous.deps.length
        || deps.some((value, i) => !Object.is(value, previous.deps[i]))
      if (changed) instance.memo[index] = { fn, deps }
      return instance.memo[index].fn
    },
    useMemo(factory, deps) {
      const instance = current
      const index = slot(instance)
      const previous = instance.memo[index]
      const changed = !previous || !deps || deps.length !== previous.deps.length
        || deps.some((value, i) => !Object.is(value, previous.deps[i]))
      if (changed) instance.memo[index] = { fn: factory(), deps }
      return instance.memo[index].fn
    },
  }

  const texts = []
  // 同一个标签的按钮会出现多次（每行一个「签到」），所以按标签存一个数组。
  const seen = { buttons: [], buttonProps: [], headings: [], inputs: [], handlers: new Map() }
  const addHandler = (label, fn) => {
    if (typeof fn !== 'function') return
    if (!seen.handlers.has(label)) seen.handlers.set(label, [])
    seen.handlers.get(label).push(fn)
  }

  function renderNode(node, path) {
    if (node === null || node === undefined || node === false || node === true) return
    if (typeof node === 'string' || typeof node === 'number') {
      texts.push(String(node))
      return
    }
    if (Array.isArray(node)) {
      node.forEach((child, i) => renderNode(child, `${path}[${i}]`))
      return
    }
    const { type, props, children } = node
    if (type === FRAGMENT) {
      children.forEach((child, i) => renderNode(child, `${path}#${i}`))
      return
    }
    // 未激活的页签是 display:none 的挂载节点：真实 DOM 里在，但看不见。
    // 断言「这一页上有什么」时不该把它们算进来。
    if (props.hidden === true) return
    if (typeof type === 'function') {
      const key = `${path}/${type.name || 'anon'}`
      let instance = instances.get(key)
      if (!instance) {
        instance = { state: {}, deps: {}, refs: {}, memo: {}, cursor: 0 }
        instances.set(key, instance)
      }
      instance.cursor = 0
      const previous = current
      current = instance
      let output
      try {
        output = type({ ...props, children })
      } finally {
        current = previous
      }
      renderNode(output, key)
      return
    }
    if (type === 'button') {
      const label = collect(node)
      seen.buttons.push(label)
      seen.buttonProps.push({ label, ...props })
      addHandler(label, props.onClick)
    }
    if (type === 'form' && typeof props.onSubmit === 'function') addHandler('form:submit', props.onSubmit)
    if (type === 'input') {
      seen.inputs.push({
        type: props.type,
        'aria-label': props['aria-label'],
        checked: props.checked,
        disabled: props.disabled,
      })
      if (typeof props.onChange === 'function') {
        addHandler(`input:${props['aria-label'] || props.type || 'text'}`, props.onChange)
      }
    }
    if (type === 'h2' || type === 'h3') seen.headings.push(collect(node))
    children.forEach((child, i) => renderNode(child, `${path}/${type}${i}`))
  }

  /** 把一棵子树里的纯文本拼起来，用来断言「页面上写了这句话」。 */
  function collect(node) {
    if (node === null || node === undefined || node === false || node === true) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(collect).join('')
    if (node.type === FRAGMENT) return node.children.map(collect).join('')
    if (typeof node.type === 'function') return ''
    return node.children.map(collect).join('')
  }

  return {
    React,
    /** 渲染 + 跑 effect + 重渲染，直到状态稳定。 */
    async run(tree, { rounds = 30 } = {}) {
      const snapshot = () => ({
        tokens: [...texts],
        page: texts.join(''),
        buttons: [...seen.buttons],
        buttonProps: [...seen.buttonProps],
        headings: [...seen.headings],
        inputs: [...seen.inputs],
        handlers: new Map([...seen.handlers].map(([key, list]) => [key, list])),
        click(label, index = 0) {
          const list = seen.handlers.get(label) || []
          if (!list[index]) throw new Error(`没有可点击的「${label}」#${index}`)
          return list[index]()
        },
        submit() {
          const list = seen.handlers.get('form:submit') || []
          if (!list[0]) throw new Error('没有可提交的表单')
          return list[0]({ preventDefault() {} })
        },
        type(label, value, index = 0) {
          const list = seen.handlers.get(label) || []
          if (!list[index]) throw new Error(`没有可输入的「${label}」#${index}`)
          return list[index]({ target: { value } })
        },
      })
      for (let round = 0; round < rounds; round += 1) {
        texts.length = 0
        seen.buttons.length = 0
        seen.buttonProps.length = 0
        seen.headings.length = 0
        seen.inputs.length = 0
        seen.handlers.clear()
        dirty = false
        renderNode(tree(), 'root')
        if (!queue.length && !dirty) return snapshot()
        const batch = queue
        queue = []
        for (const effect of batch) await effect()
        await new Promise(resolve => setTimeout(resolve, 0))
        if (!queue.length && !dirty) return snapshot()
      }
      throw new Error('渲染没有收敛：状态一直在变')
    },
  }
}

/** 载入 client.js，拿到它注册的设置分区组件。 */
function loadSection({ responses = {}, onRequest, onCaptcha, onScript, onInit, storage = new Map() } = {}) {
  const mini = createMiniReact()
  const requests = []
  const clipboard = []
  const opened = []
  let captured = null
  let captchaOpts = null
  const captchaButton = {
    click() {
      setTimeout(() => {
        if (onCaptcha) onCaptcha(captchaOpts)
        else captchaOpts?.success('captcha-param-123')
      }, 0)
    },
  }

  globalThis.window = {
    __ModuleLoader__: {
      load({ id, factory }) {
assert.equal(id, '@liaoshaohua123/dsh-raccoon')
        captured = factory(name => {
          assert.equal(name, 'react')
          return mini.React
        })
      },
    },
    open(...args) { opened.push(args); return null },
    sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    navigator: { clipboard: { async writeText(text) { clipboard.push(text) } } },
  }
  globalThis.document = {
    createElement: type => ({ dataset: {}, textContent: '', appendChild() {}, remove() {}, ...(type === 'button' ? captchaButton : {}) }),
    head: { appendChild(node) { if (node.src) onScript?.(node) }, removeChild() {} },
    getElementById: id => ({ id, append() {} }),
  }
  if (!onScript) globalThis.window.initAliyunCaptcha = opts => {
    captchaOpts = opts
    if (onInit) onInit(opts)
    else opts.getInstance?.({})
  }
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace('/plugins/raccoon-status/v1', '')
    const key = path.split('?')[0]
    requests.push({ path, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (onRequest) {
      const custom = onRequest(path, init)
      if (custom !== undefined) return custom
    }
    const body = responses[key] ?? { ok: false, error: `no stub for ${key}` }
    return { ok: true, status: 200, json: async () => body }
  }

  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'fetch', SOURCE)(globalThis.window, globalThis.document, globalThis.fetch)
  assert.ok(captured, 'client.js 没有调用 __ModuleLoader__.load')

  const slots = new Map()
  const ctx = {
    effect(factory) { return factory() },
    locale: {
      register() {},
      bind: () => key => ({ section: '小浣熊', accounts: '账号管理', add: '添加账号', models: '模型管理' })[key] ?? key,
    },
    slots: {
      inject(name, factory) { factory() },
      register(spec, component) {
        slots.set(spec.name, { spec, component })
        return { spec, component }
      },
    },
  }
  captured.apply(ctx)
  const section = slots.get('settings.section')
  assert.ok(section, '没有注册 settings.section')
  return { mini, section, requests, storage, clipboard, opened }
}

const ROW = {
  id: 'acc-1',
  label: '甲号',
  name: '甲号',
  phone: '139****0001',
  customLabel: false,
  fromLegacy: false,
  token: {
    valid: true, expired: false,
    expiresAt: '2027-01-20T10:00:00.000Z', issuedAt: '2026-12-21T10:00:00.000Z',
    daysLeft: 30, lifetimeDays: 30, issuer: 'xiaohuanxiong.com/iam', sessionId: 'ses-1',
  },
  account: { name: '甲号', phone: '139****0001', id: '1001', createdAt: '2026-01-01T00:00:00.000Z' },
  balance: {
    availablePoints: 1234, topupPoints: 1000, rewardPoints: 234,
    dailyPoints: 5, monthlyPoints: 60, enterpriseTopupPoints: 0, ownerType: 'personal',
  },
  rejected: false,
  error: null,
  health: { level: 'ok', reasons: ['登录态有效'] },
  cached: false, stale: false,
}

const OVERVIEW = {
  ok: true,
  checkedAt: '2026-12-21T20:00:00.000Z',
  scope: 'active',
  activeId: 'acc-1',
  limit: 16,
  desktop: { autoApply: true },
  accounts: [
    ROW,
    {
      ...ROW,
      id: 'acc-2',
      label: '乙号',
      name: '乙号',
      phone: '139****0002',
      token: { ...ROW.token, daysLeft: 3, expiresAt: '2026-12-24T10:00:00.000Z' },
      account: { ...ROW.account, id: '1002' },
      balance: { ...ROW.balance, availablePoints: 90 },
      health: { level: 'warn', reasons: ['可用积分偏低（90）'] },
    },
    {
      id: 'acc-3',
      label: '小浣熊账号 3',
      name: '',
      phone: '',
      customLabel: false,
      fromLegacy: true,
      token: { valid: true, expired: null, expiresAt: null, issuedAt: null, daysLeft: null, lifetimeDays: null },
      account: null,
      balance: null,
      rejected: false,
      error: null,
      health: null,
      cached: false, stale: false, unread: true,
    },
  ],
  totals: { count: 3, ok: 1, warn: 1, error: 0, expiring: 1, unread: 1 },
}

test('the accounts page renders the active summary and the whole table', async () => {
  const { mini, section, requests } = loadSection({
    responses: { '/overview': OVERVIEW, '/sync': { ok: true, desktop: { found: false, file: 'auth.json', state: 'unavailable', enabled: true, message: '没找到' } } },
  })
  const rendered = await mini.run(() => section.component({ t: (k) => ({ accounts: '账号管理', add: '添加账号', models: '模型管理', section: '小浣熊' })[k] }))
  const page = rendered.page

  // 打开设置页只自动刷新一次「当前启用」那一个。
  assert.equal(requests.filter(r => r.path.startsWith('/overview')).length, 1)
  assert.match(requests[0].path, /scope=active/)
  assert.match(requests[0].path, /fresh=1/)

  // 顶部当前账号详情。
  assert.match(page, /当前启用/)
  assert.match(page, /甲号/)
  assert.match(page, /剩余有效期/)
  assert.match(page, /积分余额/)
  assert.match(page, /1,234/)
  assert.match(page, /共 3 个账号/)

  // 表格：三行都在，昵称是账号名，过期与未读取各有标记。
  assert.match(page, /账号列表/)
  assert.match(page, /乙号/)
  assert.match(page, /小浣熊账号 3/)
  assert.match(page, /使用中/)
  assert.match(page, /未读取/)
  assert.match(page, /迁自全局/)

  // 操作按钮：当前那条没有「启用」，其余都有。
  const enables = rendered.buttons.filter(text => text === '启用')
  assert.equal(enables.length, 2)
  assert.ok(rendered.buttons.includes('移除'))
  assert.ok(!rendered.buttons.includes('改名'))
  assert.match(page, /启用账号积分剩余有效期今日签到操作/)
  assert.ok(rendered.buttons.includes('刷新全部账号'))
  assert.ok(rendered.buttons.includes('添加账号'))
})

test('switching to the add-account page keeps login and desktop sync off the account list', async () => {
  const { mini, section } = loadSection({
    responses: {
      '/overview': OVERVIEW,
      '/sync': {
        ok: true,
        desktop: {
          found: true, file: 'C:\\Users\\x\\.office-raccoon\\auth.json', state: 'other',
          enabled: true, updatedAt: '2026-12-21T09:00:00.000Z', expiresAt: '2027-01-20T09:00:00.000Z', daysLeft: 29,
        },
      },
      '/login': { ok: true, phase: 'idle', message: '', target: null },
    },
  })
  const rendered = await mini.run(() => section.component({ t: (k) => ({ accounts: '账号管理', add: '添加账号', models: '模型管理', section: '小浣熊' })[k] }))
  const page = rendered.page
  // 账号管理页里不再有网页登录卡片。
  assert.doesNotMatch(page, /网页登录/)
  assert.ok(rendered.buttons.includes('添加账号'))

  // 三个页签都在导航里。
  assert.deepEqual(rendered.buttons.slice(0, 3), ['账号管理', '添加账号', '模型管理'])
})

test('an empty book shows a single call to action instead of an empty table', async () => {
  const { mini, section } = loadSection({
    responses: {
      '/overview': {
        ok: true, checkedAt: '2026-12-21T20:00:00.000Z', scope: 'active',
        activeId: null, limit: 16, desktop: { autoApply: true }, accounts: [],
        totals: { count: 0, ok: 0, warn: 0, error: 0, expiring: 0, unread: 0 },
      },
      '/sync': { ok: true, desktop: { found: false, file: 'auth.json', state: 'unavailable', enabled: true, message: '没找到' } },
    },
  })
  const rendered = await mini.run(() => section.component({ t: (k) => ({ accounts: '账号管理', add: '添加账号', models: '模型管理', section: '小浣熊' })[k] }))
  const page = rendered.page
  assert.match(page, /还没有账号/)
  assert.match(page, /还没有保存的账号/)
  // 入口只有三处：页签、页头、当前账号卡；空表里不再重复一个按钮。
  assert.equal(rendered.buttons.filter(text => text === '添加账号').length, 3)
})

test('a failed overview read surfaces an error instead of an empty table', async () => {
  const { mini, section } = loadSection({
    responses: {
      '/overview': { ok: false, error: '读取小浣熊账号簿失败。' },
      '/sync': { ok: true, desktop: { found: false, file: 'auth.json', state: 'unavailable', enabled: true } },
    },
  })
  const rendered = await mini.run(() => section.component({ t: (k) => ({ accounts: '账号管理', add: '添加账号', models: '模型管理', section: '小浣熊' })[k] }))
  const page = rendered.page
  assert.match(page, /读取小浣熊账号簿失败/)
})

test('the enable button switches accounts and refreshes only the active row afterwards', async () => {
  const calls = []
  const { mini, section, requests } = loadSection({
    responses: {
      '/overview': OVERVIEW,
      '/accounts': { ...OVERVIEW, ok: true, activeId: 'acc-2' },
      '/write-context': { ok: true, writeToken: 'a'.repeat(64) },
      '/sync': { ok: true, desktop: { found: false, file: 'auth.json', state: 'unavailable', enabled: true } },
    },
    onRequest(path) {
      if (path.startsWith('/accounts')) calls.push(path);
      return undefined;
    },
  })
  const first = await mini.run(() => section.component({ t: k => k }))
  first.click('启用')
  await new Promise(resolve => setTimeout(resolve, 5))
  const second = await mini.run(() => section.component({ t: k => k }))
  assert.deepEqual(calls, ['/accounts'], '启用走 POST /accounts')
  const posts = requests.filter(r => r.method === 'POST')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].path, '/accounts')
  assert.equal(posts[0].body.action, 'activate')
  assert.ok(posts[0].body.id)
  // 切换之后自动刷新的是新的当前账号。
  const last = requests.filter(r => r.path.startsWith('/overview')).at(-1)
  assert.match(last.path, /scope=active/)
  assert.match(second.page, /已启用/)
})

test('refresh all reconciles web check-in with stale local state, the active card and the row buttons', async () => {
  const day = new Date(Date.now() + 28800000).toISOString().slice(0, 10)
  const stale = { ...CHECKIN, today: day, accounts: { [ROW.id]: { day, status: 'need_captcha', message: '过时的未领取提示' } } }
  const { mini, section, requests } = loadSection({
    responses: { '/checkin': stale },
    onRequest(path) {
      if (!path.startsWith('/overview?')) return undefined
      const refreshed = path.includes('scope=all')
      return jsonResponse({ ...OVERVIEW, today: day, accounts: OVERVIEW.accounts.map((r, i) => ({ ...r,
        unread: false, daily: { day, status: refreshed ? 'claimed' : i === 0 ? 'claimable' : 'unknown', points: 300 },
      })) })
    },
  })
  const render = () => mini.run(() => section.component({ t: k => k }))
  const first = await render()
  assert.match(first.page, /今日已签到 0\/3可签到 1待确认 2/)
  assert.match(first.page, /每日积分可签到/)
  assert.match(first.buttonProps.find(b => b['aria-label'] === '签到 甲号').className, /primary/)
  first.click('刷新全部账号')
  await new Promise(resolve => setImmediate(resolve))
  const refreshed = await render()
  assert.match(refreshed.page, /今日已签到 3\/3/)
  assert.match(refreshed.page, /每日积分已签到[\s\S]*甲号」今日积分已领取，到账 \+300/)
  assert.doesNotMatch(refreshed.page, /过时的未领取提示|今日未签|改名/)
  const buttons = refreshed.buttonProps.filter(b => b.label === '签到')
  assert.equal(buttons.length, 3)
  assert.ok(buttons.every(b => b.disabled && !b.className.includes('primary')))
  buttons[0].onClick()
  assert.equal(requests.filter(r => r.method === 'POST').length, 0)
})

test('unknown status and previous-day claims are never presented as unsigned or signed today', async () => {
  const old = { day: '2000-01-01', status: 'claimed', points: 300 }
  const { mini, section } = loadSection({ responses: {
    '/overview': { ...OVERVIEW, accounts: [{ ...ROW, daily: old }, { ...OVERVIEW.accounts[1], rejected: true }] },
    '/checkin': { ...CHECKIN, today: old.day, accounts: { [ROW.id]: old } },
  } })
  const view = await mini.run(() => section.component({ t: k => k }))
  assert.match(view.page, /今日已签到 0\/2待确认 1需登录 1/)
  assert.match(view.page, /每日积分待确认/)
  assert.doesNotMatch(view.page, /今日未签|今日积分已领取|还没签到/)
  assert.equal(view.buttonProps.find(b => b['aria-label'] === '签到 乙号').disabled, true)
})

test('removing an account asks for confirmation and spells out that the credential goes too', async () => {
  const { mini, section, requests } = loadSection({
    responses: {
      '/overview': OVERVIEW,
      '/accounts': OVERVIEW,
      '/write-context': { ok: true, writeToken: 'c'.repeat(64) },
      '/sync': { ok: true, desktop: { found: false, file: 'auth.json', state: 'unavailable', enabled: true } },
    },
  })
  const first = await mini.run(() => section.component({ t: k => k }))
  // 第 0 个「移除」是第一行（甲号）。
  first.click('移除', 0)
  const opened = await mini.run(() => section.component({ t: k => k }))
  assert.match(opened.page, /移除「甲号」？/)
  assert.match(opened.page, /保存的凭据会一起删除/)
  assert.equal(requests.filter(r => r.method === 'POST').length, 0, '第一次点不该直接删')

  opened.click('确认移除')
  await new Promise(resolve => setTimeout(resolve, 5))
  const post = requests.find(r => r.method === 'POST' && r.path === '/accounts')
  assert.equal(post.body.action, 'remove')
})

test('refreshing everything asks the host to probe every account', async () => {
  const { mini, section, requests } = loadSection({
    responses: {
      '/overview': OVERVIEW,
      '/sync': { ok: true, desktop: { found: false, file: 'auth.json', state: 'unavailable', enabled: true } },
    },
  })
  const first = await mini.run(() => section.component({ t: k => k }))
  first.click('刷新全部账号')
  await new Promise(resolve => setTimeout(resolve, 5))
  const last = requests.filter(r => r.path.startsWith('/overview')).at(-1)
  assert.match(last.path, /scope=all/)
  assert.match(last.path, /fresh=1/)
})

test('a row that was never read offers a per-row read instead of a silent blank', async () => {
  const { mini, section, requests } = loadSection({
    responses: {
      '/overview': OVERVIEW,
      '/sync': { ok: true, desktop: { found: false, file: 'auth.json', state: 'unavailable', enabled: true } },
    },
  })
  const first = await mini.run(() => section.component({ t: k => k }))
  assert.ok(first.buttons.includes('读取'))
  first.click('读取')
  await new Promise(resolve => setTimeout(resolve, 5))
  const last = requests.filter(r => r.path.startsWith('/overview')).at(-1)
  assert.match(last.path, /scope=one/)
  assert.match(last.path, /id=/)
})

test('the models page only loads the catalog when it is opened', async () => {
  const { mini, section, requests } = loadSection({
    responses: {
      '/overview': OVERVIEW,
      '/models': { ok: true, checkedAt: '2026-12-21T20:00:00.000Z', models: [] },
      '/selection': { ok: true, enabledModels: [], adapterPresent: true },
      '/sync': { ok: true, desktop: { found: false, file: 'auth.json', state: 'unavailable', enabled: true } },
    },
  })
  const first = await mini.run(() => section.component({ t: k => k }))
  assert.equal(requests.filter(r => r.path === '/models').length, 0, '打开账号页不该读模型目录')
  first.click('模型管理')
  await mini.run(() => section.component({ t: k => k }))
  assert.equal(requests.filter(r => r.path === '/models').length, 1)
})

test('hidden models are listed but cannot be checked, even with nothing saved', async () => {
  const models = [
    { id: 'sn-visible', label: 'Visible', visible: true, multiplier: 1, effectiveMultiplier: 1,
      billingStatus: 'normal', billingNote: '', contextWindow: 1000000, maxTokens: 100000,
      vision: true, thinking: { supported: true, canDisable: true } },
    { id: 'raccoon-hidden', label: 'Hidden route', visible: false, multiplier: 1, effectiveMultiplier: 1,
      billingStatus: 'normal', billingNote: '', contextWindow: 1000000, maxTokens: 100000,
      vision: false, thinking: { supported: true, canDisable: false } },
  ]
  const { mini, section, requests } = loadSection({
    responses: {
      '/overview': OVERVIEW,
      '/models': { ok: true, checkedAt: '2026-12-24T21:30:00.000Z', models },
      '/selection': { ok: true, enabledModels: [], adapterPresent: true },
      '/sync': { ok: true, desktop: { found: false, file: 'auth.json', state: 'unavailable', enabled: true } },
    },
  })
  const first = await mini.run(() => section.component({ t: k => k }))
  first.click('模型管理')
  await mini.run(() => section.component({ t: k => k }))
  // 默认视图只有可见模型：未保存勾选时，可见模型显示为已勾选且可操作。
  let boxes = (await mini.run(() => section.component({ t: k => k }))).inputs.filter(i => i.type === 'checkbox')
  assert.equal(boxes.length, 1)
  assert.equal(boxes[0].checked, true)
  assert.equal(boxes[0].disabled, false)
  // 显示全部：隐藏模型出现，但永远未勾选、禁用（灰色不可点）。
  const shown = await mini.run(() => section.component({ t: k => k }))
  shown.click('显示全部（含 1 个隐藏，不可勾选）')
  boxes = (await mini.run(() => section.component({ t: k => k }))).inputs.filter(i => i.type === 'checkbox')
  assert.equal(boxes.length, 2)
  const hidden = boxes.find(box => String(box['aria-label']).includes('Hidden route'))
  assert.equal(hidden.checked, false)
  assert.equal(hidden.disabled, true)
  // 尝试改隐藏模型不会调用保存接口。
  const before = requests.length
  const change = await mini.run(() => section.component({ t: k => k }))
  change.type('input:在模型选择栏显示 Hidden route', true)
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(requests.slice(before).filter(r => r.path === '/selection').length, 0)
})

test('model page edits context window and max output tokens and saves them with the selection', async () => {
  const models = [
    { id: 'sn-visible', label: 'Visible', visible: true, multiplier: 1, effectiveMultiplier: 1,
      billingStatus: 'normal', billingNote: '', contextWindow: 512000, maxTokens: 100000,
      vision: true, thinking: { supported: true, canDisable: true } },
  ]
  const { mini, section, requests } = loadSection({
    responses: {
      '/overview': OVERVIEW,
      '/models': { ok: true, checkedAt: '2026-12-27T09:00:00.000Z', models },
      '/selection': { ok: true, enabledModels: ['sn-visible'], adapterPresent: true, modelOverrides: {} },
      '/write-context': { ok: true, writeToken: 'a'.repeat(64) },
      '/sync': { ok: true, desktop: { found: false, file: 'auth.json', state: 'unavailable', enabled: true } },
    },
  })
  const first = await mini.run(() => section.component({ t: k => k }))
  first.click('模型管理')
  await mini.run(() => section.component({ t: k => k }))
  const types = await mini.run(() => section.component({ t: k => k }))
  const contextInput = types.inputs.find(i => i['aria-label'] === '上下文窗口 Visible')
  const outputInput = types.inputs.find(i => i['aria-label'] === '最大输出量 Visible')
  assert.ok(contextInput && outputInput)
  assert.equal(contextInput.disabled, false)
  types.type('input:上下文窗口 Visible', '256K')
  await mini.run(() => section.component({ t: k => k }))
  const typed = await mini.run(() => section.component({ t: k => k }))
  typed.type('input:最大输出量 Visible', '32000')
  await mini.run(() => section.component({ t: k => k }))
  const dirty = await mini.run(() => section.component({ t: k => k }))
  assert.match(dirty.page, /有未保存的改动/)
  dirty.click('保存')
  await new Promise(resolve => setTimeout(resolve, 5))
  const post = requests.find(r => r.path === '/selection' && r.method === 'POST')
  assert.ok(post, '保存应调用 /selection')
  assert.deepEqual(post.body, {
    enabledModels: ['sn-visible'],
    modelOverrides: { 'sn-visible': { contextWindow: 256000, maxTokens: 32000 } },
  })
})

test('a host without /overview still renders the table from /accounts and /status', async () => {
  const { mini, section, requests } = loadSection({
    responses: {
      // 旧宿主：/overview 回「未知接口」。
      '/overview': { ok: false, error: '未知接口' },
      '/accounts': {
        ok: true, activeId: 'acc-1', total: 2, limit: 16,
        desktop: { autoApply: true },
        accounts: [
          { id: 'acc-1', label: '甲号', name: '甲号', phone: '139****0001', daysLeft: 30, expired: false,
            expiresAt: '2027-01-20T10:00:00.000Z', issuedAt: '2026-12-21T10:00:00.000Z', fromLegacy: false },
          { id: 'acc-2', label: '小浣熊账号 2', name: '', phone: '', daysLeft: 8, expired: false, fromLegacy: true },
        ],
      },
      '/status': {
        ok: true, checkedAt: '2026-12-21T20:00:00.000Z',
        credential: { configured: true, rejected: false },
        token: { valid: true, expired: false, daysLeft: 30, expiresAt: '2027-01-20T10:00:00.000Z', issuedAt: '2026-12-21T10:00:00.000Z', lifetimeDays: 30 },
        account: { name: '甲号', phone: '139****0001', id: '1001', createdAt: '2026-01-01T00:00:00.000Z' },
        balance: { availablePoints: 1234, topupPoints: 1000, rewardPoints: 234, dailyPoints: 5, monthlyPoints: 60 },
        health: { level: 'ok', reasons: ['正常'] },
      },
      '/sync': { ok: true, desktop: { found: false, file: 'auth.json', state: 'unavailable', enabled: true, message: '没找到' } },
    },
  })
  const rendered = await mini.run(() => section.component({ t: k => k }))
  const page = rendered.page

  // 表格照样出来：两行账号、当前那行有积分，另一行标未读取。
  assert.match(page, /甲号/)
  assert.match(page, /小浣熊账号 2/)
  assert.match(page, /1,234/)
  assert.match(page, /未读取/)
  // 旧宿主下不摆「读取」按钮（没这个接口），并说明原因。
  assert.ok(!rendered.buttons.includes('读取'), '旧宿主不该给出读不了的按钮')
  assert.match(page, /宿主进程还是旧版本/)
  // 走的是 /accounts + /status，不是 /overview。
  assert.ok(requests.some(r => r.path.startsWith('/accounts')))
  assert.ok(requests.some(r => r.path.startsWith('/status')))
})

test('with accounts saved but none enabled, the primary action is to go enable one', async () => {
  const { mini, section } = loadSection({
    responses: {
      '/overview': {
        ok: true, checkedAt: '2026-12-21T20:00:00.000Z', scope: 'active',
        activeId: null, limit: 16, desktop: { autoApply: false },
        accounts: [{ ...ROW, unread: true, health: null, balance: null, account: null }],
        totals: { count: 1, ok: 0, warn: 0, error: 0, expiring: 0, unread: 1 },
      },
      '/sync': { ok: true, desktop: { found: false, file: 'auth.json', state: 'unavailable', enabled: false } },
    },
  })
  const rendered = await mini.run(() => section.component({ t: k => k }))
  const page = rendered.page
  assert.match(page, /未启用任何账号/)
  // 说清后果：现在请求是不通的。
  assert.match(page, /小浣熊请求会失败/)
  assert.ok(rendered.buttons.includes('去列表启用'), '有账号时主按钮应该是去启用')
})

test('a desktop panel that cannot be read stays on the page instead of vanishing', async () => {
  const { mini, section } = loadSection({
    responses: {
      '/overview': OVERVIEW,
      '/sync': { ok: false, error: '桌面端同步状态不可用。' },
    },
  })
  const first = await mini.run(() => section.component({ t: k => k }))
  first.click('添加账号', 0)
  const add = await mini.run(() => section.component({ t: k => k }))
  // 桌面端卡片只在「添加账号」页；读不到也要留在页面上，不能整张消失。
  assert.match(add.page, /从桌面端接入/)
  assert.match(add.page, /不可用/)
})

test('the add page explains that adding an account keeps the active one', async () => {
  const { mini, section } = loadSection({
    responses: {
      '/overview': OVERVIEW,
      '/sync': { ok: true, desktop: { found: false, file: 'auth.json', state: 'unavailable', enabled: true } },
      '/login': { ok: true, phase: 'idle', message: '', target: null },
    },
  })
  const first = await mini.run(() => section.component({ t: k => k }))
  first.click('添加账号', 0)
  const add = await mini.run(() => section.component({ t: k => k }))
  assert.match(add.page, /已有启用的账号时，添加不会切换它/)
})

test('a finished web login refreshes the account list once instead of looping', async () => {
  const { mini, section, requests } = loadSection({
    responses: {
      '/overview': OVERVIEW,
      '/login': { ok: true, phase: 'done', message: '登录成功，「甲号」已保存；当前账号保持不变。', target: '甲号' },
      '/sync': { ok: true, desktop: { found: false, file: 'auth.json', state: 'unavailable', enabled: true } },
    },
  })
  const first = await mini.run(() => section.component({ t: k => k }))
  first.click('添加账号', 0)
  const rendered = await mini.run(() => section.component({ t: k => k }))
  // done 只通知一次父组件：不再出现 done → 重渲染 → 再查 done 的循环。
  assert.equal(requests.filter(r => r.path === '/login').length, 1)
  assert.match(rendered.page, /登录成功，「甲号」已保存；当前账号保持不变。/)
})

const CHECKIN = {
  ok: true,
  today: '2026-12-23',
  autoCheckin: false,
  running: false,
  persistError: null,
  accounts: {},
  history: [],
}

const jsonResponse = data => ({ ok: true, status: 200, json: async () => data })
const checkinJob = row => jsonResponse({
  ok: true,
  summary: { results: [], captchaJobs: [{ ticket: `ticket-${row.id}`, accountId: row.id, label: row.label }] },
  checkin: CHECKIN,
})
const alreadyCheckedIn = row => jsonResponse({
  ok: true,
  summary: { results: [{ id: row.id, label: row.label, ok: true, status: 'already', message: '今日已到账' }], captchaJobs: [] },
  checkin: CHECKIN,
})

async function until(predicate) {
  for (let i = 0; i < 150 && !predicate(); i += 1) await new Promise(resolve => setTimeout(resolve, 4))
  assert.ok(predicate(), '预期的异步签到步骤没有发生')
}

test('row check-in claims and refreshes only the selected inactive account', async () => {
  const [, target] = OVERVIEW.accounts
  const checkinState = {
    ...CHECKIN,
    accounts: { [target.id]: { day: CHECKIN.today, status: 'claimed', points: 300, balance: 390, message: '签到成功：本次 +300 积分', checkedAt: '2026-12-23T04:00:00.000Z' } },
    history: [{ accountId: target.id, label: target.label, day: CHECKIN.today, status: 'claimed', points: 300, message: '签到成功：本次 +300 积分' }],
  }
  const { mini, section, requests, clipboard, storage } = loadSection({
    responses: {
      '/overview': OVERVIEW,
      '/checkin': CHECKIN,
      '/write-context': { ok: true, writeToken: 'c'.repeat(64) },
    },
    onRequest(path, init) {
      if (path !== '/checkin' || init.method !== 'POST') return undefined
      const body = JSON.parse(init.body)
      if (body.action === 'run') return checkinJob(target)
      return jsonResponse({
        ok: true, result: { id: target.id, status: 'claimed', message: checkinState.accounts[target.id].message }, checkin: checkinState,
      })
    },
  })
  const render = () => mini.run(() => section.component({ t: k => k }))
  const first = await render()
  assert.equal(first.buttons.filter(text => text === '签到').length, OVERVIEW.accounts.length)
  assert.ok(!first.buttons.includes('立即签到'))
  first.buttonProps.find(button => button['aria-label'] === `签到 ${target.label}`).onClick()
  await until(() => requests.some(r => r.path.startsWith('/overview?') && r.path.includes('scope=one')))
  const after = await render()
  assert.deepEqual(requests.filter(r => r.path === '/checkin' && r.method === 'POST').map(r => r.body), [
    { action: 'run', scope: 'one', id: target.id },
    { action: 'claim', ticket: `ticket-${target.id}`, captchaParam: 'captcha-param-123' },
  ])
  assert.match(requests.filter(r => r.path.startsWith('/overview')).at(-1).path, /scope=one.*id=acc-2/)
  assert.match(after.page, /「乙号」：签到成功：本次 \+300 积分/)
  assert.match(after.page, /最近签到记录/)
  after.click('复制日志')
  assert.match(clipboard[0], /开始单号签到[\s\S]*预检完成[\s\S]*收到 SDK 成功回调[\s\S]*开始提交领取[\s\S]*领取接口确认到账/)
  for (const text of [clipboard[0], [...storage.values()].join('')]) {
    assert.doesNotMatch(text, /乙号|acc-2|ticket-acc|captcha-param-123|c{64}/)
  }
  const reopened = loadSection({ responses: { '/overview': OVERVIEW, '/checkin': CHECKIN }, storage })
  const restored = await reopened.mini.run(() => reopened.section.component({ t: k => k }))
  assert.match(restored.page, /开始单号签到[\s\S]*领取接口确认到账/)
})

test('batch is disabled; one row locks all actions until its claim completes', async t => {
  const rows = OVERVIEW.accounts.slice(0, 2)
  let currentVerification
  let completeClaim
  const { mini, section, requests } = loadSection({
    responses: {
      '/overview': { ...OVERVIEW, accounts: rows }, '/checkin': CHECKIN,
      '/write-context': { ok: true, writeToken: 'e'.repeat(64) },
    },
    onCaptcha(opts) { currentVerification = opts },
    onRequest(path, init) {
      if (path !== '/checkin' || init.method !== 'POST') return undefined
      const body = JSON.parse(init.body)
      if (body.action === 'claim') return new Promise(resolve => { completeClaim = resolve })
      return body.id === rows[0].id ? checkinJob(rows[0]) : alreadyCheckedIn(rows[1])
    },
  })
  t.after(() => {
    currentVerification?.onClose('userDismiss')
    completeClaim?.(jsonResponse({ ok: false, error: 'test ended' }))
  })
  const posts = () => requests.filter(r => r.path === '/checkin' && r.method === 'POST').map(r => r.body)
  const render = () => mini.run(() => section.component({ t: k => k }))
  const first = await render()
  const batch = first.buttonProps.find(button => button.label === '全部账号签到')
  assert.equal(batch.disabled, true)
  assert.equal(batch.onClick, undefined)
  assert.match(batch.className, /rcs-batch-off/)
  const staleStart = first.handlers.get('签到')[0]
  staleStart()
  staleStart()
  first.handlers.get('签到')[1]()
  first.handlers.get('自动签到：关')[0]()
  await until(() => currentVerification)
  const verifying = await render()
  assert.match(verifying.page, /「甲号」：正在等待安全验证/)
  assert.match(verifying.page, /已调用安全验证触发按钮，等待反馈/)
  assert.doesNotMatch(verifying.page, /收到 SDK 成功回调/)
  assert.notEqual(verifying.buttonProps.find(button => button.label === '复制日志').disabled, true)
  for (const label of ['全部账号签到', '自动签到：关', '签到', '签到中…', '移除', '刷新全部账号', '模型管理']) {
    const matches = verifying.buttonProps.filter(button => button.label === label)
    assert.ok(matches.length && matches.every(button => button.disabled === true), `${label} 应锁定`)
  }
  assert.deepEqual(posts(), [{ action: 'run', scope: 'one', id: rows[0].id }])

  currentVerification.success('captcha-param-123')
  await until(() => completeClaim)
  const submitting = await render()
  assert.match(submitting.page, /验证已完成，正在提交领取/)
  assert.ok(submitting.buttonProps.find(button => button.label === '全部账号签到').disabled)
  assert.ok(!submitting.buttons.includes('结束等待'))
  assert.deepEqual(posts().map(body => body.action), ['run', 'claim'])

  completeClaim(jsonResponse({ ok: true, result: { id: rows[0].id, status: 'claimed', message: '到账' }, checkin: CHECKIN }))
  await until(() => requests.some(r => r.path.startsWith('/overview?') && r.path.includes('scope=one')))
  const after = await render()
  assert.deepEqual(posts(), [
    { action: 'run', scope: 'one', id: rows[0].id },
    { action: 'claim', ticket: `ticket-${rows[0].id}`, captchaParam: 'captcha-param-123' },
  ])
  assert.match(after.page, /「甲号」：到账/)
  assert.equal(after.buttonProps.find(button => button.label === '全部账号签到').disabled, true)
  assert.equal(after.buttonProps.find(button => button.label === '签到').disabled, false)
})

function verificationFixture(t, options = {}) {
  const rounds = []
  const fixture = loadSection({
    responses: { '/overview': OVERVIEW, '/checkin': CHECKIN, '/write-context': { ok: true, writeToken: 'f'.repeat(64) } },
    onCaptcha(opts) { rounds.push(opts) },
    onRequest(path, init) {
      if (path !== '/checkin' || init.method !== 'POST') return undefined
      const body = JSON.parse(init.body)
      if (body.action === 'run') return checkinJob(OVERVIEW.accounts.find(row => row.id === body.id))
      return jsonResponse({ ok: true, result: { status: 'claimed', message: '到账' }, checkin: CHECKIN })
    },
    ...options,
  })
  const { mini, section, requests, storage } = fixture
  t.after(() => rounds.at(-1)?.onClose('userDismiss'))
  const render = () => mini.run(() => section.component({ t: k => k }))
  const events = () => JSON.parse(storage.get('raccoon-status:checkin-log:v1') || '[]').map(r => r[1])
  const posts = () => requests.filter(r => r.path === '/checkin' && r.method === 'POST').map(r => r.body)
  const start = async (index = 0) => {
    const count = rounds.length
    ;(await render()).click('签到', index)
    await until(() => rounds.length > count)
    return rounds.at(-1)
  }
  return { ...fixture, events, posts, render, start }
}

test('fail before slider stays in the SDK even after repeated failures; late success claims once without opening web', async t => {
  const { start, render, opened, posts, events, clipboard } = verificationFixture(t)
  const round = await start()
  round.fail({ code: '1234', message: 'private-error' })
  round.fail(1234)
  const waiting = await render()
  assert.deepEqual(opened, [])
  assert.match(waiting.page, /验证仍在进行（SDK 码：1234）/)
  assert.match(waiting.page, /请等待滑块出现或刷新后再试/)
  assert.doesNotMatch(waiting.page, /官网领取页|若未自动弹出/)
  assert.ok(!events().includes('pause') && !events().includes('webOpen'))
  assert.doesNotMatch(waiting.page, /private-error/)
  waiting.click('复制日志')
  assert.match(clipboard[0], /收到 SDK 失败回调：1234/)
  assert.match(clipboard[0], /本轮仍在等待验证，不跳转官网/)
  assert.doesNotMatch(clipboard[0], /private-error/)
  assert.deepEqual(posts().map(p => p.action), ['run'])
  round.onClose('verifyComplete')
  assert.ok(events().includes('autoClosed') && !events().includes('pause'))
  round.success({ captchaVerifyParam: 'valid-value' })
  round.success('duplicate')
  round.onError({ code: 500 })
  await until(() => events().includes('finish'))
  assert.deepEqual(posts().map(p => p.action), ['run', 'claim'])
  assert.equal(posts()[1].captchaParam, 'valid-value')
  assert.equal(opened.length, 0)
  assert.doesNotMatch((await render()).page, /点此打开官网领取页/)
})

test('fail during startup does not hand off before the SDK can present a slider', async t => {
  const { start, opened, posts, events } = verificationFixture(t, {
    onInit(opts) { opts.fail(800); opts.getInstance({}) },
  })
  const round = await start()
  assert.ok(events().indexOf('failed') < events().indexOf('trigger'))
  round.onClose('userDismiss')
  round.onError({ code: 502 })
  await until(() => events().includes('finish'))
  assert.deepEqual(opened, [])
  assert.deepEqual(posts().map(p => p.action), ['run'])
})

test('an error while a slider may still be visible leaves a manual link, not a second automatic flow', async t => {
  const { start, render, opened, posts, events } = verificationFixture(t)
  const round = await start()
  round.fail(1234)
  round.onError({ code: 502 })
  round.onClose('verifyComplete')
  round.success('late')
  await until(() => events().includes('finish'))
  const after = await render()
  assert.match(after.page, /若滑块仍在，请先关闭，再点此打开官网领取页/)
  assert.ok(events().includes('webManual') && !events().includes('webOpen'))
  assert.deepEqual(opened, [])
  assert.deepEqual(posts().map(p => p.action), ['run'])
})

test('confirmed automatic close followed by terminal error opens web once, after teardown only', async t => {
  let disposed = false
  const { start, opened, posts, events } = verificationFixture(t, {
    onInit(opts) { opts.getInstance({ destroy() { disposed = true } }) },
  })
  const round = await start()
  round.fail(100)
  round.onClose('verifyComplete')
  assert.equal(opened.length, 0)
  round.onError({ code: 502 })
  assert.ok(disposed)
  assert.equal(opened.length, 0)
  round.onError({ code: 502 })
  round.success('late')
  await until(() => events().includes('finish'))
  assert.ok(events().indexOf('pause') < events().indexOf('webOpen'))
  assert.deepEqual(opened, [['https://xiaohuanxiong.com/work/home', '_blank', 'noopener,noreferrer']])
  assert.deepEqual(posts().map(p => p.action), ['run'])
})

test('dismiss and cancel do not open a web page; stale callbacks cannot settle the next account', async t => {
  const { start, render, opened, posts, events } = verificationFixture(t)
  const first = await start()
  first.onClose('userDismiss')
  await until(() => events().includes('finish'))
  const second = await start(1)
  assert.notEqual(first.button, second.button)
  first.fail(111)
  first.success('stale-value')
  first.onClose('userDismiss')
  const waiting = await render()
  assert.match(waiting.page, /乙号」：正在等待安全验证/)
  waiting.click('结束等待')
  second.success('too-late')
  await until(() => events().filter(e => e === 'finish').length === 2)
  assert.deepEqual(posts().map(p => p.action), ['run', 'run'])
  assert.equal(opened.length, 0)
})

test('initialization onError settles immediately and a blocked browser still has a manual fallback', async t => {
  const { render, posts, events } = verificationFixture(t, {
    onInit(opts) { opts.onError({ code: 502, msg: 'private-error' }); opts.getInstance({}) },
  })
  window.open = () => { throw new Error('blocked') }
  ;(await render()).click('签到')
  await until(() => events().includes('finish'))
  const after = await render()
  assert.match(after.page, /验证组件初始化异常（SDK 码：502）[\s\S]*点此打开官网领取页/)
  assert.doesNotMatch(after.page, /private-error|正在等待安全验证/)
  assert.ok(events().includes('webError') && !events().includes('trigger'))
  assert.deepEqual(posts().map(p => p.action), ['run'])
})

test('empty success never sends a claim or leaks the unexpected payload', async t => {
  const { start, render, opened, posts, events } = verificationFixture(t)
  const round = await start()
  round.success({ unintended: 'private-payload' })
  await until(() => events().includes('finish'))
  assert.equal(opened.length, 0)
  assert.ok(events().includes('webManual'))
  assert.deepEqual(posts().map(p => p.action), ['run'])
  assert.doesNotMatch((await render()).page, /private-payload/)
})

test('rechecking after web claim confirms already without starting another verification', async t => {
  const { render, opened, posts, events } = verificationFixture(t, {
    onRequest(path, init) {
      if (path === '/checkin' && init.method === 'POST') return alreadyCheckedIn(OVERVIEW.accounts[0])
    },
  })
  const view = await render()
  view.click('签到')
  await until(() => events().includes('finish'))
  assert.match((await render()).page, /预检确认今日已领取/)
  assert.ok(!events().includes('init'))
  assert.deepEqual(posts().map(p => p.action), ['run'])
  assert.equal(opened.length, 0)
})

test('ending the wait during initialization ignores late events and releases the instance', async t => {
  let callbacks, disposed = false
  const { render, opened, posts, events } = verificationFixture(t, { onInit(opts) { callbacks = opts } })
  const view = await render()
  view.click('签到')
  await until(() => callbacks)
  const pending = await render()
  pending.click('结束等待')
  callbacks.getInstance({ destroy() { disposed = true } })
  callbacks.onError({ code: 502 })
  callbacks.success('stale')
  await until(() => events().includes('finish'))
  assert.ok(disposed && !events().includes('trigger'))
  assert.equal(opened.length, 0)
  assert.deepEqual(posts().map(p => p.action), ['run'])
})

test('the trace shows script loading before any slider is triggered, then logs script failure without payloads', async t => {
  let script
  const { mini, section, requests, clipboard, opened } = loadSection({
    responses: { '/overview': OVERVIEW, '/checkin': CHECKIN, '/write-context': { ok: true, writeToken: 'a'.repeat(64) } },
    onScript(node) { script = node },
    onRequest(path, init) {
      if (path === '/checkin' && init.method === 'POST') return checkinJob(OVERVIEW.accounts[0])
      return undefined
    },
  })
  t.after(() => script?.onerror?.())
  const render = () => mini.run(() => section.component({ t: k => k }))
  const first = await render()
  first.click('签到')
  await until(() => script)
  const loading = await render()
  loading.click('复制日志')
  assert.match(clipboard[0], /正在加载安全验证脚本$/)
  assert.doesNotMatch(clipboard[0], /安全验证组件已就绪|等待反馈|alicdn/)
  script.onerror()
  await new Promise(resolve => setImmediate(resolve))
  const after = await render()
  assert.match(after.page, /安全验证脚本加载失败[\s\S]*验证未完成，本次签到停止/)
  assert.deepEqual(opened, [['https://xiaohuanxiong.com/work/home', '_blank', 'noopener,noreferrer']])
  assert.deepEqual(requests.filter(r => r.path === '/checkin' && r.method === 'POST').map(r => r.body.action), ['run'])
})

test('the trace retains only the newest 100 entries and separates SDK success from an upstream denial', async () => {
  const key = 'raccoon-status:checkin-log:v1'
  const now = Date.now()
  const storage = new Map([[key, JSON.stringify([
    ...Array.from({ length: 105 }, (_, i) => [now + i, 'account', i]),
    [now, 'untrusted-event', 'old-secret'], [now, 'claimError', 'stored-secret'],
  ])]])
  const { mini, section, clipboard, opened } = loadSection({
    responses: { '/overview': OVERVIEW, '/checkin': CHECKIN, '/write-context': { ok: true, writeToken: 'd'.repeat(64) } },
    storage,
    onRequest(path, init) {
      if (path !== '/checkin' || init.method !== 'POST') return undefined
      if (JSON.parse(init.body).action === 'run') return checkinJob(OVERVIEW.accounts[0])
      return jsonResponse({ ok: false, code: 1000201, error: 'upstream-secret', retryable: false })
    },
  })
  const render = () => mini.run(() => section.component({ t: k => k }))
  const first = await render()
  first.click('签到')
  await until(() => JSON.parse(storage.get(key)).at(-1)?.[1] === 'finish')
  const after = await render()
  after.click('复制日志')
  assert.equal(clipboard[0].split('\n').length, 100)
  assert.match(clipboard[0], /收到 SDK 成功回调[\s\S]*领取接口未确认到账[\s\S]*上游业务码：1000201/)
  assert.equal(opened.length, 0)
  assert.doesNotMatch(clipboard[0], /old-secret|stored-secret|upstream-secret|captcha-param-123/)
  assert.equal(JSON.parse(storage.get(key)).length, 100)
})

test('check-in auto toggle saves via /checkin without triggering a claim', async () => {
  const { mini, section, requests } = loadSection({
    responses: {
      '/overview': OVERVIEW,
      '/checkin': CHECKIN,
      '/write-context': { ok: true, writeToken: 'd'.repeat(64) },
    },
    onRequest(path, init) {
      if (path === '/checkin' && init.method === 'POST') {
        const body = JSON.parse(init.body)
        return { ok: true, status: 200, json: async () => ({ ok: true, checkin: { ...CHECKIN, autoCheckin: body.autoCheckin } }) }
      }
      return undefined
    },
  })
  const first = await mini.run(() => section.component({ t: k => k }))
  first.click('自动签到：关')
  await new Promise(resolve => setTimeout(resolve, 5))
  const after = await mini.run(() => section.component({ t: k => k }))
  const posts = requests.filter(r => r.method === 'POST' && r.path === '/checkin')
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, { action: 'auto', autoCheckin: true })
  assert.ok(after.buttons.includes('自动签到：开'))
  assert.match(after.page, /已开启：每次启动 DSH 自动检查当前账号积分/)
})
