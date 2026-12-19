import {describe, test} from 'node:test';

import {expect} from 'expect';
import {createLogger, Store} from '@atlas-earth-signal/earth-signal-core';
import type {EventInput} from '@atlas-earth-signal/earth-signal-core';
import {
  classifyError,
  epochToIso,
  fetchText,
  normalizeJstTimestamp,
  num,
  SourceHttpError,
} from './adapter.ts';
import type {FetchContext, SourceAdapter} from './adapter.ts';
import {sanitizeEvents} from './adapters.ts';
import {gdacsAdapter, p2pAdapter, ptwcAdapter} from './quake-adapters.ts';
import {jmaRiskAdapter} from './tile-adapters.ts';
import {decodeDmdssBody, parseDmdssClassifications} from './dmdss.ts';
import {Scheduler} from './scheduler.ts';
import {backoffDelayMs, WsSourceClient} from './ws.ts';

/**
 * ------------------------------------------------------------------
 * 書き直しで直した堅牢性（SSRF・巨大応答・競合・不正入力）の
 * 回帰テスト。全てモックのみで、外部へは接続しない。
 * ------------------------------------------------------------------
 */

const silent = createLogger('test', () => {});

function ctxWith(fetchFn: typeof fetch): FetchContext {
  return {
    fetchFn,
    now: new Date('2026-12-12T00:00:00.000Z'),
    credentials: {},
    userAgent: 'test',
  };
}

describe('fetch policy', () => {
  test('private / localhost / credential URLs are refused before fetch', async () => {
    let called = 0;
    const fetchFn = (async () => {
      called++;
      return new Response('ok');
    }) as unknown as typeof fetch;
    for (const url of [
      'http://127.0.0.1/admin',
      'http://localhost/admin',
      'https://user:pass@example.com/',
      'file:///etc/passwd',
      'http://[::1]/',
      'http://10.0.0.5/',
    ]) {
      await expect(fetchText(ctxWith(fetchFn), url)).rejects.toThrow();
    }
    expect(called).toBe(0);
  });

  test('oversized response is rejected while streaming', async () => {
    const fetchFn = (async () =>
      new Response('x'.repeat(100_000))) as unknown as typeof fetch;
    await expect(
      fetchText(ctxWith(fetchFn), 'https://example.com/big', {}, 5000, {
        maxBytes: 1000,
      }),
    ).rejects.toThrow();
  });

  test('cross-origin redirect drops Authorization and Cookie', async () => {
    const seen: Record<string, string>[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen.push(
        Object.fromEntries(
          Object.entries((init?.headers ?? {}) as Record<string, string>).map(
            ([k, v]) => [k.toLowerCase(), v],
          ),
        ),
      );
      if (url.includes('example.com')) {
        return new Response(null, {
          status: 302,
          headers: {location: 'https://other.example.net/landing'},
        });
      }
      return new Response('landed');
    }) as unknown as typeof fetch;
    const res = await fetchText(ctxWith(fetchFn), 'https://example.com/start', {
      Authorization: 'Bearer secret-token',
      Cookie: 'session=abc',
    });
    expect(res.body).toBe('landed');
    expect(seen[1]?.authorization).toBeUndefined();
    expect(seen[1]?.cookie).toBeUndefined();
  });

  test('Retry-After is preserved on HTTP errors', async () => {
    const fetchFn = (async () =>
      new Response('slow down', {
        status: 429,
        headers: {'retry-after': '120'},
      })) as unknown as typeof fetch;
    const err = await fetchText(ctxWith(fetchFn), 'https://example.com/').catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SourceHttpError);
    expect((err as SourceHttpError).retryAfterSec).toBe(120);
  });

  test('timeout errors classify as network errors', () => {
    const timeout = new Error('timed out');
    timeout.name = 'TimeoutError';
    expect(classifyError(timeout)).toBe('NETWORK_ERROR');
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    expect(classifyError(abort)).toBe('NETWORK_ERROR');
  });
});

describe('scalar validation', () => {
  test('num rejects hex and trailing garbage', () => {
    expect(num('0x10')).toBeNull();
    expect(num('12abc')).toBeNull();
    expect(num('12.5')).toBe(12.5);
    expect(num('10km')).toBe(10);
  });

  test('invalid dates become null, not passthrough', () => {
    expect(epochToIso('not-a-date')).toBeNull();
    expect(normalizeJstTimestamp('2026-02-31 10:00:00')).toBeNull();
    expect(normalizeJstTimestamp('2026-12-12 10:00:00')).toBe(
      '2026-12-12T01:00:00Z',
    );
  });
});

describe('sanitizeEvents', () => {
  test('invalid coordinates and magnitudes are nulled, sizes capped', () => {
    const circular: Record<string, unknown> = {note: 'x'};
    circular.self = circular;
    const events = sanitizeEvents([
      {
        sourceId: 'test',
        externalId: 'e1',
        kind: 'quake',
        title: 't'.repeat(1000),
        body: 'b'.repeat(20000),
        latitude: 999,
        longitude: 139,
        magnitude: 99,
        depthKm: 99999,
        occurredAt: '2026-02-31T00:00:00+09:00',
        metadata: {...circular, ['__proto__']: {polluted: true}},
      } as unknown as EventInput,
    ]);
    expect(events.length).toBe(1);
    expect(events[0]?.latitude).toBeNull();
    expect(events[0]?.longitude).toBeNull();
    expect(events[0]?.magnitude).toBeNull();
    expect(events[0]?.depthKm).toBeNull();
    expect(events[0]?.occurredAt).toBeNull();
    expect(events[0]?.title.length).toBeLessThanOrEqual(300);
    expect((events[0]?.body ?? '').length).toBeLessThanOrEqual(8000);
    expect(JSON.stringify(events[0]?.metadata)).not.toContain('polluted');
  });

  test('duplicate fingerprints keep the last event', () => {
    const base = {
      sourceId: 'test',
      externalId: 'dup',
      kind: 'quake' as const,
    };
    const events = sanitizeEvents([
      {...base, title: 'first'},
      {...base, title: 'second'},
    ]);
    expect(events.length).toBe(1);
    expect(events[0]?.title).toBe('second');
  });
});

describe('adapter input hardening', () => {
  test('p2p unknown codes are dropped, not invented as quakes', () => {
    const events = p2pAdapter.parse(
      JSON.stringify([{code: 9999, time: '2026/12/12 00:00:00'}]),
    );
    expect(events).toEqual([]);
  });

  test('gdacs invalid date does not throw', () => {
    const rss = `<rss><channel><item>
      <title>Green earthquake in Japan</title>
      <gdacs:eventtype>EQ</gdacs:eventtype><gdacs:eventid>1</gdacs:eventid>
      <gdacs:alertlevel>Green</gdacs:alertlevel>
      <gdacs:country>Japan</gdacs:country>
      <gdacs:fromdate>not-a-date</gdacs:fromdate>
      <geo:Point><geo:lat>35</geo:lat><geo:long>139</geo:long></geo:Point>
      </item></channel></rss>`;
    const events = gdacsAdapter.parse(rss);
    expect(events.length).toBe(1);
    expect(events[0]?.occurredAt).toBeNull();
  });

  test('ptwc broken feed is a format error, not zero events', () => {
    expect(() => ptwcAdapter.parse('<html>maintenance</html>')).toThrow();
  });

  test('jma-risk broken bundle does not close hazard-risk', () => {
    const result = jmaRiskAdapter.parseActiveSet!(
      JSON.stringify({
        frame: {basetime: 'x', validtime: 'y'},
        tiles: 'broken',
      }),
    );
    expect(result.coverage).toBeNull();
    const empty = jmaRiskAdapter.parseActiveSet!(
      JSON.stringify({
        frame: {
          basetime: '20261212000000',
          validtime: '20261212000000',
          validtimeIso: '2026-12-12T00:00:00.000Z',
        },
        tiles: [],
      }),
    );
    expect(empty.coverage?.complete).toBe(true);
  });

  test('dmdss classifications are capped and sanitized', () => {
    const parsed = parseDmdssClassifications(
      'telegram.earthquake, BAD VALUE!, eew.forecast, telegram.earthquake',
    );
    expect(parsed).toEqual(['telegram.earthquake', 'eew.forecast']);
  });

  test('dmdss non-text body is a format error', () => {
    expect(() => decodeDmdssBody({body: 42})).toThrow();
  });
});

describe('scheduler concurrency', () => {
  function slowAdapter(id: string, delayMs: number): SourceAdapter {
    return {
      id,
      pollIntervalSec: 60,
      requiresCredential: false,
      async fetch() {
        await new Promise(r => setTimeout(r, delayMs));
        return {body: '{}', contentType: 'application/json'};
      },
      parse: () => [],
    };
  }

  test('same source does not run concurrently', async () => {
    const store = new Store(':memory:');
    const adapter = slowAdapter('dummy', 50);
    const scheduler = new Scheduler({
      store,
      adapters: [adapter],
      credentials: {},
      logger: silent,
    });
    const first = scheduler.runSource(adapter, new Date(), true);
    const second = await scheduler.runSource(adapter, new Date(), true);
    expect(second.skipped).toBe('in-flight');
    await first;
  });

  test('onTransition failure does not fail ingest', async () => {
    const store = new Store(':memory:');
    const adapter: SourceAdapter = {
      id: 'dummy',
      pollIntervalSec: 60,
      requiresCredential: false,
      async fetch() {
        return {body: '{}', contentType: 'application/json'};
      },
      parse: () => [
        {
          sourceId: 'dummy',
          externalId: 'x1',
          kind: 'quake',
          title: 'test quake',
        },
      ],
    };
    const scheduler = new Scheduler({
      store,
      adapters: [adapter],
      credentials: {},
      logger: silent,
      onTransition: () => {
        throw new Error('hook boom');
      },
    });
    const result = await scheduler.runSource(adapter, new Date(), true);
    expect(result.ok).toBe(true);
    expect(store.listEvents({status: 'active'}).length).toBe(1);
  });
});

describe('websocket hardening', () => {
  test('backoff never goes negative with hostile inputs', () => {
    expect(
      backoffDelayMs(-5, {jitterRatio: 99}, () => 99),
    ).toBeGreaterThanOrEqual(0);
    expect(backoffDelayMs(100, {}, () => -1)).toBeGreaterThanOrEqual(0);
    expect(
      backoffDelayMs(Number.NaN, {initialMs: -1}, () => Number.NaN),
    ).toBeGreaterThanOrEqual(0);
  });

  test('client can restart after stop', async () => {
    const store = new Store(':memory:');
    let sockets = 0;
    const client = new WsSourceClient({
      store,
      logger: silent,
      definition: {
        id: 'wolfx-ws',
        resolveUrl: async () => 'wss://example.invalid/feed',
        handleMessage: () => ({events: []}),
      },
      webSocketFactory: () => {
        sockets++;
        let onClose: (() => void) | null = null;
        return {
          readyState: 0,
          send: () => {},
          close: () => {
            onClose?.();
          },
          addEventListener: (type: string, listener: () => void) => {
            if (type === 'close') onClose = listener;
          },
        } as never;
      },
      sleep: async () => {},
    });
    client.start();
    await new Promise(r => setTimeout(r, 10));
    client.stop();
    await client.waitStopped();
    client.start();
    await new Promise(r => setTimeout(r, 10));
    client.stop();
    await client.waitStopped();
    expect(sockets).toBeGreaterThanOrEqual(2);
  });
});
