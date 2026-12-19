import {describe, test} from 'node:test';

import {expect} from 'expect';
import {
  createLogger,
  fingerprint,
  Store,
} from '@atlas-earth-signal/earth-signal-core';
import type {
  EventInput,
  Lifecycle,
} from '@atlas-earth-signal/earth-signal-core';
import type {ActiveSetCoverage, SourceAdapter} from './adapter.ts';
import {Scheduler} from './scheduler.ts';
import type {TransitionContext} from './scheduler.ts';
import {SOURCES, sourceMeta, staleExpireRules} from './sources.ts';
import {IMPLEMENTED_ADAPTERS, WS_SOURCE_IDS} from './adapters.ts';
import {kawabouAdapter, wbgtAdapter} from './adapters-env.ts';
import {
  evacYahooAdapter,
  mlitRoadAdapter,
  powerOutageAdapter,
} from './adapters-infra.ts';

const silent = createLogger('test', () => {});
const T0 = new Date('2026-12-12T00:00:00.000Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

interface Poll {
  events?: EventInput[];
  coverage?: ActiveSetCoverage | null;
  fail?: 'fetch' | 'parse';
}

/**
 * ----------------------------------------------------------------
 * 実在のカタログ id（既定は telecom-outage）を使う active-set 用
 * 偽アダプタで、台本どおりのポーリングを再生する。scheduler は
 * active-set ソースで parse() を使わず、parseActiveSet が駆動する。
 * ----------------------------------------------------------------
 */
function fakeAdapter(id: string, polls: Poll[]): SourceAdapter {
  let i = 0;
  const next = () => polls[Math.min(i++, polls.length - 1)]!;
  let current: Poll = {};
  return {
    id,
    pollIntervalSec: 60,
    requiresCredential: false,
    async fetch() {
      current = next();
      if (current.fail === 'fetch') {
        throw Object.assign(new Error('HTTP 503'), {status: 503});
      }
      return {body: '{}', contentType: 'application/json'};
    },
    parse() {
      if (current.fail === 'parse') throw new SyntaxError('bad json');
      return current.events ?? [];
    },
    parseActiveSet() {
      if (current.fail === 'parse') throw new SyntaxError('bad json');
      return {
        events: current.events ?? [],
        coverage:
          current.coverage === undefined
            ? {scopes: null, complete: true}
            : current.coverage,
      };
    },
  };
}

function outage(area: string): EventInput {
  return {
    sourceId: 'telecom-outage',
    externalId: `telecom-docomo-${area}`,
    kind: 'telecom-outage',
    title: `通信障害 NTTドコモ ${area}`,
    region: area,
    severity: 'medium',
  };
}

function harness(
  adapter: SourceAdapter,
  opts: {activeSetClosure?: boolean} = {},
) {
  const store = new Store(':memory:');
  const seen: {title: string; transition: Lifecycle; ctx: TransitionContext}[] =
    [];
  const scheduler = new Scheduler({
    store,
    adapters: [adapter],
    credentials: {},
    logger: silent,
    random: () => 0,
    activeSetClosure: opts.activeSetClosure,
    onTransition: (event, transition, ctx) =>
      seen.push({title: event.title, transition, ctx}),
  });
  return {store, scheduler, seen};
}

describe('active-set closure (scheduler)', () => {
  test('absent item resolves and flows to delivery as recovered', async () => {
    const adapter = fakeAdapter('telecom-outage', [
      {events: [outage('東京都'), outage('大阪府')]},
      {events: [outage('東京都')]},
    ]);
    const {store, scheduler, seen} = harness(adapter);
    await scheduler.runSource(adapter, at(0), true);
    const result = await scheduler.runSource(adapter, at(10), true);
    expect(result.closedCount).toBe(1);
    const active = store.listEvents({status: 'active'});
    expect(active.map(e => e.region)).toEqual(['東京都']);
    const resolved = store.listEvents({status: 'resolved'});
    expect(resolved.length).toBe(1);
    expect(resolved[0]!.region).toBe('大阪府');
    expect((resolved[0]!.metadata.closure as {reason: string}).reason).toBe(
      'active-set-absent',
    );
    // ------------------
    // lastSeenAt はイベントを最後に実際に確認した時刻のまま残る。
    // ------------------
    expect(resolved[0]!.lastSeenAt).toBe(at(0).toISOString());
    expect(seen.filter(s => s.transition === 'recovered').length).toBe(1);
    store.close();
  });

  test('partial failure: ok poll, unknown scope recorded, others close', async () => {
    // ----------------------------------------------------------
    // 事業者単位の失敗分離。読めたスコープは通常どおり閉じ、
    // 読めなかった範囲は不明としてソース状態に残る。
    // ----------------------------------------------------------
    const tokyo = {
      ...outage('東京都'),
      metadata: {scopeKey: 'carrier:docomo'},
    };
    const osaka = {
      ...outage('大阪府'),
      metadata: {scopeKey: 'carrier:softbank'},
    };
    const adapter = fakeAdapter('telecom-outage', [
      {
        events: [tokyo, osaka],
        coverage: {
          scopes: ['carrier:docomo', 'carrier:softbank'],
          complete: false,
        },
      },
      {
        events: [],
        coverage: {
          scopes: ['carrier:docomo'],
          complete: false,
          partialErrors: ['ソフトバンク: 形式を認識できませんでした'],
        },
      },
    ]);
    const {store, scheduler} = harness(adapter);
    await scheduler.runSource(adapter, at(0), true);
    const result = await scheduler.runSource(adapter, at(10), true);
    expect(result.ok).toBe(true);
    expect(result.partialErrors?.length).toBe(1);
    // ------------------
    // 読めた docomo は閉じ、不明な softbank は残る。
    // ------------------
    expect(store.listEvents({status: 'active'}).map(e => e.region)).toEqual([
      '大阪府',
    ]);
    const state = store.getSourceState('telecom-outage');
    expect(state.health).toBe('ok');
    expect(state.lastErrorClass).toBe('PARTIAL_ERROR');
    expect(state.lastError).toContain('ソフトバンク');
    store.close();
  });

  test('fetch or parse failure never closes anything', async () => {
    for (const fail of ['fetch', 'parse'] as const) {
      const adapter = fakeAdapter('telecom-outage', [
        {events: [outage('東京都')]},
        {fail},
      ]);
      const {store, scheduler, seen} = harness(adapter);
      await scheduler.runSource(adapter, at(0), true);
      const result = await scheduler.runSource(adapter, at(10), true);
      expect(result.ok).toBe(false);
      expect(store.listEvents({status: 'active'}).length).toBe(1);
      expect(seen.some(s => s.transition === 'recovered')).toBe(false);
      store.close();
    }
  });

  test('partial coverage closes only inside read scopes', async () => {
    const evac = (pref: string, city: string): EventInput => ({
      sourceId: 'evac-yahoo',
      externalId: `evac-yahoo-${pref}-${city}`,
      kind: 'evacuation',
      title: `避難情報 ${city}`,
      region: city,
      severity: 'high',
      metadata: {scopeKey: `pref:${pref}`},
    });
    const adapter = fakeAdapter('evac-yahoo', [
      {
        events: [evac('01', '札幌市'), evac('02', '青森市')],
        coverage: {scopes: ['pref:01', 'pref:02'], complete: false},
      },
      // ------------------
      // 今回のポーリングで読めたのは北海道のみで、札幌は消えている。
      // ------------------
      {events: [], coverage: {scopes: ['pref:01'], complete: false}},
    ]);
    const {store, scheduler} = harness(adapter);
    await scheduler.runSource(adapter, at(0), true);
    const result = await scheduler.runSource(adapter, at(5), true);
    expect(result.closedCount).toBe(1);
    expect(store.listEvents({status: 'active'}).map(e => e.region)).toEqual([
      '青森市',
    ]);
    store.close();
  });

  test('truncated and no-coverage polls hold closure', async () => {
    for (const [coverage, held] of [
      [{scopes: null, complete: true, truncated: true}, 'truncated'],
      [null, 'no-coverage'],
    ] as const) {
      const adapter = fakeAdapter('telecom-outage', [
        {events: [outage('東京都')]},
        {events: [], coverage},
      ]);
      const {store, scheduler} = harness(adapter);
      await scheduler.runSource(adapter, at(0), true);
      const result = await scheduler.runSource(adapter, at(10), true);
      expect(result.closureHeld).toBe(held);
      expect(store.listEvents({status: 'active'}).length).toBe(1);
      store.close();
    }
  });

  test('sudden drop holds one poll, then a consistent list closes', async () => {
    const many = Array.from({length: 30}, (_, i) => outage(`地域${i}`));
    const few = many.slice(0, 10);
    const adapter = fakeAdapter('telecom-outage', [
      {events: many},
      // ------------------
      // 30 -> 10: 保留
      // ------------------
      {events: few},
      // ------------------
      // 一貫しているため残り20件を閉じる
      // ------------------
      {events: few},
    ]);
    const {store, scheduler} = harness(adapter);
    await scheduler.runSource(adapter, at(0), true);
    const held = await scheduler.runSource(adapter, at(10), true);
    expect(held.closureHeld).toBe('sudden-drop');
    expect(held.closedCount).toBe(0);
    expect(store.listEvents({status: 'active', limit: 100}).length).toBe(30);
    const closed = await scheduler.runSource(adapter, at(20), true);
    expect(closed.closedCount).toBe(20);
    expect(store.listEvents({status: 'active', limit: 100}).length).toBe(10);
    store.close();
  });

  test('mass closure is flagged aggregate-only for delivery', async () => {
    const many = Array.from({length: 100}, (_, i) => outage(`地域${i}`));
    const adapter = fakeAdapter('telecom-outage', [
      {events: many},
      // ------------------
      // 30件閉じ、減少率0.7のため保留しない
      // ------------------
      {events: many.slice(0, 70)},
    ]);
    const {store, scheduler, seen} = harness(adapter);
    await scheduler.runSource(adapter, at(0), true);
    const result = await scheduler.runSource(adapter, at(10), true);
    expect(result.closedCount).toBe(30);
    const recovered = seen.filter(s => s.transition === 'recovered');
    expect(recovered.length).toBe(30);
    expect(recovered.every(s => s.ctx.aggregateOnly === true)).toBe(true);
    store.close();
  });

  test('kill switch disables closure', async () => {
    const adapter = fakeAdapter('telecom-outage', [
      {events: [outage('東京都')]},
      {events: []},
    ]);
    const {store, scheduler} = harness(adapter, {activeSetClosure: false});
    await scheduler.runSource(adapter, at(0), true);
    const result = await scheduler.runSource(adapter, at(10), true);
    expect(result.closureHeld).toBe('disabled');
    expect(store.listEvents({status: 'active'}).length).toBe(1);
    store.close();
  });

  test('non-active-set sources never close by absence', async () => {
    // ------------------
    // usgs は上限付き履歴リスト。不在は入替えであり復旧ではない。
    // ------------------
    const adapter: SourceAdapter = {
      id: 'usgs',
      pollIntervalSec: 60,
      requiresCredential: false,
      fetch: async () => ({body: '{}', contentType: 'application/json'}),
      parse: () => [],
    };
    const store = new Store(':memory:');
    store.upsertEvent(
      {
        sourceId: 'usgs',
        externalId: 'e1',
        kind: 'quake',
        title: 'M6',
        magnitude: 6,
      },
      at(0),
    );
    const scheduler = new Scheduler({
      store,
      adapters: [adapter],
      credentials: {},
      logger: silent,
      random: () => 0,
    });
    await scheduler.runSource(adapter, at(10), true);
    expect(store.listEvents({status: 'active'}).length).toBe(1);
    store.close();
  });
});

describe('active-set closure (store rules)', () => {
  test('unknown scope closes only when complete; known uncovered never', () => {
    const store = new Store(':memory:');
    const mk = (externalId: string, scopeKey?: string) =>
      store.upsertEvent(
        {
          sourceId: 'mlit-road',
          externalId,
          kind: 'road-closure',
          title: externalId,
          severity: 'low',
          metadata: scopeKey ? {scopeKey} : {},
        },
        at(0),
      ).event;
    const inScope = mk('a', 'mlit:81');
    const nexco = mk('b', 'nexco-east');
    // ------------------
    // scopeKey なしの行
    // ------------------
    const unscoped = mk('c');
    const otherKind = store.upsertEvent(
      {
        sourceId: 'mlit-road',
        externalId: 'd',
        kind: 'traffic-anomaly',
        title: 'd',
        severity: 'low',
        metadata: {scopeKey: 'mlit:81'},
      },
      at(0),
    ).event;

    // ------------------
    // 部分取得: 対象範囲内のスコープだけを閉じる。
    // ------------------
    let closed = store.closeMissingActiveSetEvents({
      sourceId: 'mlit-road',
      kinds: ['road-closure'],
      presentFingerprints: new Set(),
      scopes: ['mlit:81'],
      complete: false,
      closure: 'resolved',
      now: at(10),
    });
    expect(closed.map(e => e.id)).toEqual([inScope.id]);
    expect(store.getEvent(nexco.id)!.status).toBe('active');
    expect(store.getEvent(unscoped.id)!.status).toBe('active');
    expect(store.getEvent(otherKind.id)!.status).toBe('active');

    // ------------------
    // 対象スコープを全て取得: unscoped は閉じ、NEXCO はまだ閉じない。
    // ------------------
    closed = store.closeMissingActiveSetEvents({
      sourceId: 'mlit-road',
      kinds: ['road-closure'],
      presentFingerprints: new Set([
        fingerprint({
          sourceId: 'mlit-road',
          externalId: 'b',
          kind: 'road-closure',
          title: 'b',
        }),
      ]),
      scopes: ['mlit:81', 'mlit:82'],
      complete: true,
      closure: 'resolved',
      now: at(20),
    });
    expect(closed.map(e => e.id)).toEqual([unscoped.id]);
    expect(store.getEvent(nexco.id)!.status).toBe('active');
    store.close();
  });

  test('stale expiry bounds telegram-stream kinds only', () => {
    const store = new Store(':memory:');
    const old = store.upsertEvent(
      {
        sourceId: 'jma-xml',
        externalId: 'jma-xml:VPWW53:170000',
        kind: 'warning',
        title: '石川県気象警報・注意報',
        severity: 'medium',
      },
      at(0),
    ).event;
    const fresh = store.upsertEvent(
      {
        sourceId: 'jma-xml',
        externalId: 'jma-xml:VPWW53:130000',
        kind: 'warning',
        title: '東京都気象警報・注意報',
        severity: 'medium',
      },
      at(60 * 80),
    ).event;
    const otherSource = store.upsertEvent(
      {
        sourceId: 'dummy',
        externalId: 'x',
        kind: 'warning',
        title: 'x',
        severity: 'medium',
      },
      at(0),
    ).event;
    // ------------------
    // 80時間後: 警告用セーフティネットは72時間
    // ------------------
    const expired = store.expireStaleEvents(staleExpireRules(), at(60 * 80));
    expect(expired.map(e => e.id)).toEqual([old.id]);
    expect(store.getEvent(fresh.id)!.status).toBe('active');
    expect(store.getEvent(otherSource.id)!.status).toBe('active');
    store.close();
  });
});

describe('active-set catalogue and adapter coverage', () => {
  test('every source declares activeSet; adapters match the catalogue', () => {
    for (const meta of SOURCES) {
      expect('activeSet' in meta).toBe(true);
      expect('staleExpire' in meta).toBe(true);
    }
    for (const adapter of IMPLEMENTED_ADAPTERS) {
      const meta = sourceMeta(adapter.id);
      expect(meta).not.toBeNull();
      // ------------------------------------------------------------
      // active set の宣言 <=> アダプタが coverage を報告する。不一致だと
      // 永久に閉じないか、審査済み規則なしに閉じてしまう。
      // ------------------------------------------------------------
      expect(adapter.parseActiveSet !== undefined).toBe(
        meta!.activeSet !== null,
      );
    }
    for (const id of WS_SOURCE_IDS) {
      expect(sourceMeta(id)!.activeSet).toBeNull();
    }
    const activeIds = SOURCES.filter(s => s.activeSet)
      .map(s => s.id)
      .sort();
    expect(activeIds).toEqual([
      'evac-portal',
      'evac-yahoo',
      'jma',
      'jma-risk',
      'kawabou',
      'mlit-road',
      'power-outage',
      'soramame',
      'telecom-outage',
      'wbgt',
    ]);
  });

  test('wbgt: off-season empty is no-coverage, validated CSV is complete', () => {
    expect(wbgtAdapter.parseActiveSet!('').coverage).toBeNull();
    const csv = [
      'ReportDate,2026/08/01',
      'ReportTime,17:00:00',
      '府県予報区,府県予報区コード,地方,区域コード,都道府県,都道府県コード,対象日1,対象日2,地点別WBGT',
      '東京都,130000,関東,130010,東京都,13,1,0,東京:31.0',
    ].join('\n');
    const parsed = wbgtAdapter.parseActiveSet!(csv);
    expect(parsed.coverage).toEqual({scopes: null, complete: true});
    expect(parsed.events[0]?.externalId).toBe('wbgt-130010');
  });

  test('kawabou: coverage is the read river systems, never complete', () => {
    const bundle = JSON.stringify({
      crnt_obs_time: '2026/12/12 10:30',
      systems: [
        {
          rsys_cd: 830303,
          prefecture: '東京都',
          tm: {
            rvrInfo: [
              {
                rvrCd: '1',
                tmList: {
                  tmStg: [
                    {
                      obsFcd: 's1',
                      stg: 3.0,
                      stgCcd: 0,
                      stgOvlvl: 70,
                      obsTime: '2026/12/12 10:30',
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    });
    const parsed = kawabouAdapter.parseActiveSet!(bundle);
    expect(parsed.coverage).toEqual({scopes: ['rsys:830303'], complete: false});
    expect(parsed.events[0]?.metadata?.scopeKey).toBe('rsys:830303');
  });

  test('evac-yahoo: 読み取り不可 list page is not covered, empty page is', () => {
    const bundle = JSON.stringify({
      pages: [
        {prefCode: '01', html: '<p>現在、避難情報はありません</p>'},
        // ------------------
        // 読み取り不可
        // ------------------
        {prefCode: '02', html: '<div id="citylist"></div>'},
        // ------------------
        // 認識不可
        // ------------------
        {prefCode: '03', html: '<html>maintenance</html>'},
      ],
    });
    const parsed = evacYahooAdapter.parseActiveSet!(bundle);
    expect(parsed.coverage!.scopes).toEqual(['pref:01']);
    expect(parsed.coverage!.complete).toBe(false);
  });

  test('mlit-road: region scopes covered, NEXCO scope never covered', () => {
    const page =
      '<tbody id="kokudoTable01"><tr class="roadClosed">' +
      '<td class="smt_ud2"><span class="strFull">国道1号</span></td>' +
      '<td class="smt_ud3">始：A地点</td><td class="smt_ud4">終：B地点</td>' +
      '<td class="smt_ud5">2026/12/12</td><td class="smt_ud6">10:00</td>' +
      '<td class="smt_ud8">災害</td><a href="tukoKiseiDetail">詳細</a></tr></tbody>';
    const rss =
      '<rss><channel><item><title>○○線 通行止</title>' +
      '<link>https://example.invalid/1</link>' +
      '<pubDate>Sat, 12 Dec 2026 01:00:00 GMT</pubDate></item></channel></rss>';
    const bundle = JSON.stringify({
      pages: [{region: '81', html: page}],
      rss,
    });
    const parsed = mlitRoadAdapter.parseActiveSet!(bundle);
    expect(parsed.coverage!.scopes).toEqual(['mlit:81']);
    expect(parsed.coverage!.complete).toBe(false);
    const scopes = parsed.events.map(e => e.metadata?.scopeKey).sort();
    expect(scopes).toEqual(['mlit:81', 'nexco-east']);
  });

  test('power-outage: coverage is parsed operator scopes only', () => {
    // ------------------
    // 障害のない事業者スコープが1つ。その他は全て不在。
    // ------------------
    const bundle = JSON.stringify({
      fetchedAt: '2026-12-12T01:00:00.000Z',
      feeds: [
        {
          company: 'hepco',
          prefCode: '01',
          prefName: '北海道',
          raw: '<p>現在、停電は発生しておりません</p>',
        },
      ],
    });
    const parsed = powerOutageAdapter.parseActiveSet!(bundle);
    expect(parsed.events).toEqual([]);
    expect(parsed.coverage!.scopes).toEqual(['hepco:01']);
    expect(parsed.coverage!.complete).toBe(false);
  });
});
