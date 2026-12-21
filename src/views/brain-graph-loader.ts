import { ApiRequestError } from '../api/api-client.js';
import type { NeuronService } from '../api/neuron-service.js';
import type {
  BrainGraphLink,
  BrainGraphNode,
  BrainGraphTotals,
  BrainGraphType,
  NeuronDto,
  SynapseDto,
} from '../api/types.js';

/** Neurons in the first, fast request: enough to show the shape of the brain. */
export const FIRST_LIMIT = 300;
/** Most neurons drawn before the user asks for more; beyond this, neighbours load on demand. */
export const MAX_GRAPH_NEURONS = 5000;
/** Neurons per request to `/graph/pages`. */
export const PAGE_SIZE = 1000;
/** `/graph` clamps `limit` to this; used when `/graph/pages` is not available. */
export const GRAPH_LIMIT_MAX = 2000;
/** Most neurons added when the user asks for a neuron's neighbours. */
export const EXPAND_LIMIT = 500;

/** Where loaded graph data goes. Calls arrive in order: meta, then batches, then done. */
export interface GraphLoadSink {
  /** Whole-brain totals and types. `canExpand` is false when the server has no `/graph` endpoint. */
  meta(info: { totals: BrainGraphTotals; types: BrainGraphType[]; canExpand: boolean }): void;
  /** New neurons and links only; every link's ends are in this batch or an earlier one. */
  batch(nodes: BrainGraphNode[], links: BrainGraphLink[]): void;
  /** Progress while downloading, before anything can be drawn. */
  progress(message: string): void;
  done(summary: { loaded: number; total: number }): void;
  /** Loading more failed after the first draw; the graph stays on screen. */
  backgroundError(message: string): void;
}

export interface GraphLoaderOptions {
  /** Most neurons loaded before the user asks for more. */
  maxNeurons?: number;
  /**
   * Load the paged neuron and synapse lists when the server has no `/graph`. Only for Hive
   * Server: on the cloud API `/graph` always exists, so its 404 means the brain cannot be read,
   * and the list endpoints do not check brain access (see docs/change-requests).
   */
  listFallback?: boolean;
}

/** Shown when the cloud API will not return a brain's graph. */
export const BRAIN_UNAVAILABLE_MESSAGE =
  'This brain could not be loaded. It may have been deleted or you may no longer have access to it. ' +
  'Marketplace brains bought from another organisation cannot be shown as a graph yet.';

/** Runs one API call through the session, which tracks expiry and connectivity. */
export type SessionCall = <T>(fn: () => Promise<T>) => Promise<T>;

type Mode = 'graph' | 'legacy';

/** The server has no `/graph/pages`: its first page answered 404 or 405. */
class PagesUnsupportedError extends Error {}

class GraphChangedError extends Error {
  constructor() {
    super('The brain changed while it was loading.');
  }
}

/**
 * Loads a brain for drawing: the most connected neurons first, then the rest in the
 * background, without content. Uses `/graph` and `/graph/pages` where the server has them,
 * and the paged `/neurons` and `/synapses` lists otherwise (Hive Server).
 */
export class BrainGraphLoader {
  private readonly sentNodes = new Set<string>();
  private readonly sentLinks = new Set<string>();
  /** Neurons added by `expand`; they do not count towards `maxNeurons`. */
  private expanded = 0;
  private mode: Mode | undefined;
  private total = 0;
  private cancelled = false;
  private background: Promise<void> | undefined;
  private readonly maxNeurons: number;
  private readonly listFallback: boolean;

  constructor(
    private readonly neurons: NeuronService,
    private readonly call: SessionCall,
    private readonly brainId: string,
    private readonly sink: GraphLoadSink,
    options: GraphLoaderOptions = {},
  ) {
    this.maxNeurons = options.maxNeurons ?? MAX_GRAPH_NEURONS;
    this.listFallback = options.listFallback ?? false;
  }

  get canExpand(): boolean {
    return this.mode === 'graph';
  }

  /** Stops sending data. Requests already in flight finish but are discarded. */
  cancel(): void {
    this.cancelled = true;
  }

  /**
   * Loads the first view and starts loading the rest. Rejects only when nothing could be
   * drawn; later failures go to `sink.backgroundError`.
   */
  async load(): Promise<void> {
    let first;
    try {
      first = await this.call(() => this.neurons.getGraph(this.brainId, { limit: Math.min(FIRST_LIMIT, this.maxNeurons) }));
    } catch (err) {
      if (!isUnsupported(err)) throw err;
      if (!this.listFallback) throw new Error(BRAIN_UNAVAILABLE_MESSAGE);
      return this.loadLegacy();
    }
    if (this.cancelled) return;

    this.mode = 'graph';
    this.total = first.totals.neurons;
    this.sink.meta({ totals: first.totals, types: first.types, canExpand: true });
    this.send(first.nodes, first.links);

    if (first.truncated && this.loadedCount < this.maxNeurons) {
      this.loadMore();
    } else {
      this.finish();
    }
  }

  /** Loads the rest of the graph in the background; a second call while running joins it. */
  loadMore(): Promise<void> {
    if (this.mode !== 'graph') return Promise.resolve();
    this.background ??= this.loadPages()
      .then(() => this.finish())
      .catch((err) => {
        if (!this.cancelled) this.sink.backgroundError(errorMessage(err));
      })
      .finally(() => { this.background = undefined; });
    return this.background;
  }

  /** Adds a neuron's neighbours. Returns how many neurons were new. */
  async expand(neuronId: string): Promise<number> {
    if (this.mode !== 'graph') return 0;
    const graph = await this.call(() => this.neurons.getGraph(this.brainId, {
      focusNeuronId: neuronId, depth: '1', limit: EXPAND_LIMIT,
    }));
    if (this.cancelled) return 0;
    const before = this.sentNodes.size;
    this.send(graph.nodes, graph.links, Number.POSITIVE_INFINITY);
    const added = this.sentNodes.size - before;
    this.expanded += added;
    return added;
  }

  private async loadPages(): Promise<void> {
    try {
      await this.followPages();
    } catch (err) {
      if (err instanceof GraphChangedError) {
        // The brain changed part-way; start again once. Merging by id drops repeats.
        await this.followPages();
      } else if (err instanceof PagesUnsupportedError) {
        // No /graph/pages on this server yet: /graph alone gives up to 2,000 neurons.
        const graph = await this.call(() => this.neurons.getGraph(this.brainId, {
          limit: Math.min(GRAPH_LIMIT_MAX, this.maxNeurons),
        }));
        if (!this.cancelled) this.send(graph.nodes, graph.links);
      } else {
        throw err;
      }
    }
  }

  private async followPages(): Promise<void> {
    let cursor: string | undefined;
    do {
      let page;
      try {
        page = await this.call(() => this.neurons.getGraphPage(this.brainId, PAGE_SIZE, cursor));
      } catch (err) {
        if (cursor && err instanceof ApiRequestError && err.status === 409) throw new GraphChangedError();
        // Only the first page can show the endpoint is missing; a 404 later means the brain is gone.
        if (!cursor && isUnsupported(err)) throw new PagesUnsupportedError();
        throw err;
      }
      if (this.cancelled) return;
      this.send(page.nodes, page.links);
      cursor = page.nextCursor ?? undefined;
    } while (cursor && this.loadedCount < this.maxNeurons);
  }

  private async loadLegacy(): Promise<void> {
    this.mode = 'legacy';
    let neuronsLoaded = 0;
    let neuronsTotal = 0;
    let synapsesLoaded = 0;
    let synapsesTotal = 0;
    const report = () => this.sink.progress(
      `Downloading ${neuronsLoaded.toLocaleString()} of ${neuronsTotal.toLocaleString()} neurons, ` +
      `${synapsesLoaded.toLocaleString()} of ${synapsesTotal.toLocaleString()} synapses...`,
    );

    const [types, neurons, synapses] = await Promise.all([
      this.call(() => this.neurons.listNeuronTypes(this.brainId)),
      this.call(() => this.neurons.listNeurons(this.brainId, (loaded, total) => {
        neuronsLoaded = loaded; neuronsTotal = total; report();
      })),
      this.call(() => this.neurons.listSynapses(this.brainId, (loaded, total) => {
        synapsesLoaded = loaded; synapsesTotal = total; report();
      })),
    ]);
    if (this.cancelled) return;

    const graph = graphFromLists(neurons, synapses);
    this.total = graph.nodes.length;
    this.sink.meta({
      totals: { neurons: neurons.length, synapses: synapses.length, neuronTypes: types.length },
      types: types.map((t) => ({ id: t.id, name: t.name })),
      canExpand: false,
    });
    this.send(graph.nodes, graph.links);
    this.finish();
  }

  /** Neurons sent by loading, not counting those added by `expand`. */
  private get loadedCount(): number {
    return this.sentNodes.size - this.expanded;
  }

  /** Sends neurons not sent before, up to `limit` loaded, and links whose ends have both been sent. */
  private send(nodes: BrainGraphNode[], links: BrainGraphLink[], limit = this.maxNeurons): void {
    const newNodes: BrainGraphNode[] = [];
    let count = this.loadedCount;
    for (const node of nodes) {
      if (count >= limit) break;
      if (this.sentNodes.has(node.id)) continue;
      this.sentNodes.add(node.id);
      newNodes.push(node);
      count++;
    }
    const newLinks = links.filter((link) =>
      !this.sentLinks.has(link.id) && this.sentNodes.has(link.source) && this.sentNodes.has(link.target));
    newLinks.forEach((link) => this.sentLinks.add(link.id));
    if (newNodes.length > 0 || newLinks.length > 0) {
      this.sink.batch(newNodes, newLinks);
    }
  }

  private finish(): void {
    if (!this.cancelled) {
      this.sink.done({ loaded: this.sentNodes.size, total: Math.max(this.total, this.sentNodes.size) });
    }
  }
}

/**
 * Builds the `/graph` shape from full neuron and synapse lists: degree counted across the
 * whole brain, most connected first (then name, then id, as the server orders), no self-loops
 * and no links to missing neurons.
 */
export function graphFromLists(neurons: NeuronDto[], synapses: SynapseDto[]): { nodes: BrainGraphNode[]; links: BrainGraphLink[] } {
  const ids = new Set(neurons.map((n) => n.id));
  const degree = new Map<string, number>();
  const links: BrainGraphLink[] = [];
  for (const s of synapses) {
    degree.set(s.sourceNeuronId, (degree.get(s.sourceNeuronId) ?? 0) + 1);
    if (s.targetNeuronId !== s.sourceNeuronId) {
      degree.set(s.targetNeuronId, (degree.get(s.targetNeuronId) ?? 0) + 1);
      if (ids.has(s.sourceNeuronId) && ids.has(s.targetNeuronId)) {
        links.push({ id: s.id, source: s.sourceNeuronId, target: s.targetNeuronId, label: s.linkDescription || null });
      }
    }
  }
  const nodes = neurons
    .map((n) => ({ id: n.id, name: n.name, typeId: n.neuronTypeId, degree: degree.get(n.id) ?? 0 }))
    .sort((a, b) => b.degree - a.degree || compare(a.name, b.name) || compare(a.id, b.id));
  return { nodes, links };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The server has no such endpoint (Hive Server), or, on the cloud, the brain cannot be read. */
function isUnsupported(err: unknown): boolean {
  return err instanceof ApiRequestError && (err.status === 404 || err.status === 405);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
