import { validateLocatorBackendNodes } from "./element-resolver.js";

type SnapshotRef = {
  backendNodeId?: number;
  frameId?: string;
  frameProvenance?: "page" | "frame" | "unknown";
  loc?: string;
  name?: string;
  refId?: number | string;
  role?: string;
};

type SnapshotResult = {
  content?: string;
  refs?: SnapshotRef[];
};

type SnapshotTreeNode = {
  text: string;
  children: SnapshotTreeNode[];
};

type CdpAdapter = {
  sendRaw(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<any>;
};

type SnapshotServices = {
  cdp(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<any>;
};

type SnapshotFrameContext = {
  frameId?: string;
  frameProvenance?: "page" | "frame" | "unknown";
};

export type SnapshotDiffResult = {
  changed: boolean;
  fallbackToFull: boolean;
  content: string;
};

type IndexedSnapshotNode = {
  text: string;
  key: string;
  signature: string;
  size: number;
  children: IndexedSnapshotNode[];
};

const DIFF_FALLBACK_RATIO = 0.85;

/**
 * Compute a tree-aware diff between two 2-space indented snapshots so agents
 * read only added, modified, or removed subtrees while preserving ancestor
 * context and actionable `@ref` / `loc=` lines.
 */
export function diffSnapshotContent(
  previous: string,
  current: string,
): SnapshotDiffResult {
  if (previous === current) {
    return { changed: false, fallbackToFull: false, content: "" };
  }
  const prevRoots = parseSnapshotForest(previous);
  const currRoots = parseSnapshotForest(current);
  if (!prevRoots || !currRoots) {
    return { changed: true, fallbackToFull: true, content: current };
  }

  const lines: string[] = [];
  diffNodeList(prevRoots, currRoots, 0, lines);
  if (lines.length === 0) {
    return { changed: false, fallbackToFull: false, content: "" };
  }

  const newline = current.includes("\r\n") ? "\r\n" : "\n";
  const diffText =
    lines.join(newline) + (current.endsWith(newline) ? newline : "");
  if (
    current.length > 0 &&
    diffText.length >= current.length * DIFF_FALLBACK_RATIO
  ) {
    return { changed: true, fallbackToFull: true, content: current };
  }
  return { changed: true, fallbackToFull: false, content: diffText };
}

function parseSnapshotForest(content: string): IndexedSnapshotNode[] | null {
  if (typeof content !== "string") return null;
  const rawLines = content
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  if (rawLines.length === 0) return [];

  const roots: SnapshotTreeNode[] = [];
  const stack: Array<{ indent: number; node: SnapshotTreeNode }> = [];
  for (const line of rawLines) {
    const indent = line.length - line.trimStart().length;
    if (indent % 2 !== 0) return null;
    const node: SnapshotTreeNode = { text: line.trim(), children: [] };
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
    if (stack.length) stack.at(-1)!.node.children.push(node);
    else roots.push(node);
    stack.push({ indent, node });
  }
  return roots.map(indexSnapshotNode);
}

function indexSnapshotNode(node: SnapshotTreeNode): IndexedSnapshotNode {
  const children = node.children.map(indexSnapshotNode);
  let size = 1;
  for (const child of children) size += child.size;
  const signature =
    children.length === 0
      ? node.text
      : `${node.text}\x00(${children.map((child) => child.signature).join("\x01")})`;
  return {
    text: node.text,
    key: snapshotNodeIdentityKey(node.text),
    signature,
    size,
    children,
  };
}

function snapshotNodeIdentityKey(text: string): string {
  const refMatch = text.match(/\[ref=(\d+)/);
  if (refMatch) return `ref:${refMatch[1]}`;
  return `txt:${text.replace(/\s+\[[^\]]*\]$/, "")}`;
}

function diffNodeList(
  prev: IndexedSnapshotNode[],
  curr: IndexedSnapshotNode[],
  depth: number,
  out: string[],
): void {
  const anchors = matchBySignature(prev, curr);
  let pi = 0;
  let ci = 0;
  let unchangedNodes = 0;

  const flushUnchanged = () => {
    if (unchangedNodes <= 0) return;
    const pad = "  ".repeat(depth);
    out.push(
      `${pad}... (${unchangedNodes} unchanged ${unchangedNodes === 1 ? "node" : "nodes"})`,
    );
    unchangedNodes = 0;
  };

  for (const [ap, ac] of anchors) {
    if (pi < ap || ci < ac) {
      flushUnchanged();
      diffGap(prev.slice(pi, ap), curr.slice(ci, ac), depth, out);
    }
    unchangedNodes += curr[ac].size;
    pi = ap + 1;
    ci = ac + 1;
  }

  if (pi < prev.length || ci < curr.length) {
    flushUnchanged();
    diffGap(prev.slice(pi), curr.slice(ci), depth, out);
  } else {
    flushUnchanged();
  }
}

function matchBySignature(
  prev: IndexedSnapshotNode[],
  curr: IndexedSnapshotNode[],
): Array<[number, number]> {
  let start = 0;
  while (
    start < prev.length &&
    start < curr.length &&
    prev[start].signature === curr[start].signature
  ) {
    start += 1;
  }
  let endP = prev.length;
  let endC = curr.length;
  while (
    endP > start &&
    endC > start &&
    prev[endP - 1].signature === curr[endC - 1].signature
  ) {
    endP -= 1;
    endC -= 1;
  }

  const anchors: Array<[number, number]> = [];
  for (let i = 0; i < start; i += 1) anchors.push([i, i]);

  const midP = prev.slice(start, endP);
  const midC = curr.slice(start, endC);
  if (midP.length > 0 && midC.length > 0) {
    const dp: number[][] = Array.from({ length: midP.length + 1 }, () =>
      new Array(midC.length + 1).fill(0),
    );
    for (let i = midP.length - 1; i >= 0; i -= 1) {
      for (let j = midC.length - 1; j >= 0; j -= 1) {
        if (midP[i].signature === midC[j].signature) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < midP.length && j < midC.length) {
      if (midP[i].signature === midC[j].signature) {
        anchors.push([start + i, start + j]);
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        i += 1;
      } else {
        j += 1;
      }
    }
  }

  for (let k = 0; k < prev.length - endP; k += 1) {
    anchors.push([endP + k, endC + k]);
  }
  return anchors;
}

function diffGap(
  prev: IndexedSnapshotNode[],
  curr: IndexedSnapshotNode[],
  depth: number,
  out: string[],
): void {
  const pad = "  ".repeat(depth);
  let pi = 0;
  let ci = 0;
  while (pi < prev.length && ci < curr.length) {
    const p = prev[pi];
    const c = curr[ci];
    if (p.key === c.key) {
      const prefix = p.text === c.text ? "" : "~ ";
      out.push(`${pad}${prefix}${c.text}`);
      if (p.children.length > 0 || c.children.length > 0) {
        diffNodeList(p.children, c.children, depth + 1, out);
      }
      pi += 1;
      ci += 1;
      continue;
    }
    const nextCurrIdx = curr.findIndex(
      (item, idx) => idx > ci && item.key === p.key,
    );
    if (nextCurrIdx !== -1) {
      emitAdded(c, depth, out);
      ci += 1;
      continue;
    }
    const nextPrevIdx = prev.findIndex(
      (item, idx) => idx > pi && item.key === c.key,
    );
    if (nextPrevIdx !== -1) {
      emitRemoved(p, depth, out);
      pi += 1;
      continue;
    }
    emitRemoved(p, depth, out);
    emitAdded(c, depth, out);
    pi += 1;
    ci += 1;
  }
  while (pi < prev.length) {
    emitRemoved(prev[pi], depth, out);
    pi += 1;
  }
  while (ci < curr.length) {
    emitAdded(curr[ci], depth, out);
    ci += 1;
  }
}

function emitAdded(
  node: IndexedSnapshotNode,
  depth: number,
  out: string[],
): void {
  out.push(`${"  ".repeat(depth)}+ ${node.text}`);
  for (const child of node.children) emitAdded(child, depth + 1, out);
}

function emitRemoved(
  node: IndexedSnapshotNode,
  depth: number,
  out: string[],
): void {
  const suffix =
    node.size > 1
      ? ` (+${node.size - 1} ${node.size - 1 === 1 ? "child" : "children"})`
      : "";
  out.push(`${"  ".repeat(depth)}- ${node.text}${suffix}`);
}

/**
 * Remove redundant native snapshot wrappers without changing semantic nodes.
 *
 * Native output uses two-space indentation as its tree encoding. If an older
 * runtime returns another shape, leave it untouched instead of risking a
 * lossy rewrite.
 */
export function compactSnapshotContent(content: string): string {
  if (typeof content !== "string" || content.length === 0) return content;

  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = content.endsWith(newline);
  const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const rootIndex = lines.findIndex((line) => line.trim() === "root");
  if (rootIndex < 0) return content;

  const roots: SnapshotTreeNode[] = [];
  const stack: Array<{ indent: number; node: SnapshotTreeNode }> = [];
  for (const line of lines.slice(rootIndex)) {
    const indent = line.length - line.trimStart().length;
    if (indent % 2 !== 0) return content;

    const node: SnapshotTreeNode = { text: line.trim(), children: [] };
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
    if (stack.length) stack.at(-1)!.node.children.push(node);
    else roots.push(node);
    stack.push({ indent, node });
  }

  const compacted = roots.flatMap(compactSnapshotNode);
  const rendered = [
    ...lines.slice(0, rootIndex),
    ...renderSnapshotTree(compacted),
  ].join(newline);
  return rendered + (trailingNewline ? newline : "");
}

/** Compact textual content and omit native locator status sentinels. */
export function compactSnapshotResult(result: SnapshotResult): SnapshotResult {
  if (!result || typeof result !== "object") return result;
  if (typeof result.content === "string") {
    result.content = compactSnapshotContent(result.content);
  }
  for (const ref of result.refs || []) {
    if (ref.loc === "unstable" || ref.loc === "ambiguous") delete ref.loc;
  }
  return result;
}

function compactSnapshotNode(node: SnapshotTreeNode): SnapshotTreeNode[] {
  const text = omitUnusableLocatorStatus(node.text);
  const children = node.children.flatMap(compactSnapshotNode);
  if (isEmptySnapshotText(text)) return [];
  if (text === "container" && children.length === 0) return [];
  if (text === "container" && children.length === 1) return children;
  return [{ text, children }];
}

function omitUnusableLocatorStatus(text: string): string {
  const metadataIndex = findSnapshotMetadataStart(text);
  if (metadataIndex < 0) return text;

  const metadata = text.slice(metadataIndex);
  if (!metadata.endsWith("]")) return text;
  const compacted = metadata.replace(
    /^(\[ref=[^,\]]+),\s*loc=(?:unstable|ambiguous)(?=,|\])/,
    "$1",
  );
  return compacted === metadata
    ? text
    : `${text.slice(0, metadataIndex)}${compacted}`;
}

/**
 * Read the ref id a snapshot line advertises. Quote-aware, so a `[ref=` that
 * appears inside an accessible name is never mistaken for the line's metadata.
 */
function snapshotLineRefId(line: string): string | undefined {
  const metadataIndex = findSnapshotMetadataStart(line);
  if (metadataIndex < 0) return undefined;
  const match = line.slice(metadataIndex).match(/^\[ref=([^,\]]+)/);
  return match ? match[1] : undefined;
}

/** Rewrite only ref metadata, never quoted names or locator values. */
export function rewriteSnapshotRefIds(
  content: string,
  refIds: ReadonlyMap<string, string>,
): string {
  return content.replace(/[^\r\n]+/g, (line) => {
    const start = findSnapshotMetadataStart(line);
    if (start < 0) return line;
    return (
      line.slice(0, start) +
      line
        .slice(start)
        .replace(/^\[ref=([^,\]]+)/, (metadata, refId) =>
          refIds.has(refId) ? `[ref=${refIds.get(refId)}` : metadata,
        )
    );
  });
}

function findSnapshotMetadataStart(text: string): number {
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && character === "\\") {
      escaped = true;
      continue;
    }
    if (character === '"') {
      quoted = !quoted;
      continue;
    }
    if (
      !quoted &&
      text.startsWith("[ref=", index) &&
      (index === 0 || /\s/.test(text[index - 1]))
    ) {
      return index;
    }
  }
  return -1;
}

function isEmptySnapshotText(text: string): boolean {
  if (text === "text") return true;
  const match = text.match(/^text\s+("(?:\\.|[^"\\])*")$/);
  if (!match) return false;
  try {
    const value = JSON.parse(match[1]);
    return (
      typeof value === "string" && value.replace(/[\s\p{Cf}]/gu, "") === ""
    );
  } catch {
    return false;
  }
}

function renderSnapshotTree(
  nodes: SnapshotTreeNode[],
  depth = 0,
  output: string[] = [],
): string[] {
  for (const node of nodes) {
    output.push(`${"  ".repeat(depth)}${node.text}`);
    renderSnapshotTree(node.children, depth + 1, output);
  }
  return output;
}

/**
 * Preserve native frame provenance for the Page API. Stable locators are
 * passed through as advertised: the browser prints a locator only when it
 * matches exactly the node that produced it.
 */
export async function preparePageSnapshotResult(
  services: SnapshotServices,
  pageSessionId: string,
  iframeSessions: Map<string, string>,
  result: SnapshotResult,
  rootContext: SnapshotFrameContext = {},
): Promise<SnapshotResult> {
  const adapter: CdpAdapter = {
    sendRaw: (method, params = {}, sessionId) =>
      services.cdp(method, params, sessionId),
  };
  const refs = result?.refs || [];
  const descendantRefIds =
    typeof result?.content === "string"
      ? iframeDescendantRefIds(result.content)
      : new Set<string>();
  await backfillSnapshotFrameIds(
    adapter,
    pageSessionId,
    iframeSessions,
    result,
    descendantRefIds,
  );
  for (const ref of refs) {
    const refId = ref.refId ?? ref.backendNodeId;
    if (ref.frameId) {
      ref.frameProvenance = "frame";
    } else if (refId !== undefined && descendantRefIds.has(String(refId))) {
      ref.frameProvenance = "unknown";
    } else if (rootContext.frameId) {
      ref.frameId = rootContext.frameId;
      ref.frameProvenance = "frame";
    } else {
      // A subtree root with frame provenance always carries a frameId, so the
      // remaining cases are a page-owned root or one whose frame is unknown.
      ref.frameProvenance = rootContext.frameProvenance ?? "page";
    }
  }
  return result;
}

async function backfillSnapshotFrameIds(
  cdp: CdpAdapter,
  pageSessionId: string,
  iframeSessions: Map<string, string>,
  result: SnapshotResult,
  descendantRefIds: Set<string>,
): Promise<void> {
  if (iframeSessions.size === 0 || typeof result.content !== "string") return;

  const missing = (result.refs || []).filter((ref) => {
    const refId = ref.refId ?? ref.backendNodeId;
    return (
      !ref.frameId && refId !== undefined && descendantRefIds.has(String(refId))
    );
  });
  if (missing.length === 0) return;

  const frameIds = [...iframeSessions.keys()];
  // One frame admits no ambiguity to resolve, and the refs that most need a
  // frame here are the ones with no usable locator to validate against.
  if (frameIds.length === 1) {
    for (const ref of missing) ref.frameId = frameIds[0];
    return;
  }

  const owners = new Map<number, { frameId: string; ref: SnapshotRef }>();
  const candidates: Array<{
    index: number;
    locator: string;
    backendNodeId: number;
    frameId: string;
  }> = [];
  for (const ref of missing) {
    const base = snapshotLocatorCandidates([ref])[0];
    if (!base) continue;
    for (const frameId of frameIds) {
      const index = candidates.length;
      candidates.push({ ...base, index, frameId });
      owners.set(index, { frameId, ref });
    }
  }

  const valid = await validateLocatorBackendNodes(
    cdp,
    pageSessionId,
    iframeSessions,
    candidates,
  );
  const matches = new Map<SnapshotRef, Set<string>>();
  for (const index of valid) {
    const owner = owners.get(index);
    if (!owner) continue;
    const frameMatches = matches.get(owner.ref) ?? new Set<string>();
    frameMatches.add(owner.frameId);
    matches.set(owner.ref, frameMatches);
  }
  for (const [ref, frameMatches] of matches) {
    if (frameMatches.size === 1) ref.frameId = [...frameMatches][0];
  }
}

function iframeDescendantRefIds(content: string): Set<string> {
  const refs = new Set<string>();
  let iframeIndent: number | undefined;
  let frameRootIndent: number | undefined;
  for (const line of content.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    const indent = line.length - line.trimStart().length;
    const startsIframe = /^iframe(?:\s|$)/.test(text);

    if (iframeIndent === undefined) {
      if (startsIframe) iframeIndent = indent;
      continue;
    }

    if (frameRootIndent === undefined) {
      if (/^root(?:\s|$)/.test(text) && indent >= iframeIndent) {
        frameRootIndent = indent;
      } else if (indent <= iframeIndent) {
        iframeIndent = startsIframe ? indent : undefined;
      }
      continue;
    }

    if (indent <= frameRootIndent) {
      iframeIndent = startsIframe ? indent : undefined;
      frameRootIndent = undefined;
      continue;
    }

    const refId = snapshotLineRefId(line);
    if (refId !== undefined) refs.add(refId);
  }
  return refs;
}

function snapshotLocatorCandidates(refs: SnapshotRef[]) {
  return refs.flatMap((ref, index) => {
    if (
      !Number.isInteger(ref.backendNodeId) ||
      typeof ref.loc !== "string" ||
      ref.loc.length === 0 ||
      ref.loc === "unstable" ||
      ref.loc === "ambiguous"
    ) {
      return [];
    }
    return [
      {
        index,
        locator: ref.loc.startsWith("loc=") ? ref.loc : `loc=${ref.loc}`,
        backendNodeId: ref.backendNodeId!,
        ...(ref.frameId ? { frameId: ref.frameId } : {}),
      },
    ];
  });
}
