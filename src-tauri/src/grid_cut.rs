//! Minimum cut on a 4-connected grid: a two-class labeling that minimizes the sum of pixel label
//! costs and boundary costs between neighbours.
//!
//! The flow is found with the Boykov-Kolmogorov algorithm (2004), which reuses the source and sink
//! search trees between paths and is noticeably faster than general flow algorithms on image
//! grids.

use std::collections::VecDeque;

/// Directions to neighbours. The opposite direction is `d ^ 1`.
const RIGHT: u8 = 0;
const LEFT: u8 = 1;
const DOWN: u8 = 2;
const UP: u8 = 3;

/// Parent marker: the node hangs directly off the source or sink.
const TERMINAL: u8 = 4;
/// Parent marker: the node has none (a free node or an orphan).
const ORPHAN: u8 = 5;

const FREE: u8 = 0;
const SOURCE_TREE: u8 = 1;
const SINK_TREE: u8 = 2;

/// Residual capacity at or below this counts as zero; rounding dust on saturated edges would
/// otherwise grow the trees endlessly.
const SATURATED: f32 = 1e-6;

/// Costs of pixel labels and of boundaries between neighbours.
pub struct CutCosts<'a> {
    pub width: usize,
    pub height: usize,
    /// Cost of assigning a pixel to the sink side. `f32::INFINITY` is not allowed; a hard
    /// source binding is expressed as a large finite number.
    pub sink_label: &'a [f32],
    /// Cost of assigning a pixel to the source side.
    pub source_label: &'a [f32],
}

/// Cuts the grid; `true` is the source side. `boundary(p, q)` is the non-negative, symmetric cost
/// of splitting neighbours.
pub fn min_cut(costs: &CutCosts<'_>, boundary: impl Fn(usize, usize) -> f32) -> Vec<bool> {
    let mut graph = Graph::new(costs, boundary);
    graph.run();
    graph.tree.iter().map(|&tree| tree == SOURCE_TREE).collect()
}

struct Graph {
    width: usize,
    height: usize,
    /// Residual capacity of the edge from a node to its neighbour in a direction.
    capacity: Vec<f32>,
    /// Residual link to the terminals: above zero from the source to the node, below zero from
    /// the node to the sink.
    terminal: Vec<f32>,
    tree: Vec<u8>,
    parent: Vec<u8>,
    active: VecDeque<usize>,
    is_active: Vec<bool>,
    orphans: VecDeque<usize>,
    /// Timestamp at which the node's descent from a terminal was verified, and its distance to
    /// it; spares an orphan check from walking to the root again for every neighbour.
    stamp: Vec<u32>,
    depth: Vec<u32>,
    time: u32,
}

impl Graph {
    fn new(costs: &CutCosts<'_>, boundary: impl Fn(usize, usize) -> f32) -> Self {
        let count = costs.width * costs.height;
        let mut graph = Self {
            width: costs.width,
            height: costs.height,
            capacity: vec![0.0; count * 4],
            terminal: vec![0.0; count],
            tree: vec![FREE; count],
            parent: vec![ORPHAN; count],
            active: VecDeque::new(),
            is_active: vec![false; count],
            orphans: VecDeque::new(),
            stamp: vec![0; count],
            depth: vec![0; count],
            time: 1,
        };
        for node in 0..count {
            // `sink_label` is the source-to-pixel edge; the part common to both costs cancels.
            graph.terminal[node] = costs.sink_label[node] - costs.source_label[node];
            for direction in [RIGHT, DOWN] {
                if let Some(other) = graph.neighbour(node, direction) {
                    let weight = boundary(node, other).max(0.0);
                    graph.capacity[node * 4 + direction as usize] = weight;
                    graph.capacity[other * 4 + (direction ^ 1) as usize] = weight;
                }
            }
            if graph.terminal[node] > 0.0 {
                graph.attach(node, SOURCE_TREE, TERMINAL);
            } else if graph.terminal[node] < 0.0 {
                graph.attach(node, SINK_TREE, TERMINAL);
            }
        }
        graph
    }

    fn neighbour(&self, node: usize, direction: u8) -> Option<usize> {
        let (x, y) = (node % self.width, node / self.width);
        match direction {
            RIGHT if x + 1 < self.width => Some(node + 1),
            LEFT if x > 0 => Some(node - 1),
            DOWN if y + 1 < self.height => Some(node + self.width),
            UP if y > 0 => Some(node - self.width),
            _ => None,
        }
    }

    fn attach(&mut self, node: usize, tree: u8, parent: u8) {
        self.tree[node] = tree;
        self.parent[node] = parent;
        self.make_active(node);
    }

    fn make_active(&mut self, node: usize) {
        if !self.is_active[node] {
            self.is_active[node] = true;
            self.active.push_back(node);
        }
    }

    /// Residual of the edge between `node` and its neighbour in the direction flow takes in
    /// `tree`: node to neighbour for the source tree, neighbour to node for the sink tree.
    fn residual(&self, tree: u8, node: usize, other: usize, direction: u8) -> f32 {
        if tree == SOURCE_TREE {
            self.capacity[node * 4 + direction as usize]
        } else {
            self.capacity[other * 4 + (direction ^ 1) as usize]
        }
    }

    fn run(&mut self) {
        while let Some((from, direction)) = self.grow() {
            self.time += 1;
            self.augment(from, direction);
            self.adopt();
        }
    }

    /// Grows the trees until they meet; returns a tree node and the direction to a neighbour in
    /// the other tree.
    fn grow(&mut self) -> Option<(usize, u8)> {
        while let Some(&node) = self.active.front() {
            let tree = self.tree[node];
            if tree != FREE {
                for direction in [RIGHT, LEFT, DOWN, UP] {
                    let Some(other) = self.neighbour(node, direction) else {
                        continue;
                    };
                    if self.residual(tree, node, other, direction) <= SATURATED {
                        continue;
                    }
                    match self.tree[other] {
                        FREE => {
                            self.attach(other, tree, direction ^ 1);
                            self.stamp[other] = self.stamp[node];
                            self.depth[other] = self.depth[node] + 1;
                        }
                        other_tree if other_tree != tree => return Some((node, direction)),
                        _ => {}
                    }
                }
            }
            self.active.pop_front();
            self.is_active[node] = false;
        }
        None
    }

    /// Pushes the largest flow the found path can carry.
    fn augment(&mut self, from: usize, direction: u8) {
        let Some(other) = self.neighbour(from, direction) else {
            return;
        };
        let (source_end, sink_end, bridge) = if self.tree[from] == SOURCE_TREE {
            (from, other, direction)
        } else {
            (other, from, direction ^ 1)
        };

        let mut flow = self.capacity[source_end * 4 + bridge as usize];
        let mut node = source_end;
        loop {
            match self.parent[node] {
                TERMINAL => {
                    flow = flow.min(self.terminal[node]);
                    break;
                }
                step => {
                    let Some(up) = self.neighbour(node, step) else {
                        break;
                    };
                    flow = flow.min(self.capacity[up * 4 + (step ^ 1) as usize]);
                    node = up;
                }
            }
        }
        node = sink_end;
        loop {
            match self.parent[node] {
                TERMINAL => {
                    flow = flow.min(-self.terminal[node]);
                    break;
                }
                step => {
                    let Some(up) = self.neighbour(node, step) else {
                        break;
                    };
                    flow = flow.min(self.capacity[node * 4 + step as usize]);
                    node = up;
                }
            }
        }

        self.capacity[source_end * 4 + bridge as usize] -= flow;
        self.capacity[sink_end * 4 + (bridge ^ 1) as usize] += flow;

        node = source_end;
        loop {
            match self.parent[node] {
                TERMINAL => {
                    self.terminal[node] -= flow;
                    if self.terminal[node] <= SATURATED {
                        self.make_orphan(node);
                    }
                    break;
                }
                step => {
                    let Some(up) = self.neighbour(node, step) else {
                        break;
                    };
                    let forward = up * 4 + (step ^ 1) as usize;
                    self.capacity[forward] -= flow;
                    self.capacity[node * 4 + step as usize] += flow;
                    if self.capacity[forward] <= SATURATED {
                        self.make_orphan(node);
                    }
                    node = up;
                }
            }
        }
        node = sink_end;
        loop {
            match self.parent[node] {
                TERMINAL => {
                    self.terminal[node] += flow;
                    if self.terminal[node] >= -SATURATED {
                        self.make_orphan(node);
                    }
                    break;
                }
                step => {
                    let Some(up) = self.neighbour(node, step) else {
                        break;
                    };
                    let forward = node * 4 + step as usize;
                    self.capacity[forward] -= flow;
                    self.capacity[up * 4 + (step ^ 1) as usize] += flow;
                    if self.capacity[forward] <= SATURATED {
                        self.make_orphan(node);
                    }
                    node = up;
                }
            }
        }
    }

    fn make_orphan(&mut self, node: usize) {
        self.parent[node] = ORPHAN;
        self.orphans.push_back(node);
    }

    /// Distance from a node to a terminal along parents; `None` if the chain ends at an orphan.
    /// Verified nodes are stamped with the current time.
    fn origin_depth(&mut self, start: usize) -> Option<u32> {
        let mut node = start;
        let mut steps = 0;
        let total = loop {
            if self.stamp[node] == self.time {
                break steps + self.depth[node];
            }
            match self.parent[node] {
                TERMINAL => break steps + 1,
                ORPHAN => return None,
                step => {
                    node = self.neighbour(node, step)?;
                    steps += 1;
                }
            }
        };
        let mut node = start;
        let mut remaining = total;
        while self.stamp[node] != self.time {
            self.stamp[node] = self.time;
            self.depth[node] = remaining;
            match self.parent[node] {
                TERMINAL | ORPHAN => break,
                step => match self.neighbour(node, step) {
                    Some(up) => node = up,
                    None => break,
                },
            }
            remaining = remaining.saturating_sub(1);
        }
        Some(total)
    }

    /// Reattaches orphans to their tree and frees those that find no support.
    fn adopt(&mut self) {
        while let Some(orphan) = self.orphans.pop_front() {
            let tree = self.tree[orphan];
            let mut best: Option<(u8, u32)> = None;
            for direction in [RIGHT, LEFT, DOWN, UP] {
                let Some(other) = self.neighbour(orphan, direction) else {
                    continue;
                };
                if self.tree[other] != tree {
                    continue;
                }
                // Source tree: edge neighbour to orphan. Sink tree: orphan to neighbour.
                let incoming = self.residual(tree, other, orphan, direction ^ 1);
                if incoming <= SATURATED {
                    continue;
                }
                if let Some(depth) = self.origin_depth(other)
                    && best.is_none_or(|(_, shallowest)| depth < shallowest)
                {
                    best = Some((direction, depth));
                }
            }

            if let Some((direction, depth)) = best {
                self.parent[orphan] = direction;
                self.stamp[orphan] = self.time;
                self.depth[orphan] = depth + 1;
                continue;
            }

            for direction in [RIGHT, LEFT, DOWN, UP] {
                let Some(other) = self.neighbour(orphan, direction) else {
                    continue;
                };
                if self.tree[other] != tree {
                    continue;
                }
                if self.residual(tree, other, orphan, direction ^ 1) > SATURATED {
                    self.make_active(other);
                }
                let parent = self.parent[other];
                if parent != TERMINAL
                    && parent != ORPHAN
                    && self.neighbour(other, parent) == Some(orphan)
                {
                    self.make_orphan(other);
                }
            }
            self.tree[orphan] = FREE;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Exhaustive labeling search, the reference for tiny grids.
    fn brute_force(costs: &CutCosts<'_>, boundary: &dyn Fn(usize, usize) -> f32) -> f32 {
        let count = costs.width * costs.height;
        let mut best = f32::MAX;
        for labels in 0u32..(1 << count) {
            best = best.min(energy(costs, boundary, &|node| labels & (1 << node) != 0));
        }
        best
    }

    fn energy(
        costs: &CutCosts<'_>,
        boundary: &dyn Fn(usize, usize) -> f32,
        is_source: &dyn Fn(usize) -> bool,
    ) -> f32 {
        let mut total = 0.0;
        for node in 0..costs.width * costs.height {
            total += if is_source(node) {
                costs.source_label[node]
            } else {
                costs.sink_label[node]
            };
            let (x, y) = (node % costs.width, node / costs.width);
            let mut pairs = Vec::new();
            if x + 1 < costs.width {
                pairs.push(node + 1);
            }
            if y + 1 < costs.height {
                pairs.push(node + costs.width);
            }
            for other in pairs {
                if is_source(node) != is_source(other) {
                    total += boundary(node, other);
                }
            }
        }
        total
    }

    #[test]
    fn cut_reaches_the_brute_force_minimum() {
        let mut seed = 0x2545_F491_4F6C_DD1Du64;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % 1000) as f32 / 100.0
        };
        for width in 1..=3 {
            for height in 1..=4 {
                for _ in 0..40 {
                    let count = width * height;
                    let sink_label: Vec<f32> = (0..count).map(|_| next()).collect();
                    let source_label: Vec<f32> = (0..count).map(|_| next()).collect();
                    let weights: Vec<f32> = (0..count * 2).map(|_| next()).collect();
                    let boundary = |p: usize, q: usize| {
                        let (low, high) = (p.min(q), p.max(q));
                        if high == low + 1 {
                            weights[low * 2]
                        } else {
                            weights[low * 2 + 1]
                        }
                    };
                    let costs = CutCosts {
                        width,
                        height,
                        sink_label: &sink_label,
                        source_label: &source_label,
                    };
                    let labels = min_cut(&costs, boundary);
                    let found = energy(&costs, &boundary, &|node| labels[node]);
                    let wanted = brute_force(&costs, &boundary);
                    assert!(
                        (found - wanted).abs() < 1e-3,
                        "{width}×{height}: cut {found} against the minimum {wanted}"
                    );
                }
            }
        }
    }
}
