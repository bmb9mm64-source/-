/**
 * ステージの「物差し」（GDD §7 v0.24.1）。開発用。ゲーム本体からは import しない。
 *
 * 生成器（scripts/generateMissions.ts）と、出荷データの検証テスト
 * （tests/missionsGenMetrics.test.ts）が**同じ関数**で盤面を測るためのモジュール。
 * v0.24 では物差しが生成器の中にしか無く、出来上がった M17〜M50 を外から測り直す手段が
 * 無かったので、「檻に敵が1体も入っていない」「爆破しても意味のない X が4割ある」といった
 * 抜けに気づけなかった（レビュー指摘 4・5・7）。
 *
 * このファイルには describe（テスト本体）を置かない＝import しても何も実行されない。
 */
import { BALANCE } from "../src/config/balance";
import { hasLineOfSight } from "../src/core/los";
import { angleDiff } from "../src/core/mathUtils";
import { findOuterWallRicochet } from "../src/core/ricochetAim";
import { type ParsedStage, solidForTank } from "../src/core/stage";
import type { Vec2 } from "../src/core/types";

/** 盤面（生成中の string[][] でも、出荷データの string[] でも同じように読める形） */
export type GridLike = readonly ArrayLike<string>[];

/** 地形の型（GDD §7 v0.24） */
export type TerrainKind =
  | "open"
  | "corridor"
  | "rooms"
  | "pillars"
  | "fortress"
  | "serpentine"
  | "moat"
  | "cages";

/** 型の巡回順（隣り合う面が同じ型にならないよう、この順で回す） */
export const TERRAIN_CYCLE: readonly TerrainKind[] = [
  "corridor",
  "pillars",
  "rooms",
  "open",
  "fortress",
  "moat",
  "serpentine",
  "cages",
];

/** 生成ミッションの最初の番号（M17 から先が生成物） */
export const FIRST_GENERATED_MISSION = 17;
/** 総仕上げの最終面（型は要塞で固定） */
export const FINAL_MISSION = 50;

/** ミッション番号から地形の型を決める（最終面は総仕上げの要塞で固定） */
export function terrainFor(n: number): TerrainKind {
  if (n === FINAL_MISSION) return "fortress";
  return TERRAIN_CYCLE[(n - FIRST_GENERATED_MISSION) % TERRAIN_CYCLE.length]!;
}

/** 移動する敵（地雷の接近起爆を成立させるために必ず1体入れる。GDD §7 v0.24） */
export const MOVERS: readonly string[] = ["B", "D", "F", "S", "L"];
/** 動かない敵（檻に入れても成立する。GDD §7 v0.24.1） */
export const STATIONARY: readonly string[] = ["A", "C", "E", "G", "V", "M", "T", "Y"];

/** 到達範囲に必要な隘路の数（少なすぎると地雷を置く場所が無い） */
export const MIN_NARROW_CELLS = 6;
/** 1面に必要な「爆破する価値のある X」の数 */
export const MIN_USEFUL_X = 2;
/**
 * X を爆破して得になったと言える回り道の歩数。
 * X の両隣の床どうしを、X を壊さずに歩いて結ぶと何マスかかるか。
 * 壊せば2マスで済むので、8マス以上なら「6マス以上の近道」になる。
 */
export const MIN_X_DETOUR = 8;
/** X の向こうが行き止まりの区画だった場合に、開通させる価値があると言える広さ [マス] */
export const MIN_X_OPEN_AREA = 8;
/** ミラーの装甲の縁ぎりぎりを「側面」と数えないための余裕 [rad]（10°） */
export const MIRROR_FLANK_MARGIN = (10 * Math.PI) / 180;

const NEIGHBORS4: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

export const cellKey = (c: number, r: number): string => `${c},${r}`;

/** 戦車が入れないマスか（盤面の外は壁として扱う） */
function blocked(g: GridLike, c: number, r: number): boolean {
  return solidForTank(g[r]?.[c] ?? "#");
}

/**
 * (c0, r0) から歩数を広げる（幅優先探索＝近いマスから順に調べる方法）。
 * `wall` に渡したマスは、盤面の中身に関係なく通れないものとして扱う。
 * `goal` を渡すと、そこに着いた時点の歩数を返す（届かなければ -1）。
 */
function flood(
  g: GridLike,
  c0: number,
  r0: number,
  goal?: readonly [number, number],
): { seen: Set<string>; steps: number } {
  const seen = new Set<string>([cellKey(c0, r0)]);
  let frontier: [number, number][] = [[c0, r0]];
  for (let steps = 0; frontier.length > 0; steps++) {
    const next: [number, number][] = [];
    for (const [c, r] of frontier) {
      if (goal && c === goal[0] && r === goal[1]) return { seen, steps };
      for (const [dc, dr] of NEIGHBORS4) {
        const nc = c + dc;
        const nr = r + dr;
        const key = cellKey(nc, nr);
        if (seen.has(key) || blocked(g, nc, nr)) continue;
        seen.add(key);
        next.push([nc, nr]);
      }
    }
    frontier = next;
  }
  return { seen, steps: -1 };
}

/** 戦車が (c0, r0) から到達できるマスの集合 */
export function reachableFrom(g: GridLike, c0: number, r0: number): Set<string> {
  return flood(g, c0, r0).seen;
}

/**
 * 壁マス (c, r) を爆破する価値があるか（GDD §7 v0.24.1）。
 *
 * そのマスを挟んだ両隣（左右、または上下）がどちらも床で、プレイヤーが片側には立てる場合に、
 *   - 反対側へ歩いて回ると MIN_X_DETOUR マス以上かかる（＝壊せば近道になる）
 *   - 反対側へは歩いて行けず、その先に MIN_X_OPEN_AREA マス以上の区画がある（＝壊せば開通する）
 * のどちらかなら「価値がある」とする。
 * 判定するマスが `#` でも `X` でも結果は同じ（どちらも戦車は通れない）。
 * ほかの X も壁のまま測るので、X ごとの価値は互いに独立になる。
 */
export function isUsefulBreach(g: GridLike, c: number, r: number, reach: Set<string>): boolean {
  const pairs: readonly (readonly [number, number, number, number])[] = [
    [c - 1, r, c + 1, r],
    [c, r - 1, c, r + 1],
  ];
  for (const [ac, ar, bc, br] of pairs) {
    if (blocked(g, ac, ar) || blocked(g, bc, br)) continue;
    const aIn = reach.has(cellKey(ac, ar));
    const bIn = reach.has(cellKey(bc, br));
    if (!aIn && !bIn) continue; // プレイヤーが近づけない場所の壁は壊しようがない
    if (aIn && bIn) {
      if (flood(g, ac, ar, [bc, br]).steps >= MIN_X_DETOUR) return true;
      continue;
    }
    const far = aIn ? ([bc, br] as const) : ([ac, ar] as const);
    if (reachableFrom(g, far[0], far[1]).size >= MIN_X_OPEN_AREA) return true;
  }
  return false;
}

/** 移動する敵に必要な可動域 [マス]（これより狭いと、その場で足踏みするだけになる） */
export const MIN_MOVER_AREA = 30;

/**
 * 移動する敵が (c0, r0) から実際に動き回れるマスの数（GDD §7 v0.24.2）。
 *
 * **動かない敵がいるマスは壁として数える**。戦車どうしはすり抜けられないので、
 * 幅1の出入口の前に動かない敵が居座ると、その奥の敵は倒されるまで外へ出られない。
 * v0.24.1 までは地形だけで測っていたため、M49 でチェイサーが 9 マスの小部屋に
 * 閉じ込められていた（地形の上では 162 マス動けることになっていた）。
 */
export function moverArea(g: GridLike, c0: number, r0: number): number {
  const withBodies = g.map((row) =>
    Array.from(row, (ch) => (STATIONARY.includes(ch) ? "#" : ch)),
  );
  return reachableFrom(withBodies, c0, r0).size;
}

/** 盤面の内側にある指定タイルの位置 */
export function cellsOf(g: GridLike, ch: string): [number, number][] {
  const out: [number, number][] = [];
  for (let r = 1; r < g.length - 1; r++) {
    const row = g[r]!;
    for (let c = 1; c < row.length - 1; c++) if (row[c] === ch) out.push([c, r]);
  }
  return out;
}

/** 爆破する価値のある X の位置 */
export function usefulXCells(g: GridLike, reach: Set<string>): [number, number][] {
  return cellsOf(g, "X").filter(([c, r]) => isUsefulBreach(g, c, r, reach));
}

/**
 * 「幅1の隘路」の数（GDD §7 v0.24）。
 * 左右が塞がっている（縦の通路）か、上下が塞がっている（横の通路）床タイルを数える。
 * ここが多いほど敵の通り道が絞られ、地雷を置く価値が出る。
 * プレイヤーが到達できる範囲だけを数える（届かない場所の隘路は意味がない）。
 */
export function countNarrowCells(g: GridLike, reach: Set<string>): number {
  let n = 0;
  for (const key of reach) {
    const [c, r] = key.split(",").map(Number) as [number, number];
    if (g[r]![c] !== ".") continue;
    const vertical = blocked(g, c - 1, r) && blocked(g, c + 1, r);
    const horizontal = blocked(g, c, r - 1) && blocked(g, c, r + 1);
    if (vertical || horizontal) n++;
  }
  return n;
}

/**
 * 檻の中のマスか（GDD §7 v0.24.1）。
 * 周囲8マスのうち、開いているのが**上下左右のどれか1マスだけ**（＝出入口が1つの小部屋）。
 */
export function isCagedCell(g: GridLike, c: number, r: number): boolean {
  let open = 0;
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (dc === 0 && dr === 0) continue;
      if (blocked(g, c + dc, r + dr)) continue;
      if (dc !== 0 && dr !== 0) return false; // 斜めが開いていたら檻ではない
      open++;
    }
  }
  return open === 1;
}

/** 点 q と線分 a–b の最短距離 */
function distToSegment(q: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.y - a.y) * dy) / lenSq));
  return Math.hypot(q.x - (a.x + dx * t), q.y - (a.y + dy * t));
}

/**
 * ミラー（敵Y）を側面・背面から撃てる位置があるか（GDD §7 v0.24.1）。
 *
 * 装甲はプレイヤーの方を向く（正面 ±ARMOR_ARC は弾を跳ね返す）。したがって直射は必ず正面に当たる。
 * 確実に通るのは**外周壁の跳弾で、装甲の向きと違う方角から届く弾**だけなので、
 * 「到達できるどこかのマスから、装甲の範囲の外に着弾する跳弾が撃てること」を条件にする。
 * （近距離で横へ回り込む手もあるが、敵の弾を避けながらになるので保証には数えない）
 */
export function mirrorFlankable(stage: ParsedStage, mirror: Vec2, reachPts: readonly Vec2[]): boolean {
  const limit = BALANCE.MIRROR.ARMOR_ARC + MIRROR_FLANK_MARGIN;
  const bodyClearance = BALANCE.MIRROR.RADIUS + BALANCE.BULLET.RADIUS;
  return reachPts.some((p) => {
    const shot = findOuterWallRicochet(stage, p.x, p.y, mirror.x, mirror.y);
    if (!shot) return false;
    // 行きの弾道がミラー本体を通るなら、壁に届く前に正面へ当たる（＝背後からの跳弾にはならない）。
    // 射線の判定は壁しか見ないので、ここで本体との重なりを除く
    if (distToSegment(mirror, p, { x: shot.px, y: shot.py }) <= bodyClearance) return false;
    const armor = Math.atan2(p.y - mirror.y, p.x - mirror.x); // 装甲はプレイヤーの方を向く
    const incoming = Math.atan2(shot.py - mirror.y, shot.px - mirror.x); // 弾は反射点の側から来る
    return Math.abs(angleDiff(incoming, armor)) > limit;
  });
}

/** そのマスから敵へ攻撃手段（直射か外周壁の跳弾）があるか */
export function canAttackFrom(stage: ParsedStage, p: Vec2, e: Vec2): boolean {
  return (
    hasLineOfSight(stage, p.x, p.y, e.x, e.y) ||
    findOuterWallRicochet(stage, p.x, p.y, e.x, e.y) !== null
  );
}
