import { describe, expect, it } from 'vitest'
import tokens from '../../../contracts/context-size.fixtures.json'
import { parseTokenCount } from './model-config'
describe('shared context-window parsing contract', () => {
  for (const item of tokens)
    it(JSON.stringify(item.input), () => expect(parseTokenCount(item.input)).toBe(item.expect))
})
