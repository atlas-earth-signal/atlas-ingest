import {describe, test} from 'node:test';

import {expect} from 'expect';
import {deflateSync, gzipSync} from 'node:zlib';
import type {FetchContext} from './adapter.ts';
import {
  LIGHTNING_COLOR_LEVELS,
  RISK_COLOR_LEVELS,
  buildDmdssSocketRequest,
  decodeDmdssBody,
  jmaNowcastAdapter,
  jmaRiskAdapter,
  parseDmdssClassifications,
  parseDmdssMessage,
  parseTargetTimes,
  pngMaxLevel,
  requestDmdssSocketUrl,
  tileCenterLatLon,
  tileCoords,
  tilePrefectureLevels,
  time14ToIso,
} from './adapters-tile.ts';

/*
 * ------------------
 * fixture 用の最小 PNG エンコーダ
 * ------------------
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function png(
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  extraChunks: Uint8Array[],
  rawRows: Uint8Array,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...extraChunks,
    chunk('IDAT', deflateSync(rawRows)),
    chunk('IEND', new Uint8Array()),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * ------------------
 * 256x256 のパレットタイル。`pixels` はパレットインデックス -> 先頭ピクセル数の対応。
 * ------------------
 */
function paletteTile(
  palette: [number, number, number][],
  alpha: number[] | null,
  fillIndex: number,
  spots: Record<number, number> = {},
): Uint8Array {
  const plte = new Uint8Array(palette.flat());
  const chunks = [chunk('PLTE', plte)];
  if (alpha) chunks.push(chunk('tRNS', new Uint8Array(alpha)));
  const rows = new Uint8Array(256 * 257);
  const flat: number[] = [];
  for (const [index, count] of Object.entries(spots)) {
    for (let i = 0; i < count; i++) flat.push(Number(index));
  }
  for (let y = 0; y < 256; y++) {
    // ------------------
    // フィルタ: なし
    // ------------------
    rows[y * 257] = 0;
    for (let x = 0; x < 256; x++) {
      rows[y * 257 + 1 + x] = flat[y * 256 + x] ?? fillIndex;
    }
  }
  return png(256, 256, 8, 3, chunks, rows);
}

const TRANSPARENT: [number, number, number] = [0, 0, 0];
const lightningTile = (level: number) => {
  const colors: [number, number, number][] = [
    TRANSPARENT,
    [250, 245, 0],
    [255, 170, 0],
    [255, 40, 0],
    [200, 0, 255],
  ];
  return paletteTile(
    colors,
    [0, 255, 255, 255, 255],
    0,
    level > 0 ? {[level]: 4} : {},
  );
};

function ctxWith(fetchFn: typeof fetch): FetchContext {
  return {
    fetchFn,
    now: new Date('2026-12-12T04:52:00Z'),
    credentials: {},
    userAgent: 'ATLAS-test',
  };
}

describe('tile geometry / frame selection', () => {
  test('245 zoom-8 tiles; centre of a known tile is in Japan', () => {
    expect(tileCoords().length).toBe(245);
    // ------------------
    // 東京付近
    // ------------------
    const {latitude, longitude} = tileCenterLatLon(227, 100);
    expect(latitude).toBeGreaterThan(35);
    expect(latitude).toBeLessThan(36.5);
    expect(longitude).toBeGreaterThan(139);
    expect(longitude).toBeLessThan(140.5);
  });
  test('time14 conversion rejects roll-overs', () => {
    expect(time14ToIso('20261212044000')).toBe('2026-12-12T04:40:00.000Z');
    expect(time14ToIso('20261301000000')).toBeNull();
    expect(time14ToIso('20261212')).toBeNull();
  });
  test('latest actual frame with required elements wins; forecast frames ignored', () => {
    const text = JSON.stringify([
      {
        basetime: '20261212044000',
        validtime: '20261212054000',
        elements: ['thns'],
      },
      {
        basetime: '20261212043500',
        validtime: '20261212043500',
        elements: ['liden'],
      },
      {
        basetime: '20261212043000',
        validtime: '20261212043000',
        elements: ['thns'],
      },
      {
        basetime: '20261212044000',
        validtime: '20261212044000',
        elements: ['thns'],
        member: 'immed0',
      },
    ]);
    const frame = parseTargetTimes(text, ['thns']);
    expect(frame.validtime).toBe('20261212044000');
    expect(frame.member).toBe('immed0');
    expect(frame.validtimeIso).toBe('2026-12-12T04:40:00.000Z');
  });
  test('missing frame / malformed entries are format errors', () => {
    expect(() => parseTargetTimes('[]', ['thns'])).toThrow();
    expect(() =>
      parseTargetTimes(JSON.stringify([{basetime: 'x'}]), ['thns']),
    ).toThrow();
    expect(() => parseTargetTimes('not json', ['thns'])).toThrow();
  });
});

describe('pngMaxLevel', () => {
  test('palette tile: maximum legend level; transparent-only is 0', () => {
    expect(pngMaxLevel(lightningTile(3), LIGHTNING_COLOR_LEVELS)).toBe(3);
    expect(pngMaxLevel(lightningTile(0), LIGHTNING_COLOR_LEVELS)).toBe(0);
    const mixed = paletteTile(
      [TRANSPARENT, [250, 245, 0], [200, 0, 255]],
      [0, 255, 255],
      0,
      {1: 100, 2: 1},
    );
    expect(pngMaxLevel(mixed, LIGHTNING_COLOR_LEVELS)).toBe(4);
  });
  test('risk colours map to levels 2..5', () => {
    const tile = paletteTile([TRANSPARENT, [12, 0, 12]], [0, 255], 0, {1: 2});
    expect(pngMaxLevel(tile, RISK_COLOR_LEVELS)).toBe(5);
  });
  test('unknown opaque colour and partial alpha are format errors', () => {
    const unknown = paletteTile([TRANSPARENT, [1, 2, 3]], [0, 255], 0, {1: 1});
    expect(() => pngMaxLevel(unknown, LIGHTNING_COLOR_LEVELS)).toThrow(
      /凡例にない色/,
    );
    const partial = paletteTile([TRANSPARENT, [250, 245, 0]], [0, 128], 0, {
      1: 1,
    });
    expect(() => pngMaxLevel(partial, LIGHTNING_COLOR_LEVELS)).toThrow(
      /半透明の画素/,
    );
  });
  test('RGBA tile and Sub/Up filters decode', () => {
    // ------------------
    // RGBA、フィルタ0の行、レベル2のピクセルが1つ。
    // ------------------
    const rows = new Uint8Array(256 * (1 + 256 * 4));
    rows[1 + 0] = 255;
    rows[1 + 1] = 170;
    rows[1 + 2] = 0;
    rows[1 + 3] = 255;
    expect(
      pngMaxLevel(png(256, 256, 8, 6, [], rows), LIGHTNING_COLOR_LEVELS),
    ).toBe(2);
    // ------------------------------------------------------------------
    // 1行目にフィルタ1（Sub）、以降にフィルタ2（Up）を使うパレット。
    // 復元後は1行目が全てインデックス1で、残りも同一。
    // ------------------------------------------------------------------
    const sub = new Uint8Array(256 * 257);
    sub[0] = 1;
    // ------------------
    // 先頭ピクセルはインデックス1、残りの差分は0 -> 全てインデックス1
    // ------------------
    sub[1] = 1;
    for (let y = 1; y < 256; y++) sub[y * 257] = 2;
    const tile = png(
      256,
      256,
      8,
      3,
      [
        chunk('PLTE', new Uint8Array([0, 0, 0, 250, 245, 0])),
        chunk('tRNS', new Uint8Array([0, 255])),
      ],
      sub,
    );
    expect(pngMaxLevel(tile, LIGHTNING_COLOR_LEVELS)).toBe(1);
  });
  test('non-PNG / wrong size are format errors', () => {
    expect(() =>
      pngMaxLevel(new TextEncoder().encode('<html>'), LIGHTNING_COLOR_LEVELS),
    ).toThrow();
    const small = png(
      16,
      16,
      8,
      3,
      [chunk('PLTE', new Uint8Array([0, 0, 0]))],
      new Uint8Array(16 * 17),
    );
    expect(() => pngMaxLevel(small, LIGHTNING_COLOR_LEVELS)).toThrow(
      /寸法が想定と違います/,
    );
  });
});

describe('jma-nowcast / jma-risk adapters', () => {
  const frame = {
    basetime: '20261212044000',
    validtime: '20261212044000',
    member: 'none',
    validtimeIso: '2026-12-12T04:40:00.000Z',
    fetchedAtIso: '2026-12-12T04:52:00.000Z',
  };
  test('nowcast parse: title has no tile coords, severity/expiry/metadata set', () => {
    const events = jmaNowcastAdapter.parse(
      JSON.stringify({
        frame,
        tiles: [
          {x: 227, y: 103, max_level: 3},
          {x: 228, y: 103, max_level: 0},
        ],
      }),
    );
    expect(events.length).toBe(1);
    const [e] = events;
    expect(e?.kind).toBe('lightning');
    expect(e?.title).toBe('雷活動度 やや激しい雷');
    expect(e?.title).not.toContain('227');
    expect(e?.severity).toBe('medium');
    expect(e?.externalId).toBe('nowc-thns-20261212044000-227-103');
    expect(e?.occurredAt).toBe('2026-12-12T04:40:00.000Z');
    // ------------------
    // fetch + 10分
    // ------------------
    expect(e?.expiresAt).toBe('2026-12-12T05:02:00.000Z');
    expect(e?.metadata).toEqual({
      level: 3,
      element: 'thns',
      tile: {x: 227, y: 103, zoom: 8},
    });
  });
  test('risk parse: land->sediment, inund/flood_mesh->flood, level<2 dropped', () => {
    const events = jmaRiskAdapter.parse(
      JSON.stringify({
        frame,
        tiles: [
          {element: 'land', x: 227, y: 100, max_level: 4},
          {element: 'inund', x: 227, y: 100, max_level: 2},
          {element: 'flood_mesh', x: 225, y: 101, max_level: 5},
          {element: 'land', x: 224, y: 105, max_level: 1},
        ],
      }),
    );
    expect(events.slice(0, 3).map(e => [e.kind, e.title, e.severity])).toEqual([
      ['sediment', 'キキクル 土砂災害 危険', 'high'],
      ['flood', 'キキクル 浸水害 注意', 'low'],
      ['flood', 'キキクル 洪水害 災害切迫', 'critical'],
    ]);
    // ---------------------------------------------------------
    // 加えて都道府県別の hazard-risk active set（安定した同一性、
    // 要素間の最大レベル、expiresAt のバックストップ）。
    // ---------------------------------------------------------
    const hazard = events.filter(e => e.kind === 'hazard-risk');
    expect(hazard.length).toBeGreaterThanOrEqual(1);
    for (const h of hazard) {
      expect(h.externalId).toMatch(/^hazard-risk-\d{2}$/);
      expect(h.metadata?.prefName).toBe(h.region);
      expect(h.metadata?.released).toBe(false);
      expect(h.expiresAt).toBe('2026-12-12T05:02:00.000Z');
    }
    expect(Math.max(...hazard.map(h => h.metadata?.maxLevel as number))).toBe(
      5,
    );
    expect(
      jmaRiskAdapter.parseActiveSet!(JSON.stringify({frame, tiles: []}))
        .coverage,
    ).toEqual({scopes: null, complete: true});
  });
  test('nowcast fetch: targetTimes + tiles, 404 tile is level 0', async () => {
    const seen: string[] = [];
    const fetchFn = (async (url: string) => {
      seen.push(url);
      if (url.endsWith('targetTimes_N3.json')) {
        return Response.json([
          {
            basetime: '20261212044000',
            validtime: '20261212044000',
            elements: ['thns'],
          },
        ]);
      }
      if (url.endsWith('/surf/thns/8/227/103.png')) {
        return new Response(Buffer.from(lightningTile(4)), {status: 200});
      }
      return new Response('not found', {status: 404});
    }) as typeof fetch;
    const raw = await jmaNowcastAdapter.fetch(ctxWith(fetchFn));
    const events = jmaNowcastAdapter.parse(raw.body);
    expect(seen.length).toBe(1 + 245);
    expect(events.length).toBe(1);
    expect(events[0]?.title).toBe('雷活動度 激しい雷');
    expect(events[0]?.severity).toBe('high');
  });
  test('risk fetch: member from frame is used in tile URLs, 3 elements', async () => {
    const tileUrls: string[] = [];
    const riskTile = paletteTile([TRANSPARENT, [255, 40, 0]], [0, 255], 0, {
      1: 1,
    });
    const fetchFn = (async (url: string) => {
      if (url.endsWith('risk/targetTimes.json')) {
        return Response.json([
          {
            basetime: '20261212044000',
            validtime: '20261212044000',
            member: 'immed0',
            elements: ['land', 'inund', 'flood_mesh'],
          },
        ]);
      }
      tileUrls.push(url);
      return url.includes('/surf/land/8/227/100.png')
        ? new Response(Buffer.from(riskTile), {status: 200})
        : new Response('not found', {status: 404});
    }) as typeof fetch;
    const raw = await jmaRiskAdapter.fetch(ctxWith(fetchFn));
    expect(tileUrls.length).toBe(245 * 3);
    expect(
      tileUrls.every(u =>
        u.includes('/risk/20261212044000/immed0/20261212044000/'),
      ),
    ).toBe(true);
    const events = jmaRiskAdapter.parse(raw.body);
    expect(events.map(e => e.kind)).toEqual(['sediment', 'hazard-risk']);
    expect(events[0]?.title).toBe('キキクル 土砂災害 警戒');
  });
  test('tilePrefectureLevels: coloured pixel positions map to prefectures', () => {
    const tile = paletteTile([TRANSPARENT, [170, 0, 170]], [0, 255], 0, {
      1: 4096,
    });
    const levels = tilePrefectureLevels(tile, RISK_COLOR_LEVELS, 227, 100);
    expect(Object.values(levels)).toContain(4);
    expect(Object.keys(levels).length).toBeGreaterThanOrEqual(1);
  });
  test('tile HTTP error (non-404) fails the whole frame with status preserved', async () => {
    const fetchFn = (async (url: string) => {
      if (url.endsWith('targetTimes_N3.json')) {
        return Response.json([
          {
            basetime: '20261212044500',
            validtime: '20261212044500',
            elements: ['thns'],
          },
        ]);
      }
      return new Response('slow down', {status: 429});
    }) as typeof fetch;
    await expect(
      jmaNowcastAdapter.fetch(ctxWith(fetchFn)),
    ).rejects.toMatchObject({status: 429});
  });
});

/*
 * ------------------
 * dmdss
 * ------------------
 */

const VXSE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">
  <Control><Title>震源・震度に関する情報</Title></Control>
  <Head><Title>震源・震度に関する情報</Title>
    <Headline><Text>１２日１３時００分ころ、地震がありました。</Text></Headline>
  </Head>
  <Body><Earthquake>
    <OriginTime>2026-12-12T13:00:00+09:00</OriginTime>
    <Hypocenter><Area><Name>千葉県沖</Name>
      <Coordinate>+35.5+140.5-40000/</Coordinate></Area></Hypocenter>
    <Magnitude type="Mj" description="マグニチュード">5.8</Magnitude>
  </Earthquake>
  <Intensity><Observation><MaxInt>5+</MaxInt>
    <Pref><Name>千葉県</Name><Code>12</Code><MaxInt>5+</MaxInt>
      <Area><Name>千葉県北東部</Name><Code>450</Code><MaxInt>5+</MaxInt>
        <City><Name>旭市</Name><Code>1221500</Code><MaxInt>5+</MaxInt>
          <IntensityStation><Name>旭市南堀之内</Name><Int>5+</Int></IntensityStation>
        </City>
        <City><Name>銚子市</Name><Code>1220200</Code><MaxInt>4</MaxInt></City>
      </Area>
    </Pref>
  </Observation></Intensity>
  <Comments><ForecastComment><Text>この地震による津波の心配はありません。</Text></ForecastComment></Comments>
  </Body>
</Report>`;

function dataMessage(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'data',
    id: 'msg-1',
    classification: 'telegram.earthquake',
    head: {
      type: 'VXSE53',
      author: '気象庁',
      time: '2026-12-12T13:01:00+09:00',
      eventId: '20261212130000',
      serial: 1,
      headline: '見出し',
    },
    format: 'xml',
    body: VXSE_XML,
    ...overrides,
  };
}

describe('dmdss message conversion', () => {
  test('telegram.earthquake XML -> quake event with hypocentre fields', () => {
    const [e] = parseDmdssMessage(JSON.stringify(dataMessage()));
    expect(e?.sourceId).toBe('dmdss');
    expect(e?.kind).toBe('quake');
    expect(e?.title).toBe('震源・震度に関する情報');
    expect(e?.body).toContain('地震がありました');
    expect(e?.region).toBe('千葉県沖');
    expect(e?.magnitude).toBe(5.8);
    expect(e?.depthKm).toBe(40);
    expect(e?.latitude).toBe(35.5);
    expect(e?.longitude).toBe(140.5);
    expect(e?.occurredAt).toBe('2026-12-12T04:00:00.000Z');
    // ------------------
    // EventIDで系列を束ねる（段階ごとに別行を作らない）。
    // ------------------
    expect(e?.externalId).toBe('dmdss-quake-20261212130000');
    expect(e?.metadata?.maxIntensity).toBe('5強');
    // ------------------
    // 震度点・最大震度・津波区分・段階が正本形で構造化される。
    // ------------------
    expect(e?.metadata?.maxScale).toBe(50);
    expect(e?.metadata?.tsunamiStatus).toBe('none');
    expect(e?.metadata?.issueType).toBe('DetailScale');
    expect(e?.metadata?.intensityPoints).toEqual([
      {pref: '千葉県', addr: '旭市南堀之内', scale: 50, isArea: false},
      {pref: '千葉県', addr: '銚子市', scale: 40, isArea: false},
    ]);
    expect(e?.metadata?.classification).toBe('telegram.earthquake');
    expect(e?.metadata?.magType).toBe('Mj');
    expect(e?.metadata?.reviewStatus).toBe('preliminary');
    expect(e?.metadata?.sourceUpdatedAt).toBe('2026-12-12T13:01:00+09:00');
  });
  test('hypocentre update joins the quake series with headline coords', () => {
    // ------------------
    // 震源要素更新（VXSE61）は本報と同じEventID系列として
    // 更新し、座標要素が無くても見出しの震源表記から補う。
    // 別行になると震度・津波区分の無い空カードが並行する。
    // ------------------
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">
  <Control><Title>顕著な地震の震源要素更新のお知らせ</Title></Control>
  <Head><Title>顕著な地震の震源要素更新のお知らせ</Title>
    <EventID>20261212130000</EventID>
    <Headline><Text>令和8年12月19日0時15分をもって、地震の発生場所と規模を更新します。震源: 北海道東方沖(北緯43度41.3分 東経146度58.7分 深さ52km) 規模: M7.4</Text></Headline>
  </Head>
  <Body><Earthquake>
    <OriginTime>2026-12-12T13:00:00+09:00</OriginTime>
    <Hypocenter><Area><Name>北海道東方沖</Name></Area></Hypocenter>
    <Magnitude type="Mj">7.4</Magnitude>
  </Earthquake>
  <Comments>
    <ForecastComment><Text>津波に関する情報を発表しています。</Text></ForecastComment>
    <ForecastComment><Text>津波予報（若干の海面変動）を発表中です。</Text></ForecastComment>
  </Comments>
  </Body>
</Report>`;
    const [e] = parseDmdssMessage(
      JSON.stringify(
        dataMessage({
          head: {
            type: 'VXSE61',
            author: '気象庁',
            time: '2026-12-19T00:15:00+09:00',
            eventId: '20261212130000',
            headline: '震源要素更新',
          },
          body: xml,
        }),
      ),
    );
    expect(e?.externalId).toBe('dmdss-quake-20261212130000');
    expect(e?.magnitude).toBe(7.4);
    expect(e?.latitude).toBeCloseTo(43.688, 2);
    expect(e?.longitude).toBeCloseTo(146.978, 2);
    expect(e?.depthKm).toBe(52);
    expect(e?.metadata?.tsunamiStatus).toBe('non-effective');
  });
  test('municipal station asterisk is normalized out of addr', () => {
    /* ------------------
       自治体震度計の観測点名末尾「＊」（半角*含む）は、p2p経路・
       観測点マスタの＊無し表記に合わせてaddrから除く。自治体
       震度計であることはisMunicipalに残し、＊無しの点は従来形。
       ------------------ */
    const xml = VXSE_XML.replace(
      '<IntensityStation><Name>旭市南堀之内</Name><Int>5+</Int></IntensityStation>',
      '<IntensityStation><Name>京丹波町本庄＊</Name><Int>5+</Int></IntensityStation>' +
        '<IntensityStation><Name>旭市南堀之内*</Name><Int>4</Int></IntensityStation>' +
        '<IntensityStation><Name>旭市役所</Name><Int>3</Int></IntensityStation>',
    );
    const [e] = parseDmdssMessage(JSON.stringify(dataMessage({body: xml})));
    expect(e?.metadata?.intensityPoints).toEqual([
      {
        pref: '千葉県',
        addr: '京丹波町本庄',
        scale: 50,
        isArea: false,
        isMunicipal: true,
      },
      {
        pref: '千葉県',
        addr: '旭市南堀之内',
        scale: 40,
        isArea: false,
        isMunicipal: true,
      },
      {pref: '千葉県', addr: '旭市役所', scale: 30, isArea: false},
      {pref: '千葉県', addr: '銚子市', scale: 40, isArea: false},
    ]);
    const points = e?.metadata?.intensityPoints as {addr: string}[];
    expect(points.every(p => !/[*＊]/.test(p.addr))).toBe(true);
  });
  test('eew.forecast classification -> eew; VTSE head -> tsunami', () => {
    const [eew] = parseDmdssMessage(
      JSON.stringify(
        dataMessage({
          classification: 'eew.forecast',
          head: {
            type: 'VXSE43',
            time: '2026-12-12T13:01:00+09:00',
            eventId: 'e1',
            headline: '緊急地震速報',
          },
        }),
      ),
    );
    expect(eew?.kind).toBe('eew');
    const [tsunami] = parseDmdssMessage(
      JSON.stringify(
        dataMessage({
          id: undefined,
          head: {
            type: 'VTSE41',
            time: '2026-12-12T13:01:00+09:00',
            eventId: 'e2',
          },
          body: '<Report><Head><Title>津波警報</Title></Head></Report>',
        }),
      ),
    );
    expect(tsunami?.kind).toBe('tsunami');
    expect(tsunami?.externalId).toBe(
      'dmdss-VTSE41-e2-2026-12-12T13:01:00+09:00',
    );
  });
  test('EEW VXSE44/45 pair shares one series; forecast areas extracted', () => {
    /* ------------------
       2026-12-14 岩手県沿岸北部EEWの再現。dmdata headには
       eventId/serialが無く、系列同一性・報番号・予想震度分布は
       XML Head/Body側にある。VXSE44とVXSE45は同じEventIDの
       同一報で、別系列にしてはならない。
       ------------------ */
    const eewXml = (title: string, serial: number, final: boolean) =>
      `<?xml version="1.0" encoding="UTF-8"?>
<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">
  <Control><Title>${title}</Title></Control>
  <Head><Title>${title}</Title>
    <ReportDateTime>2026-12-14T01:54:52+09:00</ReportDateTime>
    <TargetDateTime>2026-12-14T01:53:51+09:00</TargetDateTime>
    <EventID>20261214015359</EventID>
    <InfoType>発表</InfoType><Serial>${serial}</Serial>
    <Headline><Text>岩手県沿岸北部で地震　最大震度2程度${final ? '（第8報、最終）' : ''}</Text></Headline>
  </Head>
  <Body><Earthquake>
    <OriginTime>2026-12-14T01:53:51+09:00</OriginTime>
    <Hypocenter><Area><Name>岩手県沿岸北部</Name>
      <Coordinate>+39.4+142.0-60000/</Coordinate></Area></Hypocenter>
    <Magnitude type="Mj">4.2</Magnitude>
  </Earthquake>
  <Intensity><Forecast>
    <ForecastInt><From>2</From><To>2</To></ForecastInt>
    <Pref><Name>岩手県</Name><Code>03</Code>
      <Area><Name>岩手県沿岸北部</Name><Code>210</Code>
        <Category><Kind><Name>緊急地震速報（予報）</Name></Kind></Category>
        <ForecastInt><From>2</From><To>2</To></ForecastInt>
        <ArrivalTime>2026-12-14T01:54:10+09:00</ArrivalTime>
      </Area>
      <Area><Name>岩手県沿岸南部</Name><Code>211</Code>
        <Category><Kind><Name>緊急地震速報（予報）</Name></Kind></Category>
        <ForecastInt><From>1</From><To>2</To></ForecastInt>
      </Area>
    </Pref>
  </Forecast></Intensity>
  ${final ? '<NextAdvisory>この情報をもって、緊急地震速報：最終報とします。</NextAdvisory>' : ''}
  </Body>
</Report>`;
    const message = (headType: string, xml: string, id: string) =>
      JSON.stringify({
        type: 'data',
        id,
        classification: 'eew.forecast',
        head: {
          type: headType,
          author: '気象庁',
          time: '2026-12-14T01:54:00+09:00',
        },
        format: 'xml',
        body: xml,
      });
    const [vxse44] = parseDmdssMessage(
      message('VXSE44', eewXml('緊急地震速報（予報）', 8, true), 'msg-a'),
    );
    const [vxse45] = parseDmdssMessage(
      message('VXSE45', eewXml('緊急地震速報（地震動予報）', 8, true), 'msg-b'),
    );
    expect(vxse44?.kind).toBe('eew');
    expect(vxse44?.externalId).toBe('dmdss-eew-20261214015359');
    expect(vxse45?.externalId).toBe(vxse44?.externalId);
    expect(vxse44?.title).toBe('緊急地震速報（予報）');
    expect(vxse45?.title).toBe('緊急地震速報（予報）');
    expect(vxse44?.occurredAt).toBe('2026-12-13T16:53:51.000Z');
    expect(vxse44?.metadata?.eventId).toBe('20261214015359');
    expect(vxse44?.metadata?.serial).toBe(8);
    expect(vxse44?.metadata?.isFinal).toBe(true);
    expect(vxse44?.metadata?.isWarn).toBe(false);
    expect(vxse44?.metadata?.maxIntensity).toBe('2');
    expect(vxse44?.metadata?.maxScale).toBe(20);
    expect(vxse44?.metadata?.estScale).toBe(20);
    expect(vxse44?.metadata?.announcedAt).toBe('2026-12-13T16:54:52.000Z');
    expect(vxse44?.metadata?.sourceUpdatedAt).toBe('2026-12-13T16:54:52.000Z');
    expect(vxse44?.metadata?.areaScales).toEqual([
      {
        pref: '岩手県',
        name: '岩手県沿岸北部',
        scale: 20,
        scaleTo: 20,
        lgFrom: null,
        lgTo: null,
      },
      {
        pref: '岩手県',
        name: '岩手県沿岸南部',
        scale: 10,
        scaleTo: 20,
        lgFrom: null,
        lgTo: null,
      },
    ]);
    expect(vxse44?.metadata?.areaArrivals).toEqual([
      {pref: '岩手県', arrivalTime: '2026-12-13T16:54:10.000Z'},
    ]);
  });
  test('VXSE51 scale prompt uses TargetDateTime as origin time', () => {
    /* ------------------
       震度速報はOriginTimeを持たない。発生時刻はTargetDateTimeで、
       発表時刻（ReportDateTime/head.time）に落とすとp2pの発生時刻
       とずれて同一地震と照合できない。
       ------------------ */
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">
  <Control><Title>震度速報</Title></Control>
  <Head><Title>震度速報</Title>
    <ReportDateTime>2026-12-14T01:55:29+09:00</ReportDateTime>
    <TargetDateTime>2026-12-14T01:53:00+09:00</TargetDateTime>
    <EventID>20261214015351</EventID>
    <InfoType>発表</InfoType><Serial>1</Serial>
    <Headline><Text>１４日０１時５３分ころ、地震による強い揺れを感じました。</Text></Headline>
  </Head>
  <Body><Intensity><Observation><MaxInt>3</MaxInt>
    <Pref><Name>岩手県</Name><MaxInt>3</MaxInt>
      <Area><Name>岩手県沿岸南部</Name><MaxInt>3</MaxInt></Area>
    </Pref>
  </Observation></Intensity></Body>
</Report>`;
    const [e] = parseDmdssMessage(
      JSON.stringify({
        type: 'data',
        id: 'msg-51',
        classification: 'telegram.earthquake',
        head: {
          type: 'VXSE51',
          author: '気象庁',
          time: '2026-12-14T01:55:00+09:00',
        },
        format: 'xml',
        body: xml,
      }),
    );
    expect(e?.kind).toBe('quake');
    expect(e?.externalId).toBe('dmdss-quake-20261214015351');
    expect(e?.occurredAt).toBe('2026-12-13T16:53:00.000Z');
    expect(e?.metadata?.issueType).toBe('ScalePrompt');
    expect(e?.metadata?.maxScale).toBe(30);
    expect(e?.metadata?.intensityPoints).toEqual([
      {pref: '岩手県', addr: '岩手県沿岸南部', scale: 30, isArea: true},
    ]);
    expect(e?.metadata?.sourceUpdatedAt).toBe('2026-12-13T16:55:29.000Z');
  });
  test('gzip+base64 and base64 bodies decode; broken gzip is a format error', () => {
    const gz = gzipSync(Buffer.from(VXSE_XML, 'utf8')).toString('base64');
    const [e] = parseDmdssMessage(
      JSON.stringify(
        dataMessage({
          compression: 'gzip',
          encoding: 'base64',
          body: gz,
        }),
      ),
    );
    expect(e?.magnitude).toBe(5.8);
    expect(
      decodeDmdssBody({
        encoding: 'base64',
        body: Buffer.from('本文', 'utf8').toString('base64'),
      }),
    ).toBe('本文');
    expect(() =>
      decodeDmdssBody({compression: 'gzip', body: 'not-gzip'}),
    ).toThrow();
  });
  test('non-data messages produce no events', () => {
    expect(parseDmdssMessage(JSON.stringify({type: 'start'}))).toEqual([]);
    expect(
      parseDmdssMessage(JSON.stringify({type: 'ping', pingId: 'p1'})),
    ).toEqual([]);
    expect(parseDmdssMessage(JSON.stringify({type: 'data'}))).toEqual([]);
  });
  test('volcano / weather / scheduled classifications map to kinds', () => {
    /* ------------------
       全区分購読時の種別判定。電文コードを正とし、地域・官署・
       コードを経路横断照合用に保持する。集合型（警報・予報）は
       系列externalIdで再発行を同じ行へ束ねる。
       ------------------ */
    const telegram = (
      classification: string,
      code: string,
      title: string,
      headline: string,
      author = '気象庁',
    ) =>
      parseDmdssMessage(
        JSON.stringify({
          type: 'data',
          id: `msg-${code}`,
          classification,
          head: {
            type: code,
            author,
            time: '2026-12-14T03:00:00+09:00',
            headline,
          },
          format: 'xml',
          body:
            '<?xml version="1.0" encoding="UTF-8"?>\n<Report>' +
            `<Control><Title>${title}</Title></Control>` +
            `<Head><Title>${title}</Title>` +
            '<ReportDateTime>2026-12-14T03:00:30+09:00</ReportDateTime>' +
            '<TargetDateTime>2026-12-15T03:00:00+09:00</TargetDateTime>' +
            '<EventID>20261214030000</EventID><InfoType>発表</InfoType>' +
            `<Serial>1</Serial><Headline><Text>${headline}</Text></Headline>` +
            '</Head><Body/></Report>',
        }),
      )[0];
    const volcano = telegram(
      'telegram.volcano',
      'VFVO53',
      '火山名　桜島　降灰予報（定時）',
      '【火山名　桜島　降灰予報（定時）】現在、桜島は噴火警戒レベル３です。',
    );
    expect(volcano?.kind).toBe('volcano');
    expect(volcano?.region).toBe('桜島');
    expect(volcano?.metadata?.code).toBe('VFVO53');
    expect(volcano?.metadata?.author).toBe('気象庁');
    const eruption = telegram(
      'telegram.volcano',
      'VFSV50',
      '噴火速報',
      '【噴火速報】桜島で噴火が発生しました。',
    );
    expect(eruption?.kind).toBe('volcano');
    expect(eruption?.severity).toBe('high');
    const warning = telegram(
      'telegram.weather',
      'VPWW53',
      '気象特別警報・警報・注意報',
      '【石川県気象警報・注意報】石川県では、大雨警報を発表しました。',
      '金沢地方気象台',
    );
    expect(warning?.kind).toBe('warning');
    expect(warning?.region).toBe('石川県');
    expect(warning?.severity).toBe('medium');
    expect(warning?.externalId).toBe('dmdss-VPWW53-金沢地方気象台-石川県');
    // ------------------
    // 対象時刻（未来）ではなく発表時刻が発生時刻になる。
    // ------------------
    expect(warning?.occurredAt).toBe('2026-12-13T18:00:30.000Z');
    const allClear = telegram(
      'telegram.weather',
      'VPWW53',
      '気象特別警報・警報・注意報',
      '【石川県気象警報・注意報】注意報を解除します。',
      '金沢地方気象台',
    );
    expect(allClear?.externalId).toBe(warning?.externalId);
    expect(allClear?.state).toBe('resolved');
    expect(
      telegram(
        'telegram.weather',
        'VPHW50',
        '竜巻注意情報',
        '【竜巻注意情報】竜巻などの激しい突風に注意してください。',
      )?.kind,
    ).toBe('tornado');
    expect(
      telegram(
        'telegram.weather',
        'VXWW50',
        '土砂災害警戒情報',
        '【石川県土砂災害警戒情報】土砂災害に警戒してください。',
      )?.kind,
    ).toBe('sediment');
    expect(
      telegram(
        'telegram.weather',
        'VXKO50',
        '記録的短時間大雨情報',
        '【記録的短時間大雨情報】記録的な大雨を観測しました。',
      )?.kind,
    ).toBe('record-rain');
    expect(
      telegram(
        'telegram.weather',
        'VPFT50',
        '熱中症警戒アラート',
        '【熱中症警戒アラート】熱中症に警戒してください。',
      )?.kind,
    ).toBe('heat');
    const forecast = telegram(
      'telegram.scheduled',
      'VPFD50',
      '府県天気予報',
      '【石川県府県天気予報】曇りでしょう。',
      '金沢地方気象台',
    );
    expect(forecast?.kind).toBe('forecast');
    expect(forecast?.region).toBe('石川県');
    expect(forecast?.externalId).toBe('dmdss-VPFD50-金沢地方気象台-石川県');
    expect(
      telegram(
        'telegram.scheduled',
        'VPFW50',
        '週間天気予報',
        '【石川県府県週間天気予報】曇りの日が多いでしょう。',
        '金沢地方気象台',
      )?.kind,
    ).toBe('forecast');
    expect(
      telegram(
        'telegram.earthquake',
        'VYSE51',
        '南海トラフ地震臨時情報（巨大地震警戒）',
        '【南海トラフ地震臨時情報】巨大地震に警戒してください。',
      )?.kind,
    ).toBe('quake-advisory');
  });
  test('unknown telegrams are dropped, never delivered as EEW', () => {
    /* ------------------
       従来のEEWフォールバック回帰防止。判定できない電文と、
       集約版と重複する変種コード（VPWW54-61等）は落とす。
       ------------------ */
    const unknown = parseDmdssMessage(
      JSON.stringify({
        type: 'data',
        id: 'msg-unknown',
        classification: 'telegram.earthquake',
        head: {type: 'ZZZZ99', author: '気象庁', headline: '不明な情報'},
        format: 'xml',
        body: '<Report><Head><Title>不明な情報</Title></Head></Report>',
      }),
    );
    expect(unknown).toEqual([]);
    const duplicateVariant = parseDmdssMessage(
      JSON.stringify({
        type: 'data',
        id: 'msg-vpww54',
        classification: 'telegram.weather',
        head: {
          type: 'VPWW54',
          author: '金沢地方気象台',
          headline: '【石川県気象警報・注意報】大雨警報を発表しました。',
        },
        format: 'xml',
        body:
          '<Report><Head><Title>気象警報・注意報</Title>' +
          '<Headline><Text>【石川県気象警報・注意報】大雨警報を発表しました。</Text></Headline>' +
          '</Head></Report>',
      }),
    );
    expect(duplicateVariant).toEqual([]);
  });
  test('eew.warning copy shares the eew.forecast series row', () => {
    /* ------------------
       eew.warning は eew.forecast の部分集合で同一VXSE43が重複
       到着する。系列externalIdが同じため別行・別投稿にならない。
       ------------------ */
    const xml =
      '<Report><Head><Title>緊急地震速報（警報）</Title>' +
      '<ReportDateTime>2026-12-14T03:00:10+09:00</ReportDateTime>' +
      '<EventID>20261214030000</EventID><InfoType>発表</InfoType>' +
      '<Serial>3</Serial>' +
      '<Headline><Text>強い揺れに警戒してください。</Text></Headline>' +
      '</Head><Body/></Report>';
    const message = (classification: string, id: string) =>
      parseDmdssMessage(
        JSON.stringify({
          type: 'data',
          id,
          classification,
          head: {type: 'VXSE43', author: '気象庁'},
          format: 'xml',
          body: xml,
        }),
      )[0];
    const forecast = message('eew.forecast', 'msg-f');
    const warning = message('eew.warning', 'msg-w');
    expect(forecast?.kind).toBe('eew');
    expect(warning?.kind).toBe('eew');
    expect(warning?.externalId).toBe(forecast?.externalId);
    expect(warning?.title).toBe('緊急地震速報（警報）');
  });
});

describe('dmdss socket creation', () => {
  test('classifications default / override parsing', () => {
    // ------------------
    // 既定は地震・津波＋EEW予報・警報（未契約区分で全体403にしない）。
    // ------------------
    expect(parseDmdssClassifications(null)).toEqual([
      'telegram.earthquake',
      'eew.forecast',
      'eew.warning',
    ]);
    // ------------------
    // 契約済みなら全6区分をenvで指定できる。
    // ------------------
    expect(
      parseDmdssClassifications(
        'eew.forecast,eew.warning,telegram.earthquake,telegram.volcano,' +
          'telegram.weather,telegram.scheduled',
      ),
    ).toEqual([
      'eew.forecast',
      'eew.warning',
      'telegram.earthquake',
      'telegram.volcano',
      'telegram.weather',
      'telegram.scheduled',
    ]);
    expect(
      parseDmdssClassifications(' eew.forecast , telegram.weather '),
    ).toEqual(['eew.forecast', 'telegram.weather']);
    expect(buildDmdssSocketRequest()).toEqual({
      classifications: ['telegram.earthquake', 'eew.forecast', 'eew.warning'],
      appName: 'ATLAS',
    });
  });
  test('POST /v2/socket with Basic auth (key as username), returns ticket URL', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seenUrl = url;
      seenInit = init;
      return Response.json({
        status: 'ok',
        websocket: {url: 'wss://example.invalid/socket?ticket=x'},
      });
    }) as typeof fetch;
    const url = await requestDmdssSocketUrl({apiKey: 'test-key', fetchFn});
    expect(url).toBe('wss://example.invalid/socket?ticket=x');
    expect(seenUrl).toBe('https://api.dmdata.jp/v2/socket');
    expect(seenUrl).not.toContain('test-key');
    expect(seenInit?.method).toBe('POST');
    const headers = seenInit?.headers as Record<string, string>;
    expect(
      Buffer.from(
        headers.Authorization!.replace('Basic ', ''),
        'base64',
      ).toString(),
    ).toBe('test-key:');
    expect(JSON.parse(String(seenInit?.body))).toEqual({
      classifications: ['telegram.earthquake', 'eew.forecast', 'eew.warning'],
      appName: 'ATLAS',
    });
  });
  test('auth failure carries status and never leaks the key', async () => {
    const fetchFn = (async () =>
      new Response('unauthorized', {status: 401})) as unknown as typeof fetch;
    const err = await requestDmdssSocketUrl({
      apiKey: 'secret-key',
      fetchFn,
    }).catch(e => e);
    expect(err.status).toBe(401);
    expect(String(err.message)).not.toContain('secret-key');
  });
});
