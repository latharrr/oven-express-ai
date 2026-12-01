import { readFileSync } from 'node:fs';

// data/menu.json is the only source of items and prices. Nothing here invents either.
export type Price = number | Record<string, number>;
export interface MenuItem {
  id: string;
  name: string;
  path: string[]; // category keys, e.g. ["indian", "combo_meals"]
  price: Price;
  sizes: string[] | null; // e.g. ["regular", "family"]
  choices: string[] | null; // e.g. combo base ["Rice", "Butter Naan", "3 Tandoori Butter Roti"]
  image?: string; // optional, for the phase 2 Meta catalog
}
export interface MenuNode {
  id: string; // path joined by "."
  title: string;
  children: MenuNode[]; // sub-categories (empty for a leaf)
  items: MenuItem[]; // items (empty for a group)
}
export interface Menu {
  restaurant: string;
  root: MenuNode;
  items: Map<string, MenuItem>;
  nodes: Map<string, MenuNode>;
}

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
export const titleCase = (key: string) => key.split('_').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');

// "Dal Makhni + Rice/Butter Naan/3 Roti" -> base options; "Manchurian Dry/Gravy" -> ["Dry","Gravy"].
export function parseChoices(name: string): string[] | null {
  const parts = name.split(' + ');
  if (parts.length === 2 && parts[1].includes('/')) return parts[1].split('/').map((s) => s.trim());
  const word = name.match(/\S+\/\S+/);
  return word ? word[0].split('/') : null;
}

const isPrice = (n: unknown) => Number.isInteger(n) && (n as number) > 0;

export function buildMenu(raw: any): Menu {
  const items = new Map<string, MenuItem>();
  const nodes = new Map<string, MenuNode>();
  const walk = (obj: Record<string, unknown>, path: string[]): MenuNode => {
    const node: MenuNode = { id: path.join('.'), title: titleCase(path.at(-1) ?? 'menu'), children: [], items: [] };
    nodes.set(node.id, node);
    for (const [key, val] of Object.entries(obj)) {
      const p = [...path, key];
      if (Array.isArray(val)) {
        const leaf: MenuNode = { id: p.join('.'), title: titleCase(key), children: [], items: [] };
        nodes.set(leaf.id, leaf);
        for (const it of val) {
          if (typeof it?.name !== 'string' || !it.name.trim()) throw new Error(`Bad item name in ${leaf.id}`);
          const sized = typeof it.price === 'object' && it.price !== null;
          if (sized ? !Object.values(it.price).every(isPrice) : !isPrice(it.price)) {
            throw new Error(`Bad price for "${it.name}" in ${leaf.id}`);
          }
          const item: MenuItem = {
            id: `${leaf.id}.${slug(it.name)}`,
            name: it.name.trim(),
            path: p,
            price: it.price,
            sizes: sized ? Object.keys(it.price) : null,
            choices: parseChoices(it.name),
            ...(typeof it.image === 'string' && it.image ? { image: it.image } : {}),
          };
          if (items.has(item.id)) throw new Error(`Duplicate item id ${item.id}`);
          items.set(item.id, item);
          leaf.items.push(item);
        }
        node.children.push(leaf);
      } else if (val && typeof val === 'object') {
        node.children.push(walk(val as Record<string, unknown>, p));
      }
    }
    return node;
  };
  const root = walk(raw.menu, []);
  if (!items.size) throw new Error('Menu has no items');
  return { restaurant: raw.restaurant ?? 'Oven Xpress', root, items, nodes };
}

export const loadMenu = (file = 'data/menu.json') => buildMenu(JSON.parse(readFileSync(file, 'utf8')));

export function unitPrice(item: MenuItem, size: string | null): number {
  if (typeof item.price === 'number') return item.price;
  const p = size ? item.price[size] : undefined;
  if (p === undefined) throw new Error(`Size required for ${item.name}`);
  return p;
}

export const priceLabel = (item: MenuItem) =>
  typeof item.price === 'number'
    ? `₹${item.price}`
    : Object.entries(item.price).map(([s, p]) => `${titleCase(s)} ₹${p}`).join(' / ');

// Compact menu text for Claude: ids and names only, no prices (code owns prices).
export const menuForModel = (menu: Menu, soldOut: Set<string>) =>
  [...menu.items.values()]
    .filter((i) => !soldOut.has(i.id))
    .map((i) => `${i.id} | ${i.name}${i.sizes ? ` | sizes: ${i.sizes.join(',')}` : ''}${i.choices ? ` | choice: ${i.choices.join('/')}` : ''}`)
    .join('\n');
