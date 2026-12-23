import {describe, test} from 'node:test';

import {expect} from 'expect';
import {
  applyJmaDetail,
  parseJmaCoordinate,
  parseJmaDetail,
  validateJmaDetail,
} from './jma-detail.ts';
import {jmaXmlAdapter, parseWolfx} from './adapters.ts';
import {parseDmdssMessage} from './dmdss.ts';
import {kawabouAdapter} from './adapters-env.ts';

const VOLCANO_XML = `<Report><Head><Title>降灰予報（定時）</Title>
<Headline><Text>現在、桜島は噴火警戒レベル３（入山規制）です。桜島で噴火が発生した場合には、火口から北方向に降灰が予想されます。</Text></Headline></Head>
<Body><VolcanoInfo><Item><Kind><Name>降灰予報（定時）</Name></Kind>
<Areas><Area><Name>桜島</Name><Coordinate>+3134.80+13039.60+1117/</Coordinate></Area></Areas></Item>
</VolcanoInfo></Body></Report>`;

// 🌋 降灰予報（定時）の実電文（2026-12-14 02:00 JST 阿蘇山、
// VFVO53）を構造そのままに縮めたもの。対象市町村は実物の15件、
// 時間帯は先頭2窓（方向・距離・噴石は実値、ポリゴンは先頭部分）。
// 先頭項目「降灰予報（定時）」の Areas は codeType="火山名" で
// 火山名そのものを持つ。
const ASO_AREAS = [
  '熊本県八代市',
  '熊本県阿蘇市',
  '熊本県美里町',
  '熊本県産山村',
  '熊本県高森町',
  '熊本県南阿蘇村',
  '熊本県山都町',
  '大分県竹田市',
  '宮崎県延岡市',
  '宮崎県諸塚村',
  '宮崎県椎葉村',
  '宮崎県美郷町',
  '宮崎県高千穂町',
  '宮崎県日之影町',
  '宮崎県五ヶ瀬町',
];
const areaXml = (names: string[]): string =>
  names.map(n => `<Area><Name>${n}</Name></Area>`).join('');
const ASHFALL_XML = `<Report><Head><Title>火山名　阿蘇山　降灰予報（定時）</Title>
<Headline><Text>現在、阿蘇山は噴火警戒レベル２（火口周辺規制）です。</Text>
<Information type="降灰予報（対象火山）"><Item><Kind><Name>降灰予報（定時）</Name><Code>06</Code></Kind>
<Areas codeType="火山名"><Area><Name>阿蘇山</Name><Code>503</Code></Area></Areas></Item></Information>
<Information type="降灰予報（対象市町村等）"><Item><Kind><Name>降灰</Name><Code>70</Code></Kind>
<Areas codeType="気象・地震・火山情報／市町村等">${areaXml(ASO_AREAS)}</Areas></Item>
<Item><Kind><Name>小さな噴石の落下</Name><Code>75</Code></Kind>
<Areas codeType="気象・地震・火山情報／市町村等">${areaXml(['熊本県阿蘇市', '熊本県高森町', '熊本県南阿蘇村'])}</Areas></Item>
</Information></Headline></Head>
<Body><VolcanoInfo type="降灰予報（対象火山）"><Item><Kind><Name>降灰予報（定時）</Name><Code>06</Code></Kind>
<Areas codeType="火山名"><Area><Name>阿蘇山</Name><Code>503</Code><Coordinate>+3253.07+13106.23+1592/</Coordinate></Area></Areas></Item></VolcanoInfo>
<AshInfos type="降灰予報（定時）">
<AshInfo type="予報　３時間後"><StartTime>2026-12-14T03:00:00+09:00</StartTime><EndTime>2026-12-14T06:00:00+09:00</EndTime>
<Item><Kind><Name>降灰</Name><Code>70</Code><Property>
<Polygon type="位置（度）">+32.9636+131.2400/+32.9672+131.2600/+32.9691+131.2800/+32.9636+131.2400/</Polygon>
<Polygon type="位置（度）">+32.5000+131.5000/+32.5100+131.5100/+32.5000+131.5000/</Polygon>
<PlumeDirection type="降灰の方向" unit="漢字" description="南">南</PlumeDirection>
<Distance type="降灰の到達距離" unit="km">20</Distance></Property></Kind>
<Areas codeType="気象・地震・火山情報／市町村等">${areaXml(['熊本県阿蘇市', '熊本県産山村', '熊本県高森町', '熊本県南阿蘇村', '熊本県山都町', '大分県竹田市'])}</Areas></Item>
<Item><Kind><Name>小さな噴石の落下</Name><Code>75</Code><Property>
<Size type="小さな噴石の大きさ" unit="cm">1</Size>
<Polygon type="位置（度）">+32.9011+131.1000/+32.8800+131.1163/+32.9011+131.1000/</Polygon>
<PlumeDirection type="小さな噴石の落下方向" unit="漢字" description="東">東</PlumeDirection>
<Distance type="小さな噴石の到達距離" unit="km">2</Distance></Property></Kind>
<Areas codeType="気象・地震・火山情報／市町村等">${areaXml(['熊本県阿蘇市', '熊本県高森町', '熊本県南阿蘇村'])}</Areas></Item>
</AshInfo>
<AshInfo type="予報　６時間後"><StartTime>2026-12-14T06:00:00+09:00</StartTime><EndTime>2026-12-14T09:00:00+09:00</EndTime>
<Item><Kind><Name>降灰</Name><Code>70</Code><Property>
<Polygon type="位置（度）">+32.9193+131.0800/+32.9190+131.1000/+32.9000+131.1190/+32.9193+131.0800/</Polygon>
<PlumeDirection type="降灰の方向" unit="漢字" description="南東">南東</PlumeDirection>
<Distance type="降灰の到達距離" unit="km">40</Distance></Property></Kind>
<Areas codeType="気象・地震・火山情報／市町村等">${areaXml(['熊本県阿蘇市', '熊本県高森町'])}</Areas></Item>
<Item><Kind><Name>小さな噴石の落下</Name><Code>75</Code><Property>
<Size type="小さな噴石の大きさ" unit="cm">1</Size>
<Distance type="小さな噴石の到達距離" unit="km">3</Distance></Property></Kind>
<Areas codeType="気象・地震・火山情報／市町村等">${areaXml(['熊本県阿蘇市'])}</Areas></Item>
</AshInfo>
</AshInfos></Body></Report>`;

const WARNING_XML = `<Report><Head><Title>気象特別警報・警報・注意報</Title>
<Headline><Text>石川県では、高波に注意してください。</Text></Headline></Head>
<Body><Warning><Item><Kind><Name>波浪警報</Name><Status>継続</Status></Kind>
<Areas><Area><Name>加賀</Name></Area><Area><Name>能登</Name></Area></Areas></Item>
<Item><Kind><Name>雷注意報</Name></Kind>
<Areas><Area><Name>石川県</Name></Area></Areas></Item></Warning></Body></Report>`;

const FORECAST_XML = `<Report><Head><Title>府県天気予報（Ｒ１）</Title></Head>
<Body><MeteorologicalInfos><MeteorologicalInfo><Item>
<Kind><Name>今夜</Name></Kind><Areas><Area><Name>中部</Name></Area></Areas>
<Weather>晴れ</Weather><Temperature>10</Temperature></Item>
<Item><Kind><Name>明日</Name></Kind><Weather>くもり後雨</Weather>
<Temperature>16</Temperature></Item></MeteorologicalInfo></MeteorologicalInfos></Body></Report>`;

describe('jma detail XML', () => {
  test('volcano: level, name, coordinate structured', () => {
    const d = parseJmaDetail(VOLCANO_XML);
    expect(d.volcanoLevel).toBe(3);
    expect(d.volcanoLevelLabel).toBe('入山規制');
    expect(d.latitude).toBeCloseTo(31.58, 2);
    expect(d.longitude).toBeCloseTo(130.66, 2);
    const e = applyJmaDetail(
      {
        sourceId: 'jma-xml',
        kind: 'volcano',
        title: '降灰予報（定時） 桜島',
        region: '桜島',
        body: null,
      },
      d,
    );
    expect(e.metadata?.level).toBe(3);
    expect(e.metadata?.volcanoLevel).toBe(3);
    expect(e.latitude).toBeCloseTo(31.58, 2);
    expect(e.body).toContain('降灰が予想されます');
  });

  test('dmdss volcano telegram carries the same detail metadata', () => {
    // 🌋 同じ電文でも経路で metadata キーが変わらないこと。
    const [e] = parseDmdssMessage(
      JSON.stringify({
        type: 'data',
        classification: 'telegram.volcano',
        head: {
          type: 'VFVO53',
          author: '鹿児島地方気象台',
          time: '2026-12-14T02:00:00+09:00',
        },
        body: VOLCANO_XML,
      }),
    );
    expect(e?.kind).toBe('volcano');
    expect(e?.metadata?.volcanoLevel).toBe(3);
    expect(e?.metadata?.level).toBe(3);
    expect(e?.metadata?.volcanoLevelLabel).toBe('入山規制');
  });

  test('ashfall: windows, ejecta max, volcano name excluded, all areas kept', () => {
    const d = parseJmaDetail(ASHFALL_XML);
    expect(d.volcanoName).toBe('阿蘇山');
    // 🌋 火山名は対象市町村に混入せず、15件全件が残る。
    expect(d.areas).toEqual(ASO_AREAS);
    expect(d.ashfall?.windows).toHaveLength(2);
    const [first, second] = d.ashfall!.windows;
    expect(first?.startTime).toBe('2026-12-14T03:00:00+09:00');
    expect(first?.endTime).toBe('2026-12-14T06:00:00+09:00');
    expect(first?.direction).toBe('南');
    expect(first?.distanceKm).toBe(20);
    // 💡 複数ポリゴンは最大の主範囲だけを保持する。
    expect(first?.polygon).toHaveLength(4);
    expect(first?.polygon[0]).toEqual({lat: 32.9636, lon: 131.24});
    expect(first?.areas).toHaveLength(6);
    expect(second?.direction).toBe('南東');
    expect(second?.distanceKm).toBe(40);
    // 🕐 噴石は全時間帯の最大（2km と 3km → 3km）。
    expect(d.ashfall?.ejectaDistanceKm).toBe(3);
    expect(d.ashfall?.ejectaSizeCm).toBe(1);
    const e = applyJmaDetail(
      {
        sourceId: 'jma-xml',
        kind: 'volcano',
        title: '降灰予報（定時） 阿蘇山',
        region: '阿蘇山',
        body: null,
      },
      d,
    );
    expect(e.metadata?.detailAreas).toEqual(ASO_AREAS);
    expect((e.metadata?.ashfall as {windows: unknown[]}).windows).toHaveLength(
      2,
    );
    // ✅ 再処理経路（JSON 往復＋検証）でも ashfall と全件が残る。
    const roundTripped = validateJmaDetail(JSON.parse(JSON.stringify(d)));
    expect(roundTripped?.areas).toEqual(ASO_AREAS);
    expect(roundTripped?.ashfall?.windows).toHaveLength(2);
    expect(roundTripped?.ashfall?.ejectaDistanceKm).toBe(3);
    // 💡 形の崩れた ashfall は落とし、詳細自体は残す。
    const corrupted = validateJmaDetail({
      ...JSON.parse(JSON.stringify(d)),
      ashfall: {windows: [{startTime: 'x'}], ejectaDistanceKm: 'far'},
    });
    expect(corrupted?.ashfall).toBeNull();
    expect(corrupted?.areas).toEqual(ASO_AREAS);
  });

  test('non-volcano areas keep the 12-item cap', () => {
    const names = Array.from({length: 20}, (_, i) => `地域${i + 1}`);
    const xml =
      '<Report><Body><Warning><Item><Kind><Name>大雨警報</Name></Kind>' +
      `<Areas>${areaXml(names)}</Areas></Item></Warning></Body></Report>`;
    expect(parseJmaDetail(xml).areas).toHaveLength(12);
    expect(parseJmaDetail(xml).ashfall).toBeNull();
  });

  test('warning: phenomena and areas, time-range kinds excluded', () => {
    const d = parseJmaDetail(WARNING_XML);
    expect(d.phenomena).toEqual(['波浪警報', '雷注意報']);
    expect(d.areas).toEqual(['加賀', '能登', '石川県']);
    const e = applyJmaDetail(
      {
        sourceId: 'jma-xml',
        kind: 'warning',
        title: '石川県気象警報・注意報',
        region: '石川県',
        body: '石川県では、高波に注意してください。',
      },
      d,
    );
    expect(e.body).toContain('発表中：波浪警報・雷注意報');
    expect(e.metadata?.phenomena).toEqual(['波浪警報', '雷注意報']);
  });

  test('forecast: weather sequence and temperature range', () => {
    const d = parseJmaDetail(FORECAST_XML);
    expect(d.phenomena).toEqual([]);
    expect(d.weather).toEqual(['晴れ', 'くもり後雨']);
    expect(d.tempMin).toBe(10);
    expect(d.tempMax).toBe(16);
    const e = applyJmaDetail(
      {
        sourceId: 'jma-xml',
        kind: 'forecast',
        title: '静岡県府県天気予報',
        region: '静岡県',
        body: null,
      },
      d,
    );
    expect(e.body).toContain('天気：晴れ → くもり後雨');
    expect(e.body).toContain('気温は10度から16度です');
  });

  test('outlook: possibility ranks, and explicit none', () => {
    const xml =
      '<Report><Body><Item><Kind><Property>' +
      '<Type>雨の警報級の可能性</Type><PossibilityRankOfWarningPart>' +
      '<jmx_eb:PossibilityRankOfWarning refID="1" type="雨の警報級の可能性" condition="[中]"/>' +
      '<jmx_eb:PossibilityRankOfWarning refID="2" type="雪の警報級の可能性" condition="値なし"/>' +
      '</PossibilityRankOfWarningPart></Property></Kind></Item></Body></Report>';
    expect(parseJmaDetail(xml).phenomena).toEqual(['雨の警報級の可能性[中]']);
    const none = applyJmaDetail(
      {
        sourceId: 'jma-xml',
        kind: 'outlook',
        title: '兵庫県早期注意情報',
        region: '兵庫県',
        body: null,
      },
      parseJmaDetail('<Report><Body/></Report>'),
    );
    expect(none.body).toContain('警報級の可能性は発表されていません');
  });

  test('coordinate parser rejects garbage', () => {
    expect(parseJmaCoordinate('north')).toBeNull();
    expect(parseJmaCoordinate(null)).toBeNull();
    expect(parseJmaCoordinate('+3047.58+13018.32+704/')?.latitude).toBeCloseTo(
      30.793,
      3,
    );
  });

  test('feed parse merges detail summaries and cleans volcano headline', () => {
    const url =
      'https://www.data.jma.go.jp/developer/xml/data/20261212080000_0_VFVO53_010000.xml';
    const raw =
      '<!-- atlas-feed:eqvol -->\n<feed><entry>' +
      `<title>降灰予報（定時）</title><id>${url}</id>` +
      '<updated>2026-12-12T08:00:00Z</updated>' +
      '<author><name>気象庁</name></author>' +
      '<content>【火山名　桜島　降灰予報（定時）】現在、桜島は噴火警戒レベル３（入山規制）です。</content>' +
      `</entry></feed>\n<!-- atlas-jma-detail:${url} -->\n` +
      JSON.stringify(parseJmaDetail(VOLCANO_XML));
    const [e] = jmaXmlAdapter.parse(raw);
    expect(e?.title).toBe('降灰予報（定時） 桜島');
    expect(e?.region).toBe('桜島');
    expect(e?.metadata?.level).toBe(3);
    expect(e?.latitude).toBeCloseTo(31.58, 2);
  });
});

describe('wolfx eew structure', () => {
  test('coordinates, body facts and warn areas are kept', () => {
    const [e] = parseWolfx(
      JSON.stringify({
        Title: '緊急地震速報（警報）',
        EventID: '1',
        Hypocenter: '宮城県沖',
        Latitude: 38.2,
        Longitude: 142.7,
        Magunitude: 6.1,
        Depth: 40,
        MaxIntensity: '5強',
        OriginTime: '2026/12/12 10:00:00',
        WarnArea: [{Chiiki: '宮城県'}],
        isFinal: false,
      }),
      'wolfx-http',
    );
    expect(e?.latitude).toBe(38.2);
    expect(e?.longitude).toBe(142.7);
    expect(e?.body).toContain('予想最大震度は5強です');
    expect(e?.body).toContain('警報の対象地域は宮城県です。');
    expect(e?.metadata?.warnAreas).toEqual(['宮城県']);
  });

  test('warn area intensity range and arrival become areaScales', () => {
    // 💡 Shindo1=上限、Shindo2=下限。細分区域名から都道府県を引く。
    const [e] = parseWolfx(
      JSON.stringify({
        Title: '緊急地震速報（警報）',
        EventID: '20261214015359',
        Serial: 8,
        Hypocenter: '岩手県沿岸北部',
        Latitude: 39.4,
        Longitude: 142.0,
        Magunitude: 4.2,
        Depth: 60,
        MaxIntensity: '5弱',
        OriginTime: '2026/12/14 01:53:51',
        AnnouncedTime: '2026/12/14 01:54:52',
        WarnArea: [
          {
            Chiiki: '岩手県沿岸北部',
            Shindo1: '5弱',
            Shindo2: '4',
            Time: '2026/12/14 01:54:10',
            Type: '警報',
          },
          {
            Chiiki: '岩手県沿岸南部',
            Shindo1: '4',
            Shindo2: '不明',
            Type: '予報',
          },
        ],
        isFinal: true,
        isWarn: false,
      }),
      'wolfx-ws',
    );
    expect(e?.metadata?.isWarn).toBe(true);
    expect(e?.metadata?.estScale).toBe(45);
    expect(e?.metadata?.warnAreas).toEqual(['岩手県']);
    // 🌋 下限不明（Shindo2=不明）の沿岸南部は、上限4の「4程度以上」
    // と過大表示しないよう震度分布に載せない。
    expect(e?.metadata?.areaScales).toEqual([
      {
        pref: '岩手県',
        name: '岩手県沿岸北部',
        scale: 40,
        scaleTo: 45,
        lgFrom: null,
        lgTo: null,
      },
    ]);
    expect(e?.metadata?.areaArrivals).toEqual([
      {pref: '岩手県', arrivalTime: '2026-12-13T16:54:10Z'},
    ]);
  });
});

describe('kawabou region', () => {
  test('prefecture from the index becomes the readable region', () => {
    const raw = JSON.stringify({
      crnt_obs_time: '2026/12/12 17:20',
      systems: [
        {
          rsys_cd: 83028000,
          prefecture: '東京都',
          tm: {
            rvrInfo: [
              {
                rvrCd: 83028001,
                tmList: {
                  tmStg: [
                    {
                      obsFcd: '0281700400246',
                      obsTime: '2026/12/12 17:10',
                      stg: 2.16,
                      stgCcd: 0,
                      stgOvlvl: 10,
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    });
    const [e] = kawabouAdapter.parse(raw);
    expect(e?.region).toBe('東京都');
    expect(e?.title).toContain('東京都');
    expect(e?.body).toContain('東京都の河川観測所');
    expect(e?.metadata?.stationCd).toBe('0281700400246');
  });
});
