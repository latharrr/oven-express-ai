import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadMenu, parseChoices, unitPrice, buildMenu } from '../src/menu.ts';
import { addLine, removeItem, setQty, priceCart, formatCart, CartError, type Cart } from '../src/cart.ts';

const menu = loadMenu();
const id = (name: string) => [...menu.items.values()].find((i) => i.name === name)!.id;

test('menu loads every item from data/menu.json with exact prices', () => {
  assert.equal(menu.items.size, 155);
  const marg = menu.items.get(id('Margherita'))!;
  assert.deepEqual(marg.sizes, ['regular', 'family']);
  assert.equal(unitPrice(marg, 'family'), 250);
  assert.equal(unitPrice(menu.items.get(id('Oreo Krusher'))!, null), 100);
  assert.throws(() => unitPrice(marg, null));
});

test('menu keeps duplicates the owner sent as separate items', () => {
  assert.ok(menu.items.has('desserts.brownie_sundae'));
  assert.ok(menu.items.has('sundae.brownie_sundae'));
});

test('menu rejects bad prices', () => {
  assert.throws(() => buildMenu({ menu: { x: [{ name: 'A', price: 0 }] } }));
  assert.throws(() => buildMenu({ menu: { x: [{ name: 'A', price: { regular: 1.5 } }] } }));
});

test('choices are parsed from item names', () => {
  assert.deepEqual(parseChoices('Dal Makhni + Rice/Butter Naan/3 Tandoori Butter Roti'), ['Rice', 'Butter Naan', '3 Tandoori Butter Roti']);
  assert.deepEqual(parseChoices('Manchurian Dry/Gravy'), ['Dry', 'Gravy']);
  assert.deepEqual(parseChoices('Veg Momos Steamed/Fry (10pc)'), ['Steamed', 'Fry']);
  assert.equal(parseChoices('Honey Chilly + Noodles'), null);
  assert.equal(parseChoices('Margherita'), null);
});

test('"2 margherita family and one oreo krusher" totals 600', () => {
  let cart: Cart = [];
  cart = addLine(menu, cart, { itemId: id('Margherita'), size: 'family', choice: null, qty: 2 });
  cart = addLine(menu, cart, { itemId: id('Oreo Krusher'), size: null, choice: null, qty: 1 });
  const p = priceCart(menu, cart);
  assert.equal(p.subtotal, 600);
  assert.equal(p.total, 600);
  assert.match(formatCart(menu, cart), /Total: ₹600/);
});

test('same item merges, different size is a new line', () => {
  let cart: Cart = [];
  const m = id('Margherita');
  cart = addLine(menu, cart, { itemId: m, size: 'regular', choice: null, qty: 1 });
  cart = addLine(menu, cart, { itemId: m, size: 'regular', choice: null, qty: 2 });
  cart = addLine(menu, cart, { itemId: m, size: 'family', choice: null, qty: 1 });
  assert.equal(cart.length, 2);
  assert.equal(cart[0].qty, 3);
  assert.equal(priceCart(menu, cart).total, 3 * 140 + 250);
});

test('size and choice are required where the menu has them, refused where it does not', () => {
  const m = id('Margherita');
  assert.throws(() => addLine(menu, [], { itemId: m, size: null, choice: null, qty: 1 }), CartError);
  assert.throws(() => addLine(menu, [], { itemId: m, size: 'large', choice: null, qty: 1 }), CartError);
  assert.throws(() => addLine(menu, [], { itemId: id('Oreo Krusher'), size: 'family', choice: null, qty: 1 }), CartError);
  const combo = id('Dal Makhni + Rice/Butter Naan/3 Tandoori Butter Roti');
  assert.throws(() => addLine(menu, [], { itemId: combo, size: null, choice: null, qty: 1 }), CartError);
  const ok = addLine(menu, [], { itemId: combo, size: null, choice: 'Rice', qty: 1 });
  assert.equal(priceCart(menu, ok).total, 90);
});

test('quantity and unknown items are validated', () => {
  const k = id('Oreo Krusher');
  for (const qty of [0, -1, 1.5, 21]) assert.throws(() => addLine(menu, [], { itemId: k, size: null, choice: null, qty }), CartError);
  assert.throws(() => addLine(menu, [], { itemId: 'pizza.made_up', size: null, choice: null, qty: 1 }), CartError);
});

test('remove and set quantity', () => {
  const m = id('Margherita');
  let cart: Cart = [
    { itemId: m, size: 'regular', choice: null, qty: 2 },
    { itemId: m, size: 'family', choice: null, qty: 1 },
  ];
  assert.equal(removeItem(cart, m, 'regular', 1)[0].qty, 1);
  assert.equal(removeItem(cart, m).length, 0);
  cart = setQty(menu, cart, m, 'family', 3);
  assert.equal(priceCart(menu, cart).total, 2 * 140 + 3 * 250);
  assert.equal(setQty(menu, cart, m, 'family', 0).length, 1);
  assert.throws(() => setQty(menu, [], m, 'family', 1), CartError);
});

test('delivery fee is added once', () => {
  const cart: Cart = [{ itemId: id('Oreo Krusher'), size: null, choice: null, qty: 2 }];
  assert.equal(priceCart(menu, cart, 20).total, 220);
  assert.throws(() => priceCart(menu, cart, -5), CartError);
});
