/** bodyOfFull：预览/编辑器读的是**完整**正文，不套投影用的 4KB 上限。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bodyOf, bodyOfFull } from '../../src/modules/skills-mcp/host/skills/discover.ts'

const markdown = (body) => `---\nname: demo\ndescription: d\n---\n\n${body}`

test('bodyOfFull 去掉 frontmatter 与分隔空行，保留缩进', () => {
  const body = '第一行\n\n  缩进的一行\n'
  assert.equal(bodyOfFull(markdown(body)), body)
})

test('bodyOfFull 不截断长正文（投影用的 bodyOf 才截断）', () => {
  const long = 'x'.repeat(9000)
  assert.equal(bodyOfFull(markdown(long)).length, 9000)
  const projected = bodyOf(markdown(long))
  assert.equal(projected.length < 4100, true)
  assert.match(projected, /已截断/)
})
