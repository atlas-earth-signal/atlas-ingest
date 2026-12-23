import {describe, test} from 'node:test';

import {expect} from 'expect';
import {applyJmaDetail, parseJmaDetail} from './jma-detail.ts';
import {parseDmdssMessage} from './dmdss.ts';
import {
  extractTyphoonFromText,
  parseTyphoonXml,
  validateTyphoonInfo,
} from './typhoon.ts';

// 🌀 台風解析・予報情報（VPTW）の実況＋予報を解説資料の要素構成
// そのままに縮めたもの。予報側の気圧・風速（950hPa・40m/s）を
// 実況（940hPa・45m/s）と取り違えないことが要点。
const VPTW_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Report xmlns="http://xml.kishou.go.jp/jmaxml1/" xmlns:jmx_eb="http://xml.kishou.go.jp/jmaxml1/elementBasis1/">
<Control><Title>台風解析・予報情報（５日予報）（Ｈ３０）</Title></Control>
<Head><Title>台風解析・予報情報</Title><EventID>TC2608</EventID>
<Headline><Text></Text></Headline></Head>
<Body><MeteorologicalInfos type="台風情報">
<MeteorologicalInfo><DateTime type="実況">2026-08-04T03:00:00+09:00</DateTime>
<Item><Kind><Property><Type>呼称</Type><TyphoonNamePart>
<Name>MORAKOT</Name><NameKana>モーラコット</NameKana><Number>2608</Number>
</TyphoonNamePart></Property></Kind>
<Kind><Property><Type>中心</Type><CenterPart>
<jmx_eb:Coordinate type="中心位置（度）" condition="正確">+27.4+127.7/</jmx_eb:Coordinate>
<jmx_eb:Coordinate type="中心位置（度分）" condition="正確">+2725+12740/</jmx_eb:Coordinate>
<Location>与論島の西北西約80km</Location>
<jmx_eb:Pressure type="中心気圧" unit="hPa">940</jmx_eb:Pressure>
</CenterPart></Property></Kind>
<Kind><Property><Type>風</Type><WindPart>
<jmx_eb:WindSpeed type="最大風速" condition="中心付近" unit="ノット">90</jmx_eb:WindSpeed>
<jmx_eb:WindSpeed type="最大風速" condition="中心付近" unit="m/s">45</jmx_eb:WindSpeed>
<jmx_eb:WindSpeed type="最大瞬間風速" unit="ノット">130</jmx_eb:WindSpeed>
<jmx_eb:WindSpeed type="最大瞬間風速" unit="m/s">65</jmx_eb:WindSpeed>
</WindPart><WarningAreaPart type="暴風域">
<jmx_eb:WindSpeed type="風速" condition="以上" unit="m/s">25</jmx_eb:WindSpeed>
</WarningAreaPart></Property></Kind>
<Area><Name>熱帯低気圧</Name></Area></Item></MeteorologicalInfo>
<MeteorologicalInfo><DateTime type="予報 24時間後">2026-08-05T03:00:00+09:00</DateTime>
<Item><Kind><Property><Type>中心</Type><CenterPart>
<jmx_eb:Pressure type="中心気圧" unit="hPa">950</jmx_eb:Pressure>
</CenterPart></Property></Kind>
<Kind><Property><Type>風</Type><WindPart>
<jmx_eb:WindSpeed type="最大風速" unit="m/s">40</jmx_eb:WindSpeed>
<jmx_eb:WindSpeed type="最大瞬間風速" unit="m/s">60</jmx_eb:WindSpeed>
</WindPart></Property></Kind>
<Area><Name>熱帯低気圧</Name></Area></Item></MeteorologicalInfo>
</MeteorologicalInfos></Body></Report>`;

// 🌀 全般台風情報（VPTI）の平文。風の予想（地域別）を含む形。
const VPTI_TEXT =
  '非常に強い台風第１０号は、28日22時には屋久島の北西約50キロにあって、' +
  '1時間におよそ10キロの速さで北へ進んでいます。中心気圧は935ヘクトパスカル、' +
  '中心付近の最大風速は45メートル、最大瞬間風速は65メートルで、' +
  '中心から半径110キロ以内では風速25メートル以上の暴風となっています。' +
  '［風の予想］29日に予想される最大風速（最大瞬間風速）' +
  '九州南部 50メートル（70メートル）奄美地方 30メートル（45メートル）';

describe('typhoon structured XML (VPTW)', () => {
  test('reads analysis values, not forecast values', () => {
    const info = parseTyphoonXml(VPTW_XML);
    expect(info?.typhoonName).toBe('モーラコット');
    expect(info?.typhoonNumber).toBe(8);
    expect(info?.centralPressureHpa).toBe(940);
    expect(info?.maxWindSpeedMs).toBe(45);
    expect(info?.maxGustSpeedMs).toBe(65);
    expect(info?.latitude).toBe(27.4);
    expect(info?.longitude).toBe(127.7);
  });

  test('jma detail carries typhoon metadata and centre position', () => {
    const detail = parseJmaDetail(VPTW_XML);
    const event = applyJmaDetail(
      {
        sourceId: 'jma-xml',
        externalId: 'x',
        kind: 'typhoon',
        title: '台風解析・予報情報',
        metadata: {},
      },
      detail,
    );
    expect(event.metadata?.typhoonName).toBe('モーラコット');
    expect(event.metadata?.typhoonNumber).toBe(8);
    // 🌀 互換DTOが読む name / number も同じ値で載る。
    expect(event.metadata?.name).toBe('モーラコット');
    expect(event.metadata?.number).toBe('8');
    expect(event.metadata?.englishName).toBe('MORAKOT');
    expect(event.metadata?.centralPressureHpa).toBe(940);
    expect(event.metadata?.maxWindSpeedMs).toBe(45);
    expect(event.metadata?.maxGustSpeedMs).toBe(65);
    expect(event.latitude).toBe(27.4);
    expect(event.longitude).toBe(127.7);
  });

  test('dmdss VPTW telegram becomes typhoon event with metadata', () => {
    const [event] = parseDmdssMessage(
      JSON.stringify({
        type: 'data',
        classification: 'telegram.weather',
        head: {
          type: 'VPTW60',
          author: '気象庁',
          time: '2026-08-04T03:50:00+09:00',
        },
        body: VPTW_XML,
      }),
    );
    expect(event?.kind).toBe('typhoon');
    expect(event?.metadata?.centralPressureHpa).toBe(940);
    expect(event?.metadata?.maxWindSpeedMs).toBe(45);
    expect(event?.metadata?.typhoonNumber).toBe(8);
    expect(event?.latitude).toBe(27.4);
  });
});

describe('typhoon plain text (VPTI)', () => {
  test('extracts strict phrases and fullwidth number', () => {
    const info = extractTyphoonFromText(VPTI_TEXT);
    expect(info?.typhoonNumber).toBe(10);
    expect(info?.centralPressureHpa).toBe(935);
    expect(info?.maxWindSpeedMs).toBe(45);
    expect(info?.maxGustSpeedMs).toBe(65);
    expect(info?.typhoonName).toBeNull();
  });

  test('regional wind forecast alone is not typhoon wind', () => {
    const info = extractTyphoonFromText(
      '台風第10号に関する情報。［風の予想］29日に予想される最大風速' +
        '（最大瞬間風速）九州南部 50メートル（70メートル）',
    );
    expect(info?.typhoonNumber).toBe(10);
    expect(info?.maxWindSpeedMs).toBeNull();
    expect(info?.maxGustSpeedMs).toBeNull();
    expect(info?.centralPressureHpa).toBeNull();
  });

  test('out-of-range values are dropped', () => {
    expect(
      extractTyphoonFromText(
        '中心気圧は1200ヘクトパスカル、中心付近の最大風速は999メートル',
      ),
    ).toBeNull();
    expect(
      validateTyphoonInfo({
        typhoonName: 'モーラコット',
        typhoonNumber: 8,
        centralPressureHpa: 940,
        maxWindSpeedMs: 45,
        maxGustSpeedMs: 65,
        latitude: 27.4,
        longitude: 127.7,
      })?.centralPressureHpa,
    ).toBe(940);
    expect(validateTyphoonInfo({centralPressureHpa: 500})).toBeNull();
  });
});
