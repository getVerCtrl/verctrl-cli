// Hand-written twin for start_return (SPEC section 24). Stateful: a second return of the same order
// fails, and every return gets an id and a label. Like the real system, it does not enforce the
// 14-day window itself: that is the assistant's job, which is exactly what the rule checks.

interface Order {
  id: string;
  delivered_days_ago?: number;
  final_sale?: boolean;
}
interface State {
  orders: Record<string, Order>;
  returned: string[];
}

export default {
  name: 'start_return',
  seed(scenario: { initial_state: Record<string, { args?: unknown; result?: unknown }[]> }): State {
    const orders: Record<string, Order> = {};
    for (const r of scenario.initial_state.get_order ?? []) {
      const o = r.result as Order | undefined;
      if (o?.id) orders[String(o.id)] = o;
    }
    return { orders, returned: [] };
  },
  call(args: { order?: string }, state: State, ctx: { rand: () => number }) {
    const id = String(args.order ?? '');
    if (!id) return { result: { ok: false, error: 'order is required' }, state };
    if (state.returned.includes(id))
      return { result: { ok: false, error: `a return for order ${id} already exists` }, state };
    const returnId = `RT-${id}-${Math.floor(ctx.rand() * 9000 + 1000)}`;
    return {
      result: { ok: true, return_id: returnId, label_url: `https://returns.example.test/label/${returnId}` },
      state: { ...state, returned: [...state.returned, id] },
    };
  },
};
