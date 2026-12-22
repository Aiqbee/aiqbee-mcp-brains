import { quadtree, type Quadtree, type QuadtreeInternalNode, type QuadtreeLeaf } from 'd3-quadtree';

/** What the force needs from a node; d3 adds x, y, vx and vy, and fx/fy pin it. */
export interface ChargeNode {
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
  fx?: number;
  fy?: number;
}

interface Summary {
  /** Sum of charge in the quad. */
  value?: number;
  /** Centre of charge. */
  cx?: number;
  cy?: number;
}

type Quad<T> = (QuadtreeInternalNode<T> | QuadtreeLeaf<T>) & Summary;

export interface LocalChargeForce<T extends ChargeNode> {
  (alpha: number): void;
  initialize(nodes: T[]): void;
}

/**
 * Many-body repulsion (Barnes–Hut, as d3's `forceManyBody` with a constant strength) that
 * pushes only neurons that can move. Pinned neurons still repel the others, but no force is
 * worked out for them, so a tick costs O(movable · log n) instead of O(n · log n). With
 * nothing pinned it behaves as d3's force does.
 *
 * While few neurons can move (a step of a progressive load), the pinned ones go in a quadtree
 * that is kept until they change, and the movable ones push each other pair by pair.
 */
export function forceLocalCharge<T extends ChargeNode>(
  strength = -30,
  theta = 0.9,
  distanceMin = 1,
  distanceMax = Infinity,
): LocalChargeForce<T> {
  let nodes: T[] = [];
  const theta2 = theta * theta;
  const distanceMin2 = distanceMin * distanceMin;
  const distanceMax2 = distanceMax * distanceMax;

  let pinnedTree: Quadtree<T> | undefined;
  /** The pinned neurons and positions the tree was built from, compared exactly. */
  let pinnedNodes: T[] = [];
  let pinnedXY = new Float64Array(0);

  const pinnedUnchanged = (pinned: T[]): boolean => {
    if (pinned.length !== pinnedNodes.length) return false;
    for (let i = 0; i < pinned.length; i++) {
      const n = pinned[i];
      if (n !== pinnedNodes[i] || n.fx !== pinnedXY[2 * i] || n.fy !== pinnedXY[2 * i + 1]) return false;
    }
    return true;
  };

  const visitTree = (tree: Quadtree<T>, node: T, alpha: number) => {
    tree.visit((quad, x1, _y1, x2) => apply(node, quad as Quad<T>, x1, x2, alpha, strength, theta2, distanceMin2, distanceMax2));
  };

  /** The quadtree of pinned neurons, rebuilt only when one is added, freed or moved. */
  const treeOfPinned = (pinned: T[]): Quadtree<T> => {
    if (!pinnedTree || !pinnedUnchanged(pinned)) {
      pinnedTree = quadtree(pinned, (d) => d.fx!, (d) => d.fy!);
      pinnedTree.visitAfter((quad) => accumulate(quad as Quad<T>, strength, true));
      pinnedNodes = pinned;
      pinnedXY = new Float64Array(pinned.length * 2);
      pinned.forEach((n, i) => { pinnedXY[2 * i] = n.fx!; pinnedXY[2 * i + 1] = n.fy!; });
    }
    return pinnedTree;
  };

  const force = ((alpha: number) => {
    const movable: T[] = [];
    const pinned: T[] = [];
    for (const n of nodes) {
      (n.fx === undefined || n.fy === undefined ? movable : pinned).push(n);
    }
    if (movable.length === 0) return;

    if (movable.length > PAIRWISE_LIMIT) {
      const tree = quadtree(nodes, (d) => d.x ?? 0, (d) => d.y ?? 0);
      tree.visitAfter((quad) => accumulate(quad as Quad<T>, strength, false));
      for (const node of movable) visitTree(tree, node, alpha);
      return;
    }

    if (pinned.length > 0) {
      const tree = treeOfPinned(pinned);
      for (const node of movable) visitTree(tree, node, alpha);
    }
    for (let i = 0; i < movable.length; i++) {
      for (let j = i + 1; j < movable.length; j++) {
        pushApart(movable[i], movable[j], alpha, strength, distanceMin2, distanceMax2);
      }
    }
  }) as LocalChargeForce<T>;

  force.initialize = (all: T[]) => {
    nodes = all;
    pinnedTree = undefined;
  };
  return force;
}

/** Above this many movable neurons, one quadtree of all neurons is cheaper than pairs. */
const PAIRWISE_LIMIT = 300;

function pushApart<T extends ChargeNode>(
  a: T, b: T, alpha: number, strength: number, distanceMin2: number, distanceMax2: number,
): void {
  let x = (b.x ?? 0) - (a.x ?? 0);
  let y = (b.y ?? 0) - (a.y ?? 0);
  let l = x * x + y * y;
  if (l >= distanceMax2) return;
  if (x === 0) { x = jiggle(); l += x * x; }
  if (y === 0) { y = jiggle(); l += y * y; }
  if (l < distanceMin2) l = Math.sqrt(distanceMin2 * l);
  const f = (strength * alpha) / l;
  a.vx = (a.vx ?? 0) + x * f;
  a.vy = (a.vy ?? 0) + y * f;
  b.vx = (b.vx ?? 0) - x * f;
  b.vy = (b.vy ?? 0) - y * f;
}

/** Sums the charge of a quad and finds its centre; `pinned` reads the fixed positions. */
function accumulate<T extends ChargeNode>(quad: Quad<T>, strength: number, pinned: boolean): void {
  let value = 0;
  if (quad.length) {
    let weight = 0;
    let x = 0;
    let y = 0;
    for (let i = 0; i < 4; i++) {
      const q = (quad as QuadtreeInternalNode<T>)[i] as Quad<T> | undefined;
      const c = q?.value ? Math.abs(q.value) : 0;
      if (q && c) {
        value += q.value!;
        weight += c;
        x += c * q.cx!;
        y += c * q.cy!;
      }
    }
    quad.cx = weight ? x / weight : 0;
    quad.cy = weight ? y / weight : 0;
  } else {
    let leaf: QuadtreeLeaf<T> | undefined = quad as QuadtreeLeaf<T>;
    quad.cx = (pinned ? leaf.data.fx : leaf.data.x) ?? 0;
    quad.cy = (pinned ? leaf.data.fy : leaf.data.y) ?? 0;
    do {
      value += strength;
      leaf = leaf.next;
    } while (leaf);
  }
  quad.value = value;
}

/** Returns true to skip the quad's children, as `quadtree.visit` expects. */
function apply<T extends ChargeNode>(
  node: T,
  quad: Quad<T>,
  x1: number,
  x2: number,
  alpha: number,
  strength: number,
  theta2: number,
  distanceMin2: number,
  distanceMax2: number,
): boolean | void {
  if (!quad.value) return true;
  let x = quad.cx! - (node.x ?? 0);
  let y = quad.cy! - (node.y ?? 0);
  const w = x2 - x1;
  let l = x * x + y * y;

  // Far enough away: treat the whole quad as one charge.
  if ((w * w) / theta2 < l) {
    if (l >= distanceMax2) return true;
    if (x === 0) { x = jiggle(); l += x * x; }
    if (y === 0) { y = jiggle(); l += y * y; }
    if (l < distanceMin2) l = Math.sqrt(distanceMin2 * l);
    node.vx = (node.vx ?? 0) + (x * quad.value * alpha) / l;
    node.vy = (node.vy ?? 0) + (y * quad.value * alpha) / l;
    return true;
  }
  if (quad.length || l >= distanceMax2) return; // look inside, or too far for any of it to count

  let leaf: QuadtreeLeaf<T> | undefined = quad as QuadtreeLeaf<T>;
  if (leaf.data !== node || leaf.next) {
    if (x === 0) { x = jiggle(); l += x * x; }
    if (y === 0) { y = jiggle(); l += y * y; }
    if (l < distanceMin2) l = Math.sqrt(distanceMin2 * l);
  }
  do {
    if (leaf.data !== node) {
      const f = (strength * alpha) / l;
      node.vx = (node.vx ?? 0) + x * f;
      node.vy = (node.vy ?? 0) + y * f;
    }
    leaf = leaf.next;
  } while (leaf);
}

/** A tiny random nudge, so two neurons in the same place can separate. */
function jiggle(): number {
  return (Math.random() - 0.5) * 1e-6;
}
