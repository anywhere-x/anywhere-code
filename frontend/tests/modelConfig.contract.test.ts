import assert from 'node:assert/strict'
import test from 'node:test'
import tokens from '../../contracts/context-size.fixtures.json'
import { parseTokenCount } from '../src/utils/contextSize'
for (const item of tokens) test('shared window notation '+JSON.stringify(item.input), () => assert.equal(parseTokenCount(item.input), item.expect))
