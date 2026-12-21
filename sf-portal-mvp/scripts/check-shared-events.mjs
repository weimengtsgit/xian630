import assert from 'node:assert/strict'
import {
  subscribeFactoryEvents,
  subscribeDialogueTrace,
  subscribeDialogueTaskThinking,
} from '../src/api/events.js'

const sources = []
class FakeEventSource extends EventTarget {
  static CLOSED = 2
  readyState = 1
  closes = 0
  constructor(url) {
    super()
    this.url = url
    sources.push(this)
  }
  send(type, seq) {
    const data = JSON.stringify({ type, seq, data: { id: 'test' } })
    this.dispatchEvent(new MessageEvent(type, { data }))
  }
  close() {
    this.readyState = FakeEventSource.CLOSED
    this.closes++
  }
}

const original = globalThis.EventSource
globalThis.EventSource = FakeEventSource
try {
  const received = []
  const errors = []
  const listener = (type, envelope) => received.push([type, envelope])
  const onError = error => errors.push(error)
  const offA = subscribeFactoryEvents(listener, { onError })
  const offB = subscribeFactoryEvents(listener, { onError })
  const seqs = []
  const offJobs = subscribeFactoryEvents((_, envelope) => seqs.push(envelope.seq))
  assert.equal(sources.length, 1, 'one transport for three subscribers')
  const [bus] = sources
  assert.match(bus.url, /\/api\/events$/)
  bus.send('job.updated', 1)
  assert.equal(received.length, 2, 'same callback can be subscribed twice')
  assert.deepEqual(received[0], ['job.updated', { type: 'job.updated', seq: 1, data: { id: 'test' } }])

  offA()
  offA()
  assert.equal(bus.closes, 0)
  // These frames consume global hub sequence numbers even though their
  // content is not used here. They must not look like missing job events.
  const skipped = [
    'clarification.message.thinking', 'clarification.consolidation.updated',
    'dialogue.work_trace', 'task.thinking.appended', 'agent.deleted',
    'dialogue.archived', 'dialogue.change.confirmed', 'dialogue.task.running',
  ]
  skipped.forEach((type, i) => {
    bus.send(type, i + 2)
    assert.deepEqual(received.at(-1)[1], { seq: i + 2 }, type)
  })
  bus.send('step.updated', 10)
  bus.send('step.updated', 12)
  assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12], 'preserve a real gap')

  bus.readyState = 0
  bus.dispatchEvent(new Event('error'))
  assert.equal(errors.length, 1, 'only live error handlers are called')
  assert.equal(bus.closes, 0, 'leave transient reconnect to EventSource')
  bus.readyState = 1
  bus.send('dialogue.route.delta', 13)
  assert.equal(seqs.at(-1), 13)
  assert.equal(sources.length, 1)
  bus.dispatchEvent(new MessageEvent('job.updated', { data: '{' }))
  assert.equal(errors.length, 2, 'invalid data signals a resync')
  assert.equal(seqs.at(-1), 13)

  const offTrace = subscribeDialogueTrace('d1')
  const offThinking = subscribeDialogueTaskThinking('d1')
  assert.equal(sources.length, 3)
  assert.match(sources[1].url, /d1\/work-trace\/stream/)
  assert.match(sources[2].url, /d1\/task-thinking\/stream/)
  offB()
  offJobs()
  assert.deepEqual(sources.map(s => s.closes), [1, 0, 0])
  offTrace()
  offThinking()
  const count = received.length
  const offNext = subscribeFactoryEvents(listener)
  bus.send('app.updated', 14)
  assert.equal(received.length, count, 'ignore late frames from a discarded source')
  sources[3].send('app.updated', 15)
  assert.equal(received.length, count + 1)
  offNext()
  assert.deepEqual(sources.map(s => s.closes), [1, 1, 1, 1])

  const jobsRecovered = []
  const late = subscribeFactoryEvents(listener, { onError, onReconnect: () => jobsRecovered.push('refresh') })
  sources[4].readyState = FakeEventSource.CLOSED
  sources[4].dispatchEvent(new Event('error'))
  assert.equal(errors.length, 3)
  const join = subscribeFactoryEvents(listener)
  assert.equal(sources.length, 5, 'reuse the already scheduled reconnect')
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(sources.length, 6, 'replace a terminal connection while existing subscribers stay mounted')
  sources[5].dispatchEvent(new Event('open'))
  assert.deepEqual(jobsRecovered, ['refresh'], 'refresh the snapshot after the replacement opens')
  sources[5].send('job.created', 16)
  assert.equal(received.length, count + 3, 'existing subscribers survive replacement')
  late()
  join()
  assert.equal(sources[5].closes, 1)

  const offLast = subscribeFactoryEvents(listener)
  sources[6].readyState = FakeEventSource.CLOSED
  sources[6].dispatchEvent(new Event('error'))
  offLast()
  const restart = subscribeFactoryEvents(listener)
  assert.equal(sources.length, 8, 'last unsubscribe cancels the pending reconnect')
  restart()
} finally {
  if (original === undefined) delete globalThis.EventSource
  else globalThis.EventSource = original
}
console.log('shared factory events OK')
