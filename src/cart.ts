import { type Menu, unitPrice, titleCase } from './menu.ts';

// Cart lines hold ids only. Every price and total is recomputed from the menu by code.
export interface CartLine {
  itemId: string;
  size: string | null;
  choice: string | null;
  qty: number;
}
export type Cart = CartLine[];

export const MAX_QTY = 20;
export const MAX_LINES = 30;

const sameLine = (a: CartLine, b: Omit<CartLine, 'qty'>) =>
  a.itemId === b.itemId && a.size === b.size && a.choice === b.choice;

export class CartError extends Error {}

export function validateLine(menu: Menu, line: CartLine): void {
  const item = menu.items.get(line.itemId);
  if (!item) throw new CartError('Unknown item');
  if (!Number.isInteger(line.qty) || line.qty < 1 || line.qty > MAX_QTY) throw new CartError(`Quantity must be 1 to ${MAX_QTY}`);
  if (item.sizes ? !line.size || !item.sizes.includes(line.size) : line.size !== null) throw new CartError(`Pick a size for ${item.name}`);
  if (item.choices ? !line.choice || !item.choices.includes(line.choice) : line.choice !== null) throw new CartError(`Pick an option for ${item.name}`);
}

export function addLine(menu: Menu, cart: Cart, line: CartLine): Cart {
  validateLine(menu, line);
  const i = cart.findIndex((l) => sameLine(l, line));
  if (i === -1) {
    if (cart.length >= MAX_LINES) throw new CartError('Cart is full');
    return [...cart, { ...line }];
  }
  const qty = cart[i].qty + line.qty;
  if (qty > MAX_QTY) throw new CartError(`Max ${MAX_QTY} of one item`);
  return cart.map((l, j) => (j === i ? { ...l, qty } : l));
}

// size/choice undefined = match any variant of the item.
export function removeItem(cart: Cart, itemId: string, size?: string | null, qty?: number): Cart {
  const match = (l: CartLine) => l.itemId === itemId && (size == null || l.size === size);
  if (!qty) return cart.filter((l) => !match(l));
  let left = qty;
  return cart
    .map((l) => {
      if (!match(l) || left <= 0) return l;
      const take = Math.min(left, l.qty);
      left -= take;
      return { ...l, qty: l.qty - take };
    })
    .filter((l) => l.qty > 0);
}

export function setQty(menu: Menu, cart: Cart, itemId: string, size: string | null, qty: number): Cart {
  if (qty === 0) return removeItem(cart, itemId, size);
  const idx = cart.findIndex((l) => l.itemId === itemId && (size == null || l.size === size));
  if (idx === -1) throw new CartError('That item is not in your cart');
  const next = { ...cart[idx], qty };
  validateLine(menu, next);
  return cart.map((l, j) => (j === idx ? next : l));
}

export function lineLabel(menu: Menu, l: CartLine): string {
  const item = menu.items.get(l.itemId)!;
  const extra = [l.size && titleCase(l.size), l.choice].filter(Boolean).join(', ');
  return extra ? `${item.name} (${extra})` : item.name;
}

export function priceCart(menu: Menu, cart: Cart, deliveryFee = 0) {
  const lines = cart.map((l) => {
    validateLine(menu, l);
    const unit = unitPrice(menu.items.get(l.itemId)!, l.size);
    return { ...l, label: lineLabel(menu, l), unit, amount: unit * l.qty };
  });
  const subtotal = lines.reduce((s, l) => s + l.amount, 0);
  if (!Number.isInteger(deliveryFee) || deliveryFee < 0) throw new CartError('Bad delivery fee');
  return { lines, subtotal, deliveryFee, total: subtotal + deliveryFee };
}

export function formatCart(menu: Menu, cart: Cart, deliveryFee = 0): string {
  if (!cart.length) return 'Your cart is empty.';
  const p = priceCart(menu, cart, deliveryFee);
  const rows = p.lines.map((l) => `${l.qty} × ${l.label} = ₹${l.amount}`);
  if (deliveryFee) rows.push(`Delivery = ₹${deliveryFee}`);
  return `${rows.join('\n')}\n*Total: ₹${p.total}*`;
}
