import {describe, test} from 'node:test';

import {expect} from 'expect';
import {
  bmkgAdapter,
  cwaAdapter,
  emscAdapter,
  parseWolfx,
  ptwcAdapter,
  usgsAdapter,
} from './adapters.ts';

/**
 * ------------------------------------------------------------------
 * 正規化時点での海外ソースのローカライズ。fixture には 2026-12-12 に
 * 実フィード（USGS、EMSC、BMKG、PTWC）から取得した実際のタイトル・
 * 地名と、文書化された CWA 報告形式を使う。不明な固有名詞は原文の
 * まま残し、原文を metadata に保持しなければならない。
 * ------------------------------------------------------------------
 */

describe('usgs localization', () => {
  const geo = JSON.stringify({
    features: [
      {
        id: 'us7000u5sj',
        properties: {
          mag: 4.6,
          place: '247 km SSW of Cilacap, Indonesia',
          time: 1797045935187,
          title: 'M 4.6 - 247 km SSW of Cilacap, Indonesia',
          tsunami: 0,
        },
        geometry: {coordinates: [107.9608, -9.706, 10]},
      },
      {
        id: 'us7000u5ly',
        properties: {
          mag: 5.0,
          place: '104 km E of Tomioka, Japan',
          time: 1797004409259,
          title: 'M 5.0 - 104 km E of Tomioka, Japan',
        },
        geometry: {coordinates: [142.1856, 37.2411, 29.626]},
      },
      {
        id: 'us7000u5lg',
        properties: {
          mag: 5.1,
          place: '238 km W of Adak, Alaska',
          time: 1796995200264,
          title: 'M 5.1 - 238 km W of Adak, Alaska',
          tsunami: 1,
        },
        geometry: {coordinates: [179.9356, 51.6345, 10]},
      },
    ],
  });
  test('titles/regions/bodies are Japanese; originals in metadata', () => {
    const [a, b, c] = usgsAdapter.parse(geo);
    expect(a?.title).toBe('M4.6 チラチャップ（インドネシア）の南南西247km');
    expect(a?.region).toBe('チラチャップ（インドネシア）の南南西247km');
    expect(a?.body).toBe(
      '震源地はチラチャップ（インドネシア）の南南西247km、深さは約10kmです。',
    );
    expect(a?.metadata?.original).toEqual({
      title: 'M 4.6 - 247 km SSW of Cilacap, Indonesia',
      place: '247 km SSW of Cilacap, Indonesia',
    });
    expect(a?.metadata?.untranslatedTerms).toEqual([]);
    // ------------------
    // 不明な都市名は原文のまま、国名は翻訳し、用語を報告する。
    // ------------------
    expect(b?.title).toBe('M5.0 Tomioka（日本）の東104km');
    expect(b?.metadata?.untranslatedTerms).toEqual(['Tomioka']);
    expect(c?.title).toBe('M5.1 アダク（アラスカ）の西238km');
    expect(c?.metadata?.tsunami).toBe(1);
  });
  test('abnormal features do not crash or invent text', () => {
    const [e] = usgsAdapter.parse(
      JSON.stringify({
        features: [
          {
            id: 'x',
            properties: {mag: null, place: null, title: null},
            geometry: {},
          },
        ],
      }),
    );
    expect(e?.title).toBe('地震情報');
    expect(e?.region).toBeNull();
    expect(usgsAdapter.parse('{}')).toEqual([]);
  });
});

describe('emsc localization (flynn_region shape)', () => {
  const geo = JSON.stringify({
    features: [
      {
        id: '20261212_0000051',
        properties: {
          mag: 4.6,
          magtype: 'mb',
          depth: 10.0,
          time: '2026-12-12T03:25:35.187Z',
          flynn_region: 'SOUTH OF JAVA, INDONESIA',
          lat: -9.706,
          lon: 107.9608,
          unid: '20261212_0000051',
        },
        geometry: {type: 'Point', coordinates: [107.9608, -9.706, -10.0]},
      },
      {
        id: '20261211_0000213',
        properties: {
          mag: 5.0,
          depth: 60.0,
          time: '2026-12-11T12:58:19.88Z',
          flynn_region: 'HOKKAIDO, JAPAN REGION',
        },
        geometry: {type: 'Point', coordinates: [142.0954, 41.6275, -60.0]},
      },
      {
        id: '20261211_0000121',
        properties: {
          mag: 4.5,
          depth: 9.0,
          time: '2026-12-11T07:42:42.0Z',
          flynn_region: 'PANAMA-COSTA RICA BORDER REGION',
        },
        geometry: {type: 'Point', coordinates: [-82.2247, 8.434, -9.0]},
      },
    ],
  });
  test('region becomes Japanese title/region; depth is positive', () => {
    const [a, b, c] = emscAdapter.parse(geo);
    expect(a?.title).toBe('M4.6 ジャワ島（インドネシア）の南');
    expect(a?.depthKm).toBe(10);
    expect(a?.occurredAt).toBe('2026-12-12T03:25:35.187Z');
    expect(b?.title).toBe('M5 北海道付近（日本）');
    expect(c?.title).toBe('M4.5 パナマ・コスタリカ国境付近');
    expect(a?.metadata?.original).toEqual({
      title: null,
      place: 'SOUTH OF JAVA, INDONESIA',
    });
  });
});

describe('bmkg localization', () => {
  const raw = JSON.stringify({
    Infogempa: {
      gempa: [
        {
          Tanggal: '11 Des 2026',
          Jam: '23:24:55 WIB',
          DateTime: '2026-12-11T16:24:55+00:00',
          Coordinates: '4.36,125.86',
          Lintang: '4.36 LU',
          Bujur: '125.86 BT',
          Magnitude: '5.3',
          Kedalaman: '43 km',
          Wilayah: '92 km TimurLaut TAHUNA-KEP.SANGIHE-SULUT',
          Potensi: 'Tidak berpotensi tsunami',
        },
        {
          DateTime: '2026-12-09T18:01:21+00:00',
          Coordinates: '-8.89,111.44',
          Magnitude: '5.3',
          Kedalaman: '10 km',
          Wilayah: '87 km Tenggara PACITAN-JATIM',
          Potensi: 'Tidak berpotensi tsunami',
        },
        {
          DateTime: '2026-12-06T17:33:58+00:00',
          Coordinates: '-10.36,122.57',
          Magnitude: '5.3',
          Kedalaman: '28 km',
          Wilayah: '74 km BaratLaut ROTENDAO-NTT',
          Potensi: 'Berpotensi tsunami untuk diteruskan kepada masyarakat',
        },
      ],
    },
  });
  test('Wilayah/Potensi Japanese; coordinates parsed with sign', () => {
    const [a, b, c] = bmkgAdapter.parse(raw);
    expect(a?.title).toBe('M5.3 TAHUNA・サンギヘ諸島・北スラウェシの北東92km');
    expect(a?.body).toBe('津波の可能性はありません。');
    expect(a?.latitude).toBe(4.36);
    expect(a?.longitude).toBe(125.86);
    expect(a?.metadata?.untranslatedTerms).toEqual(['TAHUNA']);
    expect(b?.latitude).toBe(-8.89);
    expect(b?.title).toContain('東ジャワの南東87km');
    expect(c?.body).toContain('津波の可能性があります');
  });
});

describe('cwa localization', () => {
  test('Traditional Chinese place/report; OriginTime gets +08:00', () => {
    const [e] = cwaAdapter.parse(
      JSON.stringify({
        records: {
          Earthquake: [
            {
              EarthquakeNo: 113001,
              ReportContent:
                '04/03-07:58花蓮縣政府南南東方 25.0 公里 ,位於臺灣東部海域,發生芮氏規模 7.2 地震，最大震度花蓮縣6強',
              EarthquakeInfo: {
                OriginTime: '2026-04-03 07:58:09',
                FocalDepth: 15.5,
                EarthquakeMagnitude: {MagnitudeValue: 7.2},
                Epicenter: {
                  Location: '花蓮縣近海',
                  EpicenterLatitude: 23.77,
                  EpicenterLongitude: 121.67,
                },
              },
            },
          ],
        },
      }),
    );
    expect(e?.title).toBe('M7.2 花蓮県近海');
    expect(e?.region).toBe('花蓮県近海');
    expect(e?.body).toContain('発生マグニチュード 7.2 地震');
    expect(e?.body).toContain('台湾東部海域');
    expect(e?.depthKm).toBe(15.5);
    expect(e?.occurredAt).toBe('2026-04-03T07:58:09+08:00');
    expect((e?.metadata?.original as {location: string}).location).toBe(
      '花蓮縣近海',
    );
  });
});

describe('ptwc localization', () => {
  // ------------------------------------------------------------------
  // 2026-12-12 に取得した実フィードの形（カテゴリはフィードタイトル、
  // 地名はエントリタイトル、UTC 発行時刻とマイル表記の XHTML summary）。
  // ------------------------------------------------------------------
  const feed = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:geo="http://www.w3.org/2003/01/geo/wgs84_pos#">
<id>urn:uuid:5fac</id><title>Tsunami Information Statement Number 1</title>
<updated>2026-12-11T13:24:22Z</updated>
<entry>
<title>45 miles E of Amchitka, Alaska</title><updated>2026-12-11T13:24:22Z</updated>
<geo:lat>51.493</geo:lat><geo:long>-179.950</geo:long>
<summary type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">
<strong>Category:</strong> Information<br/><strong>Bulletin Issue Time: </strong> 2026.12.11 13:24:22 UTC <br/><strong>Preliminary Magnitude: </strong>5.2(Ml)<br/><strong>Lat/Lon: </strong>51.493 / -179.950<br/><strong>Affected Region: </strong>45 miles E of Amchitka, Alaska<br/><b>Note:</b>  * There is NO tsunami danger from this earthquake.<br/><strong>Definition: </strong>An information statement indicates that an earthquake has occurred. <a href="https://www.tsunami.gov/x">View bulletin</a>
</div></summary>
<id>urn:uuid:f65d</id>
</entry></feed>`;
  test('category + place title, Japanese body with JST alongside UTC', () => {
    const [e] = ptwcAdapter.parse(feed);
    expect(e?.title).toBe('津波情報 アムチトカ（アラスカ）の東約72km');
    expect(e?.region).toBe('アムチトカ（アラスカ）の東約72km');
    expect(e?.magnitude).toBe(5.2);
    expect(e?.latitude).toBe(51.493);
    expect(e?.longitude).toBe(-179.95);
    expect(e?.body).toContain(
      '発表時刻：2026-12-11 22:24 JST（2026.12.11 13:24:22 UTC）',
    );
    expect(e?.body).toContain('注記：この地震による津波の危険はありません。');
    expect(e?.body).not.toContain('<strong>');
    expect(e?.body).not.toContain('Definition');
    const original = e?.metadata?.original as {summary: string};
    expect(original.summary).toContain('Definition:');
    expect(e?.metadata?.reviewStatus).toBe('preliminary');
    expect(e?.metadata?.magType).toBe('Ml');
    expect(e?.metadata?.bulletinNumber).toBe(1);
    expect(e?.metadata?.sourceUpdatedAt).toBe('2026-12-11T13:24:22Z');
  });
  test('final statement closes the series', () => {
    const [e] = ptwcAdapter.parse(
      feed.replace(
        'There is NO tsunami danger from this earthquake.',
        'This will be the final statement issued for this event.',
      ),
    );
    expect(e?.metadata?.reviewStatus).toBe('final');
  });
  test('category-only entry title and plain summary still work', () => {
    const [e] = ptwcAdapter.parse(
      '<feed><entry><id>urn:ptwc:1</id><title>Tsunami Warning</title>' +
        '<updated>2026-12-12T01:00:00Z</updated><summary>details</summary></entry></feed>',
    );
    expect(e?.title).toBe('津波警報');
    expect(e?.body).toBe('details');
  });
});

describe('wolfx localization guard', () => {
  test('Japanese JMA relay text is unchanged', () => {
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
    expect(e?.title).toBe('緊急地震速報');
    expect(e?.region).toBe('千葉県沖');
    expect(e?.metadata?.untranslatedTerms).toEqual([]);
  });
});
