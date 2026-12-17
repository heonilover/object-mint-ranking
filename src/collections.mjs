export const MEMBERS = [
  ['서연', 'seoyeon'],
  ['채연', 'chaeyeon'],
  ['유연', 'yooyeon'],
  ['연지', 'yeonji'],
  ['하연', 'hayeon', '11:00'],
  ['지연', 'jiyeon', '11:15']
].map(([member, english, time]) => ({
  member,
  english,
  time: time || '',
  opens: time
    ? Date.parse('2026-12-17T' + time + ':00+09:00')
    : 0
}));

export const NUMBERS = [311, 312, 313];

export const all = MEMBERS.flatMap(
  ({ member, english, opens }) =>
    NUMBERS.map(n => ({
      member,
      opens,
      slug: 'divine02-' + english + '-' + n + 'z',
      number: 'DD' + n
    }))
);

export const active = now =>
  all.filter(c => c.opens <= now);

export const COLLECTIONS = active(Date.now());

export const BY_SLUG = Object.fromEntries(
  COLLECTIONS.map(c => [c.slug, c])
);

export function rank(records) {
  const totals = new Map();

  for (const { wallet, nickname } of records) {
    const b = totals.get(wallet) || {
      wallet,
      nickname: '',
      total: 0
    };

    b.total++;

    if (nickname) b.nickname = nickname;

    totals.set(wallet, b);
  }

  const list = [...totals.values()].sort(
    (a, b) =>
      b.total - a.total ||
      a.wallet.localeCompare(b.wallet)
  );

  const cut = list[49]?.total || 0;

  let place = 0;

  const rows = list.slice(0, 70).map(
    ({ wallet, nickname, total }, i) => {
      if (!i || total !== list[i - 1].total) {
        place = i + 1;
      }

      return {
        place,
        total,
        name: nickname ||
          wallet.slice(0, 6) + '…' + wallet.slice(-4)
      };
    }
  );

  return {
    rows,
    cut,
    buyers: list.length,
    tied: !!cut && list[50]?.total === cut,
    equal: cut
      ? list.filter(x => x.total === cut).length
      : 0
  };
}
