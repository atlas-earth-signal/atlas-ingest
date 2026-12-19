import {describe, test} from 'node:test';

import {expect} from 'expect';
import {Store, createLogger} from '@atlas-earth-signal/earth-signal-core';
import {
  WsSourceClient,
  backoffDelayMs,
  createDefaultWsClients,
  createDmdssWsDefinition,
  createWolfxWsDefinition,
} from './ws.ts';
import type {WsLike, WsSourceDefinition} from './ws.ts';

const silent = createLogger('test', () => {});
const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));

class MockSocket implements WsLike {
  readyState = 0;
  sent: string[] = [];
  closed = false;
  private listeners: Record<string, ((event: never) => void)[]> = {};
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }
  addEventListener(type: string, listener: (event: never) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }
  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners[type] ?? []) listener(event as never);
  }
  open(): void {
    this.readyState = 1;
    this.emit('open', {});
  }
  message(data: string): void {
    this.emit('message', {data});
  }
  fail(message = 'connect failed'): void {
    this.emit('error', {message});
  }
  serverClose(): void {
    this.readyState = 3;
    this.emit('close', {code: 1006});
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.emit('close', {code: 1000});
  }
}

function mockFactory() {
  const sockets: MockSocket[] = [];
  const factory = (url: string) => {
    const socket = new MockSocket(url);
    sockets.push(socket);
    return socket;
  };
  return {sockets, factory};
}

const EEW = JSON.stringify({
  type: 'jma_eew',
  EventID: '20261212130000',
  Title: '緊急地震速報',
  Hypocenter: '千葉県沖',
  Magunitude: 5.5,
  Depth: 30,
  MaxIntensity: '5弱',
  OriginTime: '2026-12-12T13:00:00+09:00',
});
const HEARTBEAT = JSON.stringify({
  type: 'heartbeat',
  ver: 28,
  id: '1',
  timestamp: 1797051235309,
});

describe('backoffDelayMs', () => {
  test('1s doubling to 60s cap, +/-20% jitter', () => {
    const mid = () => 0.5;
    expect(backoffDelayMs(0, {}, mid)).toBe(1000);
    expect(backoffDelayMs(1, {}, mid)).toBe(2000);
    expect(backoffDelayMs(5, {}, mid)).toBe(32000);
    expect(backoffDelayMs(6, {}, mid)).toBe(60000);
    expect(backoffDelayMs(20, {}, mid)).toBe(60000);
    expect(backoffDelayMs(0, {}, () => 0)).toBe(800);
    expect(backoffDelayMs(0, {}, () => 1)).toBe(1200);
  });
});

describe('wolfx-ws client', () => {
  test('heartbeat is liveness only; jma_eew ingests once, duplicate is unchanged', async () => {
    const store = new Store(':memory:');
    const {sockets, factory} = mockFactory();
    const transitions: string[] = [];
    const client = new WsSourceClient({
      store,
      logger: silent,
      webSocketFactory: factory,
      definition: createWolfxWsDefinition(),
      onTransition: (_e, t) => transitions.push(t),
    });
    client.start();
    await tick();
    expect(sockets.length).toBe(1);
    expect(sockets[0]?.url).toBe('wss://ws-api.wolfx.jp/jma_eew');
    sockets[0]?.open();
    expect(store.getSourceState('wolfx-ws').health).toBe('ok');
    sockets[0]?.message(HEARTBEAT);
    expect(store.listEvents({}).length).toBe(0);
    sockets[0]?.message(EEW);
    sockets[0]?.message(EEW);
    const events = store.listEvents({});
    expect(events.length).toBe(1);
    expect(events[0]?.kind).toBe('eew');
    expect(events[0]?.sourceId).toBe('wolfx-ws');
    expect(transitions).toEqual(['new']);
    expect(store.getSourceState('wolfx-ws').lastItemCount).toBe(1);
    client.stop();
    await client.waitStopped();
    store.close();
  });

  test('connect failures: health unknown, backoff grows, existing events untouched', async () => {
    const store = new Store(':memory:');
    store.upsertEvent({
      sourceId: 'wolfx-ws',
      externalId: 'old',
      kind: 'eew',
      title: '緊急地震速報',
    });
    const {sockets, factory} = mockFactory();
    const delays: number[] = [];
    const client: WsSourceClient = new WsSourceClient({
      store,
      logger: silent,
      webSocketFactory: factory,
      random: () => 0.5,
      definition: createWolfxWsDefinition(),
      sleep: async ms => {
        delays.push(ms);
        if (delays.length >= 3) client.stop();
      },
    });
    client.start();
    for (let i = 0; i < 3; i++) {
      await tick();
      sockets[i]?.fail('wss://ws-api.wolfx.jp/jma_eew unreachable');
    }
    await client.waitStopped();
    expect(delays).toEqual([1000, 2000, 4000]);
    const state = store.getSourceState('wolfx-ws');
    expect(state.health).toBe('unknown');
    // ------------------
    // 接続が確立しなかった失敗は数えない
    // ------------------
    expect(state.consecutiveFailures).toBe(0);
    // ------------------
    // URL は伏せられている
    // ------------------
    expect(state.lastError).not.toContain('wss://');
    // ------------------
    // 解決済み／期限切れではない
    // ------------------
    expect(store.listEvents({status: 'active'}).length).toBe(1);
    store.close();
  });

  test('disconnect after established counts one failure; reconnect recovers health', async () => {
    const store = new Store(':memory:');
    const {sockets, factory} = mockFactory();
    const client = new WsSourceClient({
      store,
      logger: silent,
      webSocketFactory: factory,
      random: () => 0.5,
      definition: createWolfxWsDefinition(),
      sleep: async () => {},
    });
    client.start();
    await tick();
    sockets[0]?.open();
    sockets[0]?.message(EEW);
    sockets[0]?.serverClose();
    await tick();
    // ------------------
    // 再接続した
    // ------------------
    expect(sockets.length).toBe(2);
    let state = store.getSourceState('wolfx-ws');
    expect(state.health).toBe('error');
    expect(state.consecutiveFailures).toBe(1);
    expect(store.listEvents({status: 'active'}).length).toBe(1);
    sockets[1]?.open();
    state = store.getSourceState('wolfx-ws');
    expect(state.health).toBe('ok');
    client.stop();
    await client.waitStopped();
    store.close();
  });

  test('stable connection resets backoff attempt and failure count', async () => {
    const store = new Store(':memory:');
    const {sockets, factory} = mockFactory();
    const delays: number[] = [];
    const client = new WsSourceClient({
      store,
      logger: silent,
      webSocketFactory: factory,
      random: () => 0.5,
      definition: createWolfxWsDefinition(),
      stableMs: 20,
      sleep: async ms => {
        delays.push(ms);
      },
    });
    client.start();
    await tick();
    // ------------------
    // attempt 0 -> 1000ms、attempt は1になる
    // ------------------
    sockets[0]?.fail();
    await tick();
    sockets[1]?.open();
    // ------------------
    // 安定監視タイマーが発火し attempt をリセットする
    // ------------------
    await tick(60);
    expect(store.getSourceState('wolfx-ws').consecutiveFailures).toBe(0);
    // ------------------
    // backoff は1000msから再開するはず
    // ------------------
    sockets[1]?.serverClose();
    await tick();
    expect(delays).toEqual([1000, 1000]);
    client.stop();
    await client.waitStopped();
    store.close();
  });

  test('silence timeout closes and reconnects', async () => {
    const store = new Store(':memory:');
    const {sockets, factory} = mockFactory();
    const definition: WsSourceDefinition = {
      ...createWolfxWsDefinition(),
      silenceTimeoutMs: 40,
    };
    const client = new WsSourceClient({
      store,
      logger: silent,
      webSocketFactory: factory,
      definition,
      sleep: async () => {},
    });
    client.start();
    await tick();
    sockets[0]?.open();
    // ------------------
    // 40ms以内に heartbeat がない
    // ------------------
    await tick(120);
    expect(sockets[0]?.closed).toBe(true);
    expect(sockets.length).toBe(2);
    expect(store.getSourceState('wolfx-ws').lastError).toContain(
      '一定時間メッセージを受信しませんでした',
    );
    client.stop();
    await client.waitStopped();
    store.close();
  });

  test('connect timeout is a not-established failure (health unknown)', async () => {
    const store = new Store(':memory:');
    const {sockets, factory} = mockFactory();
    const client: WsSourceClient = new WsSourceClient({
      store,
      logger: silent,
      webSocketFactory: factory,
      definition: createWolfxWsDefinition(),
      connectTimeoutMs: 30,
      sleep: async () => {
        client.stop();
      },
    });
    client.start();
    await tick(80);
    await client.waitStopped();
    expect(sockets[0]?.closed).toBe(true);
    expect(store.getSourceState('wolfx-ws').health).toBe('unknown');
    store.close();
  });
});

describe('dmdss client', () => {
  test('no credential: never connects, health disabled, waits', async () => {
    const store = new Store(':memory:');
    const {sockets, factory} = mockFactory();
    const delays: number[] = [];
    const client: WsSourceClient = new WsSourceClient({
      store,
      logger: silent,
      webSocketFactory: factory,
      definition: createDmdssWsDefinition({credentials: {}}),
      sleep: async ms => {
        delays.push(ms);
        client.stop();
      },
    });
    client.start();
    await client.waitStopped();
    expect(sockets.length).toBe(0);
    expect(delays).toEqual([60_000]);
    expect(store.getSourceState('dmdss').health).toBe('disabled');
    store.close();
  });

  test('ticket -> connect; ping answered with pong; data ingested; error reconnects', async () => {
    const store = new Store(':memory:');
    const {sockets, factory} = mockFactory();
    let ticketCalls = 0;
    const fetchFn = (async () => {
      ticketCalls += 1;
      return Response.json({
        status: 'ok',
        websocket: {url: `wss://example.invalid/socket?ticket=t${ticketCalls}`},
      });
    }) as unknown as typeof fetch;
    const transitions: string[] = [];
    const client = new WsSourceClient({
      store,
      logger: silent,
      webSocketFactory: factory,
      definition: createDmdssWsDefinition({
        credentials: {ATLAS_DMDSS_API_KEY: 'test-key'},
        fetchFn,
      }),
      onTransition: (_e, t) => transitions.push(t),
      sleep: async () => {},
    });
    client.start();
    await tick();
    expect(sockets.length).toBe(1);
    sockets[0]?.open();
    sockets[0]?.message(JSON.stringify({type: 'start'}));
    sockets[0]?.message(JSON.stringify({type: 'ping', pingId: 'p-42'}));
    expect(sockets[0]?.sent).toEqual([
      JSON.stringify({type: 'pong', pingId: 'p-42'}),
    ]);
    sockets[0]?.message(
      JSON.stringify({
        type: 'data',
        id: 'm1',
        classification: 'eew.forecast',
        head: {
          type: 'VXSE43',
          time: '2026-12-12T13:01:00+09:00',
          eventId: 'e1',
          headline: '緊急地震速報',
        },
        format: 'xml',
        body: '<Report><Head><Title>緊急地震速報（予報）</Title></Head></Report>',
      }),
    );
    expect(store.listEvents({}).length).toBe(1);
    expect(store.listEvents({})[0]?.kind).toBe('eew');
    expect(transitions).toEqual(['new']);
    sockets[0]?.message(
      JSON.stringify({type: 'error', error: {message: 'socket expired'}}),
    );
    await tick();
    expect(sockets[0]?.closed).toBe(true);
    // ------------------
    // 再接続用の新しいチケット
    // ------------------
    expect(ticketCalls).toBe(2);
    expect(sockets.length).toBe(2);
    expect(store.getSourceState('dmdss').health).toBe('error');
    client.stop();
    await client.waitStopped();
    store.close();
  });

  test('ticket auth rejection: AUTH_CONFIG_ERROR + 3600s wait, key never stored', async () => {
    const store = new Store(':memory:');
    const {sockets, factory} = mockFactory();
    const fetchFn = (async () =>
      new Response('unauthorized', {status: 403})) as unknown as typeof fetch;
    const delays: number[] = [];
    const client: WsSourceClient = new WsSourceClient({
      store,
      logger: silent,
      webSocketFactory: factory,
      definition: createDmdssWsDefinition({
        credentials: {ATLAS_DMDSS_API_KEY: 'secret-key'},
        fetchFn,
      }),
      sleep: async ms => {
        delays.push(ms);
        client.stop();
      },
    });
    client.start();
    await client.waitStopped();
    expect(sockets.length).toBe(0);
    expect(delays).toEqual([3_600_000]);
    const state = store.getSourceState('dmdss');
    expect(state.health).toBe('error');
    expect(state.lastErrorClass).toBe('AUTH_CONFIG_ERROR');
    expect(state.lastError).not.toContain('secret-key');
    store.close();
  });

  test('createDefaultWsClients yields wolfx-ws + dmdss', () => {
    const store = new Store(':memory:');
    const clients = createDefaultWsClients({
      store,
      logger: silent,
      credentials: {},
    });
    expect(clients.map(c => c.sourceId)).toEqual(['wolfx-ws', 'dmdss']);
    store.close();
  });
});
