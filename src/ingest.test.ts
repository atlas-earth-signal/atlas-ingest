import {describe, test} from 'node:test';

import {expect} from 'expect';
import {Store, createLogger} from '@atlas-earth-signal/earth-signal-core';
import {
  p2pAdapter,
  wolfxHttpAdapter,
  jmaAdapter,
  jmaXmlAdapter,
  usgsAdapter,
  emscAdapter,
  bmkgAdapter,
  cwaAdapter,
  ptwcAdapter,
  parseWolfx,
  resetDeepFetchForTest,
} from './adapters.ts';
import {SOURCES, displayNameFor} from './sources.ts';
import {
  IMPLEMENTED_ADAPTERS,
  FIXTURE_ADAPTERS,
  OPT_IN_SOURCE_IDS,
  WS_SOURCE_IDS,
} from './adapters.ts';
import {Scheduler} from './scheduler.ts';
import {classifyError} from './adapter.ts';

const silent = createLogger('test', () => {});

describe('source catalogue', () => {
  test('27 routes + dummy; unknown ids never leak as display names', () => {
    expect(SOURCES.length).toBe(28);
    expect(displayNameFor('jma-xml')).toBe('気象庁');
    expect(displayNameFor('nope-internal')).toBe('情報源不明');
    expect(SOURCES.filter(s => s.implementation === 'implemented').length).toBe(
      27,
    );
    expect(SOURCES.filter(s => s.implementation === 'fixture')).toEqual([]);
  });
});

describe('adapter registry', () => {
  test('catalogue and registry agree; opt-in and fixture sources are not default-on', () => {
    const implementedIds = SOURCES.filter(
      s => s.implementation === 'implemented',
    ).map(s => s.id);
    const registryIds = [
      ...IMPLEMENTED_ADAPTERS.map(a => a.id),
      ...WS_SOURCE_IDS,
    ];
    expect(registryIds.sort()).toEqual(implementedIds.sort());
    expect(FIXTURE_ADAPTERS).toEqual([]);
    expect(OPT_IN_SOURCE_IDS).toEqual([
      'evac-yahoo',
      'soramame',
      'telecom-outage',
      'power-outage',
      'bmkg',
      'evac-portal',
      'mlit-road',
      'nowphas',
      'xroad',
    ]);
    // 💡 全アダプタ id がカタログに存在する
    for (const a of [...IMPLEMENTED_ADAPTERS, ...FIXTURE_ADAPTERS]) {
      expect(SOURCES.some(s => s.id === a.id)).toBe(true);
    }
    // 🔐 opt-in 経路は有効化しても既定では公開面に出ない。
    for (const id of OPT_IN_SOURCE_IDS) {
      expect(SOURCES.find(s => s.id === id)?.publicVisibility).toBe(
        'internal_only',
      );
    }
  });
});

describe('adapter parsing (fixtures)', () => {
  test('p2p quake', () => {
    const [e] = p2pAdapter.parse(
      JSON.stringify([
        {
          id: 'abc',
          code: 551,
          time: '2026/12/12 10:00:00',
          issue: {
            source: '気象庁',
            time: '2026/12/12 10:01:00',
            type: 'DetailScale',
          },
          earthquake: {
            time: '2026/12/12 09:59:00',
            maxScale: 50,
            domesticTsunami: 'None',
            hypocenter: {
              name: '宮城県沖',
              magnitude: 6.1,
              depth: 40,
              latitude: 38.3,
              longitude: 141.7,
            },
          },
          points: [
            {pref: '宮城県', addr: '石巻市', scale: 50, isArea: false},
            {pref: '宮城県', addr: '宮城県北部', scale: 40, isArea: true},
            {pref: '宮城県', addr: '不正', scale: 99, isArea: false},
          ],
        },
      ]),
    );
    expect(e?.kind).toBe('quake');
    expect(e?.magnitude).toBe(6.1);
    expect(e?.title).toContain('宮城県沖');
    // 💡 オフセットなし JST スラッシュ形式タイムスタンプは UTC 正規形へ寄せられる。
    expect(e?.occurredAt).toBe('2026-12-12T00:59:00Z');
    expect(e?.metadata?.issueType).toBe('DetailScale');
    expect(e?.metadata?.reviewStatus).toBe('preliminary');
    expect(e?.metadata?.sourceUpdatedAt).toBe('2026-12-12T01:01:00Z');
    // 🌋 観測点別震度と津波区分が構造化される（不正コードは落ちる）。
    expect(e?.metadata?.intensityPoints).toEqual([
      {pref: '宮城県', addr: '石巻市', scale: 50, isArea: false},
      {pref: '宮城県', addr: '宮城県北部', scale: 40, isArea: true},
    ]);
    expect(e?.metadata?.tsunamiStatus).toBe('none');
    expect(e?.body).toContain('津波の心配はありません');
    // 🌋 ユーザー感知情報は感知件数を metadata.count へも載せる。
    const [u] = p2pAdapter.parse(
      JSON.stringify([
        {
          id: 'u1',
          code: 9611,
          time: '2026/12/12 10:00:00',
          count: 42,
          issue: {time: '2026/12/12 10:00:00'},
          earthquake: {time: '2026/12/12 09:59:00', hypocenter: {}},
        },
      ]),
    );
    expect(u?.kind).toBe('userquake');
    expect(u?.metadata?.count).toBe(42);
  });
  test('wolfx eew (Magunitude typo tolerated)', () => {
    const [e] = parseWolfx(
      JSON.stringify({
        EventID: '20261212100000',
        Title: '緊急地震速報',
        Hypocenter: '千葉県沖',
        Magunitude: 5.5,
        Depth: 30,
        MaxIntensity: '5弱',
        OriginTime: '2026-12-12T10:00:00+09:00',
      }),
      'wolfx-http',
    );
    expect(e?.kind).toBe('eew');
    expect(e?.magnitude).toBe(5.5);
    expect(e?.occurredAt).toBe('2026-12-12T01:00:00Z');
    expect(wolfxHttpAdapter.parse('{}').length).toBe(0);
    const [naive] = parseWolfx(
      JSON.stringify({
        EventID: 'x',
        Title: '緊急地震速報',
        Hypocenter: '千葉県沖',
        OriginTime: '2026/12/12 00:53:10.123',
      }),
      'wolfx-http',
    );
    expect(naive?.occurredAt).toBe('2026-12-11T15:53:10.123Z');
    expect(e?.metadata?.reviewStatus).toBe('preliminary');
    const [fin] = parseWolfx(
      JSON.stringify({
        EventID: 'y',
        Title: '緊急地震速報',
        Hypocenter: '千葉県沖',
        isFinal: true,
        AnnouncedTime: '2026-12-12T10:02:00+09:00',
      }),
      'wolfx-ws',
    );
    expect(fin?.metadata?.reviewStatus).toBe('final');
    expect(fin?.metadata?.sourceUpdatedAt).toBe('2026-12-12T01:02:00Z');
  });
  test('jma forecast', () => {
    const [e] = jmaAdapter.parse(
      JSON.stringify([
        {
          reportDatetime: '2026-12-12T05:00:00+09:00',
          timeSeries: [
            {
              areas: [
                {area: {name: '東京地方', code: '130010'}, weathers: ['晴れ']},
              ],
            },
          ],
        },
      ]),
    );
    expect(e?.kind).toBe('forecast');
    expect(e?.body).toBe('晴れ');
    expect(e?.metadata?.weather).toEqual(['晴れ']);
    expect(e?.severity).toBe('info');
  });
  test('jma-xml feed', () => {
    const xml = `<feed><entry><title>震度速報</title><id>urn:1</id><updated>2026-12-12T01:00:00Z</updated><content>本文</content></entry>
      <entry><title>津波警報</title><id>urn:2</id><updated>2026-12-12T01:05:00Z</updated></entry></feed>`;
    const events = jmaXmlAdapter.parse(xml);
    expect(events.map(e => e.kind)).toEqual(['quake', 'tsunami']);
  });
  test('usgs / emsc geojson', () => {
    const geo = JSON.stringify({
      features: [
        {
          id: 'us1',
          properties: {
            mag: 6.4,
            place: 'Offshore',
            time: 1765500000000,
            title: 'M 6.4 - Offshore',
            mmi: 5.1,
          },
          geometry: {coordinates: [141.0, 38.0, 35]},
        },
      ],
    });
    const [u] = usgsAdapter.parse(geo);
    expect(u?.magnitude).toBe(6.4);
    expect(u?.depthKm).toBe(35);
    expect(u?.occurredAt).toContain('2025-');
    expect(emscAdapter.parse(geo)[0]?.sourceId).toBe('emsc');
  });
  test('usgs review status / updated / magType are structured', () => {
    const mk = (status: string) =>
      JSON.stringify({
        features: [
          {
            id: 'us7000u5u2',
            properties: {
              mag: 4.9,
              magType: 'mb',
              place: '12km ESE of Bukid, Philippines',
              time: 1765536467000,
              updated: 1765537365000,
              status,
              title: 'M 4.9 - 12km ESE of Bukid, Philippines',
            },
            geometry: {coordinates: [125.4989, 5.5154, 207.319]},
          },
        ],
      });
    const [reviewed] = usgsAdapter.parse(mk('reviewed'));
    expect(reviewed?.metadata?.reviewStatus).toBe('reviewed');
    expect(reviewed?.metadata?.sourceStatus).toBe('reviewed');
    expect(reviewed?.metadata?.magType).toBe('mb');
    expect(reviewed?.metadata?.sourceUpdatedAt).toBe(
      new Date(1765537365000).toISOString(),
    );
    const [auto] = usgsAdapter.parse(mk('automatic'));
    expect(auto?.metadata?.reviewStatus).toBe('preliminary');
    const [odd] = usgsAdapter.parse(mk('deleted'));
    expect(odd?.metadata?.reviewStatus).toBeNull();
    // 🧩 EMSC に review フラグはない。不明だが auth/lastupdate/magtype は保持する。
    const [emsc] = emscAdapter.parse(
      JSON.stringify({
        features: [
          {
            id: 'emsc1',
            properties: {
              mag: 5.1,
              magtype: 'mw',
              flynn_region: 'SOUTH OF JAVA, INDONESIA',
              time: '2026-12-12T01:00:00Z',
              lastupdate: '2026-12-12T01:20:00Z',
              auth: 'EMSC',
              depth: -10,
            },
            geometry: {coordinates: [110.0, -10.0, -10]},
          },
        ],
      }),
    );
    expect(emsc?.metadata?.reviewStatus).toBeNull();
    expect(emsc?.metadata?.auth).toBe('EMSC');
    expect(emsc?.metadata?.magType).toBe('mw');
    expect(emsc?.metadata?.sourceUpdatedAt).toBe('2026-12-12T01:20:00Z');
  });
  test('bmkg', () => {
    const [e] = bmkgAdapter.parse(
      JSON.stringify({
        Infogempa: {
          gempa: [
            {
              DateTime: '2026-12-12T01:00:00+00:00',
              Wilayah: '92 km TimurLaut TAHUNA-KEP.SANGIHE-SULUT',
              Magnitude: '5.2',
              Kedalaman: '10 km',
              Coordinates: '4.36,125.86',
              Lintang: '4.36 LU',
              Bujur: '125.86 BT',
              Potensi: 'Tidak berpotensi tsunami',
            },
          ],
        },
      }),
    );
    expect(e?.magnitude).toBe(5.2);
    expect(e?.depthKm).toBe(10);
    expect(e?.latitude).toBe(4.36);
    expect(e?.title).toContain('北スラウェシの北東92km');
    expect(e?.body).toBe('津波の可能性はありません。');
    expect(e?.metadata?.reviewStatus).toBeNull();
  });
  test('cwa', () => {
    const [e] = cwaAdapter.parse(
      JSON.stringify({
        records: {
          Earthquake: [
            {
              EarthquakeNo: 123,
              ReportType: '地震報告',
              EarthquakeInfo: {
                OriginTime: '2026-12-12 10:00:00',
                EarthquakeMagnitude: {
                  MagnitudeValue: 5.8,
                  MagnitudeType: '芮氏規模',
                },
                Epicenter: {
                  Location: '花蓮',
                  EpicenterLatitude: 23.9,
                  EpicenterLongitude: 121.6,
                  Depth: 20,
                },
              },
            },
          ],
        },
      }),
    );
    expect(e?.externalId).toBe('cwa-123');
    expect(e?.magnitude).toBe(5.8);
    expect(e?.metadata?.reviewStatus).toBeNull();
    expect(e?.metadata?.magType).toBe('芮氏規模');
    expect(e?.metadata?.reportType).toBe('地震報告');
  });
  test('ptwc atom', () => {
    const [e] = ptwcAdapter.parse(
      '<feed><entry><id>urn:ptwc:1</id><title>Tsunami Warning</title><updated>2026-12-12T01:00:00Z</updated><summary>details</summary></entry></feed>',
    );
    expect(e?.kind).toBe('tsunami');
    expect(e?.title).toBe('津波警報');
  });
});

describe('error classification', () => {
  test('maps status codes and format errors', () => {
    expect(classifyError(Object.assign(new Error('x'), {status: 429}))).toBe(
      'SOURCE_RATE_LIMIT',
    );
    expect(classifyError(Object.assign(new Error('x'), {status: 403}))).toBe(
      'AUTH_CONFIG_ERROR',
    );
    expect(classifyError(new SyntaxError('bad json'))).toBe('FORMAT_ERROR');
    expect(classifyError(new TypeError('fetch failed'))).toBe('NETWORK_ERROR');
  });
});

describe('scheduler', () => {
  test("failure is ill-health, not 'no events': existing events stay active", async () => {
    const store = new Store(':memory:');
    store.upsertEvent({
      sourceId: 'usgs',
      externalId: 'e1',
      kind: 'quake',
      title: 'M6',
      magnitude: 6,
    });
    const failing = {
      ...usgsAdapter,
      fetch: async () => {
        throw Object.assign(new Error('HTTP 503'), {status: 503});
      },
    };
    const scheduler = new Scheduler({
      store,
      adapters: [failing],
      credentials: {},
      logger: silent,
      random: () => 0,
    });
    const result = await scheduler.runSource(failing, new Date(), true);
    expect(result.ok).toBe(false);
    expect(store.getSourceState('usgs').health).toBe('error');
    expect(store.listEvents({status: 'active'}).length).toBe(1);
    store.close();
  });
  test('circuit breaker opens after repeated failures; credential-less source is skipped', async () => {
    const store = new Store(':memory:');
    const failing = {
      ...usgsAdapter,
      fetch: async () => {
        throw new TypeError('down');
      },
    };
    const scheduler = new Scheduler({
      store,
      adapters: [failing, cwaAdapter],
      credentials: {},
      logger: silent,
      random: () => 0,
    });
    for (let i = 0; i < 5; i++)
      await scheduler.runSource(failing, new Date(), true);
    expect(store.getSourceState('usgs').circuitOpenUntil).not.toBeNull();
    const skipped = await scheduler.runSource(failing, new Date());
    expect(skipped.skipped).toBe('circuit-open');
    const noCred = await scheduler.runSource(cwaAdapter, new Date(), true);
    expect(noCred.skipped).toBe('no-credential');
    store.close();
  });
  test('successful run stores events and reports transitions once', async () => {
    const store = new Store(':memory:');
    const body = JSON.stringify({
      features: [
        {
          id: 'us9',
          properties: {
            mag: 6.0,
            place: 'X',
            time: 1765500000000,
            title: 'M 6.0 - X',
          },
          geometry: {coordinates: [140, 35, 10]},
        },
      ],
    });
    const adapter = {
      ...usgsAdapter,
      fetch: async () => ({body, contentType: 'application/json'}),
    };
    const seen: string[] = [];
    const scheduler = new Scheduler({
      store,
      adapters: [adapter],
      credentials: {},
      logger: silent,
      random: () => 0,
      onTransition: (_e, t) => seen.push(t),
    });
    expect(
      (await scheduler.runSource(adapter, new Date(), true)).transitions.length,
    ).toBe(1);
    expect(
      (await scheduler.runSource(adapter, new Date(), true)).transitions.length,
    ).toBe(0);
    expect(seen).toEqual(['new']);
    expect(store.getSourceState('usgs').health).toBe('ok');
    store.close();
  });
  test('failed first sync stays initial-sync on retry after restart', async () => {
    const store = new Store(':memory:');
    // 🕐 再起動直後を再現する: 前回成功はDBにあるが、このプロセスでは
    // まだ同期していない。
    store.saveSourceState({
      sourceId: 'usgs',
      health: 'ok',
      lastAttemptAt: '2026-12-11T00:00:00.000Z',
      lastSuccessAt: '2026-12-11T00:00:00.000Z',
      consecutiveFailures: 0,
      lastErrorClass: null,
      lastError: null,
      nextRunAt: null,
      circuitOpenUntil: null,
      lastItemCount: 0,
    });
    const feature = (id: string) => ({
      id,
      properties: {mag: 6.0, place: 'X', time: 1765500000000, title: 'M 6.0'},
      geometry: {coordinates: [140, 35, 10]},
    });
    const body = JSON.stringify({features: [feature('us-a'), feature('us-b')]});
    const adapter = {
      ...usgsAdapter,
      fetch: async () => ({body, contentType: 'application/json'}),
    };
    const original = store.upsertEvent.bind(store);
    let failOnce = true;
    store.upsertEvent = ((input, now) => {
      if (failOnce && input.externalId === 'us-b') {
        failOnce = false;
        throw new Error('store unavailable');
      }
      return original(input, now);
    }) as Store['upsertEvent'];
    const initialFlags: boolean[] = [];
    const scheduler = new Scheduler({
      store,
      adapters: [adapter],
      credentials: {},
      logger: silent,
      random: () => 0,
      onTransition: (_e, _t, ctx) => initialFlags.push(ctx.initialSync),
    });
    expect((await scheduler.runSource(adapter, new Date(), true)).ok).toBe(
      false,
    );
    expect((await scheduler.runSource(adapter, new Date(), true)).ok).toBe(
      true,
    );
    // 📥 失敗で取りこぼした滞留分も初期同期として扱われ、通常配信へ
    // 化けないこと（全遷移が initialSync）。
    expect(initialFlags).toEqual([true, true]);
    store.close();
  });
});

describe('jma-xml telegram classification', () => {
  const entry = (
    title: string,
    code: string,
    area: string,
    author: string,
    content: string,
    updated = '2026-12-12T07:00:00Z',
  ) =>
    `<entry><title>${title}</title>` +
    `<id>https://www.data.jma.go.jp/developer/xml/data/${updated.replace(/[-:]/g, '')}_0_${code}_${area}.xml</id>` +
    `<updated>${updated}</updated>` +
    `<author><name>${author}</name></author>` +
    `<content>${content}</content></entry>`;
  const feed = (name: string, entries: string[]) =>
    `<!-- atlas-feed:${name} -->\n<feed>${entries.join('')}</feed>`;

  test('extra feed: warning aggregate only, duplicates suppressed', () => {
    const raw = feed('extra', [
      entry(
        '気象特別警報・警報・注意報',
        'VPWW53',
        '170000',
        '金沢地方気象台',
        '【石川県気象警報・注意報】石川県では、高波に注意してください。',
      ),
      entry(
        '気象警報・注意報（Ｈ２７）',
        'VPWW54',
        '170000',
        '金沢地方気象台',
        '【石川県気象警報・注意報】石川県では、高波に注意してください。',
      ),
      entry(
        '気象警報・注意報（Ｒ０６）（波浪）',
        'VPWW59',
        '170000',
        '金沢地方気象台',
        '【石川県波浪警報・注意報】石川県では、高波に注意してください。',
      ),
      entry(
        '府県気象情報',
        'VPFJ50',
        '450000',
        '宮崎地方気象台',
        '【宮崎県気象解説情報（大雨）】浸水害に十分注意してください。',
      ),
      entry(
        '府県気象解説情報',
        'VPFJ51',
        '450000',
        '宮崎地方気象台',
        '【宮崎県気象解説情報（大雨）】浸水害に十分注意してください。',
      ),
      entry(
        '竜巻注意情報',
        'VPHW50',
        '130000',
        '気象庁',
        '【東京都竜巻注意情報】竜巻などの激しい突風に注意してください。',
      ),
      entry(
        '記録的短時間大雨情報',
        'VPFO50',
        '130000',
        '気象庁',
        '【東京都記録的短時間大雨情報】1時間に100ミリの雨が降りました。',
      ),
      entry(
        '線状降水帯発生情報',
        'VPBS50',
        '130000',
        '気象庁',
        '【東京都線状降水帯】線状降水帯が発生しています。',
      ),
      entry(
        '土砂災害警戒情報',
        'VXWW50',
        '130000',
        '気象庁',
        '【東京都土砂災害警戒情報】土砂災害に厳重に警戒してください。',
      ),
      entry(
        '指定河川洪水予報',
        'VXKO50',
        '130000',
        '気象庁',
        '【荒川洪水警報】氾濫の危険があります。',
      ),
      entry(
        '台風情報',
        'VPTI50',
        '010000',
        '気象庁',
        '【台風第1号】暴風域を伴っています。',
      ),
    ]);
    const events = jmaXmlAdapter.parse(raw);
    expect(events.map(e => e.kind)).toEqual([
      'warning',
      'weather-info',
      'tornado',
      'record-rain',
      'linear-rain',
      'sediment',
      'flood',
      'typhoon',
    ]);
    const warning = events[0]!;
    expect(warning.externalId).toBe('jma-xml:VPWW53:170000');
    expect(warning.region).toBe('石川県');
    // ⚠️ 注意報のみ
    expect(warning.severity).toBe('low');
    expect(warning.state).toBe('active');
    expect(events.find(e => e.kind === 'sediment')?.severity).toBe('high');
  });

  test('warning all-clear resolves; special warning is critical', () => {
    const clear = jmaXmlAdapter.parse(
      feed('extra', [
        entry(
          '気象特別警報・警報・注意報',
          'VPWW53',
          '440000',
          '大分地方気象台',
          '【大分県気象警報・注意報】注意報を解除します。',
        ),
      ]),
    );
    expect(clear[0]?.state).toBe('resolved');
    const special = jmaXmlAdapter.parse(
      feed('extra', [
        entry(
          '気象特別警報・警報・注意報',
          'VPWW53',
          '440000',
          '大分地方気象台',
          '【大分県気象警報・注意報】大雨特別警報を発表しました。',
        ),
      ]),
    );
    expect(special[0]?.severity).toBe('critical');
    expect(special[0]?.state).toBe('active');
  });

  test('history window collapses to latest telegram per warning series', () => {
    // 🌦️ Atom フィードは履歴ウィンドウで、同じ区域の過去電文が新しい
    // 順に並ぶ。最新が全解除なら系列は resolved 1件だけになり、
    // 過去の発表電文で再び active に戻ってはならない。R06 の
    // 時系列（VPWP50）・集約定時（VPWS50）も同じ警報の再掲として
    // イベント化しない。
    const raw = [
      feed('extra', [
        entry(
          '気象特別警報・警報・注意報',
          'VPWW53',
          '170000',
          '金沢地方気象台',
          '【石川県気象警報・注意報】注意報を解除します。',
          '2026-12-12T11:31:26Z',
        ),
        entry(
          '気象特別警報・警報・注意報',
          'VPWW53',
          '170000',
          '金沢地方気象台',
          '【石川県気象警報・注意報】石川県では、高波に注意してください。',
          '2026-12-12T07:57:30Z',
        ),
        entry(
          '気象特別警報・警報・注意報',
          'VPWW53',
          '170000',
          '金沢地方気象台',
          '【石川県気象警報・注意報】石川県では、強風や高波に注意してください。',
          '2026-12-12T03:48:33Z',
        ),
        entry(
          '気象特別警報・警報・注意報',
          'VPWW53',
          '150000',
          '新潟地方気象台',
          '【新潟県気象警報・注意報】新潟県では、強風に注意してください。',
          '2026-12-12T01:57:39Z',
        ),
      ]),
      feed('regular', [
        entry(
          '気象警報・注意報時系列情報（Ｒ０６）',
          'VPWP50',
          '170000',
          '金沢地方気象台',
          '【石川県警戒・注意事項時系列情報】',
          '2026-12-12T07:55:00Z',
        ),
        entry(
          '気象警報・注意報（Ｒ０６）（集約通報）',
          'VPWS50',
          '010000',
          '気象庁',
          '【警戒・注意事項集約定時通報】',
          '2026-12-12T12:10:53Z',
        ),
        entry(
          '気象警報・注意報（Ｒ０６）（集約通報）',
          'VPWS50',
          '010000',
          '気象庁',
          '【警戒・注意事項集約定時通報】',
          '2026-12-12T12:01:12Z',
        ),
      ]),
    ].join('\n');
    const events = jmaXmlAdapter.parse(raw);
    expect(events.map(e => e.externalId)).toEqual([
      'jma-xml:VPWW53:170000',
      'jma-xml:VPWW53:150000',
    ]);
    expect(events[0]?.state).toBe('resolved');
    expect(events[0]?.occurredAt).toBe('2026-12-12T11:31:26Z');
    expect(events[1]?.state).toBe('active');
    // 📥 同一電文の再取得は同じ系列・同じ内容になる。
    expect(jmaXmlAdapter.parse(raw)).toEqual(events);
  });

  test('regular/other feeds: forecast nationwide, outlook, marine', () => {
    const raw = [
      feed('regular', [
        entry(
          '府県天気予報（Ｒ１）',
          'VPFD51',
          '150000',
          '新潟地方気象台',
          '【新潟県府県天気予報】',
        ),
        entry(
          '府県天気予報（Ｒ１）',
          'VPFD51',
          '360000',
          '徳島地方気象台',
          '【徳島県府県天気予報】',
        ),
        entry(
          '警報級の可能性（明日まで）',
          'VPFD60',
          '150000',
          '新潟地方気象台',
          '【新潟県警報級の可能性（明日まで）】',
        ),
        entry(
          '早期注意情報（明後日まで）',
          'VPFD61',
          '150000',
          '新潟地方気象台',
          '【新潟県早期注意情報（明後日まで）】',
        ),
        entry(
          '府県週間天気予報',
          'VPFW50',
          '150000',
          '新潟地方気象台',
          '【新潟県週間天気予報】',
        ),
        entry(
          '府県天気概況',
          'VPFG50',
          '310000',
          '鳥取地方気象台',
          '【天気概況】',
        ),
        entry('未知の電文', 'VPXX50', '310000', '鳥取地方気象台', '【何か】'),
      ]),
      feed('other', [
        entry(
          '地方海上警報（Ｈ２８）',
          'VPCU51',
          '471000',
          '沖縄気象台',
          '【沖縄海上気象】海上強風警報が発表されています。',
        ),
        entry(
          '地方海上予報（Ｈ２８）',
          'VPCY51',
          '471000',
          '沖縄気象台',
          '【沖縄海上気象】',
        ),
        entry(
          '全般海上警報（定時）（Ｒ０８）',
          'VPZU54',
          '010000',
          '気象庁',
          '【全般海上警報】',
        ),
        entry(
          '全般海上警報（定時）（Ｈ２９）',
          'VPZU52',
          '010000',
          '気象庁',
          '【全般海上警報】',
        ),
      ]),
      feed('eqvol', [
        entry('震源・震度情報', 'VXSE53', '010000', '気象庁', '【地震情報】'),
        entry(
          '南海トラフ地震臨時情報',
          'VYSE50',
          '010000',
          '気象庁',
          '【南海トラフ地震臨時情報】',
        ),
        entry('潮位情報', 'VMCJ50', '010000', '気象庁', '【潮位情報】'),
        entry('降灰予報（定時）', 'VFVO53', '010000', '気象庁', '【降灰予報】'),
      ]),
    ].join('\n');
    const events = jmaXmlAdapter.parse(raw);
    // ⚠️ 週間天気予報（VPFW50）と天気概況（VPFG50）は forecast。
    // outlook は早期注意・警報級の可能性のみ。
    expect(events.map(e => e.kind)).toEqual([
      'forecast',
      'forecast',
      'outlook',
      'outlook',
      'forecast',
      'forecast',
      'marine-warning',
      'marine-forecast',
      'marine-warning',
      'quake',
      'quake-advisory',
      'tide-info',
      'volcano',
    ]);
    expect(events[0]?.region).toBe('新潟県');
    expect(events[0]?.severity).toBe('info');
    expect(events[6]?.severity).toBe('medium');
    expect(events[10]?.severity).toBe('high');
  });

  test('subsequent-earthquake advisory is quake-advisory with high severity', () => {
    const raw = [
      '<!-- atlas-feed:eqvol -->',
      '<feed>',
      entry(
        '北海道・三陸沖後発地震注意情報',
        'VYSE50',
        '010000',
        '気象庁',
        '【北海道・三陸沖後発地震注意情報】新たな大規模地震の発生可能性が相対的に高まっています。',
      ),
      entry(
        '震源・震度情報',
        'VXSE53',
        '010000',
        '気象庁',
        '【震源・震度情報】',
      ),
      '</feed>',
    ].join('\n');
    const events = jmaXmlAdapter.parse(raw);
    expect(events[0]?.kind).toBe('quake-advisory');
    expect(events[0]?.severity).toBe('high');
    expect(events[0]?.region).toBe('北海道・三陸沖');
    // 💡 電文種別名は地域にしない。
    expect(events[1]?.kind).toBe('quake');
    expect(events[1]?.region).toBeNull();
  });

  test('heat alert, sediment region, and flood stage classify correctly', () => {
    const raw = [
      '<!-- atlas-feed:extra -->',
      '<feed>',
      entry(
        '熱中症警戒アラート',
        'VPFT50',
        '400000',
        '気象庁',
        '【福岡県熱中症警戒アラート】熱中症に警戒してください。',
      ),
      entry(
        '土砂災害警戒情報',
        'VXWW50',
        '170000',
        '金沢地方気象台',
        '【石川県土砂災害警戒情報】警戒してください。',
      ),
      entry(
        '指定河川洪水予報',
        'VXKO50',
        '170000',
        '金沢地方気象台',
        '【犀川洪水予報】氾濫発生情報',
      ),
      '</feed>',
    ].join('\n');
    const events = jmaXmlAdapter.parse(raw);
    expect(events[0]?.kind).toBe('heat');
    expect(events[0]?.region).toBe('福岡県');
    expect(events[1]?.kind).toBe('sediment');
    expect(events[1]?.region).toBe('石川県');
    expect(events[2]?.kind).toBe('flood');
    expect(events[2]?.region).toBe('犀川');
    expect(events[2]?.severity).toBe('critical');
  });

  test('telegram code and headline classify volcano and linear rain', () => {
    const raw = [
      '<!-- atlas-feed:extra -->',
      '<feed>',
      entry(
        '火山の状況に関する解説情報',
        'VFVO50',
        '010000',
        '気象庁',
        '【桜島噴火警戒レベル３】入山規制です。',
      ),
      entry(
        '全般気象情報',
        'VPFJ50',
        '010000',
        '気象庁',
        '【線状降水帯発生】九州北部で線状降水帯が発生しています。',
      ),
      '</feed>',
    ].join('\n');
    const events = jmaXmlAdapter.parse(raw);
    expect(events[0]?.kind).toBe('volcano');
    expect(events[0]?.region).toBe('桜島');
    expect(events[1]?.kind).toBe('linear-rain');
  });

  test('bare eqvol feed keeps historical behaviour', () => {
    const events = jmaXmlAdapter.parse(
      '<feed><entry><title>震度速報</title><id>urn:1</id>' +
        '<updated>2026-12-12T01:00:00Z</updated><content>本文</content></entry></feed>',
    );
    expect(events[0]?.kind).toBe('quake');
  });
});

describe('gdacs adapter', () => {
  test('RSS items become global-alert with Japanese template', async () => {
    const {gdacsAdapter} = await import('./adapters.ts');
    const rss =
      '<rss><channel><item>' +
      '<title>Orange earthquake in Indonesia</title>' +
      '<description>desc</description>' +
      '<link>http://www.gdacs.org/report.aspx?eventtype=EQ&amp;eventid=1</link>' +
      '<pubDate>Fri, 11 Dec 2026 20:21:00 GMT</pubDate>' +
      '<gdacs:eventtype>EQ</gdacs:eventtype><gdacs:eventid>1581813</gdacs:eventid>' +
      '<gdacs:episodeid>1751606</gdacs:episodeid>' +
      '<gdacs:alertlevel>Orange</gdacs:alertlevel>' +
      '<gdacs:country>Indonesia</gdacs:country>' +
      '<gdacs:fromdate>Wed, 09 Dec 2026 14:49:05 GMT</gdacs:fromdate>' +
      '<gdacs:todate>Wed, 09 Dec 2026 14:49:05 GMT</gdacs:todate>' +
      '<gdacs:severity>Magnitude 5.9M, Depth:10km</gdacs:severity>' +
      '<geo:Point><geo:lat>-48.8764</geo:lat><geo:long>123.7123</geo:long></geo:Point>' +
      '</item></channel></rss>';
    const [e] = gdacsAdapter.parse(rss);
    expect(e?.kind).toBe('global-alert');
    expect(e?.externalId).toBe('gdacs:EQ:1581813');
    expect(e?.severity).toBe('high');
    expect(e?.title).toContain('世界災害警報 地震');
    expect(e?.title).toContain('【警戒レベル 橙・中】');
    expect(e?.latitude).toBeCloseTo(-48.8764);
    expect(e?.body).toContain('公式発表の代替ではありません');
    expect((e?.metadata?.original as {title: string}).title).toBe(
      'Orange earthquake in Indonesia',
    );
    expect(() => gdacsAdapter.parse('<rss></rss>')).toThrow();
  });
});

describe('past quake deep fetch', () => {
  test('p2p/usgs/emsc fetch deep history hourly, shallow otherwise', async () => {
    resetDeepFetchForTest();
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(String(url));
      return new Response('[]', {status: 200});
    }) as typeof fetch;
    const ctx = (now: Date) => ({
      fetchFn,
      now,
      credentials: {},
      userAgent: 'test',
    });
    const t0 = new Date('2026-12-13T00:00:00.000Z');
    await p2pAdapter.fetch(ctx(t0));
    await usgsAdapter.fetch(ctx(t0));
    await emscAdapter.fetch(ctx(t0));
    expect(urls.some(u => u.includes('codes=551&limit=100'))).toBe(true);
    expect(urls.some(u => u.includes('4.5_week'))).toBe(true);
    expect(urls.some(u => u.includes('limit=100&minmag'))).toBe(true);
    urls.length = 0;
    const t1 = new Date(t0.getTime() + 30 * 60_000);
    await p2pAdapter.fetch(ctx(t1));
    await usgsAdapter.fetch(ctx(t1));
    await emscAdapter.fetch(ctx(t1));
    expect(urls.some(u => u.includes('codes=551&limit=5'))).toBe(true);
    expect(urls.some(u => u.includes('4.5_day'))).toBe(true);
    expect(urls.some(u => u.includes('limit=10&minmag'))).toBe(true);
    urls.length = 0;
    const t2 = new Date(t0.getTime() + 61 * 60_000);
    await p2pAdapter.fetch(ctx(t2));
    expect(urls.some(u => u.includes('codes=551&limit=100'))).toBe(true);
    resetDeepFetchForTest();
  });
});
