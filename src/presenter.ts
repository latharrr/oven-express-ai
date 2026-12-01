import { type Menu, type MenuNode, priceLabel } from './menu.ts';
import type { Option, WhatsApp } from './whatsapp.ts';

// How the menu reaches the customer. List messages now; a Meta catalog presenter can
// implement the same interface in phase 2, with this one kept as the fallback.
export interface MenuPresenter {
  showRoot(to: string, intro?: string): Promise<void>;
  showNode(to: string, nodeId: string, page?: number): Promise<void>;
}

const PAGE = 9; // 9 rows + a "More" row keeps us within Meta's 10-row list limit

export function pageRows(rows: Option[], nodeId: string, page: number): Option[] {
  if (rows.length <= 10) return rows;
  const slice = rows.slice(page * PAGE, page * PAGE + PAGE);
  const more = rows.length > (page + 1) * PAGE;
  return more ? [...slice, { id: `n:${nodeId}:${page + 1}`, title: 'More…', description: 'See more options' }] : slice;
}

export function nodeRows(node: MenuNode, soldOut: Set<string>): Option[] {
  if (node.children.length) return node.children.map((c) => ({ id: `n:${c.id}:0`, title: c.title }));
  return node.items
    .filter((i) => !soldOut.has(i.id))
    .map((i) => ({ id: `i:${i.id}`, title: i.name, description: `${priceLabel(i)}${i.name.length > 24 ? ` · ${i.name}` : ''}` }));
}

export function createListPresenter(wa: WhatsApp, menu: Menu, soldOut: () => Set<string>): MenuPresenter {
  const show = async (to: string, node: MenuNode, page: number, body: string) => {
    const rows = pageRows(nodeRows(node, soldOut()), node.id, page);
    if (!rows.length) return wa.sendText(to, `${node.title} is sold out right now. Type "menu" to see more.`);
    await wa.sendList(to, body, node.id ? 'View items' : 'View menu', [{ title: node.title, rows }]);
  };
  return {
    showRoot: (to, intro) =>
      show(to, menu.root, 0, intro ?? 'Pick a category, or just type your order, like "2 margherita family and one oreo krusher".'),
    showNode: async (to, nodeId, page = 0) => {
      const node = menu.nodes.get(nodeId);
      if (!node) return wa.sendText(to, 'That section is not on the menu any more. Type "menu" to see it again.');
      await show(to, node, page, node.children.length ? `${node.title}: pick a section.` : `${node.title}: tap an item to add it.`);
    },
  };
}
