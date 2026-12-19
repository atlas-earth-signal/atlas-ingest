/* ==============================
津波新電文（VTSE42/53）対応テスト
============================== */
/* ------------------
フィクスチャは気象庁「配信資料に関する技術情報第686号」
（令和8年11月13日）別紙の電文構造例（2011-03-11 の例）に基づく
合成電文である。サンプル電文は同技術情報時点で未提供のため、
City の繰り返し等は別紙の記述からの推測を含む。
------------------ */
import {describe, test} from 'node:test';
import {expect} from 'expect';
import {parseDmdssMessage} from './dmdss.ts';
import {jmaXmlAdapter, parseJmaXmlFeed} from './jma-adapters.ts';
import {
  canonicalTsunamiTelegramCode,
  canonicalTsunamiTelegramUrl,
  parseTsunamiDetail,
} from './tsunami.ts';

/**
 * ------------------
 * VTSE42（新電文）相当の合成電文。City/AreaDetail を含む。
 * ------------------
 */
const VTSE42_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Report xmlns="http://xml.kishou.go.jp/jmaxml1/" xmlns:jmx="http://xml.kishou.go.jp/jmaxml1/">
<Control><Title>津波警報・注意報・予報b</Title><DateTime>2011-03-11T05:49:59Z</DateTime><Status>通常</Status><EditorialOffice>大阪管区気象台</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>
<Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">
<Title>大津波警報・津波警報・津波注意報・津波予報</Title>
<ReportDateTime>2011-03-11T14:49:00+09:00</ReportDateTime>
<TargetDateTime>2011-03-11T14:49:00+09:00</TargetDateTime>
<EventID>20110311144640</EventID><InfoType>発表</InfoType><Serial/>
<InfoKind>津波警報・注意報・予報</InfoKind><InfoKindVersion>1.1_0</InfoKindVersion>
<Headline><Text>大津波警報・津波警報を発表しました。ただちに避難してください。</Text></Headline>
</Head>
<Body xmlns="http://xml.kishou.go.jp/jmaxml1/body/seismology1/" xmlns:jmx_eb="http://xml.kishou.go.jp/jmaxml1/elementBasis1/">
<Tsunami><Forecast>
<CodeDefine>
<Type xpath="Item/Area/Code">津波予報区</Type>
<Type xpath="Item/Area/City/Code">気象・地震・火山情報／市町村等</Type>
<Type xpath="Item/Category/Kind/Code">警報等情報要素／津波警報・注意報・予報</Type>
<Type xpath="Item/Category/LastKind/Code">警報等情報要素／津波警報・注意報・予報</Type>
</CodeDefine>
<Item>
<Area><Name>岩手県</Name><Code>210</Code>
<City><Name>宮古市</Name><Code>0320200</Code></City>
<City><Name>大船渡市</Name><Code>0320300</Code></City>
</Area>
<Category><Kind><Name>大津波警報：発表</Name><Code>53</Code></Kind>
<LastKind><Name>津波なし</Name><Code>00</Code></LastKind></Category>
<FirstHeight><Condition>津波到達中と推測</Condition></FirstHeight>
<MaxHeight><jmx_eb:TsunamiHeight type="津波の高さ" unit="m" condition="不明" description="巨大">NaN</jmx_eb:TsunamiHeight></MaxHeight>
</Item>
<Item>
<Area><Name>愛知県外海</Name><Code>390</Code>
<AreaDetail>伊良湖岬から東の太平洋沿岸</AreaDetail>
<City><Name>豊橋市（太平洋沿岸）</Name><Code>2320151</Code></City>
</Area>
<Category><Kind><Name>津波警報</Name><Code>51</Code></Kind>
<LastKind><Name>津波なし</Name><Code>00</Code></LastKind></Category>
<FirstHeight><ArrivalTime>2011-03-11T15:30:00+09:00</ArrivalTime></FirstHeight>
<MaxHeight><jmx_eb:TsunamiHeight type="津波の高さ" unit="m" condition="不明" description="高い">NaN</jmx_eb:TsunamiHeight></MaxHeight>
</Item>
<Item>
<Area><Name>千葉県内房</Name><Code>341</Code>
<City><Name>館山市</Name><Code>1220500</Code></City>
</Area>
<Category><Kind><Name>津波注意報</Name><Code>62</Code></Kind>
<LastKind><Name>津波なし</Name><Code>00</Code></LastKind></Category>
<FirstHeight><ArrivalTime>2011-03-11T15:40:00+09:00</ArrivalTime></FirstHeight>
<MaxHeight><jmx_eb:TsunamiHeight type="津波の高さ" unit="m" condition="不明" description="1m">1</jmx_eb:TsunamiHeight></MaxHeight>
</Item>
<Item>
<Area><Name>東京湾内湾</Name><Code>342</Code></Area>
<Category><Kind><Name>津波なし</Name><Code>00</Code></Kind>
<LastKind><Name>津波なし</Name><Code>00</Code></LastKind></Category>
</Item>
</Forecast></Tsunami>
<Earthquake><OriginTime>2011-03-11T14:46:00+09:00</OriginTime></Earthquake>
</Body></Report>`;

/**
 * ------------------
 * VTSE41（現行電文）相当。City/AreaDetail を除いた同一発表。
 * ------------------
 */
const VTSE41_XML = VTSE42_XML.replace(
  '津波警報・注意報・予報b',
  '津波警報・注意報・予報a',
)
  .replace('1.1_0', '1.0_1')
  .replace(/<City>[\s\S]*?<\/City>/g, '')
  .replace(/<AreaDetail>[\s\S]*?<\/AreaDetail>/g, '');

/**
 * ------------------
 * VTSE53（津波情報b）相当。Station を含む。
 * ------------------
 */
const VTSE53_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">
<Control><Title>津波情報b</Title><DateTime>2011-03-11T05:50:46Z</DateTime><Status>通常</Status><EditorialOffice>大阪管区気象台</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>
<Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">
<Title>各地の満潮時刻・津波到達予想時刻に関する情報</Title>
<ReportDateTime>2011-03-11T14:50:00+09:00</ReportDateTime>
<TargetDateTime>2011-03-11T14:50:00+09:00</TargetDateTime>
<EventID>20110311144640</EventID><InfoType>発表</InfoType><Serial>1</Serial>
<InfoKind>津波情報</InfoKind><InfoKindVersion>1.1_0</InfoKindVersion>
<Headline><Text>各地の満潮時刻と津波到達予想時刻をお知らせします。</Text></Headline>
</Head>
<Body xmlns="http://xml.kishou.go.jp/jmaxml1/body/seismology1/" xmlns:jmx_eb="http://xml.kishou.go.jp/jmaxml1/elementBasis1/">
<Tsunami><Forecast>
<Item>
<Area><Name>岩手県</Name><Code>210</Code>
<City><Name>宮古市</Name><Code>0320200</Code></City>
</Area>
<Category><Kind><Name>大津波警報：発表</Name><Code>53</Code></Kind>
<LastKind><Name>津波なし</Name><Code>00</Code></LastKind></Category>
<FirstHeight><Condition>津波到達中と推測</Condition></FirstHeight>
<MaxHeight><jmx_eb:TsunamiHeight type="津波の高さ" unit="m" condition="不明" description="巨大">NaN</jmx_eb:TsunamiHeight></MaxHeight>
<Station><Name>宮古</Name><Code>21001</Code>
<HighTideDateTime>2011-03-11T19:43:00+09:00</HighTideDateTime>
<FirstHeight><ArrivalTime>2011-03-11T15:20:00+09:00</ArrivalTime></FirstHeight>
</Station>
</Item>
</Forecast></Tsunami>
</Body></Report>`;

describe('tsunami telegram parsing (VTSE42/53)', () => {
  test('VTSE42: 予報区・grade・高さ・到達・市町村名・補足説明を保持する', () => {
    const detail = parseTsunamiDetail(VTSE42_XML);
    expect(detail.grade).toBe('MajorWarning');
    expect(detail.cancelled).toBe(false);
    // ------------------
    // 津波なし（00）の東京湾内湾は含めない。
    // ------------------
    expect(detail.areas.map(a => a.name)).toEqual([
      '岩手県',
      '愛知県外海',
      '千葉県内房',
    ]);
    const iwate = detail.areas[0]!;
    expect(iwate.code).toBe('210');
    expect(iwate.grade).toBe('MajorWarning');
    expect(iwate.kindName).toBe('大津波警報：発表');
    expect(iwate.maxHeightLabel).toBe('巨大');
    expect(iwate.maxHeightValue).toBeNull();
    expect(iwate.arrivalTime).toBeNull();
    expect(iwate.arrivalLabel).toBe('津波到達中と推測');
    expect(iwate.areaDetail).toBeNull();
    expect(iwate.cities).toEqual([
      {name: '宮古市', code: '0320200'},
      {name: '大船渡市', code: '0320300'},
    ]);
    const aichi = detail.areas[1]!;
    expect(aichi.grade).toBe('Warning');
    expect(aichi.areaDetail).toBe('伊良湖岬から東の太平洋沿岸');
    expect(aichi.cities).toEqual([
      {name: '豊橋市（太平洋沿岸）', code: '2320151'},
    ]);
    expect(aichi.arrivalTime).toBe('2011-03-11T15:30:00+09:00');
    expect(aichi.arrivalLabel).toBe('15:30');
    const chiba = detail.areas[2]!;
    expect(chiba.grade).toBe('Watch');
    expect(chiba.maxHeightValue).toBe(1);
    expect(chiba.maxHeightLabel).toBe('1m');
  });

  test('VTSE41（旧電文）: 市町村名・補足説明が無いだけで他は同じに読める', () => {
    const detail = parseTsunamiDetail(VTSE41_XML);
    expect(detail.grade).toBe('MajorWarning');
    expect(detail.areas).toHaveLength(3);
    for (const area of detail.areas) {
      expect(area.cities).toEqual([]);
      expect(area.areaDetail).toBeNull();
    }
    expect(detail.areas[0]?.kindName).toBe('大津波警報：発表');
    expect(detail.areas[1]?.arrivalTime).toBe('2011-03-11T15:30:00+09:00');
  });

  test('VTSE53: Station の到達時刻と混ぜず、市町村名を保持する', () => {
    const detail = parseTsunamiDetail(VTSE53_XML);
    expect(detail.areas).toHaveLength(1);
    expect(detail.areas[0]?.arrivalLabel).toBe('津波到達中と推測');
    expect(detail.areas[0]?.arrivalTime).toBeNull();
    expect(detail.areas[0]?.cities).toEqual([
      {name: '宮古市', code: '0320200'},
    ]);
  });

  test('解除のみの発表は cancelled、警報継続との混在は cancelled でない', () => {
    const cancelledXml = VTSE41_XML.replaceAll(
      '<Kind><Name>大津波警報：発表</Name><Code>53</Code></Kind>',
      '<Kind><Name>警報解除</Name><Code>50</Code></Kind>',
    )
      .replaceAll(
        '<Kind><Name>津波警報</Name><Code>51</Code></Kind>',
        '<Kind><Name>警報解除</Name><Code>50</Code></Kind>',
      )
      .replaceAll(
        '<Kind><Name>津波注意報</Name><Code>62</Code></Kind>',
        '<Kind><Name>津波注意報解除</Name><Code>60</Code></Kind>',
      );
    const cancelled = parseTsunamiDetail(cancelledXml);
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.grade).toBe('Cancelled');
    const mixed = parseTsunamiDetail(
      VTSE41_XML.replace(
        '<Kind><Name>津波注意報</Name><Code>62</Code></Kind>',
        '<Kind><Name>津波注意報解除</Name><Code>60</Code></Kind>',
      ),
    );
    expect(mixed.cancelled).toBe(false);
    expect(mixed.grade).toBe('MajorWarning');
  });

  test('Forecast が無い電文は areas 空（推測しない）', () => {
    const detail = parseTsunamiDetail(
      '<Report><Body><Tsunami><Observation><Item><Area><Name>岩手県</Name></Area></Item></Observation></Tsunami></Body></Report>',
    );
    expect(detail.areas).toEqual([]);
    expect(detail.grade).toBeNull();
  });

  test('新旧コードの正規形', () => {
    expect(canonicalTsunamiTelegramCode('VTSE42')).toBe('VTSE41');
    expect(canonicalTsunamiTelegramCode('VTSE53')).toBe('VTSE51');
    expect(canonicalTsunamiTelegramCode('VTSE41')).toBe('VTSE41');
    expect(canonicalTsunamiTelegramCode('VTSE52')).toBe('VTSE52');
    expect(
      canonicalTsunamiTelegramUrl(
        'https://www.data.jma.go.jp/developer/xml/data/20110311144959_0_VTSE42_010000.xml',
      ),
    ).toBe(
      'https://www.data.jma.go.jp/developer/xml/data/20110311144959_0_VTSE41_010000.xml',
    );
  });
});

/**
 * ------------------
 * Atom エントリ1件を組み立てる。
 * ------------------
 */
function feedEntry(code: string, stamp: string): string {
  return (
    '<entry><title>津波警報・注意報・予報</title>' +
    `<id>https://www.data.jma.go.jp/developer/xml/data/${stamp}_0_${code}_010000.xml</id>` +
    '<updated>2011-03-11T05:49:59Z</updated>' +
    '<author><name>気象庁</name></author>' +
    '<content>大津波警報・津波警報を発表しました。</content></entry>'
  );
}

describe('jma-xml feed tsunami dedupe', () => {
  test('新旧両形式が同一バッチに並んでも1件で、新電文を優先する（旧→新）', () => {
    const feed =
      `<feed>${feedEntry('VTSE41', '20110311144959')}` +
      `${feedEntry('VTSE42', '20110311144959')}</feed>`;
    const events = parseJmaXmlFeed(feed, 'eqvol');
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe('tsunami');
    expect(events[0]?.metadata?.code).toBe('VTSE42');
    // ------------------
    // externalId は現行コードへ寄せた正規形 URL。
    // ------------------
    expect(events[0]?.externalId).toBe(
      'https://www.data.jma.go.jp/developer/xml/data/20110311144959_0_VTSE41_010000.xml',
    );
    expect(events[0]?.metadata?.telegramUrl).toContain('_VTSE42_');
  });

  test('新→旧の順でも新電文を保持する', () => {
    const feed =
      `<feed>${feedEntry('VTSE42', '20110311144959')}` +
      `${feedEntry('VTSE41', '20110311144959')}</feed>`;
    const events = parseJmaXmlFeed(feed, 'eqvol');
    expect(events).toHaveLength(1);
    expect(events[0]?.metadata?.code).toBe('VTSE42');
  });

  test('旧電文のみ（配信開始前）は従来どおり externalId が電文 URL', () => {
    const feed = `<feed>${feedEntry('VTSE41', '20110311144959')}</feed>`;
    const events = parseJmaXmlFeed(feed, 'eqvol');
    expect(events).toHaveLength(1);
    expect(events[0]?.externalId).toBe(
      'https://www.data.jma.go.jp/developer/xml/data/20110311144959_0_VTSE41_010000.xml',
    );
    expect(events[0]?.metadata?.code).toBe('VTSE41');
  });

  test('別発表（時刻違い）の津波電文は束ねない', () => {
    const feed =
      `<feed>${feedEntry('VTSE42', '20110311144959')}` +
      `${feedEntry('VTSE42', '20110311153000')}</feed>`;
    const events = parseJmaXmlFeed(feed, 'eqvol');
    expect(events).toHaveLength(2);
  });

  test('津波詳細マーカーから areas（市町村名・補足説明）が反映される', () => {
    const url =
      'https://www.data.jma.go.jp/developer/xml/data/20110311144959_0_VTSE42_010000.xml';
    const detail = parseTsunamiDetail(VTSE42_XML);
    const raw =
      `<!-- atlas-feed:eqvol -->\n<feed>${feedEntry('VTSE42', '20110311144959')}</feed>\n` +
      `<!-- atlas-jma-tsunami:${url} -->\n${JSON.stringify(detail)}`;
    const events = jmaXmlAdapter.parse(raw);
    expect(events).toHaveLength(1);
    expect(events[0]?.metadata?.grade).toBe('MajorWarning');
    const areas = events[0]?.metadata?.areas as {
      name: string;
      areaDetail: string | null;
      cities: {name: string}[];
    }[];
    expect(areas[1]?.areaDetail).toBe('伊良湖岬から東の太平洋沿岸');
    expect(areas[1]?.cities[0]?.name).toBe('豊橋市（太平洋沿岸）');
  });
});

/**
 * ------------------
 * dmdata data メッセージを組み立てる。
 * ------------------
 */
function dmdssMessage(id: string, headType: string, body: string): string {
  return JSON.stringify({
    type: 'data',
    id,
    classification: 'telegram.earthquake',
    head: {type: headType, time: '2011-03-11T05:49:59Z'},
    format: 'xml',
    body,
  });
}

describe('dmdss tsunami dedupe', () => {
  test('旧→新: 同一 externalId で、新電文が市町村名等を補う', () => {
    const [oldEvent] = parseDmdssMessage(
      dmdssMessage('msg-a1', 'VTSE41', VTSE41_XML),
    );
    const [newEvent] = parseDmdssMessage(
      dmdssMessage('msg-b1', 'VTSE42', VTSE42_XML),
    );
    expect(oldEvent?.kind).toBe('tsunami');
    expect(newEvent?.kind).toBe('tsunami');
    expect(newEvent?.externalId).toBe(oldEvent?.externalId);
    expect(oldEvent?.externalId).toContain('dmdss-VTSE41-20110311144640-');
    const oldAreas = oldEvent?.metadata?.areas as {cities: unknown[]}[];
    expect(oldAreas[0]?.cities).toEqual([]);
    const newAreas = newEvent?.metadata?.areas as {
      cities: {name: string}[];
      areaDetail: string | null;
    }[];
    expect(newAreas[0]?.cities[0]?.name).toBe('宮古市');
    expect(newAreas[1]?.areaDetail).toBe('伊良湖岬から東の太平洋沿岸');
    expect(newEvent?.metadata?.grade).toBe('MajorWarning');
    // ------------------
    // 本文は新旧で同一（内容ハッシュが動かず再通知にならない）。
    // ------------------
    expect(newEvent?.body).toBe(oldEvent?.body);
    expect(newEvent?.title).toBe(oldEvent?.title);
  });

  test('新→旧: 後着の現行電文は劣化コピーとして捨てる', () => {
    // ------------------
    // 他テストと同一性が衝突しないよう EventID を変える。
    // ------------------
    const newXml = VTSE42_XML.replaceAll('20110311144640', '20110311144641');
    const oldXml = VTSE41_XML.replaceAll('20110311144640', '20110311144641');
    const [newEvent] = parseDmdssMessage(
      dmdssMessage('msg-b2', 'VTSE42', newXml),
    );
    expect(newEvent?.kind).toBe('tsunami');
    const events = parseDmdssMessage(dmdssMessage('msg-a2', 'VTSE41', oldXml));
    expect(events).toEqual([]);
  });

  test('VTSE53: 報番号込みで同一性を判定し areas を保持する', () => {
    const [event] = parseDmdssMessage(
      dmdssMessage('msg-b3', 'VTSE53', VTSE53_XML),
    );
    expect(event?.kind).toBe('tsunami');
    expect(event?.externalId).toContain('dmdss-VTSE51-20110311144640-1-');
    const areas = event?.metadata?.areas as {cities: {name: string}[]}[];
    expect(areas[0]?.cities[0]?.name).toBe('宮古市');
  });
});
