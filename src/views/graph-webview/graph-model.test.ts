import { describe, it, expect } from 'vitest';
import {
  GraphModel,
  estimateView,
  NEIGHBOUR_OFFSET,
  VIEW_MARGIN,
  fadeIn,
  nodeValue,
  spiralPosition,
  withAlpha,
  type InputLink,
  type InputNode,
} from './graph-model.js';

function node(id: string, degree = 1): InputNode {
  return { id, name: id.toUpperCase(), typeId: 't', degree };
}

function link(source: string, target: string): InputLink {
  return { id: `${source}-${target}`, source, target };
}

function distance(a: { x?: number; y?: number }, b: { x?: number; y?: number }): number {
  return Math.hypot(a.x! - b.x!, a.y! - b.y!);
}

describe('GraphModel', () => {
  it('adds queued neurons in steps of the given size', () => {
    const model = new GraphModel();
    model.enqueue([node('a'), node('b'), node('c')], []);

    expect(model.step(2, 0).nodes.map((n) => n.id)).toEqual(['a', 'b']);
    expect(model.pending).toBe(1);
    expect(model.step(2, 0).nodes.map((n) => n.id)).toEqual(['c']);
    expect(model.pending).toBe(0);
  });

  it('ignores neurons and links it already has', () => {
    const model = new GraphModel();
    model.enqueue([node('a'), node('b')], [link('a', 'b')]);
    model.step(10, 0);

    model.enqueue([node('a'), node('b'), node('c')], [link('a', 'b'), link('b', 'c')]);
    const added = model.step(10, 0);

    expect(added.nodes.map((n) => n.id)).toEqual(['c']);
    expect(added.links.map((l) => l.id)).toEqual(['b-c']);
    expect(model.nodes).toHaveLength(3);
    expect(model.links).toHaveLength(2);
  });

  it('holds a link back until both of its neurons are drawn', () => {
    const model = new GraphModel();
    model.enqueue([node('a'), node('b')], [link('a', 'b')]);

    expect(model.step(1, 0).links).toEqual([]);
    expect(model.step(1, 0).links.map((l) => l.id)).toEqual(['a-b']);
  });

  it('has work for a link that arrives on its own between drawn neurons', () => {
    const model = new GraphModel();
    model.enqueue([node('a'), node('b')], []);
    model.step(10, 0);
    expect(model.hasWork).toBe(false);

    model.enqueue([], [link('a', 'b')]);

    expect(model.pending).toBe(0);
    expect(model.hasWork).toBe(true);
    expect(model.step(10, 0).links.map((l) => l.id)).toEqual(['a-b']);
    expect(model.hasWork).toBe(false);
  });

  it('has no work for a link still waiting for a neuron', () => {
    const model = new GraphModel();
    model.enqueue([node('a')], [link('a', 'z')]);
    model.step(10, 0);

    expect(model.hasWork).toBe(false);
  });

  it('never draws self-loops', () => {
    const model = new GraphModel();
    model.enqueue([node('a')], [link('a', 'a')]);

    expect(model.step(1, 0).links).toEqual([]);
  });

  it('pins the neurons already drawn when it adds more', () => {
    const model = new GraphModel();
    model.enqueue([node('a'), node('b')], []);
    const [a] = model.step(1, 0).nodes;
    a.x = 12; a.y = -7; // where the simulation left it

    const [b] = model.step(1, 0).nodes;

    expect(a.fx).toBe(12);
    expect(a.fy).toBe(-7);
    expect(b.fx).toBeUndefined();
  });

  it('unpins every neuron on request', () => {
    const model = new GraphModel();
    model.enqueue([node('a'), node('b')], []);
    model.step(1, 0);
    model.step(1, 0);

    model.unpinAll();

    expect(model.nodes.every((n) => n.fx === undefined && n.fy === undefined)).toBe(true);
  });

  it('starts a new neuron next to the neurons it links to', () => {
    const model = new GraphModel();
    model.enqueue([node('hub', 9)], []);
    const [hub] = model.step(1, 0).nodes;
    hub.x = 500; hub.y = 500;

    model.enqueue([node('leaf')], [link('hub', 'leaf')]);
    const [leaf] = model.step(1, 0).nodes;

    expect(distance(leaf, hub)).toBeCloseTo(NEIGHBOUR_OFFSET, 5);
  });

  it('places a neuron with no drawn neighbours on the spiral by rank', () => {
    const model = new GraphModel();
    model.enqueue([node('a'), node('b')], []);

    const [, b] = model.step(2, 0).nodes;

    expect({ x: b.x, y: b.y }).toEqual(spiralPosition(1));
  });

  it('gives each neuron a fixed rank and birth time', () => {
    const model = new GraphModel();
    model.enqueue([node('a'), node('b')], []);
    model.step(1, 100);
    model.step(1, 250);

    expect(model.nodes.map((n) => [n.id, n.rank, n.bornAt])).toEqual([['a', 0, 100], ['b', 1, 250]]);
  });

  it('tracks neighbours through drawn links only', () => {
    const model = new GraphModel();
    model.enqueue([node('a'), node('b'), node('c')], [link('a', 'b'), link('a', 'c')]);
    model.step(2, 0);

    expect([...model.neighboursOf('a')]).toEqual(['b']);
    expect(model.drawnDegree('a')).toBe(1);
    model.step(1, 0);
    expect(model.drawnDegree('a')).toBe(2);
  });

  it('counts parallel links in the drawn degree but not in the neighbours', () => {
    const model = new GraphModel();
    model.enqueue([node('a'), node('b')], [link('a', 'b'), { id: 'a-b-2', source: 'b', target: 'a' }]);
    model.step(2, 0);

    expect(model.drawnDegree('a')).toBe(2);
    expect([...model.neighboursOf('a')]).toEqual(['b']);
  });

  it('reads link ends before and after force-graph resolves them', () => {
    const model = new GraphModel();
    model.enqueue([node('a'), node('b')], [link('a', 'b')]);
    const { nodes, links: [l] } = model.step(2, 0);

    expect(model.linkEnds(l)).toEqual(['a', 'b']);
    l.source = nodes[0];
    l.target = nodes[1];
    expect(model.linkEnds(l)).toEqual(['a', 'b']);
  });

  it('renames a drawn neuron', () => {
    const model = new GraphModel();
    model.enqueue([node('a')], []);
    model.step(1, 0);

    model.rename('a', 'Renamed');

    expect(model.get('a')!.name).toBe('Renamed');
  });
});

describe('spiralPosition', () => {
  it('spreads points out without overlaps', () => {
    const points = Array.from({ length: 500 }, (_, i) => spiralPosition(i));
    let closest = Infinity;
    for (let i = 0; i < points.length; i++) {
      for (let j = i + 1; j < points.length; j++) {
        closest = Math.min(closest, Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y));
      }
    }
    expect(closest).toBeGreaterThan(20);
  });

  it('keeps the first points in the middle', () => {
    const r = (i: number) => Math.hypot(spiralPosition(i).x, spiralPosition(i).y);
    expect(r(0)).toBeLessThan(r(10));
    expect(r(10)).toBeLessThan(r(100));
  });
});

describe('estimateView', () => {
  const ring = (count: number, r: number) => Array.from({ length: count }, (_, i) => ({
    x: 100 + r * Math.cos((i / count) * 2 * Math.PI),
    y: -50 + r * Math.sin((i / count) * 2 * Math.PI),
  }));

  it('centres on the neurons and fits them when no more are coming', () => {
    const view = estimateView(ring(100, 200), 100, 800, 600)!;

    expect(view.x).toBeCloseTo(100, 6);
    expect(view.y).toBeCloseTo(-50, 6);
    expect(view.k).toBeCloseTo(600 / (2 * 200 * VIEW_MARGIN), 6);
  });

  it('zooms out for the neurons still to come', () => {
    const now = estimateView(ring(100, 200), 100, 800, 600)!;
    const later = estimateView(ring(100, 200), 400, 800, 600)!;

    expect(later.k).toBeCloseTo(now.k / 2, 6); // four times the area: twice the radius
  });

  it('ignores a few stragglers', () => {
    const view = estimateView([...ring(100, 200), { x: 100, y: 5000 }], 101, 800, 600)!;

    expect(view.k).toBeGreaterThan(0.5);
  });

  it('does not zoom in too far on a tiny graph', () => {
    expect(estimateView([{ x: 0, y: 0 }], 1, 800, 600)!.k).toBe(4);
  });

  it('has no view without placed neurons or a size', () => {
    expect(estimateView([], 10, 800, 600)).toBeUndefined();
    expect(estimateView([{ x: 0, y: 0 }], 10, 0, 600)).toBeUndefined();
  });
});

describe('helpers', () => {
  it('fades in over the given time', () => {
    expect(fadeIn(1000, 1000, 400)).toBe(0);
    expect(fadeIn(1000, 1200, 400)).toBe(0.5);
    expect(fadeIn(1000, 2000, 400)).toBe(1);
    expect(fadeIn(1000, 900, 400)).toBe(0);
  });

  it('adds alpha to hex colours only', () => {
    expect(withAlpha('#4FC3F7', 0.5)).toBe('rgba(79,195,247,0.5)');
    expect(withAlpha('#4FC3F7', 1)).toBe('#4FC3F7');
    expect(withAlpha('rgba(1,2,3,0.4)', 0.5)).toBe('rgba(1,2,3,0.4)');
  });

  it('sizes neurons by degree', () => {
    expect(nodeValue(0)).toBe(4);
    expect(nodeValue(15)).toBe(16);
    expect(nodeValue(-5)).toBe(4);
  });
});
