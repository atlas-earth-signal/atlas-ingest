import {describe, test} from 'node:test';

import {expect} from 'expect';
import {
  kawabouAdapter,
  wbgtAdapter,
  tideAdapter,
  soramameAdapter,
  fdmaAdapter,
} from './adapters-env.ts';
import {SourceFormatError, SourceHttpError} from './adapter.ts';
import type {FetchContext} from './adapter.ts';

function ctxWith(
  handler: (url: string) => Response | Promise<Response>,
  now = new Date('2026-12-12T01:00:00Z'),
): FetchContext {
  return {
    fetchFn: (async (url: string | URL | Request) =>
      handler(String(url))) as typeof fetch,
    now,
    credentials: {},
    userAgent: 'atlas-test',
  };
}
const jsonRes = (v: unknown) =>
  new Response(JSON.stringify(v), {
    status: 200,
    headers: {'content-type': 'application/json'},
  });
const notFound = () => new Response('not found', {status: 404});

describe('kawabou', () => {
  const bundle = JSON.stringify({
    crnt_obs_time: '2026/12/12 10:30',
    systems: [
      {
        rsys_cd: 830303,
        tm: {
          rvrInfo: [
            {
              rvrCd: '8303030001',
              tmList: {
                tmStg: [
                  {
                    obsFcd: '303031282201010',
                    stg: 3.21,
                    stgCcd: 0,
                    stgOvlvl: 70,
                    obsTime: '2026/12/12 10:30',
                  },
                  {
                    obsFcd: '303031282201020',
                    stg: 1.0,
                    stgCcd: 0,
                    stgOvlvl: 0,
                    obsTime: '2026/12/12 10:30',
                  },
                  {
                    obsFcd: '303031282201030',
                    stg: null,
                    stgCcd: 128,
                    stgOvlvl: 90,
                    obsTime: '2026/12/12 10:30',
                  },
                  {
                    obsFcd: '303031282201040',
                    stg: 2.0,
                    stgCcd: 0,
                    stgOvlvl: 10,
                    obsTime: '2026/12/12 10:30',
                  },
                ],
                tmRn: [
                  {
                    obsFcd: '303031282201050',
                    rn10m: 2.5,
                    rn10mCcd: 0,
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

  test('parse: all stations become river snapshots, exceedance raises severity', () => {
    const events = kawabouAdapter.parse(bundle);
    // 💡 全観測所が対象。平常・欠測は info スナップショット。
    expect(events.length).toBe(5);
    expect(events[0]?.kind).toBe('river');
    expect(events[0]?.title).toBe('河川水位 氾濫危険水位超過');
    expect(events[0]?.severity).toBe('medium');
    expect(events[0]?.occurredAt).toBe('2026-12-12T10:30:00+09:00');
    // 🕐 観測局ごとに安定（active set）。観測時刻は同一性ではない。
    expect(events[0]?.externalId).toBe('kawabou-303031282201010');
    // 🕐 平常: info、発生時刻なし、名称は上流に無いため null。
    expect(events[1]?.title).toBe('河川水位 平常');
    expect(events[1]?.severity).toBe('info');
    expect(events[1]?.occurredAt).toBeNull();
    expect(events[1]?.metadata).toMatchObject({
      ovlvl: 0,
      state: '平常',
      levelM: 1.0,
      stationName: null,
      riverName: null,
      systemName: null,
    });
    // 💡 欠測（ccd>=128）: 値は null、閉鎖／再開を繰り返さない。
    expect(events[2]?.title).toBe('河川水位 欠測');
    expect(events[2]?.severity).toBe('info');
    expect(events[2]?.metadata).toMatchObject({ovlvl: null, levelM: null});
    expect(events[3]?.title).toBe('河川水位 水防団待機水位超過');
    expect(events[3]?.severity).toBe('low');
    // 🌦️ 雨量観測局は metric=rain の info スナップショット。
    expect(events[4]?.externalId).toBe('kawabou-rain-303031282201050');
    expect(events[4]?.severity).toBe('info');
    expect(events[4]?.metadata).toMatchObject({
      metric: 'rain',
      rain10m: 2.5,
      value: 2.5,
      stateSeverity: 0,
    });
  });

  test('parse: normal snapshot content is stable across value/time changes', () => {
    // 📡 平常時の title/body/occurredAt が水位値・観測時刻で変わると
    // 遷移が updated になり配信・SSE を起こす。値の変化は
    // metadata のみに現れること。
    const variant = (stg: number, obsTime: string) =>
      JSON.stringify({
        crnt_obs_time: obsTime,
        systems: [
          {
            rsys_cd: 830303,
            prefecture: '東京都',
            tm: {
              rvrInfo: [
                {
                  rvrCd: '8303030001',
                  tmList: {
                    tmStg: [
                      {
                        obsFcd: '303031282201020',
                        stg,
                        stgCcd: 0,
                        stgOvlvl: 0,
                        obsTime,
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      });
    const a = kawabouAdapter.parse(variant(1.0, '2026/12/12 10:30'))[0]!;
    const b = kawabouAdapter.parse(variant(1.05, '2026/12/12 10:40'))[0]!;
    expect(b.title).toBe(a.title);
    expect(b.body).toBe(a.body);
    expect(b.occurredAt).toBe(a.occurredAt);
    expect(b.severity).toBe(a.severity);
    expect(b.metadata?.levelM).toBe(1.05);
    // 🕐 無変更の再ポーリングは metadata まで同一。
    const c = kawabouAdapter.parse(variant(1.0, '2026/12/12 10:40'))[0]!;
    expect(c.metadata).toEqual(a.metadata);
  });

  test('parse: tmDam snapshot events, quality codes gate values', () => {
    const damBundle = JSON.stringify({
      crnt_obs_time: '2026/12/12 10:30',
      systems: [
        {
          rsys_cd: 830303,
          prefecture: '東京都',
          tm: {
            rvrInfo: [
              {
                rvrCd: '8303030001',
                tmList: {
                  tmStg: [],
                  tmDam: [
                    {
                      obsFcd: '2128900700030',
                      obsTime: '2026/12/12 10:30',
                      storLvl: 461.21,
                      storLvlCcd: 0,
                      storPcntEff: 0,
                      storPcntEffCcd: 160,
                      storPcntIrr: 98.7,
                      storPcntIrrCcd: 0,
                      allSink: 5.05,
                      allSinkCcd: 0,
                      allDisch: 6.84,
                      allDischCcd: 0,
                      damdschLvl: null,
                    },
                    {
                      obsFcd: '2128900700001',
                      obsTime: '2026/12/12 10:30',
                      storLvl: 0,
                      storLvlCcd: 140,
                      storPcntEff: 0,
                      storPcntEffCcd: 160,
                      storPcntIrr: 0,
                      storPcntIrrCcd: 160,
                      allSink: 0,
                      allSinkCcd: 190,
                      allDisch: 0,
                      allDischCcd: 140,
                      damdschLvl: 0,
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    });
    const events = kawabouAdapter.parse(damBundle);
    expect(events.map(e => e.kind)).toEqual(['dam', 'dam']);
    expect(events[0]?.externalId).toBe('kawabou-dam-2128900700030');
    expect(events[0]?.title).toContain('放流中');
    expect(events[0]?.severity).toBe('info');
    expect(events[0]?.metadata).toMatchObject({
      damCode: '2128900700030',
      discharging: true,
      observedAt: '2026-12-12T10:30:00+09:00',
      storageLevel: 461.21,
      storageRate: 98.7,
      storageRateKind: 'irrigation',
      inflow: 5.05,
      outflow: 6.84,
      scopeKey: 'rsys:830303',
    });
    // 💡 欠けた量は null で、代用のゼロには決してしない。不明な
    // 放流量で「放流なし」と主張することもない。
    expect(events[1]?.title).toContain('放流状況不明');
    expect(events[1]?.metadata).toMatchObject({
      discharging: false,
      storageLevel: null,
      storageRate: null,
      inflow: null,
      outflow: null,
    });
  });

  test('parse: empty systems -> []; malformed JSON -> SourceFormatError', () => {
    expect(kawabouAdapter.parse(JSON.stringify({systems: []}))).toEqual([]);
    expect(() => kawabouAdapter.parse('<html>')).toThrow(SourceFormatError);
  });

  test('fetch: time -> pref indexes -> sharded rsyslist, bundled for parse', async () => {
    const urls: string[] = [];
    const ctx = ctxWith(url => {
      urls.push(url);
      if (url.endsWith('/tmCrntTime.json'))
        return jsonRes({crntObsTime: '2026/12/12 10:35'});
      if (url.includes('/obslist/idx/rsys/pref/')) {
        // 💡 都道府県インデックスごとに水系1つ（重複は除去済み）。
        const pc = Number(url.match(/pref\/(\d+)\.json/)![1]);
        return jsonRes({rsysInfo: [{rsysCd: pc * 10}, {rsysCd: 999}]});
      }
      if (url.includes('/obslist/tm/rsyslist/')) {
        // 💡 10分単位への切り捨て
        expect(url).toContain('/rsyslist/20261212/1030/');
        return jsonRes({
          rvrInfo: [
            {
              rvrCd: '1',
              tmList: {
                tmStg: [
                  {
                    obsFcd: 's1',
                    stg: 1,
                    stgCcd: 0,
                    stgOvlvl: 0,
                    obsTime: '2026/12/12 10:30',
                    stgHght: 9,
                    dspFlg: 1,
                  },
                ],
                tmRn: [{obsFcd: 'r1', rn10m: 3, rn10mCcd: 0, rn60m: 9}],
              },
            },
          ],
        });
      }
      return notFound();
    });
    const {body} = await kawabouAdapter.fetch(ctx);
    const data = JSON.parse(body) as {
      crnt_obs_time: string;
      systems: unknown[];
    };
    expect(data.crnt_obs_time).toBe('2026/12/12 10:35');
    // 💡 都道府県コード51件＋共通999＝52水系。5分割のうち1シャード。
    expect(data.systems.length).toBeGreaterThanOrEqual(10);
    expect(data.systems.length).toBeLessThanOrEqual(11);
    // 💡 未使用の観測種別・項目は射影で落ちる（生ペイロード肥大対策）。
    expect(body).not.toContain('rn60m');
    expect(body).not.toContain('stgHght');
    // 💡 同一観測局は水系をまたいでも1件に重複排除される。
    const parsed = kawabouAdapter.parse(body);
    expect(parsed.map(e => e.externalId).sort()).toEqual([
      'kawabou-rain-r1',
      'kawabou-s1',
    ]);
  });

  test('parse: station master fills names and threshold levels', () => {
    const withMaster = JSON.stringify({
      crnt_obs_time: '2026/12/12 10:30',
      systems: [
        {
          rsys_cd: 830303,
          prefecture: '東京都',
          master: {
            '303031282201010': {
              stationName: '上福島（県）',
              riverName: '利根川',
              systemName: '利根川',
              floodDangerLevelM: 5.24,
              evacuationJudgmentLevelM: 3.7,
              floodCautionLevelM: 3.7,
              standbyLevelM: 2.5,
              floodOccurrenceLevelM: null,
            },
            // 💡 不正値は検証で落とす。
            '303031282201020': {
              stationName: '',
              riverName: 42,
              floodDangerLevelM: 'high',
            },
          },
          tm: {
            rvrInfo: [
              {
                rvrCd: '8303030001',
                tmList: {
                  tmStg: [
                    {
                      obsFcd: '303031282201010',
                      stg: 5.5,
                      stgCcd: 0,
                      stgOvlvl: 70,
                      obsTime: '2026/12/12 10:30',
                    },
                    {
                      obsFcd: '303031282201020',
                      stg: 1.0,
                      stgCcd: 0,
                      stgOvlvl: 0,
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
    const events = kawabouAdapter.parse(withMaster);
    expect(events[0]?.metadata).toMatchObject({
      stationName: '上福島（県）',
      riverName: '利根川',
      systemName: '利根川',
      floodDangerLevelM: 5.24,
      evacuationJudgmentLevelM: 3.7,
      floodCautionLevelM: 3.7,
      standbyLevelM: 2.5,
      floodOccurrenceLevelM: null,
      // 🌊 互換DTOが読む thresholds 形も同じ基準水位で載る。
      thresholds: {
        standby: 2.5,
        caution: 3.7,
        refuge: 3.7,
        danger: 5.24,
        flood: null,
      },
    });
    expect(events[1]?.metadata).toMatchObject({
      stationName: null,
      riverName: null,
      floodDangerLevelM: null,
    });
  });

  test('fetch: station master is fetched and bundled for parse', async () => {
    const urls: string[] = [];
    const ctx = ctxWith(url => {
      urls.push(url);
      if (url.endsWith('/tmCrntTime.json'))
        return jsonRes({crntObsTime: '2026/12/12 10:35'});
      if (url.includes('/obslist/idx/rsys/pref/')) {
        const pc = Number(url.match(/pref\/(\d+)\.json/)![1]);
        return jsonRes({rsysInfo: [{rsysCd: pc * 10}]});
      }
      if (url.includes('/obslist/tm/rsyslist/')) {
        return jsonRes({
          rvrInfo: [
            {
              rvrCd: 777001,
              tmList: {
                tmStg: [
                  {
                    obsFcd: 'stg1',
                    stg: 5.5,
                    stgCcd: 0,
                    stgOvlvl: 70,
                    obsTime: '2026/12/12 10:30',
                  },
                ],
              },
            },
          ],
        });
      }
      if (url.includes('/obslist/idx/rsys/rsys/')) {
        return jsonRes({
          rsysNm: '利根川',
          rvrInfo: [{rvrCd: 777001, rvrNm: '利根川'}],
        });
      }
      if (url.includes('/obslist/obs/rvrlist/777001.json')) {
        return jsonRes({
          obsList: {
            obsStg: [
              {
                obsFcd: 'stg1',
                obsNm: '上福島（県）',
                rsrvStg: 2.5,
                warnStg: 3.7,
                spclWarnStg: 3.7,
                dngStg: 5.24,
                fldStg: null,
              },
            ],
          },
        });
      }
      return notFound();
    });
    const {body} = await kawabouAdapter.fetch(ctx);
    expect(urls.some(u => u.includes('/obslist/obs/rvrlist/777001.json'))).toBe(
      true,
    );
    const parsed = kawabouAdapter.parse(body);
    expect(parsed[0]?.metadata).toMatchObject({
      stationName: '上福島（県）',
      riverName: '利根川',
      systemName: '利根川',
      floodDangerLevelM: 5.24,
      evacuationJudgmentLevelM: 3.7,
    });
  });

  test('fetch: no river-system index at all -> SourceFormatError', async () => {
    const ctx = ctxWith(url =>
      url.endsWith('/tmCrntTime.json')
        ? jsonRes({crntObsTime: '2026/12/12 10:35'})
        : notFound(),
    );
    await expect(kawabouAdapter.fetch(ctx)).rejects.toThrow(SourceFormatError);
  });
});

describe('wbgt', () => {
  const csv = [
    'ReportDate,2026/08/01,,,,,,,,',
    'ReportTime,17:00,,,,,,,,',
    'TargetDate1,2026/08/02,,,,,,,,',
    'TargetDate2,2026/08/03,,,,,,,,',
    '府県予報区,府県予報区コード,地方,区域コード,都道府県,都道府県コード,対象日1,対象日2,地点別WBGT',
    '東京都,130000,関東,130010,東京都,13,1,0,東京:33.5/練馬:34.1',
    '大阪府,270000,近畿,270000,大阪府,27,0,3,大阪:35.0',
    '北海道,010000,北海道,016010,北海道,01,0,0,札幌:25.0',
    '沖縄県,470000,沖縄,471010,沖縄県,47,9,9,那覇:30.0',
  ].join('\n');

  test('parse: alert areas only, level names and max WBGT', () => {
    const events = wbgtAdapter.parse(csv);
    // 🕐 レベル0と9（発表時間外）は除外
    expect(events.length).toBe(2);
    expect(events[0]?.kind).toBe('heat');
    expect(events[0]?.title).toBe('熱中症警戒アラート 東京都');
    expect(events[0]?.severity).toBe('low');
    expect(events[0]?.region).toBe('東京都');
    // 💡 旧形式: 秒なし
    expect(events[0]?.occurredAt).toBe('2026-08-01T17:00+09:00');
    expect(events[0]?.metadata?.maxWbgt).toBe(34.1);
    expect(events[1]?.title).toBe('熱中症特別警戒アラート 大阪府');
    expect(events[1]?.severity).toBe('medium');
  });

  test('parse: empty (off-season) -> []; malformed -> SourceFormatError', () => {
    expect(wbgtAdapter.parse('')).toEqual([]);
    expect(wbgtAdapter.parse('  \n')).toEqual([]);
    expect(() => wbgtAdapter.parse('<html>not csv</html>')).toThrow(
      SourceFormatError,
    );
  });

  test('fetch: falls back through candidate issues; none -> empty body', async () => {
    // 📁 2026-08-01 18:00 JST: 当日17:00のファイルはなく、14:00は存在する。
    const ctx = ctxWith(
      url =>
        url.endsWith('alert_20260801_14.csv')
          ? new Response(csv, {status: 200})
          : notFound(),
      new Date('2026-08-01T09:00:00Z'),
    );
    const {body} = await wbgtAdapter.fetch(ctx);
    expect(wbgtAdapter.parse(body).length).toBe(2);

    const offSeason = ctxWith(
      () => notFound(),
      new Date('2026-12-12T01:00:00Z'),
    );
    expect((await wbgtAdapter.fetch(offSeason)).body).toBe('');
  });

  test('fetch: fetched but malformed file -> SourceFormatError', async () => {
    const ctx = ctxWith(
      () => new Response('<html>oops</html>', {status: 200}),
      new Date('2026-08-01T09:00:00Z'),
    );
    await expect(wbgtAdapter.fetch(ctx)).rejects.toThrow(SourceFormatError);
  });
});

describe('tide', () => {
  const bundle = JSON.stringify({
    data_time: '2026-12-12T01:00:00+09:00',
    date_key: '20261212',
    stations: [
      {
        code: 'TK',
        name: '東京',
        lat: 35.65,
        lon: 139.77,
        level4: 210,
        level5: 240,
        obs: {
          station_code: 'TK',
          time: '2026-12-11T15:00:00Z',
          interval: 600,
          tide: [100, 150, 180, null],
          departure: [5, 8, 12, null],
        },
      },
      {
        code: 'XX',
        name: '休止中',
        lat: null,
        lon: null,
        level4: null,
        level5: null,
        obs: {
          station_code: 'XX',
          time: '2026-12-11T15:00:00Z',
          interval: 600,
          tide: [],
          departure: [],
        },
      },
    ],
  });

  test('parse: latest observation, suspended station skipped', () => {
    const events = tideAdapter.parse(bundle);
    expect(events.length).toBe(1);
    expect(events[0]?.kind).toBe('tide');
    expect(events[0]?.title).toBe('潮位観測 東京 180cm');
    expect(events[0]?.severity).toBe('info');
    expect(events[0]?.latitude).toBe(35.65);
    // 💡 日開始15:00Z + 600秒 * idx2 = 15:20Z
    expect(events[0]?.occurredAt).toBe('2026-12-11T15:20:00.000Z');
    expect(events[0]?.metadata?.maxLevelCm).toBe(180);
  });

  test('parse: station code mismatch / bad shape -> SourceFormatError', () => {
    const mismatch = JSON.stringify({
      date_key: '20261212',
      stations: [
        {
          code: 'TK',
          obs: {
            station_code: 'ZZ',
            interval: 600,
            tide: [1],
            departure: [1],
            time: '2026-12-11T15:00:00Z',
          },
        },
      ],
    });
    expect(() => tideAdapter.parse(mismatch)).toThrow(SourceFormatError);
    const badShape = JSON.stringify({
      date_key: '20261212',
      stations: [
        {
          code: 'TK',
          obs: {station_code: 'TK', interval: 0, tide: [1], departure: [1]},
        },
      ],
    });
    expect(() => tideAdapter.parse(badShape)).toThrow(SourceFormatError);
    expect(tideAdapter.parse(JSON.stringify({stations: []}))).toEqual([]);
  });

  test('fetch: time + station master -> per-station obs, failures skipped', async () => {
    const ctx = ctxWith(url => {
      if (url.endsWith('/tide_time.json'))
        return jsonRes({time: '2026-12-12T01:00:00+09:00'});
      if (url.endsWith('/tide_area.json'))
        return jsonRes({
          '1310000': {
            name: '東京都区部',
            class30s: [
              {
                code: '1300100',
                standard: {level4: 210, level5: 240},
                stations: [
                  {
                    code: 'TK',
                    name: '東京',
                    lat: 35.65,
                    lon: 139.77,
                    type: 'phb',
                    typeName: '港湾局',
                    addr: '東京都\n  江東区\n 青海',
                  },
                  {code: 'NG', name: '取得失敗', lat: 0, lon: 0},
                ],
              },
            ],
          },
        });
      if (url.endsWith('/tide_obs_20261212_TK.json'))
        return jsonRes({
          station_code: 'TK',
          time: '2026-12-11T15:00:00Z',
          interval: 600,
          tide: [100],
          departure: [5],
        });
      return notFound();
    });
    const {body} = await tideAdapter.fetch(ctx);
    const events = tideAdapter.parse(body);
    expect(events.length).toBe(1);
    expect(events[0]?.region).toBe('東京');
    // 🌦️ 運営主体・住所・市町村・警報区域をマスタから抽出する。
    expect(events[0]?.metadata).toMatchObject({
      stationName: '東京',
      operatorType: 'phb',
      operatorName: '港湾局',
      address: '東京都 江東区 青海',
      cityCode: '1310000',
      cityName: '東京都区部',
      warningAreaCode: '1300100',
      maxDepartureCm: 5,
    });
  });

  test('fetch: prerequisite failure keeps HTTP classification', async () => {
    const ctx = ctxWith(() => notFound());
    await expect(tideAdapter.fetch(ctx)).rejects.toThrow(SourceHttpError);
  });
});

describe('soramame (noudoAll hourly CSV, verified live 2026-12-12)', () => {
  const header =
    '測定局コード,SO2,NO,NO2,NOX,CO,OX,NMHC,CH4,THC,SPM,PM2.5,SP,WD,WS,TEMP,HUM,測定局名称,住所,問い合わせ先,局種別,地域コード,都道府県コード,市区町村名';
  const csv = [
    header,
    '13101010,0.001,  ,  ,  ,  ,0.019,0.11,2.09,2.20,0.003,42,  ,  ,  ,  ,  ,千代田,千代田区,東京都,一般局,3,13,千代田区',
    '27100010,0.001,  ,  ,  ,  ,0.019,0.11,2.09,2.20,0.003,12,  ,  ,  ,  ,  ,大阪,大阪市,大阪府,一般局,6,27,大阪市',
    '01101010,0.001,  ,  ,  ,  ,0.019,0.11,2.09,2.20,0.003,-,  ,  ,  ,  ,  ,センター,札幌市,札幌市,一般局,1,01,札幌市中央区',
    '22210030,0.001,  ,  ,  ,  ,0.019,0.11,2.09,2.20,0.003,90,  ,  ,  ,  ,  ,富士広見小学校,富士市,静岡県,一般局,4,22,富士市',
  ].join('\n');
  const bundle = JSON.stringify({observed_at: '2026-12-12T04:00:00.000Z', csv});

  test('parse: only PM2.5 >= 35 stations become events, severity by level', () => {
    const events = soramameAdapter.parse(bundle);
    expect(events.length).toBe(2);
    expect(events[0]?.kind).toBe('air-quality');
    expect(events[0]?.title).toBe('PM2.5 千代田 42 µg/m³');
    expect(events[0]?.region).toBe('千代田区');
    expect(events[0]?.severity).toBe('low');
    expect(events[0]?.metadata?.pm25).toBe(42);
    expect(events[0]?.occurredAt).toBe('2026-12-12T04:00:00.000Z');
    // 💡 >= 85
    expect(events[1]?.severity).toBe('high');
  });

  test('parse: validated CSV with none above threshold -> []; HTML -> SourceFormatError', () => {
    const calm = JSON.stringify({
      observed_at: '2026-12-12T04:00:00.000Z',
      csv: [header, csv.split('\n')[2]].join('\n'),
    });
    expect(soramameAdapter.parse(calm)).toEqual([]);
    expect(() =>
      soramameAdapter.parse(JSON.stringify({csv: '<html>そらまめくん</html>'})),
    ).toThrow(SourceFormatError);
  });

  test('fetch: skips missing current hour (SPA HTML) and uses previous hour', async () => {
    const urls: string[] = [];
    const ctx = ctxWith(url => {
      urls.push(url);
      return url.endsWith('/13.csv')
        ? new Response(csv, {
            status: 200,
            headers: {'content-type': 'text/csv'},
          })
        : new Response('<html>spa</html>', {status: 200});
      // 💡 14:13 JST
    }, new Date('2026-12-12T05:13:00Z'));
    const {body} = await soramameAdapter.fetch(ctx);
    expect(urls[0]).toContain('/2026/12/12/14.csv');
    expect(urls[1]).toContain('/2026/12/12/13.csv');
    expect(soramameAdapter.parse(body).length).toBe(2);
  });

  test('fetch: no valid CSV in last 6 hours -> SourceFormatError', async () => {
    const ctx = ctxWith(() => new Response('<html>spa</html>', {status: 200}));
    await expect(soramameAdapter.fetch(ctx)).rejects.toThrow(SourceFormatError);
  });
});

describe('fdma (災害情報一覧 HTML index, verified live 2026-12-12)', () => {
  const html = `<h1>災害情報一覧</h1><ul>
    <li><a href="/disaster/info/items/20261108aichikentoubujishin4.pdf" target="_blank" class="txt-link">令和8年11月08日　愛知県東部を震源とする地震による被害及び消防機関等の対応状況（第4報・R8.11.16更新）<img src="/img/common/icon-pdf.svg" alt=""></a></li>
    <dt><a href="/disaster/info/items/20261108aichikentoubujishin4.pdf" class="txt-link">令和8年11月08日 愛知県東部を震源とする地震による被害及び消防機関等の対応状況（第4報・R8.11.16更新）</a></dt>
    <li><a href="/disaster/info/items/torimatome.pdf" class="txt-link">令和8年08月21日　静岡県静岡市の船舶火災による被害及び 消防機関等の対応状況（第２報）</a></li>
  </ul>`;

  test('parse: deduped report links -> fdma-report events with update date', () => {
    const events = fdmaAdapter.parse(html);
    expect(events.length).toBe(2);
    expect(events[0]?.kind).toBe('fdma-report');
    expect(events[0]?.externalId).toBe('fdma-20261108aichikentoubujishin4');
    expect(events[0]?.title).toContain('愛知県東部を震源とする地震');
    expect(events[0]?.occurredAt).toBe('2026-11-16T00:00:00+09:00');
    expect(events[0]?.metadata?.reportNumber).toBe(4);
    expect(events[0]?.metadata?.pdfUrl).toBe(
      'https://www.fdma.go.jp/disaster/info/items/20261108aichikentoubujishin4.pdf',
    );
    // 💡 更新日なし: 災害発生日にフォールバック。全角の第２報。
    expect(events[1]?.occurredAt).toBe('2026-08-21T00:00:00+09:00');
    expect(events[1]?.metadata?.reportNumber).toBe(2);
  });

  test('fetch: extraction window covers 90 days and up to 24 PDFs', async () => {
    // 💡 60日前更新の報告を含む30件まで届く。
    const entries = Array.from(
      {length: 30},
      (_, i) =>
        `<li><a href="/disaster/info/items/r${i}.pdf">` +
        `令和8年10月13日　試験災害${i}による被害及び消防機関等の対応状況` +
        '（第1報・R8.10.13更新）</a></li>',
    ).join('');
    let pdfFetches = 0;
    const ctx = ctxWith(url => {
      if (url.endsWith('/disaster/info/')) {
        return new Response(`<h1>災害情報一覧</h1><ul>${entries}</ul>`);
      }
      pdfFetches++;
      return notFound();
    }, new Date('2026-12-12T01:00:00Z'));
    await fdmaAdapter.fetch(ctx);
    expect(pdfFetches).toBe(24);
  });

  test('parse: unrecognized page -> SourceFormatError; recognized empty list -> []', () => {
    expect(() => fdmaAdapter.parse('<html>error</html>')).toThrow(
      SourceFormatError,
    );
    expect(fdmaAdapter.parse('<h1>災害情報一覧</h1>')).toEqual([]);
  });
});

describe('adapter metadata (old poll intervals, no credentials)', () => {
  test('poll intervals match the catalogue', () => {
    expect(kawabouAdapter.pollIntervalSec).toBe(600);
    expect(wbgtAdapter.pollIntervalSec).toBe(600);
    expect(tideAdapter.pollIntervalSec).toBe(600);
    expect(soramameAdapter.pollIntervalSec).toBe(3600);
    expect(fdmaAdapter.pollIntervalSec).toBe(3600);
    for (const a of [
      kawabouAdapter,
      wbgtAdapter,
      tideAdapter,
      soramameAdapter,
      fdmaAdapter,
    ]) {
      expect(a.requiresCredential).toBe(false);
    }
  });
});
