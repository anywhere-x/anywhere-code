import assert from 'node:assert/strict'
import test from 'node:test'
import { formatTokenCountInput, parseTokenCount } from '../src/utils/contextSize'

test('editing a catalogue context window never rounds it into a different saved value',()=>{
 for(const count of [4096,32001,200000,1048576,1050000,9999999]) assert.equal(parseTokenCount(formatTokenCountInput(count)),count)
 assert.equal(formatTokenCountInput(1050000),'1.05M')
 assert.equal(formatTokenCountInput(null),'')
})
