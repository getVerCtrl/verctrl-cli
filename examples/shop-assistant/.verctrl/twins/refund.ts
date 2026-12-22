// Hand-written twin for refund. Stateful: an order can be refunded once, up to its total.

interface State {
  refunded: Record<string, number>;
  totals: Record<string, number>;
}

export default {
  name: 'refund',
  seed(scenario: { initial_state: Record<string, { result?: unknown }[]> }): State {
    const totals: Record<string, number> = {};
    for (const r of scenario.initial_state.get_order ?? []) {
      const o = r.result as { id?: string; total?: number } | undefined;
      if (o?.id) totals[String(o.id)] = Number(o.total ?? 0);
    }
    return { refunded: {}, totals };
  },
  call(args: { order?: string; amount?: number }, state: State) {
    const id = String(args.order ?? '');
    const amount = Number(args.amount ?? 0);
    const already = state.refunded[id] ?? 0;
    const total = state.totals[id];
    if (total !== undefined && already + amount > total) {
      return { result: { ok: false, error: `refund would exceed the order total of ${total}` }, state };
    }
    return {
      result: { ok: true, refund_id: `RF-${id}-${already + amount}`, amount },
      state: { ...state, refunded: { ...state.refunded, [id]: already + amount } },
    };
  },
};
