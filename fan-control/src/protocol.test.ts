import { expect, test } from 'bun:test'
import { lockedGears } from './protocol'

test('gears the supply refuses although it could run their speed', () => {
  // 9 V: gear 4 is refused; at 3000 it's slow enough for 9 V (3300), at 3700 it isn't.
  expect(lockedGears([1300, 1900, 2400, 3000], 2)).toEqual([4])
  expect(lockedGears([1700, 2400, 3000, 3700], 2)).toEqual([])
  // 5 V: gears 3 and 4 are refused, and 2700 is its top speed.
  expect(lockedGears([1300, 1900, 2400, 2700], 1)).toEqual([3, 4])
  expect(lockedGears([1700, 2400, 3000, 3700], 1)).toEqual([])
  // PD 20 V, or still detecting: every gear is allowed.
  expect(lockedGears([1300, 1300, 1300, 1300], 3)).toEqual([])
  expect(lockedGears([1300, 1300, 1300, 1300], 0)).toEqual([])
})
