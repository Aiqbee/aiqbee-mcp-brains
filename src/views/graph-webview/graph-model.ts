/**
 * Graph state for the brain graph webview, kept apart from drawing so it can be tested.
 * Bundled by esbuild as the `AiqbeeGraph` global (dist/media/graph-model.js).
 *
 * Neurons are added in small steps so the user sees the brain grow. Each new neuron starts
 * next to the neurons it links to, and every neuron already on screen is pinned while new
 * ones settle, so nothing the user has seen moves.
 */

export { forceLocalCharge } from './local-charge.js';

export interface InputNode {
  id: string;
  name: string;
  typeId: string;
  degree: number;
}

export interface InputLink {
  id: string;
  source: string;
  target: string;
  label?: string | null;
}

/** A neuron as force-graph sees it; force-graph adds and updates x, y, vx and vy. */
export interface ModelNode extends InputNode {
  /** Order of arrival, fixed once given. */
  rank: number;
  /** When the neuron was added, for fading it in. */
  bornAt: number;
  x?: number;
  y?: number;
  fx?: number;
  fy?: number;
}

/** force-graph replaces source and target with the node objects once it has the data. */
export interface ModelLink {
  id: string;
  source: string | ModelNode;
  target: string | ModelNode;
  label: string;
  bornAt: number;
}

/** Distance between neighbouring points of the spiral that places unlinked neurons. */
export const SPIRAL_SPACING = 40;
/** How far from its neighbours a new neuron starts. */
export const NEIGHBOUR_OFFSET = 30;

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/**
 * Position of the rank-th point of a sunflower (Vogel) spiral. It depends only on the rank,
 * so adding neurons never moves earlier ones, and the most connected neurons, which arrive
 * first, sit in the middle.
 */
export function spiralPosition(rank: number, spacing = SPIRAL_SPACING): { x: number; y: number } {
  const r = spacing * Math.sqrt(rank + 0.5);
  const theta = rank * GOLDEN_ANGLE;
  return { x: r * Math.cos(theta), y: r * Math.sin(theta) };
}

/** 0 at `bornAt`, rising to 1 after `durationMs`. */
export function fadeIn(bornAt: number, now: number, durationMs: number): number {
  if (durationMs <= 0) return 1;
  return Math.min(1, Math.max(0, (now - bornAt) / durationMs));
}

/** `#rrggbb` to `rgba(r,g,b,a)`; any other colour is returned unchanged. */
export function withAlpha(hex: string, alpha: number): string {
  if (alpha >= 1) return hex; // the usual case, on every frame: skip the parse
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return hex;
  const a = Math.round(Math.max(0, alpha) * 1000) / 1000;
  return `rgba(${parseInt(m[1], 16)},${parseInt(m[2], 16)},${parseInt(m[3], 16)},${a})`;
}

/** force-graph `nodeVal` (area) for a neuron, from its whole-brain degree, so it never changes size. */
export function nodeValue(degree: number): number {
  return Math.sqrt(Math.max(0, degree) + 1) * 4;
}

/**
 * Room left around the estimated graph. Pinned neurons make the finished layout spread about a
 * quarter wider than the square-root estimate (measured with 1,200 and 5,000 neurons), so the
 * margin covers that and a little more.
 */
export const VIEW_MARGIN = 1.35;

/**
 * A starting view for a graph that will grow from `nodes` to `target` neurons: centred on
 * the neurons so far, and zoomed so the full graph should fit. Area grows with the neuron
 * count, so the radius grows with its square root. The radius ignores the farthest tenth of
 * neurons, so a few stragglers do not shrink the view.
 */
export function estimateView(
  nodes: ReadonlyArray<{ x?: number; y?: number }>,
  target: number,
  width: number,
  height: number,
  maxZoom = 4,
): { x: number; y: number; k: number } | undefined {
  const placed = nodes.filter((n) => n.x !== undefined && n.y !== undefined);
  if (placed.length === 0 || width <= 0 || height <= 0) return undefined;
  const cx = placed.reduce((sum, n) => sum + n.x!, 0) / placed.length;
  const cy = placed.reduce((sum, n) => sum + n.y!, 0) / placed.length;
  const distances = placed.map((n) => Math.hypot(n.x! - cx, n.y! - cy)).sort((a, b) => a - b);
  const r0 = Math.max(distances[Math.floor((distances.length - 1) * 0.9)], 1);
  const radius = r0 * Math.sqrt(Math.max(target, placed.length) / placed.length);
  const k = Math.min(maxZoom, Math.min(width, height) / (2 * radius * VIEW_MARGIN));
  return { x: cx, y: cy, k };
}

/** A stable angle in [0, 2π) for a neuron, so placement does not depend on chance. */
function angleFor(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) / 4294967296) * 2 * Math.PI;
}

function endId(end: string | ModelNode): string {
  return typeof end === 'string' ? end : end.id;
}

export class GraphModel {
  readonly nodes: ModelNode[] = [];
  readonly links: ModelLink[] = [];
  private readonly byId = new Map<string, ModelNode>();
  private readonly linkIds = new Set<string>();
  private readonly queue: InputNode[] = [];
  private readonly queued = new Set<string>();
  private waiting: InputLink[] = [];
  /** Every link end known so far, drawn or not, for placing new neurons. */
  private readonly known = new Map<string, Set<string>>();
  /** Neighbours through drawn links, for highlighting. */
  private readonly drawn = new Map<string, Set<string>>();
  /** Drawn links per neuron, counting parallel links, to compare with its degree. */
  private readonly drawnLinks = new Map<string, number>();

  /** Neurons waiting to be added. */
  get pending(): number {
    return this.queue.length;
  }

  /** Whether `step` would add anything: a queued neuron, or a link whose ends are both drawn. */
  get hasWork(): boolean {
    return this.queue.length > 0 ||
      this.waiting.some((l) => !this.linkIds.has(l.id) && this.byId.has(l.source) && this.byId.has(l.target));
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  get(id: string): ModelNode | undefined {
    return this.byId.get(id);
  }

  /** Neighbours through links on screen. */
  neighboursOf(id: string): ReadonlySet<string> {
    return this.drawn.get(id) ?? EMPTY;
  }

  /** Links on screen that touch a neuron, counting parallel links. */
  drawnDegree(id: string): number {
    return this.drawnLinks.get(id) ?? 0;
  }

  /** Queues neurons and links; repeats of anything already queued or drawn are ignored. */
  enqueue(nodes: InputNode[], links: InputLink[]): void {
    for (const node of nodes) {
      if (this.byId.has(node.id) || this.queued.has(node.id)) continue;
      this.queued.add(node.id);
      this.queue.push(node);
    }
    for (const link of links) {
      if (this.linkIds.has(link.id) || link.source === link.target) continue;
      this.waiting.push(link);
      addEdge(this.known, link.source, link.target);
    }
  }

  /**
   * Adds up to `max` queued neurons, with every waiting link whose ends are now both drawn.
   * Neurons already drawn are pinned first, so only the new ones move.
   */
  step(max: number, now: number): { nodes: ModelNode[]; links: ModelLink[] } {
    this.pinAll();
    const added = this.queue.splice(0, Math.max(0, max));
    const newNodes: ModelNode[] = [];
    for (const input of added) {
      this.queued.delete(input.id);
      const node: ModelNode = { ...input, rank: this.nodes.length, bornAt: now };
      Object.assign(node, this.startPosition(node));
      this.nodes.push(node);
      this.byId.set(node.id, node);
      newNodes.push(node);
    }

    const newLinks: ModelLink[] = [];
    const stillWaiting: InputLink[] = [];
    for (const link of this.waiting) {
      if (this.linkIds.has(link.id)) continue;
      if (this.byId.has(link.source) && this.byId.has(link.target)) {
        const drawnLink: ModelLink = { id: link.id, source: link.source, target: link.target, label: link.label ?? '', bornAt: now };
        this.links.push(drawnLink);
        this.linkIds.add(link.id);
        addEdge(this.drawn, link.source, link.target);
        this.drawnLinks.set(link.source, (this.drawnLinks.get(link.source) ?? 0) + 1);
        this.drawnLinks.set(link.target, (this.drawnLinks.get(link.target) ?? 0) + 1);
        newLinks.push(drawnLink);
      } else {
        stillWaiting.push(link);
      }
    }
    this.waiting = stillWaiting;
    return { nodes: newNodes, links: newLinks };
  }

  /** Fixes every placed neuron where it is. */
  pinAll(): void {
    for (const node of this.nodes) {
      if (node.x !== undefined && node.y !== undefined) {
        node.fx = node.x;
        node.fy = node.y;
      }
    }
  }

  /** Lets every neuron move again. */
  unpinAll(): void {
    for (const node of this.nodes) {
      delete node.fx;
      delete node.fy;
    }
  }

  rename(id: string, name: string): void {
    const node = this.byId.get(id);
    if (node) node.name = name;
  }

  /** The ids of a link's ends, whether or not force-graph has swapped them for node objects. */
  linkEnds(link: ModelLink): [string, string] {
    return [endId(link.source), endId(link.target)];
  }

  /**
   * Next to the neurons it links to that are already placed, or on the spiral when it has none.
   */
  private startPosition(node: ModelNode): { x: number; y: number } {
    let sumX = 0;
    let sumY = 0;
    let count = 0;
    for (const otherId of this.known.get(node.id) ?? EMPTY) {
      const other = this.byId.get(otherId);
      if (other?.x !== undefined && other.y !== undefined) {
        sumX += other.x;
        sumY += other.y;
        count++;
      }
    }
    if (count === 0) {
      return spiralPosition(node.rank);
    }
    const angle = angleFor(node.id);
    return {
      x: sumX / count + NEIGHBOUR_OFFSET * Math.cos(angle),
      y: sumY / count + NEIGHBOUR_OFFSET * Math.sin(angle),
    };
  }
}

const EMPTY: ReadonlySet<string> = new Set();

function addEdge(map: Map<string, Set<string>>, a: string, b: string): void {
  if (!map.has(a)) map.set(a, new Set());
  if (!map.has(b)) map.set(b, new Set());
  map.get(a)!.add(b);
  map.get(b)!.add(a);
}
