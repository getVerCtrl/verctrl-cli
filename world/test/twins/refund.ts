// A stateful hand-written twin: refunds reduce the balance; a second refund of the same order fails.
interface State {
  refunded: string[];
  balance: number;
}
export default {
  name: 'refund',
  seed(): State {
    return { refunded: [], balance: 100 };
  },
  call(args: { order: string; amount: number }, state: State, ctx: { rand: () => number }) {
    if (state.refunded.includes(args.order))
      return { result: { ok: false, reason: 'already refunded' }, state };
    const next = { refunded: [...state.refunded, args.order], balance: state.balance - args.amount };
    return { result: { ok: true, balance: next.balance, ref: Math.floor(ctx.rand() * 1e6) }, state: next };
  },
};
