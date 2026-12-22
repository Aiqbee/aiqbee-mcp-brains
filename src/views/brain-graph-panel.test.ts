import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Script } from 'node:vm';
import * as vscode from 'vscode';
import { BrainGraphPanel, graphPanelKey, graphPanelTitle } from './brain-graph-panel.js';
import { ConnectionManager, SERVERS_STORAGE_KEY, type ServerEntry } from '../connection/connection.js';
import { SessionManager } from '../connection/session-manager.js';
import { sessionSecretKey } from '../auth/token-storage.js';
import { createMemento, createSecrets, jsonResponse } from '../__mocks__/test-helpers.js';

const HIVE: ServerEntry = {
  id: 'hive-1',
  kind: 'hive',
  label: 'Team Hive',
  baseUrl: 'https://hive.example.com',
  mcpBaseUrl: 'https://hive.example.com',
  authProviders: ['entra'],
  origin: 'user',
  addedAt: '2026-01-01T00:00:00.000Z',
};

const BRAIN = { id: 'same-id', name: 'Dev Brain', canWrite: true };

describe('BrainGraphPanel', () => {
  let registry: ConnectionManager;
  let sessions: SessionManager;
  let panels: ReturnType<typeof vscode.window.createWebviewPanel>[];

  beforeEach(async () => {
    process.env.VITE_API_URL = 'https://api.aiqbee.com';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ records: [], totalRecords: 0, page: 1, totalPages: 1 })));
    registry = new ConnectionManager(createMemento({ [SERVERS_STORAGE_KEY]: [HIVE] }) as any);
    sessions = new SessionManager(registry, createSecrets({
      [sessionSecretKey('cloud')]: JSON.stringify({ accessToken: 'c' }),
      [sessionSecretKey('hive-1')]: JSON.stringify({ accessToken: 'h' }),
    }));
    await sessions.initialize();
    panels = [];
    const original = vscode.window.createWebviewPanel;
    vi.spyOn(vscode.window, 'createWebviewPanel').mockImplementation((...args: any[]) => {
      const panel = (original as any)(...args);
      panels.push(panel);
      return panel;
    });
  });

  afterEach(() => {
    panels.forEach((p: any) => p.dispose());
    sessions.dispose();
    registry.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps same-named brains on different servers in separate panels', () => {
    BrainGraphPanel.createOrShow({ fsPath: '/ext', path: '/ext' } as any, sessions.require('cloud'), BRAIN, true);
    BrainGraphPanel.createOrShow({ fsPath: '/ext', path: '/ext' } as any, sessions.require('hive-1'), BRAIN, true);

    expect(panels).toHaveLength(2);
    expect(panels.map((p: any) => p.title)).toEqual([
      'Brain Graph: Dev Brain — Aiqbee Cloud',
      'Brain Graph: Dev Brain — Team Hive',
    ]);
  });

  it('reveals the existing panel for the same server and brain', () => {
    const session = sessions.require('hive-1');
    BrainGraphPanel.createOrShow({ fsPath: '/ext', path: '/ext' } as any, session, BRAIN, false);
    BrainGraphPanel.createOrShow({ fsPath: '/ext', path: '/ext' } as any, session, BRAIN, false);

    expect(panels).toHaveLength(1);
    expect((panels[0] as any).revealed).toBe(1);
  });

  it('closes only the panels of a removed server', () => {
    BrainGraphPanel.createOrShow({ fsPath: '/ext', path: '/ext' } as any, sessions.require('cloud'), BRAIN, true);
    BrainGraphPanel.createOrShow({ fsPath: '/ext', path: '/ext' } as any, sessions.require('hive-1'), BRAIN, true);

    BrainGraphPanel.closeForServer('hive-1');

    expect((panels[0] as any).disposed).toBe(false);
    expect((panels[1] as any).disposed).toBe(true);
  });

  it('makes the graph read-only when its server signs out', async () => {
    const session = sessions.require('hive-1');
    BrainGraphPanel.createOrShow({ fsPath: '/ext', path: '/ext' } as any, session, BRAIN, false);
    const panel: any = panels[0];

    await session.signOut();

    expect(panel.posted).toContainEqual(expect.objectContaining({ type: 'sessionEnded' }));
  });

  it('refuses to save a neuron while its server is signed out', async () => {
    const session = sessions.require('hive-1');
    BrainGraphPanel.createOrShow({ fsPath: '/ext', path: '/ext' } as any, session, BRAIN, false);
    const panel: any = panels[0];
    await session.signOut();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockClear();

    await panel.webview.receive({ type: 'saveNeuron', neuronId: 'n1', name: 'N', content: 'C', neuronTypeId: 't' });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(panel.posted).toContainEqual(expect.objectContaining({ type: 'saveError', neuronId: 'n1' }));
  });

  it('builds keys and titles from server and brain', () => {
    expect(graphPanelKey('hive-1', 'b')).toBe('hive-1:b');
    expect(graphPanelTitle('Dev', 'Team Hive', false)).toBe('Brain Graph: Dev');
  });
  describe('loading', () => {
    const EXT = { fsPath: '/ext', path: '/ext' } as any;
    const GRAPH = {
      brainId: 'same-id',
      types: [{ id: 't1', name: 'Concept' }],
      nodes: [{ id: 'n1', name: 'One', typeId: 't1', degree: 1 }, { id: 'n2', name: 'Two', typeId: 't1', degree: 1 }],
      links: [{ id: 'l1', source: 'n1', target: 'n2', label: null }],
      totals: { neurons: 2, synapses: 1, neuronTypes: 1 },
      truncated: false,
    };

    function routeFetch(routes: Record<string, () => Response>) {
      vi.mocked(fetch).mockImplementation(async (input: any) => {
        const url = String(input);
        const match = Object.keys(routes).find((path) => url.includes(path));
        return match ? routes[match]() : jsonResponse({ records: [], totalRecords: 0, page: 1, totalPages: 1 });
      });
    }

    function open(serverId: string) {
      BrainGraphPanel.createOrShow(EXT, sessions.require(serverId), BRAIN, false);
      return panels[panels.length - 1] as any;
    }

    function posted(panel: any, type: string) {
      return panel.posted.filter((m: any) => m.type === type);
    }

    it('serves its scripts from dist/media, and the inline script parses', () => {
      const panel = open('cloud');
      const html: string = panel.webview.html;

      expect(html).toContain('src="/ext/dist/media/force-graph.min.js"');
      expect(html).toContain('src="/ext/dist/media/graph-model.js"');
      const inline = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
      expect(inline).toHaveLength(1);
      expect(() => new Script(inline[0])).not.toThrow();
    });

    it('draws from /graph without downloading neuron content', async () => {
      routeFetch({ '/api/brains/same-id/graph': () => jsonResponse(GRAPH) });
      const panel = open('cloud');

      await panel.webview.receive({ type: 'ready' });

      expect(posted(panel, 'graphMeta')).toEqual([expect.objectContaining({ canExpand: true, totals: GRAPH.totals })]);
      expect(posted(panel, 'graphBatch')).toEqual([{ type: 'graphBatch', nodes: GRAPH.nodes, links: GRAPH.links }]);
      expect(posted(panel, 'graphDone')).toEqual([{ type: 'graphDone', loaded: 2, total: 2, changed: false }]);
      const urls = vi.mocked(fetch).mock.calls.map(([u]) => String(u));
      expect(urls.some((u) => u.includes('/api/neurons?'))).toBe(false);
    });

    it('loads the neuron lists on a server without /graph', async () => {
      routeFetch({
        '/graph': () => jsonResponse({ detail: 'Not Found' }, 404),
        '/api/neurons?': () => jsonResponse({ records: [{ id: 'a', name: 'A', brainId: 'same-id', neuronTypeId: 't1' }], totalRecords: 1, page: 1, totalPages: 1 }),
        '/api/neuron-types?': () => jsonResponse({ records: [{ id: 't1', name: 'Concept', brainId: 'same-id', isFileType: false }], totalRecords: 1, page: 1, totalPages: 1 }),
      });
      const panel = open('hive-1');

      await panel.webview.receive({ type: 'ready' });

      expect(posted(panel, 'graphMeta')).toEqual([expect.objectContaining({ canExpand: true })]);
      expect(posted(panel, 'graphBatch')[0].nodes).toEqual([{ id: 'a', name: 'A', typeId: 't1', degree: 0 }]);
      expect(posted(panel, 'graphDone')).toHaveLength(1);
    });

    it('shows an error with the first request when nothing can be drawn', async () => {
      routeFetch({ '/graph': () => jsonResponse({}, 500) });
      const panel = open('cloud');

      await panel.webview.receive({ type: 'ready' });

      expect(posted(panel, 'error')).toHaveLength(1);
    });

    it('fetches a neuron\'s content when it is opened', async () => {
      routeFetch({ '/api/neurons/n1': () => jsonResponse({ id: 'n1', name: 'One', content: 'Body', brainId: 'same-id', neuronTypeId: 't1' }) });
      const panel = open('cloud');

      await panel.webview.receive({ type: 'loadNeuron', neuronId: 'n1', requestId: 7 });

      expect(posted(panel, 'neuronDetail')).toEqual([
        { type: 'neuronDetail', requestId: 7, neuronId: 'n1', name: 'One', content: 'Body', typeId: 't1', typeName: undefined },
      ]);
    });

    it('opens a neuron from the downloaded lists on a Hive Server without /neurons/{id}', async () => {
      routeFetch({
        '/graph': () => jsonResponse({ detail: 'Not Found' }, 404),
        '/api/neurons/a': () => jsonResponse({ detail: 'Not Found' }, 404),
        '/api/neurons?': () => jsonResponse({ records: [{ id: 'a', name: 'A', content: 'Cached', brainId: 'same-id', neuronTypeId: 't1' }], totalRecords: 1, page: 1, totalPages: 1 }),
      });
      const panel = open('hive-1');
      await panel.webview.receive({ type: 'ready' });

      await panel.webview.receive({ type: 'loadNeuron', neuronId: 'a', requestId: 1 });

      expect(posted(panel, 'neuronDetail')).toEqual([expect.objectContaining({ neuronId: 'a', content: 'Cached' })]);
    });

    it('reports a deleted neuron instead of its downloaded copy once the Hive Server has answered /neurons/{id}', async () => {
      routeFetch({
        '/graph': () => jsonResponse({ detail: 'Not Found' }, 404),
        '/api/neurons/a': () => jsonResponse({ id: 'a', name: 'A', content: 'Live', brainId: 'same-id', neuronTypeId: 't1' }),
        '/api/neurons/b': () => jsonResponse({ detail: 'Not Found' }, 404),
        '/api/neurons?': () => jsonResponse({
          records: [
            { id: 'a', name: 'A', content: 'Cached', brainId: 'same-id', neuronTypeId: 't1' },
            { id: 'b', name: 'B', content: 'Deleted since', brainId: 'same-id', neuronTypeId: 't1' },
          ],
          totalRecords: 2, page: 1, totalPages: 1,
        }),
      });
      const panel = open('hive-1');
      await panel.webview.receive({ type: 'ready' });

      await panel.webview.receive({ type: 'loadNeuron', neuronId: 'a', requestId: 1 });
      await panel.webview.receive({ type: 'loadNeuron', neuronId: 'b', requestId: 2 });

      expect(posted(panel, 'neuronDetail')).toEqual([expect.objectContaining({ neuronId: 'a', content: 'Live' })]);
      expect(posted(panel, 'neuronDetailError')).toEqual([expect.objectContaining({ neuronId: 'b', requestId: 2 })]);
    });

    it('does not show content read under a sign-in that has since changed', async () => {
      routeFetch({ '/api/neurons/n1': () => jsonResponse({ id: 'n1', name: 'One', content: 'Secret', brainId: 'same-id', neuronTypeId: 't1' }) });
      const session = sessions.require('cloud');
      vi.spyOn(session, 'user', 'get')
        .mockReturnValueOnce({ id: 'first' } as any)
        .mockReturnValue({ id: 'second' } as any);
      const panel = open('cloud');

      await panel.webview.receive({ type: 'loadNeuron', neuronId: 'n1', requestId: 2 });

      expect(posted(panel, 'neuronDetail')).toEqual([]);
      expect(posted(panel, 'neuronDetailError')).toEqual([expect.objectContaining({ requestId: 2 })]);
    });

    it('reports a neuron that cannot be loaded', async () => {
      routeFetch({ '/api/neurons/n1': () => jsonResponse({}, 500) });
      const panel = open('cloud');

      await panel.webview.receive({ type: 'loadNeuron', neuronId: 'n1', requestId: 3 });

      expect(posted(panel, 'neuronDetailError')).toEqual([expect.objectContaining({ requestId: 3, neuronId: 'n1' })]);
    });
  });
});
