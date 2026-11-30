import { test } from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { draftFromRow } from '../../src/modules/skills-mcp/client/crud/servers.js'
import {
  parseKeyValueRows, serializeKeyValueRows, serverFormView,
} from '../../src/modules/skills-mcp/client/views/serverForm.jsx'

globalThis.__dshReact = React

test('服务器表单只为按需启动的服务器显示手动更新工具清单开关', () => {
  const label = '手动更新工具清单'
  let draft = { serverName: 'alpha' }
  const getControl = (name) => {
    const controls = new Map()
    serverFormView({
      tier: { tier: 'global' }, editing: { kind: 'mcp', tier: 'global' },
      draft, setDraft: (next) => { draft = next }, scopeDraft: {}, projectChoices: [],
      switchControl: (checked, onChange, label) => { controls.set(label, { checked, onChange }) },
    })
    return controls.get(name)
  }
  assert.equal(getControl(label), undefined)
  assert.equal(getControl('按需启动（懒加载）'), undefined)
  draft = draftFromRow({ serverName: 'alpha', lazy: true })
  assert.equal(getControl(label).checked, false)
  getControl(label).onChange(true)
  assert.equal(getControl(label).checked, true)
  assert.equal(draft.serverName, 'alpha')

  draft = draftFromRow({ serverName: 'beta', lazy: true, manualToolCache: true })
  assert.equal(getControl(label).checked, true)
  getControl(label).onChange(false)
  assert.equal(draft.manualToolCache, false)
  assert.equal(draft.lazy, true)
  draft = draftFromRow({ serverName: 'legacy', lazy: false })
  assert.equal(getControl(label), undefined)
})

test('服务器表单只在按需启动时显示单一 MCP 入口开关，并保留已保存的设置', () => {
  const label = '合并为单一 MCP 入口'
  let draft = draftFromRow({ serverName: 'alpha' })
  const getControls = () => {
    const controls = new Map()
    serverFormView({
      tier: { tier: 'global' }, editing: { kind: 'mcp', tier: 'global' },
      draft, setDraft: (next) => { draft = next }, scopeDraft: {}, projectChoices: [],
      switchControl: (checked, onChange, label) => { controls.set(label, { checked, onChange }) },
    })
    return controls
  }
  assert.equal(getControls().has(label), false)
  draft = draftFromRow({ serverName: 'alpha', lazy: true })
  assert.equal(getControls().get(label).checked, false)
  getControls().get(label).onChange(true)
  assert.equal(draft.singleMcpEntry, true)
  assert.equal(draft.serverName, 'alpha')
  draft = draftFromRow({ serverName: 'beta', lazy: true, singleMcpEntry: true })
  assert.equal(getControls().get(label).checked, true)
  getControls().get(label).onChange(false)
  assert.equal(draft.singleMcpEntry, false)
})

test('请求头与环境变量共用的行序列化：一律写等号，读入时请求头兼容冒号', () => {
  // Host 端两种字段都走 parseEnv（只按第一个 `=` 切分），写冒号会被整行丢弃。
  assert.equal(
    serializeKeyValueRows([{ key: 'Authorization', value: 'Bearer example' }]),
    'Authorization=Bearer example',
  )
  // 空 key 的行不落盘：末尾那个空行就是「再加一行」的位置。
  assert.equal(serializeKeyValueRows([{ key: 'A', value: '1' }, { key: '', value: '' }]), 'A=1')
  assert.equal(serializeKeyValueRows([{ key: '  A  ', value: ' 1 ' }]), 'A=1')
  // 值里的等号保留：只切第一个分隔符。
  assert.equal(serializeKeyValueRows([{ key: 'A', value: 'b=c' }]), 'A=b=c')

  // 读：请求头两种写法都认（历史数据是 `KEY: VALUE`）。
  assert.deepEqual(
    parseKeyValueRows('Authorization: Bearer example\nX-Api-Key=abc', 'headers'),
    [{ key: 'Authorization', value: 'Bearer example' }, { key: 'X-Api-Key', value: 'abc' }, { key: '', value: '' }],
  )
  // 环境变量只认等号 —— 值里的冒号（URL）不能被当成分隔符。
  assert.deepEqual(
    parseKeyValueRows('HOME_PAGE=http://example.com', 'env'),
    [{ key: 'HOME_PAGE', value: 'http://example.com' }, { key: '', value: '' }],
  )
  // 末尾永远留一个空行；空输入也留一行，否则连输入框都没有。
  assert.deepEqual(parseKeyValueRows('', 'env'), [{ key: '', value: '' }])
  assert.deepEqual(parseKeyValueRows(undefined, 'headers'), [{ key: '', value: '' }])
})
