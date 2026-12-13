/**
 * 敵F「チェイサー」のテスト（決定的な乱数を注入。GDD §6 v0.9）。
 * - 追跡目標は最寄り生存プレイヤーを中心とする円環（3〜6タイル）の床タイルから選ばれる（v0.24）
 * - 追跡によりプレイヤーとの距離が縮む（フレームレート非依存）
 * - 発射間隔・同時発射数・弾速は balance.ts の値どおり
 * - 回避はローバーと同方式・成功率50%固定（難易度対象外）
 * - 壁を回り込んで射線を取る／幅1の通路で止まらない／向かっている目的地をむやみに変えない（v0.24.2）
 */
import { describe, expect, it } from "vitest";
import { BALANCE } from "../src/config/balance";
import type { Bullet } from "../src/core/bullet";
import {
  type ChaserUpdateContext,
  chaserNextInterval,
  createChaser,
  goalInRing,
  pickChaseTarget,
  updateChaser,
} from "../src/core/chaser";
import { resolveDifficulty } from "../src/core/difficulty";
import { stepAlongPath } from "../src/core/enemyAi";
import { hasLineOfSight } from "../src/core/los";
import { makeBullet, makeStage } from "./helpers";

const T = 32;
// rng=0.5 固定：発射間隔は常に平均値（1.0s）。追跡目標はアンカー（プレイヤー）自身のタイルになる
const rngHalf = (): number => 0.5;

/** 横長の回廊（12×3）：P(1,1)=(48,48)。内側は全て床 */
const CORRIDOR_12X3 = ["############", "#P.........#", "############"];

/** 広め（12×8）の全面床ステージ */
const OPEN_12X8 = [
  "############",
  "#P.........#",
  "#..........#",
  "#..........#",
  "#..........#",
  "#..........#",
  "#..........#",
  "############",
];

/** 円環（3〜6タイル）が丸ごと入る広さ（20×14）の全面床ステージ */
const OPEN_20X14 = [
  "####################",
  "#P.................#",
  "#..................#",
  "#..................#",
  "#..................#",
  "#..................#",
  "#..................#",
  "#..................#",
  "#..................#",
  "#..................#",
  "#..................#",
  "#..................#",
  "#..................#",
  "####################",
];

function makeCtx(overrides: Partial<ChaserUpdateContext> = {}): ChaserUpdateContext {
  return {
    players: [{ x: 80, y: 112, alive: true }],
    bullets: [] as Bullet[],
    blockers: [],
    stage: makeStage(OPEN_12X8),
    grace: 0,
    rng: rngHalf,
    ...overrides,
  };
}

describe("チェイサーの追跡目標（pickChaseTarget・GDD §6 v0.24）", () => {
  it("目標はプレイヤーを中心とする円環（3〜6タイル）の床タイル中心から選ばれる", () => {
    const stage = makeStage(OPEN_20X14);
    const anchor = { x: 9.5 * T, y: 6.5 * T }; // タイル (9,6)
    // 乱数を散らして何度も引き、全て円環の内側・床タイル中心であることを確認する
    const values = [0.0, 0.99, 0.3, 0.7, 0.15, 0.85, 0.45, 0.6, 0.05, 0.95];
    let i = 0;
    const rng = (): number => values[i++ % values.length]!;
    const { CHASE_MIN_TILES: MIN, CHASE_MAX_TILES: MAX } = BALANCE.CHASER;
    let picked = 0;
    for (let n = 0; n < 40; n++) {
      const target = pickChaseTarget(stage, rng, anchor);
      if (target.x === anchor.x && target.y === anchor.y) continue; // 全試行が外れた保険の戻り値
      picked++;
      const col = Math.floor(target.x / T);
      const row = Math.floor(target.y / T);
      const dist = Math.hypot(col - 9, row - 6);
      // 丸めのぶん半タイルの誤差を許容する（cos/sin の結果を最寄りタイルへ丸めているため）
      expect(dist).toBeGreaterThanOrEqual(MIN - 0.75);
      expect(dist).toBeLessThanOrEqual(MAX + 0.75);
      expect(stage.grid[row]![col]).toBe("."); // 床タイルのみ
      expect(target.x % T).toBeCloseTo(T / 2, 6); // タイル中心
      expect(target.y % T).toBeCloseTo(T / 2, 6);
    }
    expect(picked, "少なくとも1回は円環から引けているはず").toBeGreaterThan(0);
  });

  it("**至近距離は選ばない**（詰めきって的にならないための強化点）", () => {
    const stage = makeStage(OPEN_20X14);
    const anchor = { x: 9.5 * T, y: 6.5 * T };
    let i = 0;
    const values = [0.0, 0.1, 0.25, 0.4, 0.5, 0.66, 0.75, 0.9, 0.99, 0.33];
    const rng = (): number => values[i++ % values.length]!;
    for (let n = 0; n < 40; n++) {
      const target = pickChaseTarget(stage, rng, anchor);
      if (target.x === anchor.x && target.y === anchor.y) continue;
      const dist = Math.hypot(Math.floor(target.x / T) - 9, Math.floor(target.y / T) - 6);
      expect(dist, "プレイヤーに重なる位置は目標にしない").toBeGreaterThan(1);
    }
  });

  it("床が引けないときはアンカー（プレイヤー位置）そのものを返す（保険）", () => {
    // 細い回廊なので、円環上のタイルはほぼ全て壁＝全試行を外させる
    const stage = makeStage(CORRIDOR_12X3);
    const anchor = { x: 5.5 * T, y: 1.5 * T };
    const rngWall = (): number => 0.25; // 角度 π/2＝真下、距離は最小 → 回廊の外＝壁扱い
    const target = pickChaseTarget(stage, rngWall, anchor, 3, 6, 5);
    expect(target).toEqual({ x: anchor.x, y: anchor.y });
  });
});

describe("チェイサーAI（GDD §6 v0.9／v0.24 強化）", () => {
  it("プレイヤーへ寄るが、**詰めきらない**（GDD §6 v0.24 の強化点）", () => {
    const stage = makeStage(OPEN_20X14);
    const player = { x: 13.5 * T, y: 6.5 * T, alive: true };
    const e = createChaser(1.5 * T, 1.5 * T, rngHalf);
    e.fireTimer = 99; // 射撃は起こさない（移動だけを見る）
    const ctx = makeCtx({ players: [player], stage });
    const dist0 = Math.hypot(player.x - e.x, player.y - e.y);
    for (let i = 0; i < 20; i++) updateChaser(e, 0.05, ctx); // 1.0s
    expect(Math.hypot(player.x - e.x, player.y - e.y)).toBeLessThan(dist0); // 接近はする
    for (let i = 0; i < 400; i++) updateChaser(e, 0.05, ctx); // さらに20秒
    const settled = Math.hypot(player.x - e.x, player.y - e.y);
    // 至近距離まで詰めない＝「近づいて処理する」が通じない。円環の内半径付近で落ち着く
    expect(settled).toBeGreaterThan((BALANCE.CHASER.CHASE_MIN_TILES - 1) * T);
  });

  it("移動速度はフレームレートに依存しない（dt 分割でも同じ距離）", () => {
    const stage = makeStage(OPEN_12X8);
    const player = { x: 9.5 * T, y: 1.5 * T, alive: true };
    const run = (dt: number, steps: number): number => {
      const e = createChaser(1.5 * T, 1.5 * T, rngHalf);
      e.fireTimer = 99;
      const ctx = makeCtx({ players: [player], stage });
      for (let i = 0; i < steps; i++) updateChaser(e, dt, ctx);
      return e.x;
    };
    expect(run(0.05, 10)).toBeCloseTo(run(0.01, 50), 5); // 合計0.5秒ぶんの移動距離が一致
  });

  it("発射間隔は平均0.85s（rng=0.5）：間隔消化後に発射し、同時2発を守る（v0.24）", () => {
    const MEAN = BALANCE.CHASER.FIRE_INTERVAL_MEAN;
    expect(chaserNextInterval(rngHalf)).toBeCloseTo(MEAN, 6);
    const stage = makeStage(CORRIDOR_12X3);
    const player = { x: 10.5 * T, y: 1.5 * T, alive: true };
    const e = createChaser(2.5 * T, 1.5 * T, rngHalf);
    expect(e.fireTimer).toBeCloseTo(MEAN, 6); // 生成時の初期間隔も平均値
    const ctx = makeCtx({ players: [player], stage });
    for (let i = 0; i < 16; i++) updateChaser(e, 0.05, ctx); // 0.80s：まだ間隔を消化していない
    expect(ctx.bullets).toHaveLength(0);
    for (let i = 0; i < 3; i++) updateChaser(e, 0.05, ctx); // 0.95s まで
    expect(ctx.bullets).toHaveLength(1); // 間隔消化後に発射
    expect(ctx.bullets[0]!.owner).toBe(e);
    expect(Math.hypot(ctx.bullets[0]!.vx, ctx.bullets[0]!.vy)).toBeCloseTo(
      BALANCE.BULLET.ENEMY_BULLET_SPEED,
      6,
    ); // 225px/s（NORMAL）
    expect(e.fireTimer).toBeGreaterThan(0); // 次回間隔が再設定された
    // 同時2発までは撃てるが、それ以上は自弾が消えるまで撃たない
    for (let i = 0; i < 200; i++) updateChaser(e, 0.05, ctx);
    expect(ctx.bullets.length).toBeLessThanOrEqual(BALANCE.CHASER.MAX_BULLETS);
  });

  it("プレイヤー弾の接近で DODGE に遷移する（成功率50%：rng=0.4 で成功）", () => {
    const stage = makeStage(OPEN_12X8);
    const player = { x: 2.5 * T, y: 6.5 * T, alive: true };
    const rng = (): number => 0.4; // 0.4 < 0.5 → 回避成功
    const e = createChaser(2.5 * T, 1.5 * T, rng);
    e.fireTimer = 99;
    const threat = makeBullet({ x: e.x, y: e.y + 60, vx: 0, vy: -200, owner: player });
    const ctx = makeCtx({ players: [player], bullets: [threat], stage, rng });
    updateChaser(e, 0.01, ctx);
    expect(e.state).toBe("DODGE");
  });

  it("回避成功率は難易度対象外の50%固定：EASY の mods（ローバーなら35%）でも rng=0.4 で回避する", () => {
    const stage = makeStage(OPEN_12X8);
    const player = { x: 2.5 * T, y: 6.5 * T, alive: true };
    const rng = (): number => 0.4; // ローバー（EASY=35%）なら失敗する値
    const e = createChaser(2.5 * T, 1.5 * T, rng);
    e.fireTimer = 99;
    const threat = makeBullet({ x: e.x, y: e.y + 60, vx: 0, vy: -200, owner: player });
    const ctx = makeCtx({
      players: [player],
      bullets: [threat],
      stage,
      rng,
      mods: resolveDifficulty("easy"),
    });
    updateChaser(e, 0.01, ctx);
    expect(e.state).toBe("DODGE"); // チェイサーは難易度によらず50%固定（GDD §6 v0.9）
  });
});

// ============================================================
// v0.24.2：壁を回り込む（以前は目標へ一直線で、壁の向こうの目標へは張り付いて止まっていた）

/** 決定的な擬似乱数（種ごとに違う並び） */
function lcg(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** 中央を縦の壁が仕切り、いちばん下の1マスだけ通れる（一直線の移動では越えられない形） */
const DIVIDED = [
  "####################",
  "#P.......#.........#",
  "#........#.........#",
  "#........#.........#",
  "#........#.........#",
  "#........#.........#",
  "#........#.........#",
  "#........#.........#",
  "#........#.........#",
  "#........#.........#",
  "#........#.........#",
  "#........#.........#",
  "#..................#",
  "####################",
];
const center = (c: number, r: number): { x: number; y: number } => ({
  x: c * T + T / 2,
  y: r * T + T / 2,
});

describe("チェイサーは壁を回り込む（GDD §6 v0.24.2）", () => {
  it("長い壁の向こうにいるプレイヤーへ、回り込んで射線を取る", () => {
    const stage = makeStage(DIVIDED);
    const player = { ...center(16, 2), alive: true };
    for (let seed = 1; seed <= 5; seed++) {
      const rng = lcg(seed);
      const start = center(3, 2);
      const e = createChaser(start.x, start.y, rng);
      const ctx = makeCtx({ players: [player], stage, rng, grace: 99 }); // 撃たせず動きだけを見る
      let gotLos = false;
      for (let i = 0; i < 60 * 30 && !gotLos; i++) {
        updateChaser(e, 1 / 60, ctx);
        gotLos = hasLineOfSight(stage, e.x, e.y, player.x, player.y);
      }
      expect(gotLos, `seed ${seed}：30秒以内に射線が取れること`).toBe(true);
    }
  });

  it("幅1の通路の角で止まらない（中心からずれた位置から出発しても曲がりきる）", () => {
    // 中継点を粗い距離（8px）で「着いた」ことにしていると、中心の 6px 手前で止まったまま
    // 車体の角が壁に掛かって曲がれず、行き詰まりにも数えられずに固まった
    const stage = makeStage([
      "########",
      "#P.....#",
      "######.#",
      "#......#",
      "#.######",
      "#......#",
      "########",
    ]);
    const start = { x: center(1, 1).x + 6, y: center(1, 1).y };
    const e = createChaser(start.x, start.y, rngHalf);
    const goal = center(6, 5);
    let picks = 0;
    for (let i = 0; i < 60 * 10; i++) {
      stepAlongPath(
        e,
        1 / 60,
        BALANCE.CHASER,
        [],
        stage,
        rngHalf,
        () => {
          picks++;
          return goal;
        },
        () => true,
      );
    }
    expect(Math.hypot(e.x - goal.x, e.y - goal.y)).toBeLessThanOrEqual(BALANCE.CHASER.ARRIVE_DIST);
    expect(e.stuckTimer).toBe(0);
    expect(picks).toBeGreaterThan(0);
  });

  it("向かっている途中の目的地は、円環の中にある限り時間切れでも変えない", () => {
    // 回り込みには何秒もかかる。時間切れ（1〜2秒）のたびに目的地を変えると、
    // 壁のこちら側と向こう側を行ったり来たりして、いつまでも回り込めない
    const stage = makeStage(DIVIDED);
    const start = center(3, 2);
    const goal = center(16, 2); // 壁の向こう。道のりは 30 マス以上
    const run = (stillGood: boolean): number => {
      const e = createChaser(start.x, start.y, rngHalf);
      let picks = 0;
      for (let i = 0; i < 60 * 5; i++) {
        stepAlongPath(
          e,
          1 / 60,
          BALANCE.CHASER,
          [],
          stage,
          rngHalf,
          () => {
            picks++;
            return goal;
          },
          () => stillGood,
        );
      }
      return picks;
    };
    expect(run(true)).toBe(1); // 最初の1回だけ
    expect(run(false)).toBeGreaterThanOrEqual(3); // 外れたなら時間切れのたびに引き直す
  });

  it("道が無い目的地（穴の向こう）へは直進に戻り、毎フレーム引き直したりしない", () => {
    const stage = makeStage([
      "############",
      "#P...H.....#",
      "#....H.....#",
      "#....H.....#",
      "############",
    ]);
    const start = center(2, 2);
    const e = createChaser(start.x, start.y, rngHalf);
    const goal = center(9, 2);
    let picks = 0;
    const frames = 60 * 2;
    for (let i = 0; i < frames; i++) {
      stepAlongPath(
        e,
        1 / 60,
        BALANCE.CHASER,
        [],
        stage,
        rngHalf,
        () => {
          picks++;
          return goal;
        },
        () => true,
      );
    }
    // 穴の手前まで進んで止まる。引き直しは「行き詰まり」のたび（0.25秒ごと）だけ
    expect(e.x).toBeGreaterThan(start.x + T);
    expect(e.x).toBeLessThan(5 * T);
    expect(picks).toBeLessThan(frames / 4);
  });

  it("通路の途中に動かない敵がいても、別の道から回り込む", () => {
    // 地形だけで道順を解くと、近道に居座る砲台に突き当たったまま動けなくなった
    // （行き詰まって目的地を引き直しても、同じ近道が選ばれ続けるため）
    const stage = makeStage([
      "###########",
      "#P........#",
      "#.#######.#",
      "#.#######.#",
      "#.........#",
      "###########",
    ]);
    const start = center(1, 1);
    const goal = center(9, 1);
    const e = createChaser(start.x, start.y, rngHalf);
    const sentry = { ...center(5, 1), half: e.half, alive: true }; // 上の通路の真ん中
    for (let i = 0; i < 60 * 15; i++) {
      stepAlongPath(e, 1 / 60, BALANCE.CHASER, [e, sentry], stage, rngHalf, () => goal, () => true);
    }
    expect(Math.hypot(e.x - goal.x, e.y - goal.y)).toBeLessThanOrEqual(BALANCE.CHASER.ARRIVE_DIST);
  });

  it("目的地が円環の中かどうか（縁から1タイルは許容）", () => {
    const anchor = center(10, 6);
    const at = (tiles: number) => ({ x: anchor.x + tiles * T, y: anchor.y });
    expect(goalInRing(at(4), anchor, T)).toBe(true);
    expect(goalInRing(at(2), anchor, T)).toBe(true); // 内側の縁 3 − 許容 1
    expect(goalInRing(at(7), anchor, T)).toBe(true); // 外側の縁 6 ＋ 許容 1
    expect(goalInRing(at(1.5), anchor, T)).toBe(false); // 近すぎ（標的が寄ってきた）
    expect(goalInRing(at(8), anchor, T)).toBe(false); // 遠すぎ（標的が離れた）
  });
});
