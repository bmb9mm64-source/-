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
import { canDriveStraight, nextStepToward, nextWaypoint } from "../src/core/pathfind";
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

// ============================================================
// v0.24.2：車体の幅を見た直進判定と、中継点の選び方（敵F「チェイサー」が使う）
const HALF = BALANCE.CHASER.SIZE / 2;

describe("まっすぐ走れるか（canDriveStraight）", () => {
  const stage = makeStage([
    "#########",
    "#P......#",
    "#...#...#",
    "#...H...#",
    "#.......#",
    "#########",
  ]);

  it("遮るものが無ければ走れる", () => {
    const a = center(1, 1);
    const b = center(7, 1);
    expect(canDriveStraight(stage, a.x, a.y, b.x, b.y, HALF)).toBe(true);
  });

  it("壁を挟むと走れない", () => {
    const a = center(2, 2);
    const b = center(6, 2);
    expect(canDriveStraight(stage, a.x, a.y, b.x, b.y, HALF)).toBe(false);
  });

  it("穴を挟んでも走れない（射線は通るが、戦車は渡れない）", () => {
    const a = center(2, 3);
    const b = center(6, 3);
    expect(canDriveStraight(stage, a.x, a.y, b.x, b.y, HALF)).toBe(false);
  });

  it("中心線は通っていても、車体の角が壁に掛かるなら走れない", () => {
    // (3,1)→(5,3) の斜めは中心線が壁 (4,2) の角をかすめるだけだが、幅 28px の車体は通れない
    const a = center(3, 1);
    const b = center(5, 3);
    const wideOpen = makeStage(["#########", "#P......#", "#.......#", "#.......#", "#########"]);
    expect(canDriveStraight(wideOpen, a.x, a.y, b.x, b.y, HALF)).toBe(true);
    expect(canDriveStraight(stage, a.x, a.y, b.x, b.y, HALF)).toBe(false);
  });
});

describe("次の中継点（nextWaypoint）", () => {
  const stage = makeStage([
    "#########",
    "#P..#...#",
    "#...#...#",
    "#...#...#",
    "#.......#",
    "#########",
  ]);

  it("まっすぐ走れるなら目的地そのものを返す（マス目に縛られない）", () => {
    const a = center(1, 1);
    const goal = { x: 3 * T + 10, y: 3 * T + 5 }; // マスの中心ではない場所（車体は壁に掛からない）
    expect(nextWaypoint(stage, a.x, a.y, goal.x, goal.y, HALF)).toEqual(goal);
  });

  it("壁に遮られるなら、最短経路の次の1マスの中心を返す", () => {
    const a = center(3, 1);
    const goal = center(5, 1); // 壁のすぐ向こう。下を回るしかない
    expect(nextWaypoint(stage, a.x, a.y, goal.x, goal.y, HALF)).toEqual(center(3, 2));
  });

  it("マスの端にいて隣のマスへ曲がれないときは、先にいまのマスの中心へ寄る", () => {
    // 幅1の通路の角。(1,1) の中心から右へ 6px ずれた位置からは、下の (1,2) へ降りると右の壁に角が掛かる
    const bend = makeStage(["####", "#P.#", "#.##", "#..#", "####"]);
    const goal = center(2, 3);
    const off = { x: center(1, 1).x + 6, y: center(1, 1).y };
    expect(nextWaypoint(bend, off.x, off.y, goal.x, goal.y, HALF)).toEqual(center(1, 1));
    // 中心からなら次のマスへ進める
    const c = center(1, 1);
    expect(nextWaypoint(bend, c.x, c.y, goal.x, goal.y, HALF)).toEqual(center(1, 2));
  });

  it("目的地への道が無ければ null", () => {
    const split = makeStage(["#######", "#P.#..#", "#..#..#", "#######"]);
    const a = center(1, 1);
    const goal = center(5, 1);
    expect(nextWaypoint(split, a.x, a.y, goal.x, goal.y, HALF)).toBeNull();
  });
});

// ============================================================
// v0.24.2：ほかの戦車を避けて道順を解く
describe("ほかの戦車がいるマスは通らない", () => {
  // 上の通路が近道、下の通路が遠回り
  const twoWays = makeStage([
    "#########",
    "#P......#",
    "#.#####.#",
    "#.#####.#",
    "#.......#",
    "#########",
  ]);
  const tank = (c: number, r: number) => ({ ...center(c, r), half: HALF, alive: true });

  it("近道に戦車が居座っていれば、遠回りの道順を返す", () => {
    const a = center(1, 1);
    const goal = center(7, 1);
    expect(nextStepToward(twoWays, a.x, a.y, goal.x, goal.y)).toEqual(center(2, 1));
    // 近道の途中 (4,1) に砲台。下へ回るしかない
    expect(nextStepToward(twoWays, a.x, a.y, goal.x, goal.y, [tank(4, 1)])).toEqual(center(1, 2));
  });

  it("両方ふさがれていれば道は無い", () => {
    const a = center(1, 1);
    const goal = center(7, 1);
    expect(nextStepToward(twoWays, a.x, a.y, goal.x, goal.y, [tank(4, 1), tank(4, 4)])).toBeNull();
  });

  it("目標のマスにいる戦車は妨げにならない（そこへ向かっているのだから）", () => {
    const a = center(1, 1);
    const goal = center(4, 1);
    expect(nextStepToward(twoWays, a.x, a.y, goal.x, goal.y, [tank(4, 1)])).toEqual(center(2, 1));
  });

  it("戦車にふさがれているだけなら、中継点は地形どおりの道順を返す（道を見失わない）", () => {
    // null を返すと呼び出し側は目的地へ直進し、壁沿いに見当違いの方向へ滑っていく
    const a = center(1, 1);
    const goal = center(7, 4);
    const both = [tank(4, 1), tank(4, 4)];
    expect(nextStepToward(twoWays, a.x, a.y, goal.x, goal.y, both)).toBeNull();
    expect(nextWaypoint(twoWays, a.x, a.y, goal.x, goal.y, HALF, both)).not.toBeNull();
  });

  it("ふさぐのは中心のある1マスだけ（2マス幅の通路をまたいで動く敵で、通路全体が閉じない）", () => {
    const wide = makeStage(["#######", "#P....#", "#.....#", "#######"]);
    const a = center(1, 1);
    const goal = center(5, 1);
    // 2つの行の境目にいる戦車。車体は (3,1) と (3,2) の両方に掛かっている
    const straddling = { x: center(3, 1).x, y: 2 * T - 2, half: HALF, alive: true };
    expect(nextStepToward(wide, a.x, a.y, goal.x, goal.y, [straddling])).not.toBeNull();
  });

  it("まっすぐ走れるかの判定も戦車を見る", () => {
    const a = center(1, 1);
    const b = center(7, 1);
    expect(canDriveStraight(twoWays, a.x, a.y, b.x, b.y, HALF)).toBe(true);
    expect(canDriveStraight(twoWays, a.x, a.y, b.x, b.y, HALF, [tank(4, 1)])).toBe(false);
  });
});
