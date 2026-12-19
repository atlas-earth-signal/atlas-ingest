import {describe, test} from 'node:test';

import {expect} from 'expect';
import {damageFromRuns} from './fdma-pdf.ts';
import type {PdfTextRun} from './fdma-pdf.ts';
import {fdmaAdapter} from './adapters-env.ts';

/*
 * ------------------
 * 合成した被害表
 * ------------------
 */

// ------------------
// 実表の境界（2026-12-12 に確認）。
// ------------------
const BOUNDARIES = [
  65.4, 109, 153, 187.2, 221.5, 255.7, 289.9, 324.1, 358.3, 392.5, 426.7, 461,
  495.2, 529.4, 563.6,
];

function run(x: number, y: number, text: string): PdfTextRun {
  return {x, y, fontSize: 8.648, charSpacing: 0, text};
}

function tableRuns(totalInjured: string): PdfTextRun[] {
  const cell = (column: number, y: number, text: string) =>
    run(BOUNDARIES[column]! + 20, y, text);
  return [
    run(70, 640, '都道'),
    run(88, 640, '府県'),
    run(122, 640, '死者'),
    run(366, 640, '全壊'),
    // ------------------
    // 鹿児島県： 重傷1 軽傷1 小計2 合計2 全壊1 半壊34 一部549 住家603
    // ------------------
    run(70, 580, '鹿児'),
    run(88, 580, '島県'),
    cell(4, 580, '1'),
    cell(5, 580, '1'),
    cell(6, 580, '2'),
    cell(7, 580, '2'),
    cell(8, 580, '1'),
    cell(9, 580, '34'),
    cell(11, 580, '19'),
    cell(12, 580, '549'),
    cell(13, 580, '603'),
    // ------------------
    // 沖縄県： 軽傷12 小計12 合計12 一部7 住家7
    // ------------------
    run(74, 565, '沖縄'),
    run(92, 565, '県'),
    cell(5, 565, '12'),
    cell(6, 565, '12'),
    cell(7, 565, '12'),
    cell(12, 565, '7'),
    cell(13, 565, '7'),
    // ------------------
    // 合計
    // ------------------
    run(74, 550, '合　'),
    run(92, 550, '計'),
    cell(4, 550, '1'),
    cell(5, 550, '13'),
    cell(6, 550, totalInjured),
    cell(7, 550, '14'),
    cell(8, 550, '1'),
    cell(9, 550, '34'),
    cell(11, 550, '19'),
    cell(12, 550, '556'),
    cell(13, 550, '610'),
  ];
}

describe('fdma damage table extraction', () => {
  test('geometry + arithmetic validation yields structured rows', () => {
    const damage = damageFromRuns(tableRuns('14'), BOUNDARIES);
    expect(damage?.prefectures.map(r => r.name)).toEqual([
      '鹿児島県',
      '沖縄県',
    ]);
    expect(damage?.total).toMatchObject({
      name: '合計',
      deaths: null,
      injuredSerious: 1,
      injuredMinor: 13,
      injuredTotal: 14,
      humanTotal: 14,
      housesDestroyed: 1,
      housesTotal: 610,
    });
    // ------------------
    // 空セルは null（未報告）のままで、ゼロには決してしない。
    // ------------------
    expect(damage?.prefectures[1]?.deaths).toBeNull();
    expect(damage?.prefectures[1]?.injuredSerious).toBeNull();
  });

  test('arithmetic mismatch refuses the whole table', () => {
    expect(damageFromRuns(tableRuns('15'), BOUNDARIES)).toBeNull();
  });

  test('missing header or rules refuses extraction', () => {
    expect(damageFromRuns([run(70, 580, '鹿児島県')], BOUNDARIES)).toBeNull();
    expect(damageFromRuns(tableRuns('14'), [])).toBeNull();
  });

  test('fdma parse: bundle damage lands in metadata, plain index HTML still parses', () => {
    const indexHtml =
      '<h1>災害情報一覧</h1>' +
      '<a href="/disaster/info/items/20260804taihuu13gou7.pdf">' +
      '令和8年台風第13号による被害及び消防機関等の対応状況（第7報）' +
      '（R8.11.18更新）</a>';
    const damage = damageFromRuns(tableRuns('14'), BOUNDARIES);
    const events = fdmaAdapter.parse(
      JSON.stringify({
        indexHtml,
        reports: {
          '/disaster/info/items/20260804taihuu13gou7.pdf': {damage, hq: []},
        },
      }),
    );
    expect(events[0]?.metadata).toMatchObject({
      stem: '20260804taihuu13gou7',
      reportNo: 7,
      hq: [],
    });
    expect(events[0]?.metadata?.damage).toMatchObject({
      total: {injuredTotal: 14},
    });
    expect(events[0]?.body).toContain('負傷者14人');
    const plain = fdmaAdapter.parse(indexHtml);
    expect(plain[0]?.metadata?.damage).toBeNull();
  });
});
