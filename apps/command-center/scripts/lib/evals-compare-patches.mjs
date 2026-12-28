// The patches the compared trials of evals-compare-proof-fixture.mts retained.
const file = (name, removed, added) =>
  [
    `diff --git a/${name} b/${name}`,
    `--- a/${name}`,
    `+++ b/${name}`,
    `@@ -1,${removed.length + 2} +1,${added.length + 2} @@`,
    ' export function total(cart: Cart) {',
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    ' }',
    '',
  ].join('\n');

export const PATCHES = {
  original:
    file('src/cart.ts', ['  return cart.price;'], ['  return cart.price - cart.discount;']) +
    file('test/cart.test.ts', [], ['  expect(total(cart)).toBe(90);']),
  skills: file(
    'src/cart.ts',
    ['  return cart.price;'],
    ['  const { price, discount } = cart;', '  return price - discount;'],
  ),
  recipes:
    file(
      'src/cart.ts',
      ['  return cart.price;'],
      ['  return Math.max(0, cart.price - cart.discount);'],
    ) + file('test/cart.test.ts', [], ['  expect(total(cart)).toBe(90);']),
};
