import { useState, useEffect } from 'react'
import {
  CheckCircle,
  Clock,
  XCircle,
  Bot,
  User,
  Briefcase,
  Figma,
  BarChart3,
  Code2
} from 'lucide-react'
import { serviceUrl } from '../serviceLinks.js'
import './AgentsPanel.css'

// 流水线节点元信息：图标 / 名称 / 类型 / 职责描述
const AGENT_META = {
  'agent-business': {
    icon: Briefcase,
    name: '业务逻辑智能体',
    type: '业务逻辑',
    desc: '业务流程建模 · 逻辑拆解',
    detail: '业务逻辑智能体重点是理解指挥员意图、分析业务逻辑，形成智能体生成方案。'
  },
  'agent-prototype': {
    icon: Figma,
    name: '界面解析智能体',
    type: '界面解析',
    desc: '界面结构 · 元素解析',
    detail: '界面解析智能体重点是回应指挥员关切，按要求调整配置界面。'
  },
  'agent-data': {
    icon: BarChart3,
    name: '数据抓取智能体',
    type: '数据抓取',
    desc: '数据采集 · 字段抽取',
    detail: '数据抓取智能体重点是深入动态数据对象进行数据抓取、接口对接，共同完成各类智能体的快速生成。'
  },
  'agent-production': {
    icon: Code2,
    name: '生产交付智能体',
    type: '生产交付',
    desc: '代码生成 · 工程交付'
  }
}

function AgentNode({ id, status, url, projectname, projectId }) {
  const meta = AGENT_META[id] || { icon: Bot, name: id, type: '', desc: '' }
  const Icon = meta.icon
  const st = status || 'pending'
  const link = id === 'agent-prototype' ? serviceUrl(18020, url) : url
  const hasUrl = !!link
  const succeeded = st === 'succeeded'
  const failed = st === 'failed'
  const running = st === 'running'
  const terminal = succeeded || failed
  // 终态(failed/succeeded)不可点;无 url 不可点;pending/running 可点
  const clickable = hasUrl && !terminal
  const accent = succeeded ? '#7feb9b' : failed ? '#ff6b6b' : running ? '#68ddff' : hasUrl ? '#9ecbf0' : '#6b8693'
  const StatusIcon = succeeded ? CheckCircle : failed ? XCircle : Clock
  const statusText = succeeded ? '已完成' : failed ? '失败' : running ? '进行中' : '待处理'

  function handleClick() {
    if (!clickable) return
    // 用户决策 1:点击即乐观回调 running
    if (st === 'pending' && projectname) {
      fetch(`/api/stages/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectname, status: 'running' }),
      }).catch(() => {})
    }

    // 界面解析智能体:通过后端凭证传递打开(editToken 永不进浏览器 URL)
    if (id === 'agent-prototype' && projectId) {
      fetch(`/api/projects/${projectId}/interface-launch`, { method: 'POST' })
        .then(r => r.ok ? r.json() : Promise.reject(new Error(`${r.status}`)))
        .then(data => {
          if (data.startCode) {
            const target = new URL(link, window.location.href)
            target.searchParams.set('start', data.startCode)
            target.searchParams.set('projectname', projectname || '')
            window.open(target.href, '_blank', 'noopener')
          }
        })
        .catch(() => {})
      return
    }

    // 其他智能体:projectname 参数
    const sep = link.includes('?') ? '&' : '?'
    window.open(link + sep + 'projectname=' + (projectname || ''), '_blank', 'noopener')
  }

  return (
    <div
      className={`agent-node is-${st}${clickable ? ' is-clickable' : ''}${!hasUrl ? ' no-url' : ''}`}
      data-agent-id={id}
      data-status={st}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      onClick={handleClick}
      onKeyDown={clickable ? (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleClick() }
      } : undefined}
    >
      {meta.detail && (
        <div className="agent-node-tooltip" role="tooltip">{meta.detail}</div>
      )}
      <div className="agent-node-head">
        <div className="agent-node-icon" style={{ borderColor: `${accent}55`, background: `${accent}1a` }}>
          <Icon size={30} style={{ color: accent }} />
          {running && <span className="agent-node-pulse" style={{ borderColor: accent }} />}
        </div>
        <div className="agent-node-titles">
          <div className="agent-node-name">{meta.name}</div>
          <div className="agent-node-type">{meta.type}</div>
        </div>
      </div>

      <div className="agent-node-desc">{meta.desc}</div>

      <div className="agent-node-status">
        <StatusIcon size={17} color={accent} />
        <span style={{ color: accent }}>{statusText}</span>
      </div>

      {succeeded && <div className="agent-node-done">产出就绪 ✓</div>}
      {failed && <div className="agent-node-done" style={{ color: accent }}>执行失败</div>}
      {!hasUrl && <div className="agent-node-wait">未配置跳转</div>}
    </div>
  )
}

// 用户输入卡片：展示从 AI 应用生成助手对话中提炼的关键字
function UserInputNode({ userInput }) {
  const hasInput = userInput.keywords.length > 0 || !!userInput.text
  return (
    <div className="agent-node user-input-node" data-empty={!hasInput}>
      <div className="agent-node-head">
        <div className="agent-node-icon user-input-icon">
          <User size={30} />
        </div>
        <div className="agent-node-titles">
          <div className="agent-node-name">用户输入</div>
          <div className="agent-node-type">需求描述</div>
        </div>
      </div>

      <div className="agent-node-desc">来自 AI 应用生成助手对话</div>

      {hasInput ? (
        <div className="keyword-chips">
          {userInput.keywords.length > 0 ? (
            userInput.keywords.map((k, i) => (
              <span key={i} className="keyword-chip">{k}</span>
            ))
          ) : (
            <span className="keyword-chip keyword-chip--text">
              {userInput.text.length > 16 ? `${userInput.text.slice(0, 16)}…` : userInput.text}
            </span>
          )}
        </div>
      ) : (
        <div className="agent-node-wait">等待在助手中输入需求…</div>
      )}
    </div>
  )
}

// 直连连接器：单节点 → 单节点（横向直线 + 箭头）
function LinearConnector() {
  return (
    <div className="flow-connector flow-connector--linear">
      <span className="seg seg-h-line" />
      <span className="arrow arrow-linear" />
    </div>
  )
}

// 横向分叉连接器：单节点 → 上下两个并行节点
function SplitConnector() {
  return (
    <div className="flow-connector flow-connector--split">
      <span className="seg seg-h-stub" />
      <span className="seg seg-v-bar" />
      <span className="seg seg-h-branch seg-top" />
      <span className="seg seg-h-branch seg-bottom" />
      <span className="arrow arrow-top" />
      <span className="arrow arrow-bottom" />
    </div>
  )
}

// 横向汇合连接器：上下两个并行节点 → 单节点
function MergeConnector() {
  return (
    <div className="flow-connector flow-connector--merge">
      <span className="seg seg-h-branch seg-top" />
      <span className="seg seg-h-branch seg-bottom" />
      <span className="seg seg-v-bar" />
      <span className="seg seg-h-stub" />
      <span className="arrow arrow-stub" />
    </div>
  )
}

export function AgentsPanel({ userInput, projectname, projectId }) {
  const [stages, setStages] = useState([])
  const [loading, setLoading] = useState(true)

  // 按项目获取智能体状态 + 3s 轮询(反映回调实时状态)
  useEffect(() => {
    if (!projectId) { setLoading(false); return }
    let cancelled = false
    const fetchData = async () => {
      try {
        const res = await fetch(`/api/projects/${projectId}/stages`)
        if (res.ok) {
          const data = await res.json()
          if (!cancelled) { setStages(data.stages || []); setLoading(false) }
        }
      } catch { /* 静默 */ }
    }
    fetchData()
    const timer = setInterval(fetchData, 3000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [projectId])

  const find = (key) => stages.find(s => s.key === key)

  if (loading) {
    return (
      <div className="agents-panel">
        <div className="panel-header"><h2>智能体流水线</h2></div>
        <div className="panel-loading">加载中...</div>
      </div>
    )
  }

  const node = (key) => {
    const s = find(key)
    return <AgentNode id={key} status={s?.status} url={s?.url} projectname={projectname} projectId={projectId} />
  }

  return (
    <div className="agents-panel">
      <div className="panel-header">
        <div className="panel-header-left">
          <h2>智能体流水线</h2>
          <span className="panel-subtitle">用户输入 → 业务逻辑 → 并行(界面解析 / 数据抓取) → 生产交付</span>
        </div>
        <span className="panel-count">{stages.length} 个智能体</span>
      </div>

      <div className="panel-content">
        <div className="flow-canvas">
          <div className="flow-stage flow-stage--single">
            <UserInputNode userInput={userInput} />
          </div>

          <LinearConnector />

          <div className="flow-stage flow-stage--single">{node('agent-business')}</div>

          <SplitConnector />

          <div className="flow-stage flow-stage--parallel">
            {node('agent-prototype')}
            {node('agent-data')}
          </div>

          <MergeConnector />

          <div className="flow-stage flow-stage--single">{node('agent-production')}</div>
        </div>
      </div>
    </div>
  )
}
