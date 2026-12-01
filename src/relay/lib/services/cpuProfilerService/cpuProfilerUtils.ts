// SPDX-License-Identifier: Apache-2.0

import type { Profiler } from 'node:inspector';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** One function in a list of a CPU profile summary. */
export interface CpuProfileEntry {
  fn: string;
  file: string;
  line: number;
  pct: number;
  ms: number;
}

/** The part of a CPU profile that is logged. */
export interface CpuProfileSummary {
  samples: number;
  cpuMs: number;
  topSelf: CpuProfileEntry[];
  topTotal: CpuProfileEntry[];
}

/** Time of one function, added up over every place it was called from. */
interface FunctionTime {
  fn: string;
  file: string;
  line: number;
  selfUs: number;
  totalUs: number;
}

const IDLE_FUNCTION_NAME = '(idle)';
const ANONYMOUS_FUNCTION_NAME = '(anonymous)';

/**
 * Reduces a V8 CPU profile to the functions that took the most time.
 *
 * Self time is the time spent in a function's own code. Total time also counts everything the function
 * called; a recursive function is counted once per sample. Percentages are of the whole profiled time.
 *
 * @param profile - The profile returned by `Profiler.stop`.
 * @param topN - Maximum number of entries in each list.
 * @param appRoot - Absolute path of the app; file paths are reported relative to it.
 * @returns The sample count, the non-idle CPU time and the two top lists.
 */
export function summarizeCpuProfile(profile: Profiler.Profile, topN: number, appRoot: string): CpuProfileSummary {
  const samples = profile.samples ?? [];
  const timeDeltas = profile.timeDeltas ?? [];
  const nodesById = new Map(profile.nodes.map((node) => [node.id, node]));
  const callerIds = getCallerIds(profile.nodes);
  const functionTimes = new Map<string, FunctionTime>();
  let profiledUs = 0;
  let idleUs = 0;

  samples.forEach((sampledNodeId, index) => {
    const sampleUs = Math.max(0, timeDeltas[index] ?? 0);
    profiledUs += sampleUs;

    const callStack = getCallStack(sampledNodeId, nodesById, callerIds);
    if (callStack.length === 0) {
      return;
    }

    const functionsOnStack = callStack.map((node) => getFunctionTime(functionTimes, node, appRoot));
    const sampledFunction = functionsOnStack[0];
    sampledFunction.selfUs += sampleUs;

    if (sampledFunction.fn === IDLE_FUNCTION_NAME) {
      idleUs += sampleUs;
    }

    // A Set, so that a function that is on the stack more than once is counted once.
    for (const functionOnStack of new Set(functionsOnStack)) {
      functionOnStack.totalUs += sampleUs;
    }
  });

  const allFunctionTimes = [...functionTimes.values()];

  return {
    samples: samples.length,
    cpuMs: Math.round((profiledUs - idleUs) / 1000),
    topSelf: getTopEntries(allFunctionTimes, 'selfUs', topN, profiledUs),
    topTotal: getTopEntries(allFunctionTimes, 'totalUs', topN, profiledUs),
  };
}

/** Maps each node id to the id of the node that called it. */
function getCallerIds(nodes: Profiler.ProfileNode[]): Map<number, number> {
  const callerIds = new Map<number, number>();

  for (const node of nodes) {
    for (const childId of node.children ?? []) {
      callerIds.set(childId, node.id);
    }
  }

  return callerIds;
}

/** Returns the call stack of a sampled node, the sampled function first, without the `(root)` node. */
function getCallStack(
  sampledNodeId: number,
  nodesById: Map<number, Profiler.ProfileNode>,
  callerIds: Map<number, number>,
): Profiler.ProfileNode[] {
  const callStack: Profiler.ProfileNode[] = [];
  let nodeId: number | undefined = sampledNodeId;

  while (nodeId !== undefined) {
    const node = nodesById.get(nodeId);
    const callerId = callerIds.get(nodeId);
    const isRoot = callerId === undefined;

    if (node && !isRoot) {
      callStack.push(node);
    }

    nodeId = callerId;
  }

  return callStack;
}

/** Returns the time record of a node's function, creating it on first use. */
function getFunctionTime(
  functionTimes: Map<string, FunctionTime>,
  node: Profiler.ProfileNode,
  appRoot: string,
): FunctionTime {
  const { functionName, url, lineNumber } = node.callFrame;
  const key = `${functionName}|${url}|${lineNumber}`;
  let functionTime = functionTimes.get(key);

  if (!functionTime) {
    functionTime = {
      fn: functionName || ANONYMOUS_FUNCTION_NAME,
      file: toRelativeFile(url, appRoot),
      // V8 line numbers start at 0, and are -1 for entries without a source such as (idle).
      line: lineNumber + 1,
      selfUs: 0,
      totalUs: 0,
    };
    functionTimes.set(key, functionTime);
  }

  return functionTime;
}

/** Turns a script URL into a path relative to the app root, so that no absolute path is logged. */
function toRelativeFile(url: string, appRoot: string): string {
  if (!url.startsWith('file://')) {
    return url;
  }

  const absolutePath = fileURLToPath(url);
  const relativePath = path.relative(appRoot, absolutePath);
  const isInsideAppRoot = !relativePath.startsWith('..') && !path.isAbsolute(relativePath);

  return isInsideAppRoot ? relativePath : path.basename(absolutePath);
}

/** Returns the `topN` functions with the most time of the given kind, largest first. */
function getTopEntries(
  functionTimes: FunctionTime[],
  kind: 'selfUs' | 'totalUs',
  topN: number,
  profiledUs: number,
): CpuProfileEntry[] {
  return functionTimes
    .filter((functionTime) => functionTime[kind] > 0)
    .sort((a, b) => b[kind] - a[kind])
    .slice(0, topN)
    .map((functionTime) => ({
      fn: functionTime.fn,
      file: functionTime.file,
      line: functionTime.line,
      pct: Math.round((functionTime[kind] / profiledUs) * 1000) / 10,
      ms: Math.round(functionTime[kind] / 1000),
    }));
}
