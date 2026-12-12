/**
 * タイル格子の経路探索（GDD §6 v0.24.1。Phaser 非依存の純粋 TS）。
 *
 * 敵L「ランサー」が壁を回り込んでプレイヤーへ寄るために使う。
 * 「目標へ一直線に進み、行き詰まったら目標を引き直す」方式（敵B・F）は、
 * 目標が壁の向こうにある限り何度引き直しても壁に当たり続けるので、長い壁を越えられない。
 * ここでは**盤面のマス目の上で最短の道順**を求め、その最初の1歩を返す。
 *
 * 方式は幅優先探索（BFS＝近いマスから順に広げていく探索）。盤面は 25×17＝425 マスしか無く、
 * 呼ぶのは「次のマスに着いたとき」だけなので、毎回解き直しても負荷は問題にならない。
 * 移動は上下左右の4方向だけ（斜めを許すと戦車の角が壁に引っかかる）。
 */
import { type ParsedStage, solidForTank, tileAt } from "./stage";
import type { Vec2 } from "./types";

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
 * 座標は px。戦車が入れないマス（恒久壁・破壊可能壁・穴）は通らない。
 */
export function nextStepToward(
  stage: ParsedStage,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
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
  const queue: number[] = [gc, gr];
  dist[idx(gc, gr)] = 0;
  for (let head = 0; head < queue.length; head += 2) {
    const c = queue[head]!;
    const r = queue[head + 1]!;
    if (c === sc && r === sr) break; // 出発マスまで届いたら十分
    for (const [dc, dr] of NEIGHBORS) {
      const nc = c + dc;
      const nr = r + dr;
      if (solidForTank(tileAt(stage, nc, nr)) || dist[idx(nc, nr)] !== -1) continue;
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
    if (solidForTank(tileAt(stage, nc, nr))) continue;
    const d = dist[idx(nc, nr)]!;
    if (d !== -1 && d < bestDist) {
      bestDist = d;
      best = { x: nc * t + t / 2, y: nr * t + t / 2 };
    }
  }
  return best;
}
