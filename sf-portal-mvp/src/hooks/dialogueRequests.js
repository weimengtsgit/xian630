// Navigation owns the target. A refresh can update that target, never select it.
// Use request identity as well as the id to cover A -> B -> A and late aborts.
export function createDialogueRequests(fetchView, commit) {
  let target = null
  let current = null

  function select(id) {
    if (target === id) return
    target = id
    current?.controller.abort()
    current = null
  }

  function read(id, changed = false) {
    if (!id || target !== id) return Promise.resolve(null)
    if (current) {
      // An event after the GET started may describe data missing from its snapshot.
      if (changed) current.dirty = true
      return current.promise
    }
    const entry = { controller: new AbortController() }
    current = entry
    entry.promise = (async () => {
      try {
        let view
        do {
          entry.dirty = false
          view = await fetchView(id, entry.controller.signal)
          if (entry !== current) return null
          commit(view, id)
        } while (entry.dirty)
        return view
      } catch (err) {
        if (entry !== current) return null
        throw err
      } finally {
        if (entry === current) current = null
      }
    })()
    return entry.promise
  }

  return { select, read, get target() { return target } }
}

// 创建事件会广播给所有页面，只有发起人可以用它提前选中新会话。
export function matchDialogueCreation(requestId, event) {
  if (!requestId || event?.data?.clientRequestId !== requestId) return null
  return event.dialogue_id || null
}
