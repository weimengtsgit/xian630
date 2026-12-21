import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { factoryApi } from '../api/client'
import { subscribeFactoryEvents, subscribeDialogueTrace, subscribeDialogueTaskThinking } from '../api/events'
import {
  applyDialogueEvent,
  buildDialogueTimeline,
  foldTraceIntoLiveAnalysis,
  initialDialogueState,
  lockedFromView,
  openQuestionsForView,
} from './dialogueTimeline'
import {
  applyTraceEvent,
  applyTraceEvents,
  initialWorkTraceState,
  liveStepFromTrace,
  resetWorkTraceState,
} from './workTraceState'
import { initialTaskThinkingState, applyTaskThinkingEvent, resetTaskThinkingState } from './taskThinkingState'
import { createDialogueRequests, matchDialogueCreation } from './dialogueRequests'
import { selectFocusTask } from './focusTask'

// dialogue.* + wrapped clarification.* event types drive a TARGETED refresh keyed
// by dialogue_id. We do NOT refetch all sessions on each streaming delta (the old
// hook's N+1 pattern). Selected-dialogue content events set needsRefresh=<id>; the
// hook refetches that ONE composed view. Other dialogues only mark activity.
const DIALOGUE_TYPES = new Set([
  'dialogue.created',
  'dialogue.intent.updated',
  'dialogue.route.started',
  'dialogue.route.delta',
  'dialogue.route.completed',
  'dialogue.application.recommended',
  'dialogue.route.confirmed',
  'dialogue.draft.started',
  'dialogue.draft.delta',
  'dialogue.draft.completed',
  'dialogue.draft.question.created',
  'dialogue.draft.consolidation.updated',
  'dialogue.draft.summary.updated',
  'dialogue.draft.ready_to_confirm',
  'dialogue.agent_draft.updated',
  'dialogue.agent.created',
  'dialogue.clarification.updated',
  'dialogue.clarification.delta',
  'dialogue.clarification.thinking',
  'dialogue.route.thinking',
  'dialogue.draft.thinking',
  'dialogue.resolved',
  'dialogue.abandoned',
  'dialogue.deleted',
  'dialogue.message.accepted',
  'dialogue.turn.started',
  'dialogue.turn.completed',
  'dialogue.turn.failed',
  'dialogue.turn.canceled',
  'dialogue.change.proposed',
  'dialogue.forked',
  // Wrapped child clarification events arrive via publishDialogueChild; they carry
  // a parent dialogue_id so the portal updates one state source.
  'clarification.summary.updated',
])

const TERMINAL_TURN_TYPES = new Set([
  'dialogue.turn.completed',
  'dialogue.turn.failed',
  'dialogue.turn.canceled',
])

const terminal = status => status === 'resolved' || status === 'abandoned' || status === 'failed'

export function useDialogueSessions() {
  const [state, setState] = useState(initialDialogueState)
  const [error, setError] = useState(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [deletingDialogueId, setDeletingDialogueId] = useState(null)
  const mountedRef = useRef(true)

  // ---- continuous-workbench state (Task 7) --------------------------------
  // workTrace: the folded, ascending, deduped visible trace for the SELECTED
  // dialogue, fed by the per-dialogue SSE stream (Constraint #7 — NOT the global
  // /api/events). Reset + re-hydrated whenever the selected dialogue changes.
  const [workTrace, setWorkTrace] = useState(initialWorkTraceState())
  const [taskThinking, setTaskThinking] = useState(initialTaskThinkingState())
  const taskThinkingSeqKey = useMemo(() => {
    const items = Array.isArray(taskThinking.items) ? taskThinking.items : []
    return items.map(it => it.dialogueSequence).join(',')
  }, [taskThinking.items])
  // clarificationSeqKey: a STABLE string key derived from the clarification
  // traces only (their sequences). The work-trace stream is high-frequency
  // (assistant/tool tokens), so the timeline rebuild effect MUST NOT depend on
  // workTrace.items directly — only on this low-frequency key. A new job-step
  // clarification (solution_design/code_generation pausing for user input)
  // changes the key and triggers exactly one timeline rebuild, surfacing the
  // question as a conversation bubble.
  const clarificationSeqKey = useMemo(() => {
    const items = Array.isArray(workTrace.items) ? workTrace.items : []
    return items
      .filter(it => it && it.type === 'clarification')
      .map(it => it.sequence)
      .join(',')
  }, [workTrace.items])
  // pendingTurn: a 202 ack {dialogueId, turnId, acceptedAt} from send when the
  // session is CONTINUING (route already locked). The workbench renders a
  // cancel-current-turn control against it. Cleared when the trace shows the
  // turn completing, or on cancel.
  const [pendingTurn, setPendingTurn] = useState(null)
  // optimisticUserMessage (D5): a transient { id, content } the send path sets
  // SYNCHRONOUSLY (before the first network await) so the user sees their own
  // message immediately. The timeline builder prepends it as a user_message and
  // DEDUPES it once the reloaded persisted view contains an identical user
  // message. Cleared once the persisted view loads (send's finally / on error).
  const [optimisticUserMessage, setOptimisticUserMessage] = useState(null)
  // focusTask: the active-or-newest-terminal job scoped to the selected
  // dialogue (Constraint #10 — switching history syncs the focus task). Driven
  // by the job list the App passes in via setJobsForFocus; null when no list.
  const [jobsForFocus, setJobsForFocus] = useState([])
  const [jobStepBlocks, setJobStepBlocks] = useState([])
  // pendingTurnRef mirrors pendingTurn so the SSE onEvent closure (which must
  // NOT re-subscribe the stream on every turn change) reads the latest value.
  const pendingTurnRef = useRef(null)
  useEffect(() => {
    pendingTurnRef.current = pendingTurn
  }, [pendingTurn])
  // Only explicit user navigation invalidates a pending create/initial selection.
  const navigationRef = useRef(0)
  const editingRef = useRef(false)
  const keepInitialDraft = useCallback(() => { editingRef.current = true }, [])
  const listVersionRef = useRef(0)
  // 仅匹配本页发出的创建请求，避免把其他页面的新会话当成本页会话。
  const pendingNewDialogueRef = useRef(null)

  // Rebuild the timeline whenever the persisted view OR the optimistic user
  // message changes (D5). The builder prepends the optimistic message (with a
  // dedupe against an identical persisted user message) so the user sees their
  // own message immediately, and drops it once the reload brings the real one.
  // It ALSO threads the transient liveAnalysis (Task 3, D1/D2) so the streaming
  // safe work log renders beneath the user message and is suppressed once the
  // persisted analysis lands.
  useEffect(() => {
    // D5: rebuild even before the first persisted view lands so the optimistic
    // user message (and streaming analysis) renders immediately on a brand-new
    // dialogue. buildDialogueTimeline(null, ...) surfaces just those transients.
    // clarificationSeqKey (not workTrace.items) is a dependency so a new job-step
    // clarification rebuilds the timeline to surface the question bubble, WITHOUT
    // rebuilding on every high-frequency assistant/tool trace token.
    if (!state.view && !optimisticUserMessage) return
    setState(prev => (prev.view === state.view
      ? { ...prev, timeline: buildDialogueTimeline(prev.view, optimisticUserMessage, prev.liveAnalysis, prev.liveThinking, workTrace.items, pendingTurn, jobStepBlocks, taskThinking.items) }
      : prev))
  }, [state.view, optimisticUserMessage, state.liveAnalysis, state.liveThinking, clarificationSeqKey, taskThinkingSeqKey, pendingTurn, jobStepBlocks]) // eslint-disable-line react-hooks/exhaustive-deps

  // Navigation accepts both compact rows and full views from older servers.
  const refreshSessions = useCallback(async () => {
    const version = ++listVersionRef.current
    const data = await factoryApi.listDialogues()
    const sessions = Array.isArray(data) ? data : data.sessions || []
    if (mountedRef.current && version === listVersionRef.current) {
      setState(prev => ({ ...prev, sessions }))
    }
    return sessions
  }, [])

  const [requests] = useState(() => createDialogueRequests(factoryApi.getDialogue, (view, id) => {
    if (!mountedRef.current) return
    setOptimisticUserMessage(null)
    setState(prev => prev.selectedDialogueId !== id ? prev : {
      ...prev,
      view,
      questions: openQuestionsForView(view),
      requirement: view.child?.requirement || null,
      liveAnalysis: null,
      liveThinking: null,
    })
    // The timeline effect above projects this view with the latest traces and job state.
  }))

  const loadView = useCallback((id, changed = true) => requests.read(id, changed), [requests])

  const selectDialogue = useCallback(async id => {
    navigationRef.current++
    pendingNewDialogueRef.current = null
    setError(null)
    if (!id || requests.target !== id) {
      requests.select(id || null)
      setPendingTurn(null)
      setOptimisticUserMessage(null)
      setState(prev => ({
        ...initialDialogueState(),
        sessions: prev.sessions,
        dialogueActivity: prev.dialogueActivity,
        selectedDialogueId: id || null,
      }))
    }
    try {
      return await loadView(id, false)
    } catch (err) {
      if (mountedRef.current) setError(err.message || String(err))
      return null
    }
  }, [loadView, requests])

  const newDialogue = useCallback(() => selectDialogue(null), [selectDialogue])

  const send = useCallback(async (content, options = {}) => {
    const navigation = navigationRef.current
    const prompt = String(content || '').trim()
    if (!prompt || submitting) return null
    setSubmitting(true)
    setError(null)
    // Optimistic user-message insert (D5): show the user's own message
    // SYNCHRONOUSLY, before any network await. A client-generated id (not a
    // persisted id — the server assigns those) keys the transient timeline item.
    // Cleared once a persisted view containing the message loads (loadView) and
    // on error (rollback below). Set BEFORE the first await so it renders first.
    const optimisticId = `opt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    if (mountedRef.current) setOptimisticUserMessage({ id: optimisticId, content: prompt })
    try {
      let view
      let ack = null
      let creating = false
      const sess = state.view && state.view.session
      // A locked business-agent drafting dialogue has no free-text /messages path
      // (it 409s). Route its refinement — including the 重新描述 action — to the
      // dedicated continue endpoint so the multi-round draft loop closes.
      if (sess && sess.route_locked && sess.intent === 'business_processing_agent' && sess.status === 'drafting_business_agent') {
        view = await factoryApi.continueDialogueBusiness(sess.id, prompt)
      } else if (!state.view || terminal(state.view.session.status)) {
        // Brand-new dialogue: routing streams server-side during this await
        // (dialogue.created is published before the route deltas). Arm the flag
        // so the SSE callback selects the new dialogue the moment dialogue.created
        // arrives, letting the routing analysis + thinking fold live. The flag is
        // cleared on the create event, response, navigation or failure.
        creating = true
        pendingNewDialogueRef.current = optimisticId
        // First-message attachments: when no dialogue exists yet the composer
        // stages files locally (status 'local', no attachment.id). Thread those
        // File objects into createDialogue so the backend multipart-creates the
        // dialogue AND uploads + links them to the first message in one call.
        // submitText (App.jsx) calls clearPending() after send, so the local
        // chips clear once the multipart create links them server-side.
        const localFiles = Array.isArray(options.pendingAttachments)
          ? options.pendingAttachments.map(item => item && item.file).filter(Boolean)
          : []
        view = await factoryApi.createDialogue({ initialPrompt: prompt, files: localFiles, clientRequestId: optimisticId })
      } else {
        const result = await factoryApi.sendDialogueMessage(state.view.session.id, prompt, { attachmentIds: options.attachmentIds })
        // 202 ack (continuing session): result carries {dialogueId, turnId, acceptedAt}
        // and NO composed view. 200 path: result IS the composed view (has .session).
        if (result && result.session) {
          view = result
        } else {
          ack = result
        }
      }
      // History-list refresh must NOT block the selected-view load (D5): kick it
      // without awaiting before loadView so the workbench renders the persisted
      // turn immediately; the list updates on its own.
      if (mountedRef.current) refreshSessions().catch(() => {})
      if (!mountedRef.current || navigation !== navigationRef.current) return view || ack
      if (view) {
        if (creating) {
          pendingNewDialogueRef.current = null
          requests.select(view.session.id)
          setState(prev => ({ ...prev, selectedDialogueId: view.session.id }))
        }
        await loadView(view.session.id, !creating)
      } else if (ack && sess) {
        // Async turn: record the pending turn so the workbench renders a
        // cancel-current-turn control and the trace stream drives progress. We
        // DO NOT reload the view synchronously — the per-dialogue SSE events
        // (needsRefresh) will refresh it once the worker advances the state.
        // The optimistic message stays visible until that SSE-driven reload.
        if (mountedRef.current) setPendingTurn(ack)
      }
      return view || ack
    } catch (err) {
      // Rollback: the optimistic message had no persisted counterpart, so drop it
      // and surface the error.
      if (mountedRef.current && navigation === navigationRef.current) {
        setOptimisticUserMessage(null)
        setError(err.message || String(err))
      }
      if (pendingNewDialogueRef.current === optimisticId) pendingNewDialogueRef.current = null
      throw err
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }, [loadView, refreshSessions, requests, state.view, submitting])

  // selectRoute locks the route into one of the three outcomes.
  const selectRoute = useCallback(async (intent, extra = {}) => {
    if (!state.view || submitting) return null
    setSubmitting(true)
    setError(null)
    try {
      const view = await factoryApi.selectDialogueRoute(state.view.session.id, { intent, ...extra })
      refreshSessions().catch(() => {})
      await loadView(view.session.id)
      return view
    } catch (err) {
      if (mountedRef.current) setError(err.message || String(err))
      throw err
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }, [loadView, refreshSessions, state.view, submitting])

  // openApp opens (and starts if stopped) a recommended existing application,
  // then resolves the dialogue.
  const openApp = useCallback(async applicationId => {
    if (!state.view || !applicationId || submitting) return null
    setSubmitting(true)
    setError(null)
    try {
      const view = await factoryApi.openDialogueApplication(state.view.session.id, applicationId)
      refreshSessions().catch(() => {})
      await loadView(view.session.id)
      return view
    } catch (err) {
      if (mountedRef.current) setError(err.message || String(err))
      throw err
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }, [loadView, refreshSessions, state.view, submitting])

  const answerBatch = useCallback(async (answers, consolidation = null) => {
    if (!state.view || submitting) return null
    setSubmitting(true)
    setError(null)
    try {
      let view
      const sess = state.view.session
      if (sess.intent === 'business_processing_agent') {
        if (consolidation && consolidation.field) {
          view = await factoryApi.applyDialogueBusinessConsolidation(sess.id, {
            field: consolidation.field,
            value: consolidation.value,
          })
        } else {
          // Business drafting: the selected answer(s) become a refinement that
          // continues the draft round (the route is locked; there is no separate
          // answer endpoint).
          const content = answers.map(a => a.value).filter(Boolean).join('；')
          view = await factoryApi.continueDialogueBusiness(sess.id, content)
        }
      } else if (consolidation && consolidation.field) {
        // Round-6 single-field adjust path: the backend merges the persisted
        // consolidation with the override (no model turn) and marks ready_to_confirm.
        view = await factoryApi.applyDialogueConsolidation(sess.id, {
          field: consolidation.field,
          value: consolidation.value,
        })
      } else {
        view = await factoryApi.answerDialogueClarificationBatch(sess.id, answers)
      }
      refreshSessions().catch(() => {})
      await loadView(view.session.id)
      return view
    } catch (err) {
      if (mountedRef.current) setError(err.message || String(err))
      throw err
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }, [loadView, refreshSessions, state.view, submitting])

  // acceptConsolidation handles the round-5 recommendation table actions. Called
  // with no args => 接受推荐 (accept-all: merge every persisted recommendation and
  // advance to ready_to_confirm). Called with {field, value} => one-field round-6
  // adjust (backend merges, no model turn). Both go through applyDialogueConsolidation
  // so the body carries top-level consolidation fields, not an {answers} wrapper.
  const acceptConsolidation = useCallback(async (adjust = null) => {
    if (!state.view || submitting) return null
    setSubmitting(true)
    setError(null)
    try {
      const isBusiness = state.view.session.intent === 'business_processing_agent'
      const apply = isBusiness ? factoryApi.applyDialogueBusinessConsolidation : factoryApi.applyDialogueConsolidation
      const view = adjust && adjust.field
        ? await apply(state.view.session.id, { field: adjust.field, value: adjust.value })
        : await apply(state.view.session.id, { accept: true })
      await loadView(view.session.id)
      return view
    } catch (err) {
      if (mountedRef.current) setError(err.message || String(err))
      throw err
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }, [loadView, state.view, submitting])

  const confirm = useCallback(async (options = {}) => {
    if (!state.view || submitting) return null
    setSubmitting(true)
    setError(null)
    try {
      let view
      if (state.view.session.intent === 'business_processing_agent') {
        view = await factoryApi.confirmDialogueBusinessAgent(state.view.session.id)
      } else {
        view = await factoryApi.confirmDialogueClarification(state.view.session.id, options)
      }
      refreshSessions().catch(() => {})
      await loadView(view.session.id)
      return view
    } catch (err) {
      if (mountedRef.current) setError(err.message || String(err))
      throw err
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }, [loadView, refreshSessions, state.view, submitting])

  const retry = useCallback(async () => {
    if (!state.view || submitting) return null
    const navigation = navigationRef.current
    setSubmitting(true)
    setError(null)
    try {
      const sess = state.view.session
      const child = state.view.child
      const seededJob = state.view.seededJob
      let view
      // 生成流程失败时，"重试本轮"必须复用同一个任务并交给后端回退/重排
      // 当前失败阶段；不能重新创建会话，否则左侧会话会多出一条记录，且与
      // 任务抽屉的"重试当前阶段"语义不一致。
      if (seededJob && seededJob.status === 'failed') {
        await factoryApi.retryCurrentStep(seededJob.id)
      } else if (child && child.status === 'failed') {
        view = await factoryApi.retryDialogueRound(sess.id)
      } else {
        // 路由或业务 Agent 草稿失败目前没有可安全重放的服务端阶段，因此明确
        // 提示，而不是悄悄创建一条新会话并让用户误以为原会话已被重试。
        throw new Error('当前失败阶段暂不支持重试；请在左侧新建会话后重新提交需求')
      }
      if (mountedRef.current) refreshSessions().catch(() => {})
      if (mountedRef.current && navigation === navigationRef.current) {
        return await loadView(sess.id) ?? view
      }
      return view
    } catch (err) {
      if (mountedRef.current && navigation === navigationRef.current) setError(err.message || String(err))
      throw err
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }, [loadView, refreshSessions, state.view, submitting])

  const abandon = useCallback(async () => {
    if (!state.view || submitting) return null
    setSubmitting(true)
    setError(null)
    try {
      const view = await factoryApi.abandonDialogueClarification(state.view.session.id)
      refreshSessions().catch(() => {})
      await loadView(view.session.id)
      return view
    } catch (err) {
      if (mountedRef.current) setError(err.message || String(err))
      throw err
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }, [loadView, refreshSessions, state.view, submitting])

  const deleteDialogue = useCallback(async id => {
    const dialogueId = String(id || '').trim()
    if (!dialogueId || deletingDialogueId) return null
    setDeletingDialogueId(dialogueId)
    setError(null)
    try {
      await factoryApi.deleteDialogue(dialogueId)
      if (mountedRef.current && requests.target === dialogueId) newDialogue()
      await refreshSessions()
      return true
    } catch (err) {
      if (mountedRef.current) setError(err.message || String(err))
      throw err
    } finally {
      if (mountedRef.current) setDeletingDialogueId(null)
    }
  }, [deletingDialogueId, newDialogue, refreshSessions, requests])

  // ---- continuous-workbench actions (Task 7) ------------------------------
  // cancelTurn cancels the currently-processing turn (the 202 ack's turnId) of
  // a continuing session. Clears the pending-turn indicator.
  const cancelTurn = useCallback(async () => {
    const sess = state.view && state.view.session
    if (!sess || !pendingTurn || submitting) return null
    setSubmitting(true)
    setError(null)
    try {
      const dialogueId = sess.id
      const turnId = pendingTurn.turnId
      if (!turnId) {
        if (mountedRef.current) setPendingTurn(null)
        return null
      }
      await factoryApi.cancelDialogueTurn(dialogueId, turnId)
      if (mountedRef.current) setPendingTurn(null)
      refreshSessions().catch(() => {})
      await loadView(dialogueId)
      return true
    } catch (err) {
      if (mountedRef.current) setError(err.message || String(err))
      throw err
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }, [loadView, refreshSessions, state.view, pendingTurn, submitting])

  // rollback rolls a generated application back to the prior effective version
  // (confirm-gated server-side; we always send {confirm: true}). Used by the
  // version/rollback control in the workbench after a version deploys.
  const rollback = useCallback(async appId => {
    if (!appId || submitting) return null
    setSubmitting(true)
    setError(null)
    try {
      const result = await factoryApi.rollbackApp(appId)
      await refreshSessions()
      if (state.selectedDialogueId) await loadView(state.selectedDialogueId)
      return result
    } catch (err) {
      if (mountedRef.current) setError(err.message || String(err))
      throw err
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }, [loadView, refreshSessions, state.selectedDialogueId, submitting])

  const confirmChange = useCallback(async () => {
    const sess = state.view && state.view.session
    if (!sess || submitting) return null
    setSubmitting(true)
    setError(null)
    try {
      const result = await factoryApi.confirmDialogueChange(sess.id)
      refreshSessions().catch(() => {})
      await loadView(sess.id)
      return result
    } catch (err) {
      if (mountedRef.current) setError(err.message || String(err))
      throw err
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }, [loadView, refreshSessions, state.view, submitting])

  // archive marks the selected dialogue as archived. The backend endpoint
  // (POST /api/dialogues/:id/archive) is idempotent and sets status to
  // `archived`, emitting `dialogue.archived`. On success we refresh the list +
  // the selected view so the status reflects `archived`.
  const archive = useCallback(async () => {
    const sess = state.view && state.view.session
    if (!sess || submitting) return null
    setSubmitting(true)
    setError(null)
    try {
      await factoryApi.archiveDialogue(sess.id)
      refreshSessions().catch(() => {})
      await loadView(sess.id)
      return true
    } catch (err) {
      if (mountedRef.current) setError(err.message || String(err))
      throw err
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }, [loadView, refreshSessions, state.view, submitting])

  // Per-dialogue work-trace SSE subscription (Constraint #7: detailed trace
  // events come ONLY via this dialogueId-filtered, sequence-replayable stream).
  // Re-subscribes when the selected dialogue changes; resets + re-hydrates the
  // folded trace. The reducer isolates + dedups, so hydration + live overlap is
  // idempotent.
  useEffect(() => {
    const dialogueId = state.selectedDialogueId
    if (!dialogueId) {
      setWorkTrace(initialWorkTraceState())
      return undefined
    }
    // Seed the state scoped to the selected dialogue; the SSE helper hydrates
    // from afterSequence=0 and folds each row through applyTraceEvent.
    let unsubscribe = () => {}
    setWorkTrace(resetWorkTraceState(dialogueId))
    unsubscribe = subscribeDialogueTrace(dialogueId, {
      afterSequence: 0,
      getDialogueTrace: factoryApi.getDialogueTrace,
      onEvent: row => {
        if (!mountedRef.current) return
        setWorkTrace(prev => applyTraceEvent(prev, row))
        // A trace that marks the pending turn terminal clears the indicator.
        // We key off the turn lifecycle event types the executor emits.
        const t = row && row.type
        if (
          pendingTurnRef.current &&
          (t === 'turn.completed' || t === 'turn.failed' || t === 'turn.canceled' || t === 'task.completed')
        ) {
          setPendingTurn(null)
        }
      },
      onError: () => {
        /* best-effort: the helper REST-reloads on gap; the reducer dedups. */
      },
    })
    return () => unsubscribe()
    // pendingTurn is read inside onEvent for the terminal-clear side effect, but
    // must NOT re-subscribe the stream on every turn change; read it via ref.
  }, [state.selectedDialogueId]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const dialogueId = state.selectedDialogueId
    if (!dialogueId) {
      setTaskThinking(initialTaskThinkingState())
      return undefined
    }
    let unsubscribe = () => {}
    setTaskThinking(resetTaskThinkingState(dialogueId))
    unsubscribe = subscribeDialogueTaskThinking(dialogueId, {
      afterSequence: 0,
      getDialogueTaskThinking: factoryApi.getDialogueTaskThinking,
      onEvent: row => {
        if (!mountedRef.current) return
        setTaskThinking(prev => applyTaskThinkingEvent(prev, row))
      },
      onError: () => {
        /* best-effort: the stream replays persisted task-thinking rows. */
      },
    })
    return () => unsubscribe()
  }, [state.selectedDialogueId])

  // Bridge the in-flight pipeline step into the conversation's live analysis
  // (Task 3, D2 — Step 5). The work-trace stream already surfaces the build
  // phase token-by-token; when a step row carries renderable assistant text we
  // fold it into the SAME liveAnalysis surface as the round deltas, keyed by
  // step. A round delta always wins over a step (the round is the broader
  // context); once a round delta has landed the step fold is a no-op.
  useEffect(() => {
    if (!state.selectedDialogueId) return
    const stepLive = liveStepFromTrace(workTrace.items)
    if (!stepLive) return
    setState(prev => foldTraceIntoLiveAnalysis(prev, stepLive))
  }, [workTrace, state.selectedDialogueId]) // eslint-disable-line react-hooks/exhaustive-deps

  // Consume one non-streaming invalidation per frame. Do not start network
  // requests inside a state updater; React may replay those updaters.
  useEffect(() => {
    const id = state.needsRefresh
    if (!id || id !== state.selectedDialogueId) return
    const frame = requestAnimationFrame(() => {
      setState(prev => prev.needsRefresh === id ? { ...prev, needsRefresh: null } : prev)
      loadView(id).catch(err => {
        if (mountedRef.current && requests.target === id) setError(err.message || String(err))
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [state.needsRefresh, state.selectedDialogueId, loadView, requests])

  useEffect(() => {
    mountedRef.current = true
    let disposed = false
    const navigation = navigationRef.current
    refreshSessions().then(sessions => {
      if (disposed || editingRef.current || navigation !== navigationRef.current || pendingNewDialogueRef.current || requests.target) return
      if (sessions[0]?.session) selectDialogue(sessions[0].session.id)
    }).catch(err => {
      if (!disposed && navigation === navigationRef.current) setError(err.message || String(err))
    })
    const unsubscribe = subscribeFactoryEvents((type, raw) => {
      if (!mountedRef.current) return
      const isDialogue = DIALOGUE_TYPES.has(type)
      // Other top-level types (app.*/job.*/clarification.* bare) are handled by
      // their own hooks; we only care about dialogue.* + the wrapped summary event.
      if (!isDialogue && type !== 'clarification.summary.updated') return
      const ev = raw && typeof raw === 'object' && 'seq' in raw ? raw.data : raw
      if (!ev) return
      if (TERMINAL_TURN_TYPES.has(type) && pendingTurnRef.current) {
        const turnId = ev.turn_id || ev.turnId || (ev.data && (ev.data.turn_id || ev.data.turnId))
        if (!turnId || pendingTurnRef.current.turnId === turnId) setPendingTurn(null)
      }
      // A brand-new dialogue's createDialogue publishes dialogue.created BEFORE
      // its routing/clarification stream. If a send is pending, select it now so
      // the streaming analysis + thinking fold live beneath the user's input
      // (otherwise selectedDialogueId is only set after createDialogue returns
      // and the routing stream is dropped).
      const pendingNewId = type === 'dialogue.created'
        ? matchDialogueCreation(pendingNewDialogueRef.current, ev)
        : null
      if (pendingNewId) {
        pendingNewDialogueRef.current = null
        requests.select(pendingNewId)
      }
      const deletedId = ev.dialogue_id || ev.dialogueId || ev.data?.dialogue_id
      if (type === 'dialogue.deleted' && deletedId && requests.target === deletedId) newDialogue()
      setState(prev => {
        let next = prev
        if (pendingNewId && next.selectedDialogueId !== pendingNewId) {
          next = { ...next, selectedDialogueId: pendingNewId }
        }
        next = applyDialogueEvent(next, type, ev)
        return next
      })
      // A deleted or created dialogue changes the history list; refresh it cheaply.
      if (type === 'dialogue.deleted' || type === 'dialogue.created') {
        refreshSessions().catch(() => {})
      }
    }, {
      onReconnect: () => {
        refreshSessions().catch(() => {})
        if (requests.target) loadView(requests.target).catch(() => {})
      },
    })
    return () => {
      mountedRef.current = false
      disposed = true
      requests.select(null)
      unsubscribe()
    }
  }, [loadView, newDialogue, refreshSessions, requests, selectDialogue])

  const session = state.view && state.view.session
  const locked = lockedFromView(state.view)
  // Only the currently selected job can trigger this refresh.
  const refreshSelectedView = useCallback(id => {
    if (!id || id !== requests.target) return
    loadView(id).catch(err => {
      if (mountedRef.current && requests.target === id) setError(err.message || String(err))
    })
  }, [loadView, requests])

  // Focus task for the SELECTED dialogue (Constraint #10 — switching a history
  // session syncs its focus task). Memoized cheaply over the job list + dialogue.
  // No selected session (e.g. just clicked "新建会话") ⇒ no focus task, so the
  // task panel shows its empty placeholder instead of the cross-session fallback
  // (which would otherwise surface the previous session's task in a workbench
  // whose conversation has already been cleared).
  const focusTask = state.view ? selectFocusTask(jobsForFocus, state.selectedDialogueId) : null

  return {
    ...state,
    keepInitialDraft,
    loadingDialogue: !!state.selectedDialogueId && !state.view && !optimisticUserMessage,
    session,
    view: state.view,
    locked,
    error,
    submitting,
    deletingDialogueId,
    historyOpen,
    setHistoryOpen,
    refreshSessions,
    selectDialogue,
    newDialogue,
    send,
    selectRoute,
    openApp,
    answerBatch,
    acceptConsolidation,
    confirm,
    retry,
    abandon,
    deleteDialogue,
    // Task 7 continuous-workbench surface:
    workTrace: workTrace.items,
    workTraceCursor: workTrace.highestSequence,
    taskThinking: taskThinking.items,
    pendingTurn,
    focusTask,
    setJobsForFocus,
    setJobStepBlocks,
    cancelTurn,
    rollback,
    confirmChange,
    archive,
    refreshSelectedView,
  }
}
