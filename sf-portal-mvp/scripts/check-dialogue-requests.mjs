import assert from 'node:assert/strict'
import { createDialogueRequests, matchDialogueCreation } from '../src/hooks/dialogueRequests.js'

// A fetch can still settle after abort, e.g. when JSON decoding has already started.
const pending = []
const commits = []
const requests = createDialogueRequests(
  (id, signal) => new Promise((resolve, reject) => pending.push({ id, signal, resolve, reject })),
  view => commits.push(view),
)
requests.select('A')
const a = requests.read('A')
assert.equal(requests.read('A'), a)
requests.select('B')
assert.ok(pending[0].signal.aborted)
const b = requests.read('B')
requests.select('A')
const a2 = requests.read('A')
pending[2].resolve('A-new')
await a2
pending[0].resolve('A-old')
pending[1].reject(new Error('late B error'))
await Promise.all([a, b])
assert.deepEqual(commits, ['A-new'])
await requests.read('B')
assert.equal(pending.length, 3)
const fresh = requests.read('A')
for (let n = 0; n < 10; n++) requests.read('A', true)
assert.equal(pending.length, 4)
pending[3].resolve('before change')
await new Promise(resolve => setImmediate(resolve))
assert.equal(pending.length, 5)
pending[4].resolve('after change')
await fresh
assert.equal(commits.at(-1), 'after change')
const late = requests.read('A')
requests.select(null)
pending[5].resolve('deleted')
await late
assert.equal(commits.at(-1), 'after change')
requests.select('B')
const error = requests.read('B')
pending[6].reject(new Error('current'))
await assert.rejects(error, /current/)
assert.equal(matchDialogueCreation('tab-a', { dialogue_id: 'other', data: { clientRequestId: 'tab-b' } }), null)
assert.equal(matchDialogueCreation('tab-a', { dialogue_id: 'old-server', data: {} }), null)
assert.equal(matchDialogueCreation(null, { dialogue_id: 'mine', data: { clientRequestId: 'tab-a' } }), null)
assert.equal(matchDialogueCreation('tab-a', { dialogue_id: 'mine', data: { clientRequestId: 'tab-a' } }), 'mine')
console.log('check-dialogue-requests: ok')
