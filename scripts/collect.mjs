import {
  initializeApp,
  cert
} from 'firebase-admin/app';

import {
  getFirestore
} from 'firebase-admin/firestore';

import {
  gzipSync,
  gunzipSync
} from 'node:zlib';

import {
  active,
  rank
} from '../src/collections.mjs';

import {
  listSerials,
  firstReceiver,
  delay
} from '../src/objekt-api.mjs';

const start = Date.now();

initializeApp({
  credential: cert(
    JSON.parse(
      process.env.FIREBASE_SERVICE_ACCOUNT_JSON
    )
  )
});

const db = getFirestore();

const status = db.doc('public/status');

const ref = db.collection('dd311_313_v1');

const slots = active(start).map(c => ({
  ...c,
  serials: [],
  issue: '',
  pending: []
}));

const bySlug = new Map(
  slots.map(s => [s.slug, s])
);

// 기존 수집 데이터 불러오기

const records = new Map();

const key = (slug, n) => slug + '#' + n;

for (const doc of (await ref.get()).docs) {
  const saved = JSON.parse(
    gunzipSync(doc.data().data).toString()
  );

  for (const r of saved) {
    if (bySlug.has(r.slug)) {
      records.set(
        key(r.slug, r.serial),
        r
      );
    }
  }
}

// 수집 속도 설정

const limit = Math.max(
  1,
  Math.min(
    15,
    Number(process.env.SCAN_CONCURRENCY) || 10
  )
);

const spacing = Math.max(
  200,
  Number(process.env.REQUEST_SPACING_MS) || 300
);

let next = 0;

async function pool(items, fn) {
  let index = 0;

  await Promise.all(
    Array.from(
      {
        length: Math.min(
          items.length,
          limit
        )
      },
      async () => {
        while (index < items.length) {
          const item = items[index++];

          const at = Math.max(
            next,
            Date.now()
          );

          next = at + spacing;

          if (at > Date.now()) {
            await delay(at - Date.now());
          }

          await fn(item);
        }
      }
    )
  );
}

// Firebase 저장 및 순위 갱신

async function publish(
  running,
  added = []
) {
  const batch = db.batch();

  if (added.length) {
    batch.create(ref.doc(), {
      data: gzipSync(
        JSON.stringify(added)
      )
    });
  }

  const collections = slots.map(
    ({
      member,
      number,
      slug,
      serials,
      issue
    }) => ({
      member,
      number,
      total: serials.length,
      issue,
      left: serials.filter(
        n => !records.has(key(slug, n))
      ).length
    })
  );

  const dd311 = {
    ...rank(records.values()),
    collections,
    running,
    start,
    updated: Date.now(),
    count: records.size
  };

  batch.set(
    status,
    { dd311 },
    { mergeFields: ['dd311'] }
  );

  await batch.commit();

  console.log(
    'DD',
    records.size,
    'collected / pending',
    collections.reduce(
      (a, b) => a + b.left,
      0
    )
  );
}

// 각 오브젝트의 시리얼 목록 확인

await pool(slots, async s => {
  try {
    s.serials = [
      ...new Set(
        await listSerials(s.slug)
      )
    ];

    if (!s.serials.length) {
      s.issue = '목록 대기';
    }

    s.pending = s.serials.filter(
      n => !records.has(key(s.slug, n))
    );

  } catch (e) {
    s.issue = '목록 조회 실패';

    console.warn(
      s.slug,
      e.message
    );
  }

  console.log(
    s.slug,
    s.serials.length,
    s.issue
  );
});

// 멤버별로 번갈아가면서 수집

const tasks = [];

for (
  let i = 0;
  slots.some(s => s.pending.length > i);
  i++
) {
  for (const s of slots) {
    if (i < s.pending.length) {
      tasks.push([
        s,
        s.pending[i]
      ]);
    }
  }
}

if (tasks.length) {
  await publish(true);
}

const end =
  start +
  Math.min(
    315,
    Number(process.env.MAX_RUNTIME_MINUTES) || 315
  ) * 60000 -
  60000;

// 최초 민팅자 수집

for (
  let i = 0;
  i < tasks.length && Date.now() < end;
  i += 400
) {
  const chunk = tasks.slice(i, i + 400);

  const added = [];

  await pool(
    chunk,
    async ([s, serial]) => {
      try {
        const owner = await firstReceiver(
          s.slug,
          serial
        );

        if (!owner?.wallet) return;

        const r = {
          slug: s.slug,
          serial,
          wallet: owner.wallet.toLowerCase(),
          nickname: owner.nickname || ''
        };

        records.set(
          key(s.slug, serial),
          r
        );

        added.push(r);

      } catch (e) {
        console.warn(
          s.slug,
          serial,
          e.message
        );
      }
    }
  );

  if (added.length) {
    await publish(true, added);
  }

  // 오류가 너무 많으면 다음 실행에서 재시도

  if (
    chunk.length >= 20 &&
    added.length < chunk.length / 2
  ) {
    break;
  }
}

// 최종 순위 저장

await publish(false);

if (
  slots.some(
    s =>
      s.issue === '목록 조회 실패' ||
      s.pending.some(
        n => !records.has(key(s.slug, n))
      )
  )
) {
  process.exitCode = 1;
}
