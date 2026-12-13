/**
 * タイル格子の経路探索（GDD §6 v0.24.1。Phaser 非依存の純粋 TS）。
 *
 * 敵L「ランサー」と敵F「チェイサー」（v0.24.2）が壁を回り込むために使う。
 * 「目標へ一直線に進み、行き詰まったら目標を引き直す」方式（敵B・F）は、
 * 目標が壁の向こうにある限り何度引き直しても壁に当たり続けるので、長い壁を越えられない。
 * ここでは**盤面のマス目の上で最短の道順**を求め、その最初の1歩を返す。
 *
 * 方式は幅優先探索（BFS＝近いマスから順に広げていく探索）。盤面は 25×17＝425 マスしか無く、
 * 呼ぶのは「次のマスに着いたとき」だけなので、毎回解き直しても負荷は問題にならない。
 * 移動は上下左右の4方向だけ（斜めを許すと戦車の角が壁に引っかかる）。
 */
import { BALANCE } from "../config/balance";
import { type ParsedStage, solidForTank, tileAt } from "./stage";
import { rectHitsTile, type TankBlocker, tanksOverlap } from "./tank";
import type { Vec2 } from "./types";

/**
 * 道をふさぐ戦車（GDD §6 v0.24.2）。呼び出し側が「自分以外の生きている戦車」を渡す。
 *
 * 戦車どうしはすり抜けられない。地形だけで道順を解くと、通路の途中に動かない敵（砲台）が
 * いる面で、その敵に突き当たり続けて止まる（行き詰まって目標を引き直しても、同じ道順が出るため）。
 * 動く敵も「いまいる場所」は通れないものとして扱う。1マス進むごとに解き直すので、どけばすぐ通れる。
 */
export type PathObstacle = TankBlocker;

/**
 * 戦車がふさいでいるマスの集合（マスの通し番号）。**中心のあるマス1つだけ**を数える。
 *
 * 車体が掛かっているマスを全部ふさぐと、2マス幅の通路を動く敵がまたいだ瞬間に通路全体が
 * 通れないことになり、道を見失う（実測：蛇行の面でフレームの 1〜4 割が「道なし」になった）。
 * 動かない敵はマスの中心にいるので、中心の1マスで過不足なく表せる。
 * すれ違いざまの接触は moveTank と行き詰まり検知が受け持つ。
 */
function occupiedTiles(stage: ParsedStage, obstacles: readonly PathObstacle[]): Set<number> {
  const t = stage.tile;
  const out = new Set<number>();
  for (const o of obstacles) out.add(Math.floor(o.y / t) * stage.cols + Math.floor(o.x / t));
  return out;
}

/** 4方向の隣（右・左・下・上） */
const NEIGHBORS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

/**
 * (fromX, fromY) から (toX, toY) へ向かう最短経路の**次の1マス**の中心を返す。
 *   - すでに同じマスにいる … 目標の位置そのものを返す
 *   - 道が無い（壁や穴で分断されている） … null
 * 座標は px。戦車が入れないマス（恒久壁・破壊可能壁・穴）と、obstacles のいるマスは通らない。
 * 出発マスと目標マスだけは obstacles がいても通れるものとする（自分のいる場所・向かう相手のいる場所）。
 */
export function nextStepToward(
  stage: ParsedStage,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  obstacles: readonly PathObstacle[] = [],
): Vec2 | null {
  const t = stage.tile;
  const sc = Math.floor(fromX / t);
  const sr = Math.floor(fromY / t);
  const gc = Math.floor(toX / t);
  const gr = Math.floor(toY / t);
  if (sc === gc && sr === gr) return { x: toX, y: toY };
  if (solidForTank(tileAt(stage, gc, gr))) return null;

  // 目標側から広げて「目標までの歩数」を全マスに振る。
  // こうすると出発マスの隣のうち歩数が最小のものが、そのまま最初の1歩になる
  const dist = new Int16Array(stage.cols * stage.rows).fill(-1);
  const idx = (c: number, r: number): number => r * stage.cols + c;
  const occupied = occupiedTiles(stage, obstacles);
  occupied.delete(idx(sc, sr));
  occupied.delete(idx(gc, gr));
  const closed = (c: number, r: number): boolean =>
    solidForTank(tileAt(stage, c, r)) || occupied.has(idx(c, r));
  const queue: number[] = [gc, gr];
  dist[idx(gc, gr)] = 0;
  for (let head = 0; head < queue.length; head += 2) {
    const c = queue[head]!;
    const r = queue[head + 1]!;
    if (c === sc && r === sr) break; // 出発マスまで届いたら十分
    for (const [dc, dr] of NEIGHBORS) {
      const nc = c + dc;
      const nr = r + dr;
      if (closed(nc, nr) || dist[idx(nc, nr)] !== -1) continue;
      dist[idx(nc, nr)] = dist[idx(c, r)]! + 1;
      queue.push(nc, nr);
    }
  }
  if (dist[idx(sc, sr)] === -1) return null; // 道が無い

  let best: Vec2 | null = null;
  let bestDist = dist[idx(sc, sr)]!;
  for (const [dc, dr] of NEIGHBORS) {
    const nc = sc + dc;
    const nr = sr + dr;
    if (closed(nc, nr)) continue;
    const d = dist[idx(nc, nr)]!;
    if (d !== -1 && d < bestDist) {
      bestDist = d;
      best = { x: nc * t + t / 2, y: nr * t + t / 2 };
    }
  }
  return best;
}

/**
 * (ax, ay) から (bx, by) まで、**車体の幅のまま**まっすぐ走り抜けられるか。
 *
 * 射線の判定（los.ts）は使えない：あちらは弾の通り道なので幅が無く、穴 `H` も素通しになる。
 * ここでは道のりを細かく刻み、各地点で車体の正方形（半辺長 half）が壁・穴・obstacles の車体に
 * 触れないかを見る。
 */
export function canDriveStraight(
  stage: ParsedStage,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  half: number,
  obstacles: readonly PathObstacle[] = [],
): boolean {
  const dist = Math.hypot(bx - ax, by - ay);
  const steps = Math.max(1, Math.ceil(dist / BALANCE.PATH.LANE_SAMPLE_STEP));
  for (let i = 1; i <= steps; i++) {
    const k = i / steps;
    const x = ax + (bx - ax) * k;
    const y = ay + (by - ay) * k;
    if (rectHitsTile(stage, x, y, half)) return false;
    if (obstacles.some((o) => tanksOverlap(x, y, half, o))) return false;
  }
  return true;
}

/**
 * 目的地へ向かうための**次の中継点**を返す（GDD §6 v0.24.2）。
 *   1. 目的地までまっすぐ走れる … 目的地そのもの（開けた場所ではマス目に縛られず自然に動く）
 *   2. 走れない … 最短経路の次の1マスの中心
 *   3. その1マスへも車体の角が壁に引っかかる … 先にいまいるマスの中心へ寄る
 *      （マスの端にいると、隣のマスへ向かう途中で壁の角に当たるため）
 *   4. 目的地への道が無い … null
 *
 * 道順は obstacles（ほかの戦車）を避けて解く。**戦車にふさがれているだけ**で地形の上では道がある
 * ときは、地形どおりの道順を返す（ふさいでいる相手の手前まで進んで待つ。相手が動く敵ならすぐ空く）。
 * ここで null を返すと呼び出し側は目的地へ直進するので、壁沿いに見当違いの方向へ滑っていってしまう。
 */
export function nextWaypoint(
  stage: ParsedStage,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  half: number,
  obstacles: readonly PathObstacle[] = [],
): Vec2 | null {
  if (canDriveStraight(stage, fromX, fromY, toX, toY, half, obstacles)) return { x: toX, y: toY };
  const next =
    nextStepToward(stage, fromX, fromY, toX, toY, obstacles) ??
    nextStepToward(stage, fromX, fromY, toX, toY);
  if (!next) return null;
  // ここは壁の角だけを見る（次のマスが空いていることは経路探索が保証している。
  // 戦車まで見ると、隣をすれ違うだけの相手のせいで「いまのマスの中心へ戻る」を繰り返してしまう）
  if (canDriveStraight(stage, fromX, fromY, next.x, next.y, half)) return next;
  const t = stage.tile;
  return { x: Math.floor(fromX / t) * t + t / 2, y: Math.floor(fromY / t) * t + t / 2 };
}
