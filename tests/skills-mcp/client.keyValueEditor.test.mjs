/**
 * 官方托管弹窗里的 KEY/VALUE 行编辑器（jsdom + 真实 React）：请求头与环境变量是同一套控件。
 *
 * 这个用例存在的原因：面板测试 harness 只渲染一层（函数组件不会被 hook 运行时接管，
 * 嵌套组件的状态槽位会错位），「点＋再加一行」「填完第一行再填第二行」只能在这里验。
 *
 * jsdom 的 window / document 必须在 import react-dom 之前就位：react-dom 在模块求值时就
 * 记下了有没有 DOM，晚一步设置的话受控输入的 input 事件不会派发 onChange。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>')
for (const [key, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
}

const React = (await import('react')).default
const { act } = await import('react')
const { createRoot } = await import('react-dom/client')

globalThis.__dshReact = React
const { serverFormView } = await import('../../src/modules/skills-mcp/client/views/serverForm.tsx')

function modalStub() {
  return (props) => React.createElement('div', { 'data-modal': props.title }, props.children, props.footer)
}

// 必须放在渲染之外：每次渲染新建 Modal 会让 React 换掉元素类型，
// 整棵子树重挂载，行编辑器的 state 跟着被重置成「只有一行」。
const PRIMITIVES = { Modal: modalStub(), Button: 'button' }

/** 渲染「添加 MCP 服务器」同款弹窗；draft 用 state 存，才能看到输入后的真实重渲染。 */
async function mountForm({ transport = 'stdio', initial = {} } = {}) {
  const host = dom.window.document.getElementById('root')
  let latest = { transport, command: 'npx', serverName: 'kv', env: '', headers: '', ...initial }

  function Form() {
    const [draft, setDraft] = React.useState(latest)
    latest = draft
    return serverFormView({
      tier: { tier: 'global' }, editing: { kind: 'mcp', tier: 'global' },
      draft, setDraft, scopeDraft: {}, setScopeDraft: () => {}, projectChoices: [],
      error: '', busy: false, switchControl: () => null,
      onSave: () => {}, onCancel: () => {},
      compact: true, pending: false, primitives: PRIMITIVES,
      simple: true,
    })
  }

  const root = createRoot(host)
  await act(async () => root.render(React.createElement(Form)))
  return { host, draft: () => latest, unmount: () => act(async () => root.unmount()) }
}

const rowInput = (host, label) => host.querySelector(`input[aria-label="${label}"]`)
const addButton = (host, label) => host.querySelector(`button[aria-label="${label}"]`)

/** React 的受控输入：用原生 setter 改值再派发 input，直接赋 value 会被值跟踪器吞掉。 */
async function type(input, value) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
}

test('行编辑器：「＋」在标题右侧，点一下加一行，填写按 KEY=VALUE 汇总', async () => {
  const form = await mountForm({ transport: 'stdio' })
  try {
    const { host } = form

    // 标题行里同时有「环境变量」和「＋」：按钮不在字段底部，也不再是带文字的整行按钮。
    const head = [...host.querySelectorAll('.smp-fieldHead')]
      .find((node) => node.textContent.includes('环境变量'))
    assert.ok(head, '环境变量应有自己的标题行')
    assert.ok(head.querySelector('button[aria-label="添加环境变量"]'), '标题右侧应有「＋」')
    assert.equal(host.querySelector('.smp-kvAdd'), null, '底部不该再有整行「添加」按钮')
    assert.equal(host.querySelector('textarea'), null, '环境变量不再是 textarea')

    await act(async () => addButton(host, '添加环境变量').click())
    assert.ok(rowInput(host, '环境变量 2 的名称'), '点「＋」后应有第二行')

    await type(rowInput(host, '环境变量 1 的名称'), 'TOKEN')
    await type(rowInput(host, '环境变量 1 的值'), 'abc')
    await type(rowInput(host, '环境变量 2 的名称'), 'MODE')
    await type(rowInput(host, '环境变量 2 的值'), 'dev')
    assert.equal(form.draft().env, 'TOKEN=abc\nMODE=dev', '两行都要留下，各写 `KEY=VALUE`')
  } finally {
    await form.unmount()
  }
})

test('行编辑器：把 http 的历史请求头（冒号写法）读成两列，再按等号写回', async () => {
  const form = await mountForm({
    transport: 'streamable-http',
    initial: { url: 'https://example.com/mcp', headers: 'Authorization: Bearer legacy' },
  })
  try {
    const { host } = form

    assert.equal(rowInput(host, '请求头 1 的名称').value, 'Authorization', '冒号写法要能拆出键')
    assert.equal(rowInput(host, '请求头 1 的值').value, 'Bearer legacy')

    await type(rowInput(host, '请求头 1 的值'), 'Bearer example')
    assert.equal(form.draft().headers, 'Authorization=Bearer example', '落盘用等号：Host 的 parseEnv 只认等号')
  } finally {
    await form.unmount()
  }
})
