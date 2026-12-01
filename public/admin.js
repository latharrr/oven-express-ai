'use strict';
// Owner dashboard. All data is rendered with textContent, never innerHTML.

const $ = (sel) => document.querySelector(sel);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null) n.append(kid);
  return n;
};
const api = async (path, body) => {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (res.status === 401 && !path.endsWith('/login')) location.href = '/admin/login';
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
};

// ---------- login page ----------
const loginForm = $('#login');
if (loginForm) {
  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#err').textContent = '';
    try {
      await api('/admin/login', { password: $('#pw').value });
      location.href = '/admin';
    } catch (err) {
      $('#err').textContent = err.message;
    }
  });
}

// ---------- dashboard ----------
if ($('#orders')) {
  const LABEL = {
    placed: 'Placed', awaiting_payment: 'Awaiting payment', paid: 'Paid', preparing: 'Preparing', ready: 'Ready for pickup',
    out_for_delivery: 'Out for delivery', delivered: 'Delivered', cancelled: 'Cancelled', expired: 'Link expired',
  };
  // Mirrors the server rules; the server still decides.
  const NEXT = {
    paid: ['preparing', 'ready', 'out_for_delivery'],
    preparing: ['ready', 'out_for_delivery'],
    ready: ['delivered'],
    out_for_delivery: ['delivered'],
  };
  const BUTTON = { preparing: 'Preparing', ready: 'Ready for pickup', out_for_delivery: 'Out for delivery', delivered: 'Delivered' };
  const FINISHED = ['delivered', 'cancelled'];
  let seenPaid = null;
  let audio = null;
  let latest = { orders: [], handoffs: [] };

  const tone = (freq, at) => {
    const o = audio.createOscillator();
    const g = audio.createGain();
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.3, audio.currentTime + at);
    g.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + at + 0.4);
    o.connect(g).connect(audio.destination);
    o.start(audio.currentTime + at);
    o.stop(audio.currentTime + at + 0.4);
  };
  const beep = () => { if (audio) { tone(880, 0); tone(1175, 0.25); } };
  $('#sound').addEventListener('click', (e) => {
    audio = audio ? (audio.close(), null) : new AudioContext();
    e.currentTarget.textContent = audio ? '🔔 Sound on' : '🔕 Sound off';
    e.currentTarget.setAttribute('aria-pressed', String(!!audio));
    if (audio) beep();
  });
  $('#logout').addEventListener('click', async () => { await api('/admin/logout', {}); location.href = '/admin/login'; });
  for (const tab of document.querySelectorAll('[role=tab]')) {
    tab.addEventListener('click', () => {
      for (const t of document.querySelectorAll('[role=tab]')) t.setAttribute('aria-selected', String(t === tab));
      $('#orders-tab').hidden = tab.dataset.tab !== 'orders';
      $('#menu-tab').hidden = tab.dataset.tab !== 'menu';
      if (tab.dataset.tab === 'menu') loadMenu();
    });
  }
  $('#show-all').addEventListener('change', () => render());

  const time = (ms) => new Date(ms).toLocaleString('en-IN', { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' });

  const messageBox = (phone, canMessage, orderId) => {
    if (!canMessage) return el('p', { class: 'muted small' }, "Messaging closed: the customer hasn't written in 24 hours.");
    const ta = el('textarea', { rows: 2, maxlength: 1000, placeholder: 'Message the customer on WhatsApp', 'aria-label': 'Message to customer' });
    const status = el('span', { class: 'small', role: 'status' });
    const send = el('button', {
      class: 'ghost',
      onclick: async () => {
        if (!ta.value.trim()) return;
        send.disabled = true;
        try {
          await api('/admin/api/message', { phone, text: ta.value, orderId });
          ta.value = '';
          status.textContent = 'Sent ✓';
        } catch (err) {
          status.textContent = err.message;
          status.className = 'small error';
        }
        send.disabled = false;
      },
    }, 'Send');
    return el('div', { class: 'msg' }, ta, el('div', { class: 'row' }, send, status));
  };

  const setStatus = async (o, status, btn) => {
    let reason;
    if (status === 'cancelled') {
      reason = prompt(`Cancel ${o.number}? Reason (sent to the customer):`);
      if (!reason || !reason.trim()) return;
    }
    btn.disabled = true;
    try {
      const res = await api(`/admin/api/orders/${o.id}/status`, { status, reason });
      if (res.refundNeeded) alert(`${o.number} was paid. Refund ₹${o.total} from the Razorpay dashboard.`);
      await refresh();
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  };

  const card = (o) => {
    const paid = !!o.paid_at;
    const actions = (NEXT[o.status] || [])
      .filter((s) => !(s === 'ready' && o.mode !== 'pickup') && !(s === 'out_for_delivery' && o.mode !== 'delivery'))
      .map((s) => el('button', { class: 'primary', onclick: (e) => setStatus(o, s, e.currentTarget) }, BUTTON[s]));
    if (!FINISHED.includes(o.status)) actions.push(el('button', { class: 'danger', onclick: (e) => setStatus(o, 'cancelled', e.currentTarget) }, 'Cancel'));
    return el('article', { class: `card order s-${o.status}` },
      el('div', { class: 'row top' },
        el('strong', { class: 'num' }, o.number),
        el('span', { class: `pill ${paid ? 'ok' : 'warn'}` }, paid ? 'Paid' : 'Unpaid'),
        o.paymentFailed ? el('span', { class: 'pill warn' }, 'Payment failed, retry sent') : null,
        o.paymentKind ? el('span', { class: 'pill' }, o.paymentKind === 'wa' ? 'WhatsApp pay' : 'Pay link') : null,
        el('span', { class: 'pill' }, LABEL[o.status] || o.status),
        el('span', { class: 'muted small' }, time(o.created_at)),
      ),
      el('p', {}, el('strong', {}, o.name), ' · ', el('a', { href: `tel:+${o.phone}` }, `+${o.phone}`)),
      el('p', { class: 'small' }, o.mode === 'delivery' ? `🛵 Delivery: ${o.address}` : '🏪 Pickup'),
      el('ul', { class: 'items' }, o.items.map((l) => el('li', {}, `${l.qty} × ${l.label}`, el('span', { class: 'muted' }, ` ₹${l.amount}`)))),
      el('p', { class: 'total' }, o.delivery_fee ? `Delivery ₹${o.delivery_fee} · ` : '', el('strong', {}, `Total ₹${o.total}`)),
      o.cancel_reason ? el('p', { class: 'small error' }, `Cancelled: ${o.cancel_reason}`) : null,
      actions.length ? el('div', { class: 'actions' }, actions) : null,
      el('details', {}, el('summary', { class: 'small' }, 'Message customer'), messageBox(o.phone, o.canMessage, o.id)),
    );
  };

  const render = () => {
    const all = $('#show-all').checked;
    const list = latest.orders.filter((o) => all || !FINISHED.includes(o.status));
    $('#orders').replaceChildren(...(list.length ? list.map(card) : [el('p', { class: 'muted' }, 'No active orders.')]));
    $('#handoffs').replaceChildren(...latest.handoffs.map((h) =>
      el('div', { class: 'card alert' }, el('strong', {}, `+${h.phone} wants to talk to a person`), messageBox(h.phone, true))));
  };

  const refresh = async () => {
    try {
      latest = await api('/admin/api/orders');
      const paidNow = new Set(latest.orders.filter((o) => o.paid_at).map((o) => o.id));
      if (seenPaid) {
        const fresh = [...paidNow].filter((id) => !seenPaid.has(id));
        if (fresh.length) {
          beep();
          document.title = `(${fresh.length}) New order · Oven Xpress`;
        }
      }
      seenPaid = paidNow;
      $('#updated').textContent = `Updated ${new Date().toLocaleTimeString('en-IN')}`;
      // Don't re-render while the owner is typing a message.
      if (!document.activeElement || document.activeElement.tagName !== 'TEXTAREA') render();
    } catch (err) {
      $('#updated').textContent = `Can't reach server: ${err.message}`;
    }
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) document.title = 'Oven Xpress · Orders'; });

  const loadMenu = async () => {
    const { sections } = await api('/admin/api/menu');
    $('#menu').replaceChildren(...sections.map((s) =>
      el('fieldset', { class: 'card' }, el('legend', {}, s.section),
        s.items.map((i) => el('label', { class: 'item' },
          el('input', {
            type: 'checkbox', checked: i.soldOut,
            onchange: async (e) => {
              const box = e.currentTarget;
              try { await api(`/admin/api/menu/${encodeURIComponent(i.id)}`, { soldOut: box.checked }); }
              catch (err) { box.checked = !box.checked; alert(err.message); }
            },
          }),
          el('span', {}, i.name), el('span', { class: 'muted small' }, i.price))))));
  };

  refresh();
  setInterval(refresh, 5000);
}
