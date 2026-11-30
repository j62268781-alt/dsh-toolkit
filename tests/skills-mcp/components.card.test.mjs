/**
 * components/card 接口测试：env 拆分与详情节点。
 *
 * 展开的 MCP 卡片只画工具清单，行 id / 传输 / 地址这些投影已经删掉了，所以这里只剩
 * 仍在用的三件事：注入的 PATH 别混进用户变量、`detailNodes` 的空值占位。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { detailNodes, hasInjectedPath, splitEnv } from '../../src/modules/skills-mcp/client/components/card.tsx'

globalThis.__dshReact = React

test('splitEnv：把自动注入的 PATH 与用户自填变量分开', () => {
  // 真实形态：全局 stdio 行会被注入一条超长 PATH（那是机器的登录 PATH）
  const injected = 'TOKEN=abc\nPATH=C:\\WINDOWS\\system32;C:\\WINDOWS;D:\\nodejs\\'
  const { own, path } = splitEnv(injected)
  assert.equal(own, 'TOKEN=abc', '用户变量要单独拿出来')
  assert.match(path, /^C:\\WINDOWS/, 'PATH 归到 path')

  // 大小写不敏感：配置里也可能写成 Path
  assert.equal(splitEnv('Path=/usr/bin:/bin').path, '/usr/bin:/bin')

  // 没有 PATH 时 path 为空，用户变量原样保留
  const plain = splitEnv('A=1\nB=2')
  assert.equal(plain.path, '')
  assert.equal(plain.own, 'A=1\nB=2')

  // 空输入
  assert.deepEqual(splitEnv(''), { own: '', path: '' })
  assert.deepEqual(splitEnv(undefined), { own: '', path: '' })
})

test('hasInjectedPath：判断是否为 stdio 行自动注入了 PATH', () => {
  assert.equal(hasInjectedPath('PATH=C:\\a;C:\\b'), true)
  assert.equal(hasInjectedPath('TOKEN=abc'), false)
  assert.equal(hasInjectedPath(''), false)
  assert.equal(hasInjectedPath(undefined), false)
})

test('detailNodes：标签值交替展开，空值显示占位', () => {
  const nodes = detailNodes([['a', '1'], ['b', '']])
  assert.equal(nodes.length, 4)
  assert.equal(nodes[0].type, 'span')
  assert.equal(nodes[0].props.className, 'smp-detailsKey')
  assert.equal(nodes[0].props.children, 'a')
  assert.equal(nodes[1].props.className, 'smp-detailsValue')
  assert.equal(nodes[1].props.children, '1')
  assert.equal(nodes[3].props.children, '—')
})
