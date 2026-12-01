// SPDX-License-Identifier: Apache-2.0

import type { Profiler } from 'node:inspector';

import { expect } from 'chai';

import {
  type CpuProfileEntry,
  summarizeCpuProfile,
} from '../../../../../src/relay/lib/services/cpuProfilerService/cpuProfilerUtils';

describe('summarizeCpuProfile', () => {
  const APP_ROOT = '/app';
  const TOP_N = 30;
  const SAMPLE_US = 10_000;

  const ETH_FILE = 'file:///app/dist/relay/lib/eth.js';
  const MODEL_FILE = 'file:///app/dist/relay/lib/model.js';

  const profileNode = (
    id: number,
    functionName: string,
    url: string,
    lineNumber: number,
    children: number[] = [],
  ): Profiler.ProfileNode => ({
    id,
    callFrame: { functionName, scriptId: String(id), url, lineNumber, columnNumber: 0 },
    children,
  });

  // Every sample is one SAMPLE_US (10 ms) long.
  const profileOf = (nodes: Profiler.ProfileNode[], samples: number[]): Profiler.Profile => ({
    nodes,
    startTime: 0,
    endTime: samples.length * SAMPLE_US,
    samples,
    timeDeltas: samples.map(() => SAMPLE_US),
  });

  const entryOf = (entries: CpuProfileEntry[], fn: string): CpuProfileEntry | undefined =>
    entries.find((entry) => entry.fn === fn);

  // (root) -> getLogs -> convert, and (root) -> getBlock -> convert
  const twoCallersNodes = [
    profileNode(1, '(root)', '', -1, [2, 4]),
    profileNode(2, 'getLogs', ETH_FILE, 99, [3]),
    profileNode(3, 'convert', MODEL_FILE, 210),
    profileNode(4, 'getBlock', ETH_FILE, 49, [5]),
    profileNode(5, 'convert', MODEL_FILE, 210),
  ];

  it('adds up the self time of a function over every place it was called from', () => {
    const profile = profileOf(twoCallersNodes, [3, 3, 3, 5, 5, 2]);

    const summary = summarizeCpuProfile(profile, TOP_N, APP_ROOT);

    expect(summary.topSelf).to.deep.equal([
      { fn: 'convert', file: 'dist/relay/lib/model.js', line: 211, pct: 83.3, ms: 50 },
      { fn: 'getLogs', file: 'dist/relay/lib/eth.js', line: 100, pct: 16.7, ms: 10 },
    ]);
  });

  it('counts in the total time of a function everything it called', () => {
    const profile = profileOf(twoCallersNodes, [3, 3, 3, 5, 5, 2]);

    const summary = summarizeCpuProfile(profile, TOP_N, APP_ROOT);

    expect(summary.topTotal).to.deep.equal([
      { fn: 'convert', file: 'dist/relay/lib/model.js', line: 211, pct: 83.3, ms: 50 },
      { fn: 'getLogs', file: 'dist/relay/lib/eth.js', line: 100, pct: 66.7, ms: 40 },
      { fn: 'getBlock', file: 'dist/relay/lib/eth.js', line: 50, pct: 33.3, ms: 20 },
    ]);
  });

  it('counts a recursive function once per sample in the total time', () => {
    // (root) -> walk -> walk -> walk
    const nodes = [
      profileNode(1, '(root)', '', -1, [2]),
      profileNode(2, 'walk', MODEL_FILE, 10, [3]),
      profileNode(3, 'walk', MODEL_FILE, 10, [4]),
      profileNode(4, 'walk', MODEL_FILE, 10),
    ];
    const profile = profileOf(nodes, [4, 4, 3, 2]);

    const summary = summarizeCpuProfile(profile, TOP_N, APP_ROOT);

    expect(summary.topTotal).to.deep.equal([
      { fn: 'walk', file: 'dist/relay/lib/model.js', line: 11, pct: 100, ms: 40 },
    ]);
    expect(summary.topSelf).to.deep.equal(summary.topTotal);
  });

  it('reports idle, program and garbage collector time as separate entries and leaves idle out of cpuMs', () => {
    const nodes = [
      profileNode(1, '(root)', '', -1, [2, 3, 4, 5]),
      profileNode(2, '(idle)', '', -1),
      profileNode(3, '(program)', '', -1),
      profileNode(4, '(garbage collector)', '', -1),
      profileNode(5, 'convert', MODEL_FILE, 210),
    ];
    const profile = profileOf(nodes, [2, 2, 2, 2, 2, 2, 3, 4, 5, 5]);

    const summary = summarizeCpuProfile(profile, TOP_N, APP_ROOT);

    expect(summary.samples).to.equal(10);
    expect(summary.cpuMs).to.equal(40);
    expect(summary.topSelf).to.deep.equal([
      { fn: '(idle)', file: '', line: 0, pct: 60, ms: 60 },
      { fn: 'convert', file: 'dist/relay/lib/model.js', line: 211, pct: 20, ms: 20 },
      { fn: '(program)', file: '', line: 0, pct: 10, ms: 10 },
      { fn: '(garbage collector)', file: '', line: 0, pct: 10, ms: 10 },
    ]);
  });

  it('never reports an absolute path', () => {
    const nodes = [
      profileNode(1, '(root)', '', -1, [2, 3, 4, 5]),
      profileNode(2, 'inApp', 'file:///app/dist/relay/lib/eth.js', 0),
      profileNode(3, 'inDependency', 'file:///app/node_modules/axios/lib/axios.js', 0),
      profileNode(4, 'inNode', 'node:internal/timers', 0),
      profileNode(5, 'outsideApp', 'file:///usr/lib/other/tool.js', 0),
    ];
    const profile = profileOf(nodes, [2, 3, 4, 5]);

    const summary = summarizeCpuProfile(profile, TOP_N, APP_ROOT);

    expect(entryOf(summary.topSelf, 'inApp')?.file).to.equal('dist/relay/lib/eth.js');
    expect(entryOf(summary.topSelf, 'inDependency')?.file).to.equal('node_modules/axios/lib/axios.js');
    expect(entryOf(summary.topSelf, 'inNode')?.file).to.equal('node:internal/timers');
    expect(entryOf(summary.topSelf, 'outsideApp')?.file).to.equal('tool.js');
  });

  it('keeps functions with the same name in different files apart', () => {
    const nodes = [
      profileNode(1, '(root)', '', -1, [2, 3]),
      profileNode(2, 'parse', ETH_FILE, 0),
      profileNode(3, 'parse', MODEL_FILE, 0),
    ];
    const profile = profileOf(nodes, [2, 3, 3]);

    const summary = summarizeCpuProfile(profile, TOP_N, APP_ROOT);

    expect(summary.topSelf).to.deep.equal([
      { fn: 'parse', file: 'dist/relay/lib/model.js', line: 1, pct: 66.7, ms: 20 },
      { fn: 'parse', file: 'dist/relay/lib/eth.js', line: 1, pct: 33.3, ms: 10 },
    ]);
  });

  it('names a function without a name (anonymous)', () => {
    const nodes = [profileNode(1, '(root)', '', -1, [2]), profileNode(2, '', MODEL_FILE, 4)];
    const profile = profileOf(nodes, [2]);

    const summary = summarizeCpuProfile(profile, TOP_N, APP_ROOT);

    expect(summary.topSelf).to.deep.equal([
      { fn: '(anonymous)', file: 'dist/relay/lib/model.js', line: 5, pct: 100, ms: 10 },
    ]);
  });

  it('keeps only the top N entries of each list, largest first', () => {
    const nodes = [
      profileNode(1, '(root)', '', -1, [2, 3, 4]),
      profileNode(2, 'small', MODEL_FILE, 1),
      profileNode(3, 'large', MODEL_FILE, 2),
      profileNode(4, 'medium', MODEL_FILE, 3),
    ];
    const profile = profileOf(nodes, [2, 3, 3, 3, 4, 4]);

    const summary = summarizeCpuProfile(profile, 2, APP_ROOT);

    expect(summary.topSelf.map((entry) => entry.fn)).to.deep.equal(['large', 'medium']);
    expect(summary.topTotal.map((entry) => entry.fn)).to.deep.equal(['large', 'medium']);
  });

  it('returns empty lists for a profile without samples', () => {
    const profile: Profiler.Profile = { nodes: [profileNode(1, '(root)', '', -1)], startTime: 0, endTime: 0 };

    const summary = summarizeCpuProfile(profile, TOP_N, APP_ROOT);

    expect(summary).to.deep.equal({ samples: 0, cpuMs: 0, topSelf: [], topTotal: [] });
  });
});
