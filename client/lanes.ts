export interface LaneInfo {
  lane: number;
  lanes: number;
  overlaps: number;
}

/** Side-by-side lane layout for time-overlapping segments of one day column. */
export function computeLanes(
  segs: Array<{ block: { id: string }; part: string; dateStr: string; startMin: number; endMin: number }>
): { info: Map<string, LaneInfo>; bands: Array<{ top: number; bottom: number }> } {
  const items = segs.map((s) => ({
    key: `${s.block.id}_${s.part}_${s.dateStr}`,
    start: s.startMin,
    end: s.endMin,
    visEnd: s.endMin,
  }));
  items.sort((a, b) => a.start - b.start || b.visEnd - a.visEnd);
  const info = new Map<string, LaneInfo>();
  const bands: Array<{ top: number; bottom: number }> = [];
  let cluster: typeof items = [];
  let clusterEnd = -Infinity;
  const flush = () => {
    if (cluster.length === 0) return;
    const laneEnds: number[] = [];
    const laneOf = new Map<string, number>();
    for (const it of cluster) {
      let l = laneEnds.findIndex((e) => e <= it.start);
      if (l === -1) {
        l = laneEnds.length;
        laneEnds.push(it.visEnd);
      } else laneEnds[l] = it.visEnd;
      laneOf.set(it.key, l);
    }
    for (const it of cluster) {
      let overlaps = 0;
      for (const o of cluster) {
        if (o === it) continue;
        const lo = Math.max(it.start, o.start);
        const hi = Math.min(it.end, o.end);
        if (hi > lo) {
          overlaps++;
          if (it.start <= o.start && !(it.start === o.start && it.key > o.key)) bands.push({ top: lo, bottom: hi });
        }
      }
      info.set(it.key, { lane: laneOf.get(it.key)!, lanes: laneEnds.length, overlaps });
    }
    cluster = [];
    clusterEnd = -Infinity;
  };
  for (const it of items) {
    if (cluster.length && it.start >= clusterEnd) flush();
    cluster.push(it);
    clusterEnd = Math.max(clusterEnd, it.visEnd);
  }
  flush();
  return { info, bands };
}
