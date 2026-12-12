/**
 * タイル格子の経路探索（GDD §6 v0.24.1）のテスト。
 *
 * 敵L「ランサー」が壁を回り込むための部品。守りたいのは次の4点：
 *   ① 壁を突き抜けない（次の1歩は必ず戦車が入れるマスで、いまのマスの隣）
 *   ② 遠回りでも道があれば必ずたどり着く
 *   ③ 道が無ければ null を返す（存在しない道へ進み続けない）
 *   ④ 穴 H と破壊可能壁 X も通らない（戦車は入れないため）
 */
import { describe, expect, it } from "vitest";
import { BALANCE } from "../src/config/balance";
import { nextStepToward } from "../src/core/pathfind";
import { solidForTank, tileAt } from "../src/core/stage";
import { makeStage } from "./helpers";

const T = BALANCE.TILE;
const center = (c: number, r: number): { x: number; y: number } => ({
  x: c * T + T / 2,
  y: r * T + T / 2,
});

/** 経路を最後までたどり、通ったマスの列を返す（上限つき＝無限ループ防止） */
function walk(stage: ReturnType<typeof makeStage>, from: [number, number], to: [number, number]) {
  const goal = center(...to);
  let pos = center(...from);
  const path: string[] = [];
  for (let i = 0; i < 500; i++) {
    const next = nextStepToward(stage, pos.x, pos.y, goal.x, goal.y);
    if (!next) return { path, reached: false };
    if (next.x === goal.x && next.y === goal.y) return { path, reached: true };
    // ① 次の1歩は入れるマスで、かつ上下左右の隣
    const c = Math.floor(next.x / T);
    const r = Math.floor(next.y / T);
    expect(solidForTank(tileAt(stage, c, r)), `(${c},${r}) は入れないマス`).toBe(false);
    const step = Math.abs(c - Math.floor(pos.x / T)) + Math.abs(r - Math.floor(pos.y / T));
    expect(step, "1歩は隣のマスまで").toBe(1);
    path.push(`${c},${r}`);
    pos = next;
  }
  return { path, reached: false };
}

describe("経路探索（nextStepToward）", () => {
  it("同じマスにいるときは目標の位置そのものを返す", () => {
    const stage = makeStage(["#####", "#P..#", "#####"]);
    expect(nextStepToward(stage, 40, 40, 50, 55)).toEqual({ x: 50, y: 55 });
  });

  it("まっすぐ行けるならまっすぐ進む（歩数は最短）", () => {
    const stage = makeStage(["#######", "#P....#", "#######"]);
    const r = walk(stage, [1, 1], [5, 1]);
    expect(r.reached).toBe(true);
    // 最後の1歩（目標のマスへ入る歩）は「到着」として数えるので、途中のマスは3つ
    expect(r.path).toEqual(["2,1", "3,1", "4,1"]);
  });

  it("長い壁があっても回り込んでたどり着く（一直線の移動では越えられない形）", () => {
    const stage = makeStage([
      "#########",
      "#P..#...#",
      "#...#...#",
      "#...#...#",
      "#.......#",
      "#########",
    ]);
    const r = walk(stage, [1, 1], [7, 1]);
    expect(r.reached).toBe(true);
    expect(r.path).toContain("4,4"); // 壁の下の切れ目を通っている
  });

  it("道が無ければ null（壁で完全に分断されている）", () => {
    const stage = makeStage(["#######", "#P.#..#", "#..#..#", "#######"]);
    const a = center(1, 1);
    const b = center(5, 1);
    expect(nextStepToward(stage, a.x, a.y, b.x, b.y)).toBeNull();
  });

  it("穴 H と破壊可能壁 X は通らない（弾は穴を越えるが戦車は入れない）", () => {
    const holes = makeStage(["#######", "#P.H..#", "#..H..#", "#######"]);
    const a = center(1, 1);
    const b = center(5, 1);
    expect(nextStepToward(holes, a.x, a.y, b.x, b.y)).toBeNull();
    const breakable = makeStage(["#######", "#P.X..#", "#..X..#", "#######"]);
    expect(nextStepToward(breakable, a.x, a.y, b.x, b.y)).toBeNull();
  });

  it("目標が壁の中なら null（入れない場所を目指さない）", () => {
    const stage = makeStage(["#####", "#P..#", "#####"]);
    const a = center(1, 1);
    const wall = center(4, 1);
    expect(nextStepToward(stage, a.x, a.y, wall.x, wall.y)).toBeNull();
  });
});
