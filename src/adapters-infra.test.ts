import {describe, test} from 'node:test';

import {expect} from 'expect';
import {
  evacPortalAdapter,
  evacYahooAdapter,
  powerOutageAdapter,
  telecomOutageAdapter,
  mlitRoadAdapter,
  xroadAdapter,
  xroadLatestTimeCode,
} from './adapters-infra.ts';
import {SourceFormatError} from './adapter.ts';
import type {FetchContext} from './adapter.ts';

function ctx(fetchFn: typeof fetch): FetchContext {
  return {
    fetchFn,
    now: new Date('2026-12-12T03:00:00Z'),
    credentials: {},
    userAgent: 'ATLAS-test',
  };
}

/*
 * 💡 evac-portal
 */

const salesforceEntry = (path: string, at: string, text: string) =>
  `<dl><a href="${path}"><dt>x</dt><dd><p class="day">${at}</p><p>${text}</p></dd></a></dl>`;

function evacBundle(): string {
  const kanagawaList = [
    salesforceEntry(
      '/K_PUB_VF_Detail_Hinan?id=1',
      '2026/12/12 10:00',
      '横浜市 避難情報 発令:大雨',
    ),
    salesforceEntry(
      '/K_PUB_VF_Detail_Hinan?id=2',
      '2026/12/12 09:00',
      '鎌倉市 避難情報 発令:大雨',
    ),
    salesforceEntry(
      '/K_PUB_VF_Detail_Hinan?id=3',
      '2026/12/12 11:00',
      '鎌倉市 避難情報 解除:大雨',
    ),
  ].join('');
  const kanagawaDetail =
    '<h2>横浜市 避難情報 発令:大雨 (2026/12/12 10:00 発表)</h2>' +
    '<p>横浜市中区:避難指示（警戒レベル4）発令 (2026/12/12 10:00) 対象世帯数:100世帯 対象人数:250人<br/>' +
    '横浜市西区:高齢者等避難 発令 (2026/12/12 09:00) 対象世帯数:－ 対象人数:－</p>' +
    '<p>対象世帯数 100</p><p>対象人数 250</p>';
  const miyagiList =
    '<p><span class="ann_date">2026年12月12日 11時00分</span></p>' +
    '<a href="/P_PUB_VF_EvaInfoDetails?id=2">仙台市 避難情報 発令:洪水</a>';
  const miyagiDetail =
    '<h3>仙台市 避難情報 発令:洪水<br/>(2026/12/12 11:00 発表)</h3>' +
    '<dl class="table1"><dt><span class="tag">緊急安全確保</span>仙台市青葉区' +
    '<small><span>緊急安全確保 発令</span>2026年12月12日 11時00分</small></dt>' +
    '<dd>対象世帯数 50世帯 対象人数 120人</dd></dl>' +
    '<p>総対象世帯数 50世帯 総対象人数 120人</p>';
  const naganoList = salesforceEntry(
    '/K_PUB_VF_Detail_Hinan?id=9',
    '2026/12/12 12:00',
    '長野市 避難情報 発令:土砂災害',
  );
  const naganoDetail =
    '<h2>避難情報(2026/12/12 12:00発表)</h2><p>長野市 避難情報 発令:土砂災害</p>' +
    '<table class="listViewTable"><tr><td>長野市篠ノ井</td><td>避難指示</td><td>発令</td>' +
    '<td>2026/12/12 12:00</td><td>30世帯</td><td>70人</td></tr></table>';
  const saitamaAreas: Record<string, string> = {
    saitama: JSON.stringify({
      EvacuationInfo: [
        {
          IssueInfo: {municipality: {code: '112011'}},
          process: {segment: '発令', IssueDatetime: '2026/12/12 10:30'},
        },
        {
          IssueInfo: {municipality: {code: '112020', name: '熊谷市'}},
          process: {segment: '解除', IssueDatetime: '2026/12/12 11:00'},
        },
      ],
    }),
  };
  for (const a of [
    'nanbu',
    'nanseibu',
    'tobu',
    'kenou',
    'kawagoehiki',
    'seibu',
    'tone',
    'hokubu',
    'chichibu',
  ])
    saitamaAreas[a] = '{}';
  return JSON.stringify({
    prefectures: {
      miyagi: {
        status: 'ok',
        lists: [miyagiList],
        details: {
          'https://miyagi-bousai.my.salesforce-sites.com/P_PUB_VF_EvaInfoDetails?id=2':
            miyagiDetail,
        },
      },
      gunma: {
        status: 'ok',
        lists: ['<div class="nullResult">避難発令情報はありません</div>'],
        details: {},
      },
      saitama: {status: 'ok', areas: saitamaAreas},
      chiba: {
        status: 'ok',
        lists: ['<div class="nullResult">避難発令情報はありません</div>'],
        details: {},
      },
      kanagawa: {
        status: 'ok',
        lists: [kanagawaList],
        details: {
          'https://www.bousai.pref.kanagawa.jp/K_PUB_VF_Detail_Hinan?id=1':
            kanagawaDetail,
        },
      },
      nagano: {
        status: 'ok',
        lists: [naganoList],
        details: {
          'https://nagano-pref-bousai.my.salesforce-sites.com/K_PUB_VF_Detail_Hinan?id=9':
            naganoDetail,
        },
      },
    },
  });
}

describe('evac-portal', () => {
  test('6 prefectures: detail A/B/C + Saitama JSON, lifted latest excluded', () => {
    const items = evacPortalAdapter.parse(evacBundle());
    expect(items.length).toBe(4);
    const byCity = new Map(items.map(i => [i.region, i]));
    expect(byCity.get('横浜市')?.title).toBe('避難情報 横浜市 レベル4');
    expect(byCity.get('横浜市')?.severity).toBe('high');
    expect(byCity.get('横浜市')?.occurredAt).toBe('2026-12-12T10:00:00+09:00');
    expect(byCity.get('横浜市')?.metadata?.totalHouseholds).toBe(100);
    expect(byCity.get('仙台市')?.title).toContain('レベル5');
    expect(byCity.get('仙台市')?.severity).toBe('critical');
    expect(byCity.get('長野市')?.title).toContain('レベル4');
    // 🖥️ 埼玉: 名前はコード表から補完、JSON 表示にレベルなし
    expect(byCity.get('川越市')?.title).toBe('避難情報 川越市');
    expect(byCity.get('川越市')?.metadata?.level).toBeNull();
    // 💡 最新発表は解除
    expect(byCity.has('鎌倉市')).toBe(false);
    expect(byCity.has('熊谷市')).toBe(false);
  });
  test('all prefectures empty is a legitimate zero', () => {
    const bundle = JSON.parse(evacBundle());
    for (const slug of ['miyagi', 'gunma', 'chiba', 'kanagawa', 'nagano']) {
      bundle.prefectures[slug] = {
        status: 'ok',
        lists: [
          slug === 'miyagi'
            ? '<html>PUB_VF_PageTemplate HinanList</html>'
            : '<div class="nullResult"></div>',
        ],
        details: {},
      };
    }
    for (const a of Object.keys(bundle.prefectures.saitama.areas)) {
      bundle.prefectures.saitama.areas[a] = '{}';
    }
    expect(evacPortalAdapter.parse(JSON.stringify(bundle))).toEqual([]);
  });
  test('one prefecture format-broken: partial success; all broken: throw', () => {
    const bundle = JSON.parse(evacBundle());
    bundle.prefectures.kanagawa = {
      status: 'ok',
      lists: ['<html>redesigned</html>'],
      details: {},
    };
    const items = evacPortalAdapter.parse(JSON.stringify(bundle));
    expect(items.length).toBe(3);
    const allBad = JSON.stringify({
      prefectures: {
        miyagi: {status: 'error', error: 'x'},
        gunma: {status: 'error', error: 'x'},
        saitama: {status: 'error', error: 'x'},
        chiba: {status: 'error', error: 'x'},
        kanagawa: {status: 'error', error: 'x'},
        nagano: {status: 'error', error: 'x'},
      },
    });
    expect(() => evacPortalAdapter.parse(allBad)).toThrow(SourceFormatError);
  });
});

/*
 * 💡 evac-yahoo
 */

describe('evac-yahoo', () => {
  const page = (prefCode: string, html: string) => ({prefCode, html});
  test('badge levels; shelter-only city excluded', () => {
    const html =
      '<div id="citylist">' +
      '<a href="/evacuation/13/13101/"><span class="area">千代田区</span>' +
      '<span>避難指示</span><span>避難所開設</span></a>' +
      '<a href="/evacuation/13/13102/"><span class="area">中央区</span>' +
      '<span>避難所開設</span></a></div>';
    const items = evacYahooAdapter.parse(
      JSON.stringify({pages: [page('13', html)]}),
    );
    expect(items.length).toBe(1);
    expect(items[0]?.title).toBe('避難情報 千代田区 レベル4');
    expect(items[0]?.metadata?.prefecture).toBe('東京都');
    expect(items[0]?.body).toContain(
      '千代田区に避難指示・避難所開設が発表されています',
    );
    expect(items[0]?.body).not.toContain('badges=');
  });
  test('empty notice is zero; unrecognized page only is a format error', () => {
    expect(
      evacYahooAdapter.parse(
        JSON.stringify({
          pages: [page('13', '<p>現在、避難情報はありません</p>')],
        }),
      ),
    ).toEqual([]);
    expect(() =>
      evacYahooAdapter.parse(
        JSON.stringify({
          pages: [page('13', '<html>???</html>')],
        }),
      ),
    ).toThrow(SourceFormatError);
  });
  test('fetch: per-prefecture failures skipped, all-fail throws', async () => {
    let n = 0;
    const flaky = (async () => {
      n++;
      if (n % 2 === 0) throw new Error('boom');
      return new Response('<p>現在、避難情報はありません</p>');
    }) as unknown as typeof fetch;
    const raw = await evacYahooAdapter.fetch(ctx(flaky));
    expect(evacYahooAdapter.parse(raw.body)).toEqual([]);
    const dead = (async () => {
      throw new Error('down');
    }) as unknown as typeof fetch;
    await expect(evacYahooAdapter.fetch(ctx(dead))).rejects.toThrow(
      SourceFormatError,
    );
  });
});

/*
 * 💡 power-outage
 */

function tepcoXml(): string {
  const areas = Array.from(
    {length: 10},
    (_, i) =>
      `<エリア コード="1310${String(i).padStart(7, '0')}"><名前>区${i}</名前>` +
      `<停電軒数>${i === 0 ? 200 : 0}</停電軒数></エリア>`,
  ).join('');
  return `<東京電力停電情報>${areas}</東京電力停電情報>`;
}

function kyudenFeed() {
  const cities = Array.from(
    {length: 20},
    (_, i) =>
      `<DATA><CITY_ID>${4000 + i}</CITY_ID><CITY_NAME>市${i}</CITY_NAME>` +
      `<BLACKOUT_COUNT>${i === 0 ? '約40戸' : '0'}</BLACKOUT_COUNT></DATA>`,
  ).join('');
  return {
    company: 'kyuden',
    prefCode: '40',
    prefName: '福岡県',
    kyuden: {
      listXml:
        '<RELEASE_DATE>20261212100000</RELEASE_DATE>' +
        '<REGION_ID>01</REGION_ID><REGION_NAME>福岡</REGION_NAME>',
      regionXmls: {'01': cities},
    },
  };
}

function powerBundle(): string {
  const chuden =
    '<h2>市町村別停電戸数の記録 2026年12月12日10時00分現在</h2>' +
    '<h3>愛知県</h3><table class="chikitable">' +
    '<tr><th>市町村別</th><th>地区</th><th>戸数</th></tr>' +
    '<tr><td>名古屋市</td><td>中区</td><td>約500戸</td></tr></table>' +
    ['三重県', '岐阜県', '静岡県', '長野県']
      .map(p => `<h3>${p}</h3><p>広域にわたる停電は発生しておりません</p>`)
      .join('');
  return JSON.stringify({
    fetchedAt: '2026-12-12T03:00:00Z',
    feeds: [
      {company: 'tepco', prefCode: '13', prefName: '東京都', raw: tepcoXml()},
      {
        company: 'tohoku',
        prefCode: '04',
        prefName: '宮城県',
        raw: JSON.stringify({
          details: [
            {code: '04100', name: '仙台市', count: 150},
            {code: '04201', name: '石巻市', count: 0},
          ],
        }),
      },
      {
        company: 'hepco',
        prefCode: '01',
        prefName: '北海道',
        raw:
          '<p>12月12日 10時00分現在</p><table>' +
          '<tr><th>市区町村名</th><th>現在の停電戸数</th><th>現在停電中の住所</th></tr>' +
          '<tr><td>札幌市</td><td>約300戸</td><td>札幌市中央区、札幌市北区</td></tr></table>',
      },
      {
        company: 'hokuriku',
        prefCode: '17',
        prefName: '石川県',
        expectedUnits: 2,
        raw:
          '<p>2026/12/12 10:00&nbsp;現在</p>' +
          '<tr data-href="otj050_1"><td class="marea">金沢市</a></td>' +
          '<td><div class="kosu">約90戸</div></td>' +
          '<tr data-href="otj050_2"><td class="marea">小松市</a></td>' +
          '<td><div class="kosu"></div></td>',
      },
      {company: 'chuden', prefCode: '00', prefName: '中部全域', raw: chuden},
      {
        company: 'kansai',
        prefCode: '00',
        prefName: '関西全域',
        kansai: {
          rootText: JSON.stringify({
            children: [{code: '27', name: '大阪府', number: 80, children: []}],
          }),
          lastModifiedText: JSON.stringify({datetime: '2026-12-12 10:00'}),
          prefTexts: {
            '27': JSON.stringify({
              code: '27',
              name: '大阪府',
              number: 80,
              children: [
                {
                  code: '27100',
                  name: '大阪市',
                  number: 80,
                  children: [
                    {code: '27102', name: '北区', number: 80, children: []},
                  ],
                },
              ],
            }),
          },
          cityTexts: {},
        },
      },
      {
        company: 'chugoku',
        prefCode: '35',
        prefName: '山口県',
        raw:
          '<tr class="js-leanModal p-table-listLink" data-href="x">' +
          '<td>周南市</td><td class="R">約170戸</td></tr>',
      },
      {
        company: 'yonden',
        prefCode: '38',
        prefName: '愛媛県',
        raw:
          '<span class="pubdate">2026年12月12日10時00分</span>' +
          '<div class="teiden_cont detail"><em>停電戸数</em><i>約60戸</i>' +
          '<table><tr><td class="city">松山市</td><td class="town">一番町、二番町</td></tr></table></div>',
      },
      kyudenFeed(),
      {
        company: 'okiden',
        prefCode: '47',
        prefName: '沖縄県',
        raw:
          '<pref_okinawa><result_type>0</result_type>' +
          '<pref_power_cut_house>25</pref_power_cut_house><cmn_disaster_flg>0</cmn_disaster_flg>' +
          '<datetime>2026年12月12日10時00分</datetime>' +
          '<town name="那覇市"><power_cut_house>25</power_cut_house>' +
          '<oaza name="首里"><koaza name="1丁目" k_tdnNum="25"/></oaza></town></pref_okinawa>',
      },
    ],
  });
}

describe('power-outage', () => {
  test('all 10 operators produce municipality events', () => {
    const items = powerOutageAdapter.parse(powerBundle());
    expect(items.length).toBe(10);
    const companies = new Set(items.map(i => i.metadata?.company));
    expect(companies.size).toBe(10);
    const tepco = items.find(i => i.metadata?.company === 'tepco');
    expect(tepco?.title).toContain('東京電力 東京都区0 約200軒');
    const kansai = items.find(i => i.metadata?.company === 'kansai');
    expect(kansai?.title).toContain('関西電力 大阪府大阪市 約80軒');
    expect(kansai?.metadata?.districts).toEqual(['北区']);
    expect(kansai?.occurredAt).toBe('2026-12-12T10:00:00+09:00');
    const okiden = items.find(i => i.metadata?.company === 'okiden');
    expect(okiden?.metadata?.districts).toEqual(['首里1丁目']);
  });
  test('kansai aggregate fallback when per-prefecture file is missing', () => {
    const bundle = JSON.parse(powerBundle());
    bundle.feeds = bundle.feeds.filter(
      (f: {company: string}) => f.company === 'kansai',
    );
    bundle.feeds[0].kansai.prefTexts = {'27': null};
    const items = powerOutageAdapter.parse(JSON.stringify(bundle));
    expect(items.length).toBe(1);
    expect(items[0]?.title).toContain('大阪府 約80軒');
    // 💡 事業者＋地域ごとに安定（active set）。世帯数は同一性ではない。
    expect(items[0]?.externalId).toBe('power-kansai-27-pref');
  });
  test('no-outage pages are a legitimate zero', () => {
    const bundle = JSON.stringify({
      feeds: [
        {
          company: 'hepco',
          prefCode: '01',
          prefName: '北海道',
          raw: '<p>現在、停電は発生しておりません</p>',
        },
        {
          company: 'chugoku',
          prefCode: '35',
          prefName: '山口県',
          raw: '<p>現在発生中の<br>停電はありません。</p>',
        },
        {
          company: 'kansai',
          prefCode: '00',
          prefName: '関西全域',
          kansai: {
            rootText: '{}',
            lastModifiedText: null,
            prefTexts: {},
            cityTexts: {},
          },
        },
      ],
    });
    expect(powerOutageAdapter.parse(bundle)).toEqual([]);
  });
  test('broken scope skipped; all scopes broken throws', () => {
    const bundle = JSON.parse(powerBundle());
    bundle.feeds.find((f: {company: string}) => f.company === 'hepco').raw =
      '<html>???</html>';
    expect(powerOutageAdapter.parse(JSON.stringify(bundle)).length).toBe(9);
    const allBad = JSON.stringify({
      feeds: [
        {
          company: 'hepco',
          prefCode: '01',
          prefName: '北海道',
          raw: '<html>???</html>',
        },
        {
          company: 'chugoku',
          prefCode: '35',
          prefName: '山口県',
          raw: '<html>???</html>',
        },
      ],
    });
    expect(() => powerOutageAdapter.parse(allBad)).toThrow(SourceFormatError);
  });
  test('fetch: all operators down throws', async () => {
    const dead = (async () => {
      throw new Error('down');
    }) as unknown as typeof fetch;
    await expect(powerOutageAdapter.fetch(ctx(dead))).rejects.toThrow(
      SourceFormatError,
    );
  });
});

/*
 * 💡 telecom / xroad
 */

describe('telecom-outage (通信状況 table, verified live 2026-12-12)', () => {
  const row = (
    area: string,
    icon: string,
    status: string,
    alt: string,
    remarks = '',
  ) =>
    `<tr class="table-common__tr"><th headers="cell-name" class="table-common__th--bgcolor-03">${area}</th>` +
    '<td headers="cell-status" class="table-common__td--bgcolor-03">' +
    `<img src="/images_osp/info/status/${icon}" data-status="${status}" alt="${alt}" class="img-common__image"></td>` +
    `<td headers="cell-remarks" class="s-ta-l table-common__td--bgcolor-03">${remarks}</td></tr>`;
  const prefs = [
    '北海道',
    '青森県',
    '岩手県',
    '宮城県',
    '秋田県',
    '山形県',
    '福島県',
    '茨城県',
    '栃木県',
    '群馬県',
    '埼玉県',
    '千葉県',
    '東京都',
    '神奈川県',
    '新潟県',
    '山梨県',
    '長野県',
    '愛知県',
    '静岡県',
    '岐阜県',
    '三重県',
    '富山県',
    '石川県',
    '福井県',
    '滋賀県',
    '京都府',
    '大阪府',
    '兵庫県',
    '奈良県',
    '和歌山県',
    '鳥取県',
    '島根県',
    '岡山県',
    '広島県',
    '山口県',
    '徳島県',
    '香川県',
    '愛媛県',
    '高知県',
    '福岡県',
    '佐賀県',
    '長崎県',
    '熊本県',
    '大分県',
    '宮崎県',
    '鹿児島県',
    '沖縄県',
  ];
  const page = (overrides: Record<string, string> = {}) =>
    '<h1>携帯電話サービスの通信状況（地域別）</h1><table><tbody>' +
    row('全国', 'img_good.png', '0', '正常') +
    prefs
      .map(p => overrides[p] ?? row(p, 'img_good.png', '0', '正常'))
      .join('') +
    '</tbody></table>';

  test('all-normal page (incl. remarks on a normal row) is zero events', () => {
    const html = page({
      石川県: row(
        '石川県',
        'img_good.png',
        '0',
        '正常',
        '大雨の影響により応急復旧を完了しております。',
      ),
    });
    expect(telecomOutageAdapter.parse(html)).toEqual([]);
  });

  test('non-normal rows become events with legend labels and severity', () => {
    const html = page({
      岐阜県: row(
        '岐阜県',
        'img_bad.png',
        '3',
        'ご利用いただけない状況',
        '岐阜県高山市の一部でご利用できない状況です。',
      ),
      東京都: row('東京都', 'img_nogood_1.png', '2', 'ご利用しづらい状況'),
    });
    const items = telecomOutageAdapter.parse(html);
    expect(items.length).toBe(2);
    const gifu = items.find(i => i.region === '岐阜県');
    expect(gifu?.kind).toBe('telecom-outage');
    expect(gifu?.title).toBe(
      '通信障害 NTTドコモ 岐阜県 ご利用いただけない状況',
    );
    expect(gifu?.severity).toBe('medium');
    expect(gifu?.body).toContain('高山市');
    expect(items.find(i => i.region === '東京都')?.severity).toBe('low');
    // 💡 a2s互換の契約フィールド。
    expect(gifu?.metadata).toMatchObject({
      carrier: 'docomo',
      carrierName: 'NTTドコモ',
      status: 'down',
      areas: [{name: '岐阜県', status: 'down'}],
      scopeKey: 'carrier:docomo',
    });
  });

  test('softbank/rakuten notices: active only, carrier enum, partial coverage', () => {
    const bundle = JSON.stringify({
      docomoHtml: null,
      softbankHtml:
        '<a href="/mobile/info/personal/important/20261121-01/">' +
        '天候不良の影響により、携帯電話サービスがご利用できない状況について</a>' +
        '<a href="/mobile/info/personal/important/20261120-01/">' +
        '【復旧】携帯電話サービスがご利用できない状況について</a>' +
        '<a href="/mobile/info/personal/important/20261119-01/">' +
        'ネットワークメンテナンスのお知らせ</a>',
      rakutenHtmls: [
        '<a href="/information/failure/3143/">' +
          '【東京都】通信サービスがご利用しづらい状況について</a>' +
          '<a href="/information/failure/3142/">' +
          '【復旧】【大阪府】通信サービスがご利用できない状況について</a>',
      ],
      rakutenComplete: false,
      carrierErrors: {docomo: 'HTTP 500'},
    });
    const {events, coverage} = telecomOutageAdapter.parseActiveSet!(bundle);
    expect(events.map(e => e.externalId)).toEqual([
      'telecom-softbank-20261121-01',
      'telecom-rakuten-3143',
    ]);
    expect(events[0]?.metadata).toMatchObject({
      carrier: 'softbank',
      carrierName: 'ソフトバンク',
      status: 'down',
      reportedAt: '2026-11-21',
      scopeKey: 'carrier:softbank',
    });
    expect(events[1]?.metadata).toMatchObject({
      carrier: 'rakuten',
      carrierName: '楽天モバイル',
      status: 'degraded',
      areas: [{name: '東京都', status: 'degraded'}],
    });
    // 🚨 Docomo は失敗し Rakuten は部分取得だったため、対象になるのは
    // SoftBank スコープのみ。その他は閉じてはならない。失敗した
    // Docomo は不明として partialErrors に記録される。
    expect(coverage?.scopes).toEqual(['carrier:softbank']);
    expect(coverage?.complete).toBe(false);
    expect(coverage?.partialErrors?.join(' ')).toContain('NTTドコモ');
  });

  test('softbank official JSON: recovered filtered, empty is all-clear', () => {
    const json = (items: unknown[], total = items.length) =>
      JSON.stringify({
        total_count: total,
        data: items.length ? [{month: '202611', list: items}] : [],
        year: [{year: '2026', display_year: '2026年'}],
      });
    const bundle = (softbankJson: string) =>
      JSON.stringify({
        docomoHtml: null,
        softbankJson,
        rakutenHtmls: [],
        rakutenComplete: false,
        carrierErrors: {},
      });
    const active = telecomOutageAdapter.parseActiveSet!(
      bundle(
        json([
          {
            title:
              '天候不良の影響により、携帯電話サービスがご利用できない状況について',
            url: '/mobile/info/personal/important/20261121-01/',
            date: '20261121',
            display_date: '2026年11月21日',
          },
          {
            title: '【復旧】携帯電話サービスがご利用できない状況について',
            url: '/mobile/info/personal/important/20261120-01/',
            date: '20261120',
            display_date: '2026年11月20日',
          },
        ]),
      ),
    );
    expect(active.events.map(e => e.externalId)).toEqual([
      'telecom-softbank-20261121-01',
    ]);
    expect(active.coverage?.scopes).toEqual(['carrier:softbank']);
    // 💡 掲載なし（total_count 0）は正常な全件なし。
    const empty = telecomOutageAdapter.parseActiveSet!(bundle(json([])));
    expect(empty.events).toEqual([]);
    expect(empty.coverage?.scopes).toEqual(['carrier:softbank']);
    // 🚨 data null（language 不一致等）は不明で、全滅なら例外。
    expect(() =>
      telecomOutageAdapter.parse(
        bundle(
          JSON.stringify({
            total_count: 0,
            data: null,
            year: null,
          }),
        ),
      ),
    ).toThrow(SourceFormatError);
  });

  test('carrier format failure is isolated: other carriers still flow', () => {
    // 🖼️ ソフトバンク一覧が JS 描画シェル（詳細リンク0件）でも、
    // ドコモ・楽天まで捨ててはならない。読めない事業者は
    // スコープ外＋partialErrors 記録に留める。
    const bundle = JSON.stringify({
      docomoHtml: page({
        岐阜県: row('岐阜県', 'img_bad.png', '3', 'ご利用いただけない状況'),
      }),
      softbankHtml: '<html>js shell, no detail links</html>',
      rakutenHtmls: [
        '<a href="/information/failure/3143/">' +
          '【東京都】通信サービスがご利用しづらい状況について</a>',
      ],
      rakutenComplete: true,
      carrierErrors: {},
    });
    const {events, coverage} = telecomOutageAdapter.parseActiveSet!(bundle);
    expect(events.map(e => e.metadata?.carrier).sort()).toEqual([
      'docomo',
      'rakuten',
    ]);
    expect(coverage?.scopes?.sort()).toEqual([
      'carrier:docomo',
      'carrier:rakuten',
    ]);
    expect(coverage?.complete).toBe(false);
    expect(coverage?.partialErrors?.join(' ')).toContain('ソフトバンク');
  });

  test('notice list without detail links is unknown, not all-clear', () => {
    const bundle = JSON.stringify({
      docomoHtml: null,
      softbankHtml: '<html>js shell</html>',
      rakutenHtmls: [],
      rakutenComplete: false,
      carrierErrors: {},
    });
    expect(() => telecomOutageAdapter.parse(bundle)).toThrow(SourceFormatError);
  });

  test('unrecognized or truncated page throws, never reads as all-clear', () => {
    expect(() => telecomOutageAdapter.parse('<html>error</html>')).toThrow(
      SourceFormatError,
    );
    expect(() =>
      telecomOutageAdapter.parse(
        '<h1>携帯電話サービスの通信状況（地域別）</h1>',
      ),
    ).toThrow(SourceFormatError);
  });
});

describe('xroad', () => {
  test('valid WFS features validate and generate no events', () => {
    const raw = JSON.stringify({
      features: [
        {
          properties: {常時観測点コード: '123'},
          geometry: {coordinates: [139.7, 35.6]},
        },
      ],
    });
    expect(xroadAdapter.parse(raw)).toEqual([]);
  });
  test('missing/empty features is a format error', () => {
    expect(() => xroadAdapter.parse('{}')).toThrow(SourceFormatError);
    expect(() => xroadAdapter.parse(JSON.stringify({features: []}))).toThrow(
      SourceFormatError,
    );
  });
  test('time code is JST, 5-minute steps, lag-adjusted', () => {
    // 💡 2026-12-12T03:07Z = 12:07 JST。30分引くと11:37 -> 11:35
    expect(xroadLatestTimeCode(new Date('2026-12-12T03:07:00Z'))).toBe(
      202612121135,
    );
  });
});

/*
 * 💡 mlit-road
 */

describe('mlit-road', () => {
  const closurePage =
    '<tbody id="kokudoTable13">' +
    '<tr class="roadClosed"><td class="smt_ud2">国道1号</td>' +
    '<td class="smt_ud3">始：品川区</td><td class="smt_ud4">終：大田区</td>' +
    '<td class="smt_ud5">2026/12/12</td><td class="smt_ud6">10:00</td>' +
    '<td class="smt_ud8">大雨</td><td><a href="tukoKiseiDetail">詳細</a></td></tr>' +
    '<tr class="noRoadClosed"><td>通行止めはありません</td></tr></tbody>';
  const rss =
    '<rss><channel>' +
    '<item><title>東名高速 通行止のお知らせ</title><link>https://example.invalid/1</link>' +
    '<description>区間</description><pubDate>Sat, 12 Dec 2026 01:00:00 GMT</pubDate></item>' +
    '<item><title>通行止解除のお知らせ</title><link>https://example.invalid/2</link></item>' +
    '</channel></rss>';

  test('MLIT table + NEXCO RSS; lifting notice excluded', () => {
    const items = mlitRoadAdapter.parse(
      JSON.stringify({
        pages: [{region: '83', html: closurePage}],
        rss,
      }),
    );
    expect(items.length).toBe(2);
    expect(items[0]?.title).toBe('国道1号 品川区～大田区 通行止（大雨）');
    expect(items[0]?.region).toBe('東京都');
    expect(items[0]?.occurredAt).toBe('2026-12-12T10:00:00+09:00');
    expect(items[1]?.region).toBe('NEXCO東日本');
    expect(items[1]?.occurredAt).toBe('2026-12-12T01:00:00.000Z');
  });
  test('no closures is a legitimate zero', () => {
    const empty =
      '<tbody id="kokudoTable13">' +
      '<tr class="noRoadClosed"><td>通行止めはありません</td></tr></tbody>';
    expect(
      mlitRoadAdapter.parse(
        JSON.stringify({
          pages: [{region: '83', html: empty}],
          rss: null,
        }),
      ),
    ).toEqual([]);
  });
  test('unrecognized pages throw instead of reading as all-clear', () => {
    expect(() =>
      mlitRoadAdapter.parse(
        JSON.stringify({
          pages: [{region: '83', html: '<html>redesigned</html>'}],
          rss: null,
        }),
      ),
    ).toThrow(SourceFormatError);
  });

  // 🚗 実ページの2行1組構造（1行目: 種別・路線名・始点・開始日・
  // 解除予定日・規制延長・原因、2行目: 終点・開始時刻・解除予定時刻）。
  const realisticPage =
    '<tbody id="todofukenTable01">' +
    '<tr class="roadClosed"><td id="tukoKiseiDetailabc" class="smt_ud1 ">' +
    '<div>通行止</div></td>' +
    '<td class="smt_ud2"><span class="strFull">道道3号 札幌夕張線</span></td>' +
    '<td class="smt_ud3">始：栗山町字大井分</td>' +
    '<td class="smt_ud5">2026/09/03</td><td class="smt_ud5">2026/12/25</td>' +
    '<td class="smt_ud7">0.85(km)</td><td class="smt_ud8">その他</td></tr>' +
    '<tr class="roadClosed"><td class="smt_ud4">終：栗山町字旭台</td>' +
    '<td class="smt_ud6">09:00</td><td class="smt_ud6">17:00</td>' +
    '<td class="smt_ud9"></td></tr></tbody>';

  test('MLIT structured road metadata (real list shape)', () => {
    const [item] = mlitRoadAdapter.parse(
      JSON.stringify({pages: [{region: '81', html: realisticPage}], rss: null}),
    );
    expect(item?.metadata).toMatchObject({
      prefecture: '北海道',
      roadName: '道道3号 札幌夕張線',
      roadSection: '栗山町字大井分～栗山町字旭台',
      roadSectionStart: '栗山町字大井分',
      roadSectionEnd: '栗山町字旭台',
      roadCause: 'その他',
      // 💡 方向は一覧に無い（詳細ページのみ）ため null。
      roadDirection: null,
      roadRestrictionType: '通行止',
      roadCategory: '都道府県道',
      // 📏 規制延長は km 表記そのまま（換算なし、渋滞長ではない）。
      roadSectionLengthKm: 0.85,
      restrictionStartedAt: '2026-09-03T09:00:00+09:00',
      restrictionScheduledEndAt: '2026-12-25T17:00:00+09:00',
      section: '栗山町字大井分～栗山町字旭台',
      cause: 'その他',
      source: 'mlit',
      scopeKey: 'mlit:81',
    });
    // 💡 渋滞長・速度は元データに無いためキー自体を作らない。
    expect(item?.metadata).not.toHaveProperty('congestionLengthKm');
    expect(item?.metadata).not.toHaveProperty('averageSpeedKmh');
  });

  test('MLIT undecided end / unreadable length / unknown type stay null', () => {
    const page = realisticPage
      .replace('2026/12/25', '--/--/--')
      .replace('0.85(km)', '不明')
      .replace('<div>通行止</div>', '<div>何らかの規制</div>');
    const [item] = mlitRoadAdapter.parse(
      JSON.stringify({pages: [{region: '81', html: page}], rss: null}),
    );
    expect(item?.metadata?.restrictionScheduledEndAt).toBeNull();
    expect(item?.metadata?.roadSectionLengthKm).toBeNull();
    expect(item?.metadata?.roadRestrictionType).toBeNull();
    // 🕐 解除予定が開始より前になる値は信用しない。
    const backwards = realisticPage.replace('2026/12/25', '2026/09/01');
    const [item2] = mlitRoadAdapter.parse(
      JSON.stringify({pages: [{region: '81', html: backwards}], rss: null}),
    );
    expect(item2?.metadata?.restrictionScheduledEndAt).toBeNull();
  });

  test('NEXCO title fields extracted only when explicitly stated', () => {
    const item = (title: string, id: number) =>
      `<item><title>${title}</title>` +
      `<link>https://example.invalid/${id}</link>` +
      '<pubDate>Mon, 21 Dec 2026 15:42:53 +0900</pubDate></item>';
    const rssTitles =
      '<rss><channel>' +
      item(
        '【E48】山形自動車道　上り線　月山IC⇒西川IC　緊急通行止めのお知らせ',
        1,
      ) +
      item(
        '【C4】首都圏中央連絡自動車道（内・外回り）茂原北IC⇔茂原長南IC間　事故捜査に伴う夜間通行止めのお知らせ',
        2,
      ) +
      item('大雪による通行止めのお知らせ（12月3日18時00分発表）', 3) +
      item(
        '【C4】首都圏中央連絡自動車道　桶川北本IC・入口（内回り）ランプ　および出口（外回り）ランプ閉鎖のお知らせ',
        4,
      ) +
      item(
        '【E6】常磐自動車道 下り線 日立南太田IC⇒日立北IC 緊急夜間通行止めのお知らせ ～舗装補修工事を行います～',
        5,
      ) +
      '</channel></rss>';
    const items = mlitRoadAdapter.parse(
      JSON.stringify({pages: [], rss: rssTitles}),
    );
    expect(items.length).toBe(5);
    expect(items[0]?.metadata).toMatchObject({
      roadName: '山形自動車道',
      roadSection: '月山IC～西川IC',
      roadSectionStart: '月山IC',
      roadSectionEnd: '西川IC',
      roadCause: null,
      roadDirection: '上り線',
      roadRestrictionType: '緊急通行止め',
      roadCategory: null,
      roadSectionLengthKm: null,
      restrictionStartedAt: null,
      restrictionScheduledEndAt: null,
      section: '月山IC～西川IC',
      cause: null,
      source: 'nexco-east',
    });
    expect(items[1]?.metadata).toMatchObject({
      roadName: '首都圏中央連絡自動車道',
      roadSection: '茂原北IC～茂原長南IC',
      roadCause: '事故捜査',
      roadDirection: '内・外回り',
      roadRestrictionType: '夜間通行止め',
    });
    // 💡 路線名・区間が題名に無いものは null のまま（推測しない）。
    expect(items[2]?.metadata).toMatchObject({
      roadName: null,
      roadSection: null,
      roadCause: '大雪',
      roadDirection: null,
      roadRestrictionType: '通行止め',
    });
    expect(items[3]?.metadata).toMatchObject({
      roadName: '首都圏中央連絡自動車道',
      roadSection: null,
      roadDirection: '内外回り',
      roadRestrictionType: 'ランプ閉鎖',
    });
    expect(items[4]?.metadata).toMatchObject({
      roadName: '常磐自動車道',
      roadSection: '日立南太田IC～日立北IC',
      roadCause: '舗装補修工事',
      roadDirection: '下り線',
    });
    expect(items[0]?.metadata).not.toHaveProperty('congestionLengthKm');
    expect(items[0]?.metadata).not.toHaveProperty('averageSpeedKmh');
  });
});
