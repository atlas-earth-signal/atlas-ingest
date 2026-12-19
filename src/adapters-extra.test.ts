import {describe, test} from 'node:test';

import {expect} from 'expect';
import {SourceFormatError} from './adapter.ts';
import {hkoAdapter, nowphasAdapter} from './adapters-extra.ts';

/*
 * ------------------
 * NOWPHAS の fixture
 * ------------------
 */

function nowphasBundle(): string {
  const points: string[] = [];
  const rows: string[] = [];
  for (let i = 0; i < 60; i++) {
    const code = 101 + i;
    points.push(
      `<point code="${code}" name="観測点${code}" lat="35.0" lon="139.0" ` +
        `kansokumode="0" except2hr="${code === 102 ? 1 : 0}" gFlg="100"/>`,
    );
    rows.push(
      `<mapdata code="${code}"><yugiha></yugiha><shiyuki></shiyuki>` +
        '<namimuki></namimuki></mapdata>',
    );
  }
  // ------------------
  // 101: 正常、102: 偶数時の推定値、103: 欠測センチネル。
  // ------------------
  rows[0] =
    '<mapdata code="101"><yugiha>1.25</yugiha>' +
    '<shiyuki>7.5</shiyuki><namimuki>NE</namimuki></mapdata>';
  rows[1] =
    '<mapdata code="102"><yugiha>(0.80)</yugiha>' +
    '<shiyuki>5.0</shiyuki><namimuki>S</namimuki></mapdata>';
  rows[2] =
    '<mapdata code="103"><yugiha>99999</yugiha>' +
    '<shiyuki>99999</shiyuki><namimuki></namimuki></mapdata>';
  // ------------------
  // GPS ブイ区分（800-899）は GPS フレーム時刻を使う。
  // ------------------
  points.push(
    '<point code="801" name="GPS地点" lat="34.0" lon="138.0" ' +
      'kansokumode="0" except2hr="0" gFlg="100"/>',
  );
  rows.push(
    '<mapdata code="801"><yugiha>2.00</yugiha><shiyuki>9.0</shiyuki>' +
      '<namimuki>SSW</namimuki></mapdata>',
  );
  return JSON.stringify({
    setupXml: `<points>${points.join('')}</points>`,
    mapXml:
      '<DataMap time20min="202612121900" time2hr="202612121800" ' +
      `time20minGPS="202612121920">${rows.join('')}</DataMap>`,
  });
}

describe('nowphas adapter', () => {
  test('valid stations become wave events; missing values are skipped', () => {
    const events = nowphasAdapter.parse(nowphasBundle());
    expect(events.map(e => e.externalId)).toEqual([
      'nowphas-101',
      'nowphas-102',
      'nowphas-801',
    ]);
    expect(events[0]?.kind).toBe('wave');
    expect(events[0]?.title).toContain('有義波高1.25m');
    expect(events[0]?.occurredAt).toBe('2026-12-12T19:00:00+09:00');
    expect(events[0]?.metadata).toMatchObject({
      stationCode: '101',
      waveHeightM: 1.25,
      wavePeriodS: 7.5,
      waveDirectionJa: '北東',
      estimated: false,
    });
    // ------------------
    // 偶数時観測局: フレーム時刻と長めの期限切れバックストップ。
    // ------------------
    expect(events[1]?.occurredAt).toBe('2026-12-12T18:00:00+09:00');
    expect(events[1]?.metadata?.estimated).toBe(true);
    expect(events[1]?.expiresAt).toBe('2026-12-12T11:30:00.000Z');
    // ------------------
    // GPS ブイのフレーム時刻。
    // ------------------
    expect(events[2]?.occurredAt).toBe('2026-12-12T19:20:00+09:00');
    expect(events[2]?.metadata?.waveDirectionJa).toBe('南南西');
  });

  test('malformed bundle is a format error, never an empty set', () => {
    expect(() => nowphasAdapter.parse('{}')).toThrow(SourceFormatError);
    expect(() =>
      nowphasAdapter.parse(
        JSON.stringify({
          setupXml: '<points/>',
          mapXml: '<DataMap/>',
        }),
      ),
    ).toThrow(SourceFormatError);
  });
});

describe('hko adapter', () => {
  test('empty object means no felt report (zero events, success)', () => {
    expect(hkoAdapter.parse('{}')).toEqual([]);
  });

  test('felt report becomes a quake with original kept in metadata', () => {
    const events = hkoAdapter.parse(
      JSON.stringify({
        updateTime: '2026-12-12T10:00:00+08:00',
        mag: 4.2,
        region: 'near the coast of Guangdong',
        intensity: 'III',
        lat: 22.1,
        lon: 114.3,
        details: 'An earth tremor was felt in Hong Kong.',
        ptime: '2026-12-12T09:55:00+08:00',
      }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe('quake');
    expect(events[0]?.externalId).toBe('hko-2026-12-12T09:55:00+08:00');
    expect(events[0]?.magnitude).toBe(4.2);
    expect(events[0]?.title).toContain('香港有感地震');
    expect(events[0]?.body).not.toContain('earth tremor');
    expect(events[0]?.metadata).toMatchObject({intensity: 'III'});
  });

  test('missing required fields are a format error', () => {
    expect(() => hkoAdapter.parse(JSON.stringify({mag: 3}))).toThrow(
      SourceFormatError,
    );
  });
});
