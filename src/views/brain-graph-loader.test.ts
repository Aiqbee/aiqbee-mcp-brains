import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ApiRequestError } from '../api/api-client.js';
import type { NeuronService } from '../api/neuron-service.js';
import type { BrainGraphDto, BrainGraphLink, BrainGraphNode, BrainGraphPageDto } from '../api/types.js';
import {
  BRAIN_UNAVAILABLE_MESSAGE,
  BrainGraphLoader,
  FIRST_LIMIT,
  GRAPH_LIMIT_MAX,
  PAGE_SIZE,
  graphFromLists,
  type GraphLoadSink,
  type GraphLoaderOptions,
} from './brain-graph-loader.js';

const BRAIN = 'brain-1';
const TYPES = [{ id: 't1', name: 'Concept' }];

function node(i: number, degree = 1): BrainGraphNode {
  return { id: `n${i}`, name: `Neuron ${i}`, typeId: 't1', degree };
}

function link(a: number, b: number): BrainGraphLink {
  return { id: `l${a}-${b}`, source: `n${a}`, target: `n${b}` };
}

function graph(nodes: BrainGraphNode[], links: BrainGraphLink[], total: number, truncated: boolean): BrainGraphDto {
  return { brainId: BRAIN, types: TYPES, nodes, links, totals: { neurons: total, synapses: links.length, neuronTypes: 1 }, truncated };
}

function page(nodes: BrainGraphNode[], links: BrainGraphLink[], nextCursor: string | null): BrainGraphPageDto {
  return { brainId: BRAIN, nodes, links, nextCursor };
}

function range(from: number, to: number): BrainGraphNode[] {
  return Array.from({ length: to - from }, (_, i) => node(from + i));
}

function apiError(status: number): ApiRequestError {
  return new ApiRequestError(`Request failed: ${status}`, status);
}

function createSink() {
  return {
    meta: vi.fn(),
    batch: vi.fn(),
    progress: vi.fn(),
    done: vi.fn(),
    backgroundError: vi.fn(),
  } satisfies GraphLoadSink;
}

describe('BrainGraphLoader', () => {
  let service: { [K in 'getGraph' | 'getGraphPage' | 'listNeurons' | 'listSynapses' | 'listNeuronTypes']: ReturnType<typeof vi.fn> };
  let sink: ReturnType<typeof createSink>;
  const call = <T>(fn: () => Promise<T>) => fn();

  function loader(options: GraphLoaderOptions = {}) {
    return new BrainGraphLoader(service as unknown as NeuronService, call, BRAIN, sink, options);
  }

  function sentNodeIds(): string[] {
    return sink.batch.mock.calls.flatMap(([nodes]) => nodes.map((n: BrainGraphNode) => n.id));
  }

  beforeEach(() => {
    service = {
      getGraph: vi.fn(),
      getGraphPage: vi.fn(),
      listNeurons: vi.fn(),
      listSynapses: vi.fn(),
      listNeuronTypes: vi.fn(),
    };
    sink = createSink();
  });

  it('draws a small brain from one request', async () => {
    service.getGraph.mockResolvedValueOnce(graph([node(1), node(2)], [link(1, 2)], 2, false));

    await loader().load();

    expect(service.getGraph).toHaveBeenCalledWith(BRAIN, { limit: FIRST_LIMIT });
    expect(sink.meta).toHaveBeenCalledWith(expect.objectContaining({ canExpand: true, types: TYPES }));
    expect(sink.batch).toHaveBeenCalledWith([node(1), node(2)], [link(1, 2)]);
    expect(sink.done).toHaveBeenCalledWith({ loaded: 2, total: 2, changed: false });
    expect(service.getGraphPage).not.toHaveBeenCalled();
  });

  it('loads the rest through pages and drops neurons and links already sent', async () => {
    service.getGraph.mockResolvedValueOnce(graph(range(0, 2), [link(0, 1)], 4, true));
    service.getGraphPage
      .mockResolvedValueOnce(page(range(0, 3), [link(0, 1), link(1, 2)], 'c1'))
      .mockResolvedValueOnce(page([node(3)], [link(2, 3)], null));
    const l = loader();

    await l.load();
    await l.loadMore();

    expect(service.getGraphPage).toHaveBeenNthCalledWith(1, BRAIN, PAGE_SIZE, undefined);
    expect(service.getGraphPage).toHaveBeenNthCalledWith(2, BRAIN, PAGE_SIZE, 'c1');
    expect(sink.batch.mock.calls[1]).toEqual([[node(2)], [link(1, 2)]]);
    expect(sink.batch.mock.calls[2]).toEqual([[node(3)], [link(2, 3)]]);
    expect(sentNodeIds()).toEqual(['n0', 'n1', 'n2', 'n3']);
    expect(sink.done).toHaveBeenCalledWith({ loaded: 4, total: 4, changed: false });
  });

  it('stops at the neuron limit and leaves out links to neurons past it', async () => {
    service.getGraph.mockResolvedValueOnce(graph(range(0, 2), [], 10, true));
    service.getGraphPage.mockResolvedValueOnce(page(range(0, 5), [link(1, 2), link(2, 4)], 'more'));
    const l = loader({ maxNeurons: 3 });

    await l.load();
    await l.loadMore();

    expect(sentNodeIds()).toEqual(['n0', 'n1', 'n2']);
    expect(sink.batch.mock.calls[1][1]).toEqual([link(1, 2)]);
    expect(service.getGraphPage).toHaveBeenCalledTimes(1);
    expect(sink.done).toHaveBeenCalledWith({ loaded: 3, total: 10, changed: false });
  });

  it('falls back to /graph at its maximum when the server has no pages', async () => {
    service.getGraph
      .mockResolvedValueOnce(graph(range(0, 2), [], 3000, true))
      .mockResolvedValueOnce(graph(range(0, 4), [link(2, 3)], 3000, true));
    service.getGraphPage.mockRejectedValueOnce(apiError(404));
    const l = loader();

    await l.load();
    await l.loadMore();

    expect(service.getGraph).toHaveBeenLastCalledWith(BRAIN, { limit: GRAPH_LIMIT_MAX });
    expect(sentNodeIds()).toEqual(['n0', 'n1', 'n2', 'n3']);
    expect(sink.backgroundError).not.toHaveBeenCalled();
    expect(sink.done).toHaveBeenCalledWith({ loaded: 4, total: 3000, changed: false });
  });

  it('reports a 404 on a later page instead of treating pages as unsupported', async () => {
    service.getGraph.mockResolvedValueOnce(graph([node(0)], [], 3, true));
    service.getGraphPage
      .mockResolvedValueOnce(page([node(0), node(1)], [], 'c1'))
      .mockRejectedValueOnce(apiError(404));
    const l = loader();

    await l.load();
    await l.loadMore();

    expect(service.getGraph).toHaveBeenCalledTimes(1);
    expect(sink.backgroundError).toHaveBeenCalledWith('Request failed: 404');
  });

  it('starts the pages again once when the brain changes part-way', async () => {
    service.getGraph.mockResolvedValueOnce(graph([node(0)], [], 3, true));
    service.getGraphPage
      .mockResolvedValueOnce(page([node(0), node(1)], [], 'c1'))
      .mockRejectedValueOnce(apiError(409))
      .mockResolvedValueOnce(page([node(0), node(1), node(2)], [], null));
    const l = loader();

    await l.load();
    await l.loadMore();

    expect(service.getGraphPage).toHaveBeenCalledTimes(3);
    expect(sentNodeIds()).toEqual(['n0', 'n1', 'n2']);
    // Neurons deleted between the two runs may still be drawn, so the panel is told.
    expect(sink.done).toHaveBeenCalledWith({ loaded: 3, total: 3, changed: true });
  });

  it('keeps the first view and reports a failure to load more', async () => {
    service.getGraph.mockResolvedValueOnce(graph([node(0)], [], 3, true));
    service.getGraphPage.mockRejectedValueOnce(apiError(500));
    const l = loader();

    await l.load();
    await l.loadMore();

    expect(sink.backgroundError).toHaveBeenCalledWith('Request failed: 500');
    expect(sink.done).not.toHaveBeenCalled();
  });

  it('can retry loading more after a failure', async () => {
    service.getGraph.mockResolvedValueOnce(graph([node(0)], [], 2, true));
    service.getGraphPage
      .mockRejectedValueOnce(apiError(500))
      .mockResolvedValueOnce(page([node(0), node(1)], [], null));
    const l = loader();
    await l.load();
    await l.loadMore();

    await l.loadMore();

    expect(sentNodeIds()).toEqual(['n0', 'n1']);
    expect(sink.done).toHaveBeenCalledWith({ loaded: 2, total: 2, changed: false });
  });

  it('rejects when the first request fails for another reason', async () => {
    service.getGraph.mockRejectedValueOnce(apiError(500));

    await expect(loader().load()).rejects.toThrow('Request failed: 500');
    expect(service.listNeurons).not.toHaveBeenCalled();
  });

  it('explains, without trying the lists, when the cloud will not return the brain', async () => {
    service.getGraph.mockRejectedValueOnce(apiError(404));

    await expect(loader().load()).rejects.toThrow(BRAIN_UNAVAILABLE_MESSAGE);
    expect(service.listNeurons).not.toHaveBeenCalled();
    expect(service.listSynapses).not.toHaveBeenCalled();
  });

  it('sends nothing after it is cancelled', async () => {
    let resolve!: (g: BrainGraphDto) => void;
    service.getGraph.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    const l = loader();
    const loading = l.load();

    l.cancel();
    resolve(graph([node(0)], [], 1, false));
    await loading;

    expect(sink.meta).not.toHaveBeenCalled();
    expect(sink.batch).not.toHaveBeenCalled();
  });

  describe('expand', () => {
    it('adds only the neighbours not yet loaded, past the neuron limit', async () => {
      service.getGraph
        .mockResolvedValueOnce(graph([node(0), node(1)], [link(0, 1)], 10, false))
        .mockResolvedValueOnce(graph([node(1), node(5), node(6)], [link(1, 5), link(1, 6), link(0, 1)], 10, false));
      const l = loader({ maxNeurons: 2 });
      await l.load();

      const added = await l.expand('n1');

      expect(service.getGraph).toHaveBeenLastCalledWith(BRAIN, { focusNeuronId: 'n1', depth: '1', limit: 500 });
      expect(added).toEqual({ added: 2, truncated: false });
      expect(sink.batch.mock.calls[1]).toEqual([[node(5), node(6)], [link(1, 5), link(1, 6)]]);
    });

    it('passes on that the server held neighbours back, even when none were new', async () => {
      service.getGraph
        .mockResolvedValueOnce(graph([node(0), node(1)], [link(0, 1)], 10, false))
        .mockResolvedValueOnce(graph([node(0), node(1)], [link(0, 1)], 10, true));
      const l = loader();
      await l.load();

      expect(await l.expand('n0')).toEqual({ added: 0, truncated: true });
    });
  });

  it('does not count neighbours the user asked for against the neuron limit', async () => {
    let releasePages!: () => void;
    service.getGraph
      .mockResolvedValueOnce(graph([node(0)], [], 10, true))
      .mockResolvedValueOnce(graph([node(0), node(8), node(9)], [link(0, 8), link(0, 9)], 10, false));
    service.getGraphPage.mockReturnValueOnce(new Promise((resolve) => {
      releasePages = () => resolve(page(range(0, 3), [], null));
    }));
    const l = loader({ maxNeurons: 3 });
    await l.load();

    await l.expand('n0'); // while the pages are still loading
    releasePages();
    await l.loadMore();

    expect(sentNodeIds()).toEqual(['n0', 'n8', 'n9', 'n1', 'n2']);
    expect(sink.done).toHaveBeenCalledWith({ loaded: 5, total: 10, changed: false });
  });

  describe('servers without /graph (Hive Server)', () => {
    beforeEach(() => {
      service.getGraph.mockRejectedValueOnce(apiError(404));
      service.listNeuronTypes.mockResolvedValueOnce([{ id: 't1', name: 'Concept', brainId: BRAIN, isFileType: false }]);
      service.listNeurons.mockImplementationOnce(async (_b: string, progress: (l: number, t: number) => void) => {
        progress(2, 2);
        return [
          { id: 'a', name: 'A', brainId: BRAIN, neuronTypeId: 't1', content: 'not sent' },
          { id: 'b', name: 'B', brainId: BRAIN, neuronTypeId: 't1' },
        ];
      });
      service.listSynapses.mockResolvedValueOnce([
        { id: 's1', sourceNeuronId: 'a', targetNeuronId: 'b', brainId: BRAIN },
      ]);
    });

    it('loads the lists and sends them in the graph shape, without content', async () => {
      const l = loader({ listFallback: true });

      await l.load();

      expect(sink.progress).toHaveBeenCalledWith(expect.stringContaining('2 of 2 neurons'));
      expect(sink.meta).toHaveBeenCalledWith({
        totals: { neurons: 2, synapses: 1, neuronTypes: 1 },
        types: TYPES,
        canExpand: true,
      });
      expect(sink.batch).toHaveBeenCalledWith(
        [{ id: 'a', name: 'A', typeId: 't1', degree: 1 }, { id: 'b', name: 'B', typeId: 't1', degree: 1 }],
        [{ id: 's1', source: 'a', target: 'b', label: null }],
      );
      expect(sink.done).toHaveBeenCalledWith({ loaded: 2, total: 2, changed: false });
      expect(l.canExpand).toBe(true);
    });

    it('expands from the downloaded lists, so neurons past the limit stay reachable', async () => {
      const l = loader({ listFallback: true, maxNeurons: 1 });
      await l.load();
      expect(sentNodeIds()).toEqual(['a']);

      expect(await l.expand('a')).toEqual({ added: 1, truncated: false });

      expect(sink.batch).toHaveBeenLastCalledWith(
        [{ id: 'b', name: 'B', typeId: 't1', degree: 1 }],
        [{ id: 's1', source: 'a', target: 'b', label: null }],
      );
      expect(service.getGraph).toHaveBeenCalledTimes(1);
    });

    it('keeps the downloaded neurons for when one cannot be fetched', async () => {
      const l = loader({ listFallback: true });
      await l.load();

      expect(l.cachedNeuron('a')?.content).toBe('not sent');
      expect(l.cachedNeuron('missing')).toBeUndefined();
    });
  });
});

describe('graphFromLists', () => {
  it('orders by degree, then name, and drops self-loops and dangling links', () => {
    const result = graphFromLists(
      [
        { id: 'c', name: 'Charlie', brainId: BRAIN, neuronTypeId: 't' },
        { id: 'b', name: 'Bravo', brainId: BRAIN, neuronTypeId: 't' },
        { id: 'a', name: 'Alpha', brainId: BRAIN, neuronTypeId: 't' },
      ],
      [
        { id: 's1', sourceNeuronId: 'c', targetNeuronId: 'a', brainId: BRAIN, linkDescription: 'uses' },
        { id: 's2', sourceNeuronId: 'c', targetNeuronId: 'c', brainId: BRAIN },
        { id: 's3', sourceNeuronId: 'c', targetNeuronId: 'gone', brainId: BRAIN },
      ],
    );

    expect(result.nodes.map((n) => [n.id, n.degree])).toEqual([['c', 3], ['a', 1], ['b', 0]]);
    expect(result.links).toEqual([{ id: 's1', source: 'c', target: 'a', label: 'uses' }]);
  });
});
