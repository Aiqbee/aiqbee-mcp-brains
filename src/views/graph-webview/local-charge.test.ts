import { describe, it, expect } from 'vitest';
import { forceLocalCharge, type ChargeNode } from './local-charge.js';

function scatter(count: number, seed = 1): ChargeNode[] {
  let s = seed;
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  return Array.from({ length: count }, () => ({ x: rand() * 400 - 200, y: rand() * 400 - 200, vx: 0, vy: 0 }));
}

/** d3's many-body formula summed over every pair (distanceMin 1, as the force), for comparison. */
function bruteForce(nodes: ChargeNode[], strength: number, alpha: number): Array<[number, number]> {
  return nodes.map((n) => {
    let vx = 0;
    let vy = 0;
    for (const o of nodes) {
      if (o === n) continue;
      const x = o.x! - n.x!;
      const y = o.y! - n.y!;
      let l = x * x + y * y;
      if (l < 1) l = Math.sqrt(l);
      vx += (x * strength * alpha) / l;
      vy += (y * strength * alpha) / l;
    }
    return [vx, vy];
  });
}

describe('forceLocalCharge', () => {
  it('matches the exact pairwise force when theta is 0', () => {
    const nodes = scatter(60);
    const force = forceLocalCharge(-200, 0);
    force.initialize(nodes);

    force(0.5);

    const expected = bruteForce(nodes, -200, 0.5);
    nodes.forEach((n, i) => {
      expect(n.vx).toBeCloseTo(expected[i][0], 9);
      expect(n.vy).toBeCloseTo(expected[i][1], 9);
    });
  });

  it('matches the exact force with one tree when many neurons can move', () => {
    const nodes = scatter(400, 5);
    const force = forceLocalCharge(-200, 0);
    force.initialize(nodes);

    force(0.3);

    const expected = bruteForce(nodes, -200, 0.3);
    nodes.forEach((n, i) => {
      expect(n.vx).toBeCloseTo(expected[i][0], 9);
      expect(n.vy).toBeCloseTo(expected[i][1], 9);
    });
  });

  it('sees a pinned neuron that has been moved since the last tick', () => {
    const free: ChargeNode = { x: 0, y: 0, vx: 0, vy: 0 };
    const pinned: ChargeNode = { x: 10, y: 0, fx: 10, fy: 0, vx: 0, vy: 0 };
    const force = forceLocalCharge(-100, 0);
    force.initialize([free, pinned]);
    force(1);
    expect(free.vx).toBeLessThan(0); // pushed away from +x

    pinned.x = pinned.fx = -10;
    free.vx = 0;
    force(1);

    expect(free.vx).toBeGreaterThan(0); // now pushed away from -x
  });

  it('sees even a tiny move of one pinned neuron among many', () => {
    const nodes = scatter(400, 7).map((n, i) => (i === 0 ? n : { ...n, fx: n.x, fy: n.y }));
    const force = forceLocalCharge(-30, 0);
    force.initialize(nodes);
    force(1);

    const moved = nodes[200];
    moved.x = moved.fx = moved.fx! + 1e-3;
    nodes[0].vx = nodes[0].vy = 0;
    force(1);

    const [vx, vy] = bruteForce(nodes, -30, 1)[0];
    expect(nodes[0].vx).toBeCloseTo(vx, 12);
    expect(nodes[0].vy).toBeCloseTo(vy, 12);
  });

  it('stays close to the exact force with the default theta', () => {
    const nodes = scatter(300, 7);
    const force = forceLocalCharge(-200);
    force.initialize(nodes);

    force(1);

    const expected = bruteForce(nodes, -200, 1);
    const error = nodes.reduce((sum, n, i) => sum + Math.hypot(n.vx! - expected[i][0], n.vy! - expected[i][1]), 0);
    const size = expected.reduce((sum, [vx, vy]) => sum + Math.hypot(vx, vy), 0);
    expect(error / size).toBeLessThan(0.05);
  });

  it('works out no force for pinned neurons, but they still repel the others', () => {
    const free = scatter(40, 3);
    const pinned = scatter(40, 9).map((n) => ({ ...n, fx: n.x, fy: n.y }));
    const force = forceLocalCharge(-200, 0);
    force.initialize([...free, ...pinned]);

    force(1);

    expect(pinned.every((n) => n.vx === 0 && n.vy === 0)).toBe(true);
    const expected = bruteForce([...free, ...pinned], -200, 1);
    free.forEach((n, i) => {
      expect(n.vx).toBeCloseTo(expected[i][0], 9);
      expect(n.vy).toBeCloseTo(expected[i][1], 9);
    });
  });

  it('pushes neurons apart', () => {
    const a: ChargeNode = { x: 0, y: 0, vx: 0, vy: 0 };
    const b: ChargeNode = { x: 10, y: 0, vx: 0, vy: 0 };
    const force = forceLocalCharge(-100);
    force.initialize([a, b]);

    force(1);

    expect(a.vx).toBeLessThan(0);
    expect(b.vx).toBeGreaterThan(0);
  });

  it('separates neurons in the same place', () => {
    const a: ChargeNode = { x: 5, y: 5, vx: 0, vy: 0 };
    const b: ChargeNode = { x: 5, y: 5, vx: 0, vy: 0 };
    const force = forceLocalCharge(-100);
    force.initialize([a, b]);

    force(1);

    expect(Number.isFinite(a.vx!) && Number.isFinite(b.vx!)).toBe(true);
    expect(Math.hypot(a.vx! - b.vx!, a.vy! - b.vy!)).toBeGreaterThan(0);
  });

  it('ignores neurons beyond the maximum distance', () => {
    const a: ChargeNode = { x: 0, y: 0, vx: 0, vy: 0 };
    const near: ChargeNode = { x: 50, y: 0, fx: 50, fy: 0, vx: 0, vy: 0 };
    const far: ChargeNode = { x: 0, y: 500, fx: 0, fy: 500, vx: 0, vy: 0 };
    const force = forceLocalCharge(-100, 0.9, 1, 200);
    force.initialize([a, near, far]);

    force(1);

    expect(a.vx).toBeLessThan(0);
    expect(a.vy).toBeCloseTo(0, 6); // only the jiggle for a neuron exactly level with it
  });

  it('does nothing when every neuron is pinned', () => {
    const nodes = scatter(10).map((n) => ({ ...n, fx: n.x, fy: n.y }));
    const force = forceLocalCharge(-100);
    force.initialize(nodes);

    force(1);

    expect(nodes.every((n) => n.vx === 0 && n.vy === 0)).toBe(true);
  });
});
