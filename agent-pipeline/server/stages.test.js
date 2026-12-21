import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStageStore, STAGE_KEYS } from './stages.js'

const CONFIG = STAGE_KEYS.map(k => ({ key: k, name: k, url: 'http://x' }))

test('read 初始全 pending', () => {
  const store = createStageStore(CONFIG)
  assert.equal(store.read().length, 4)
  assert.ok(store.read().every(s => s.status === 'pending'))
})

test('公开地址覆盖界面解析链接，其余阶段和原配置保持一致', () => {
  const stageConfig = CONFIG.map(s => ({ ...s }))
  const prototype = stageConfig.find(s => s.key === 'agent-prototype')
  prototype.url = 'http://legacy.example:18020/'

  const store = createStageStore(stageConfig, 'https://interface.example/')
  assert.equal(store.read().find(s => s.key === 'agent-prototype').url, 'https://interface.example/')
  assert.equal(store.read().find(s => s.key === 'agent-business').url, 'http://x')
  assert.equal(prototype.url, 'http://legacy.example:18020/')
  assert.equal(createStageStore(stageConfig).read().find(s => s.key === 'agent-prototype').url, prototype.url)

  prototype.url = ''
  assert.equal(createStageStore(stageConfig).read().find(s => s.key === 'agent-prototype').url, '')
})

test('update 改内存状态（不写盘）', () => {
  const store = createStageStore(CONFIG)
  const next = store.update('agent-business', { status: 'working' })
  assert.equal(next.find(s => s.key === 'agent-business').status, 'working')
  assert.equal(store.read().find(s => s.key === 'agent-business').status, 'working')
})

test('update 接受 pending/working/completed 流转', () => {
  const store = createStageStore(CONFIG)
  store.update('agent-business', { status: 'working' })
  assert.equal(store.read().find(s => s.key === 'agent-business').status, 'working')
  store.update('agent-business', { status: 'completed' })
  assert.equal(store.read().find(s => s.key === 'agent-business').status, 'completed')
  store.update('agent-business', { status: 'pending' })
  assert.equal(store.read().find(s => s.key === 'agent-business').status, 'pending')
})

test('update 可改 url（贴链接）', () => {
  const store = createStageStore(CONFIG)
  store.update('agent-production', { status: 'completed', url: 'http://delivery/x' })
  const s = store.read().find(x => x.key === 'agent-production')
  assert.equal(s.status, 'completed')
  assert.equal(s.url, 'http://delivery/x')
})

test('update 拒绝未知 key / 非法 status', () => {
  const store = createStageStore(CONFIG)
  assert.throws(() => store.update('agent-nope', { status: 'completed' }), /unknown stage key/)
  assert.throws(() => store.update('agent-business', { status: 'idle' }), /invalid status/)
})

test('reset 全部回 pending', () => {
  const store = createStageStore(CONFIG)
  store.update('agent-business', { status: 'completed' })
  store.update('agent-data', { status: 'working' })
  const after = store.reset()
  assert.ok(after.every(s => s.status === 'pending'))
})
