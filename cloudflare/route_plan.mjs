// Region distribution is a search heuristic, never a report of live signatures.
// https://evemaps.dotlan.net/region  •  https://developers.eveonline.com/docs/services/static-data/
import regions from "./route_factions.json" with { type: "json" };
export const factions = Object.keys(regions);
const SDE = "https://sde.evetech.net/tranquility/";
const ua = { "User-Agent": "chatgpt-eve navigation (github.com/samson8964/chatgpt-eve)" };
export const systemId = id => Number.isSafeInteger(id) && id >= 30000000 && id < 31000000;
async function read(url) {
  const res = await fetch(url, {headers: ua, signal: AbortSignal.timeout(14000)});
  if (!res.ok) throw Error("map_unavailable");
  return res;
}
async function rows(base, name, consume) {
  const response = await read(base + name + ".jsonl");
  const decoder = new TextDecoder();
  let tail = "";
  for await (const bytes of response.body) {
    const chunk = decoder.decode(bytes, {stream:true});
    const lines = (tail + chunk).split("\n");
    tail = lines.pop();
    for (const line of lines) if (line) consume(JSON.parse(line));
  }
  tail += decoder.decode();
  if (tail.trim()) consume(JSON.parse(tail));
}

export async function loadMap(storage) {
  const latest = await (await read(SDE + "latest/")).json();
  if (!/^\d{8}T\d{6}Z$/.test(latest.release)) throw Error("map_unavailable");
  const cached = await storage.get("highsec-v1");
  if (cached?.release === latest.release) return cached.graph;
  const base = SDE + latest.release + "/";
  const names = new Map(), graph = {};
  await rows(base, "mapRegions", row => names.set(row.regionID, row.name.en));
  await rows(base, "mapSolarSystems", row => {
    const id = row.solarSystemID, sec = Math.round(row.securityStatus * 10);
    if (systemId(id) && sec >= 5 && sec <= 10 && names.has(row.regionID)) {
      graph[id] = {sec, region:names.get(row.regionID), gates:[]};
    }
  });
  await rows(base, "mapStargates", row => {
    const a = row.solarSystemID, b = row.destination.solarSystemID;
    if (graph[a] && graph[b] && a !== b) graph[a].gates.push(b);
  });
  for (const [id, sys] of Object.entries(graph)) {
    sys.gates = [...new Set(sys.gates)].filter(n => graph[n].gates.includes(Number(id))).sort((a,b)=>a-b);
  }
  if (Object.keys(graph).length < 500 || Object.values(graph).filter(s=>s.gates.length).length < 500)
    throw Error("map_unavailable");
  await storage.put("highsec-v1", {release:latest.release, graph});
  return graph;
}

export async function traffic() {
  try {
    const res = await read("https://esi.evetech.net/universe/system_jumps/");
    const counts = new Map();
    for (const row of await res.json()) {
      if (systemId(row.system_id) && Number.isSafeInteger(row.ship_jumps) && row.ship_jumps >= 0)
        counts.set(row.system_id, row.ship_jumps);
    }
    return counts;
  } catch { return new Map(); }
}

export function verify(graph, path) {
  return path.length > 1 && new Set(path).size === path.length && path.every((id,i) =>
    systemId(id) && graph[id]?.sec >= 5 && graph[id].sec <= 10 &&
    (!i || (graph[path[i-1]].gates.includes(id) && graph[id].gates.includes(path[i-1]))));
}

// Seed with shortest high-sec approaches, then beam-search connected scan chains.
// Keep several geographically distinct alternatives. Never count the origin.
export function plan(graph, start, faction, count, jumps) {
  if (!graph[start] || !factions.includes(faction) || !Number.isInteger(count) || count < 1 || count > 30)
    return null;
  const target = id => regions[faction].includes(graph[id].region);
  const costs = new Map();
  function cost(id) {
    if (!costs.has(id)) {
      const density = graph[id].gates.filter(target).length;
      costs.set(id, (graph[id].sec > 6 ? 55 : 0) + Math.min(180, jumps.get(id) ?? 45)
        + 7 * Math.max(0, 4-density));
    }
    return costs.get(id);
  }
  const queue = [start], paths = new Map([[start,[start]]]);
  let beam = [];
  for (let i=0; i<queue.length; i++) {
    const id = queue[i], path = paths.get(id);
    if (id !== start && target(id)) beam.push({path, score:120*(path.length-2)+cost(id)});
    for (const n of graph[id].gates) if (!paths.has(n)) {
      paths.set(n, [...path,n]);
      queue.push(n);
    }
  }
  for (let k=1; k<count; k++) {
    const next = [], ends = new Map();
    for (const item of beam.sort((a,b)=>a.score-b.score)) {
      const last = item.path.at(-1), seen = ends.get(last) || 0;
      if (seen >= 6) continue;
      ends.set(last,seen+1);
      for (const n of graph[last].gates) {
        if (target(n) && !item.path.includes(n))
          next.push({path:[...item.path,n], score:item.score+cost(n)});
      }
      if (next.length >= 2400) break;
    }
    if (!next.length) return null;
    beam = next;
  }
  return beam.sort((a,b)=>a.score-b.score)[0]?.path ?? null;
}


// A loop is an ordered, non-repeating chain with a direct return gate from
// its final system to its first scan system. The origin/approach need not be
// part of the loop. Never enqueue the first system a second time.
export function verifyLoop(graph, path, loopStart) {
  if (!verify(graph,path) || !Number.isInteger(loopStart) ||
      loopStart < 0 || path.length-loopStart < 3) return false;
  const a=path[loopStart], b=path.at(-1);
  return graph[a].gates.includes(b) && graph[b].gates.includes(a);
}

export function planLoop(graph, start, faction, count, jumps) {
  if (!graph[start] || !factions.includes(faction) ||
      !Number.isInteger(count) || count<3 || count>30) return null;
  const target=id=>regions[faction].includes(graph[id]?.region);
  const cost=id=>(graph[id].sec>6 ? 70 : 0) +
    Math.min(180,jumps.get(id) ?? 45) +
    7*Math.max(0,4-graph[id].gates.filter(target).length);
  const queue=[start], approaches=new Map([[start,[start]]]);
  for(let i=0;i<queue.length;i++){
    const id=queue[i];
    for(const n of graph[id].gates) if(!approaches.has(n)){
      approaches.set(n,[...approaches.get(id),n]); queue.push(n);
    }
  }
  // The current write guard caps the entire route at 36 jumps.
  const seeds=queue.filter(id=>target(id) &&
      approaches.get(id).length-1 + count-(id===start?0:1)<=36)
    .sort((a,b)=>(120*(approaches.get(a).length-1)+cost(a))-
                  (120*(approaches.get(b).length-1)+cost(b)) || a-b);
  let best=null;
  // Bounded heuristic, not a proof of global optimality. Prefer nearby,
  // quiet scan seeds; never substitute an open chain if no loop is found.
  for(const first of seeds.slice(0,80)){
    const approach=approaches.get(first), banned=new Set(approach.slice(0,-1));
    const allowed=id=>target(id) && !banned.has(id);
    const size=count+(first===start?1:0);
    const back=new Map([[first,0]]), pending=[first];
    for(let i=0;i<pending.length;i++){
      const id=pending[i];
      for(const n of graph[id].gates) if(allowed(n) && !back.has(n)){
        back.set(n,back.get(id)+1); pending.push(n);
      }
    }
    if(back.size<size || graph[first].gates.filter(allowed).length<2) continue;
    let beam=[{ring:[first],score:120*(approach.length-1)+
      (first===start?0:cost(first))}];
    for(let k=1;k<size && beam.length;k++){
      const next=[];
      for(const item of beam){
        const last=item.ring.at(-1);
        for(const n of graph[last].gates){
          if(!allowed(n) || item.ring.includes(n)) continue;
          const remaining=size-1-k;
          if((back.get(n)??Infinity)>remaining+1) continue;
          if(!remaining && !graph[n].gates.includes(first)) continue;
          // Leave at least one unused neighbor of the first node for closure.
          if(remaining && !graph[first].gates.some(x=>allowed(x) &&
              x!==n && !item.ring.includes(x))) continue;
          next.push({ring:[...item.ring,n],score:item.score+cost(n)});
        }
      }
      const ends=new Map();
      beam=[];
      for(const item of next.sort((a,b)=>a.score-b.score)){
        const key=item.ring.at(-1)+":"+item.ring[1];
        if((ends.get(key)||0)>=5) continue;
        ends.set(key,(ends.get(key)||0)+1); beam.push(item);
        if(beam.length>=128) break;
      }
    }
    for(const item of beam){
      if(item.ring.length!==size) continue;
      const path=[...approach.slice(0,-1),...item.ring], loopStart=approach.length-1;
      if(path.length-1>36 || !verifyLoop(graph,path,loopStart)) continue;
      if(!best || item.score<best.score) best={path,loopStart,score:item.score};
    }
  }
  return best;
}
