import assert from 'node:assert/strict'
import test from 'node:test'
import { formatTokenCount, formatTokenCountInput, parseTokenCount } from '../src/utils/contextSize'

test('editing a catalogue context window never rounds it into a different saved value',()=>{
 for(const count of [4096,32001,200000,1048576,1050000,9999999]) assert.equal(parseTokenCount(formatTokenCountInput(count)),count)
 assert.equal(formatTokenCountInput(1050000),'1.05M')
 assert.equal(formatTokenCountInput(null),'')
})

test('context window labels use at most two decimals without trailing zeroes', () => {
  assert.equal(formatTokenCount(1048576), '1.05M')
  assert.equal(formatTokenCount('1.005M'), '1.01M')
  assert.equal(formatTokenCount(131072), '131.07K')
  assert.equal(formatTokenCount(4096), '4.1K')
  assert.equal(formatTokenCount(128000), '128K')
  assert.equal(formatTokenCount(999999), '1M')
  assert.equal(formatTokenCount(null), '')
  assert.equal(formatTokenCountInput(1048576), '1048576')
})
