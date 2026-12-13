/**
 * v0.24 で追加した敵3種のテスト（GDD §6）。
 *
 * この3種は「数値違い」ではなく**対処法が変わる**ことを狙って設計してある。
 * そこで各テストは、その敵の**対処法が成立すること**を機械検証する形にしてある：
 *   ・敵T「トラッカー」… まっすぐ走ると読まれ、止まっていれば読まれない
 *   ・敵L「ランサー」  … 突進は直線で曲がれない／壁に激突すると硬直する（＝反撃の窓）
 *   ・敵Y「ミラー」    … 正面から撃つと**返ってくる**／側面から撃てば倒せる
 */
import { describe, expect, it } from "vitest";
import { BALANCE } from "../src/config/balance";
import type { Bullet } from "../src/core/bullet";
import { idlePlayerInput } from "../src/core/input";
import { createLancer, type LancerUpdateContext, updateLancer } from "../src/core/lancer";
import { hasLineOfSight } from "../src/core/los";
import {
  armorReflects,
  createMirror,
  type MirrorTank,
  type MirrorUpdateContext,
  reflectBullet,
  updateMirror,
} from "../src/core/mirror";
import { GameWorld } from "../src/core/world";
import { createTracker, leadPoint, observeTarget, updateTracker } from "../src/core/tracker";
import { makeBullet, makeStage } from "./helpers";

const T = BALANCE.TILE;

/** 全面床の広い盤面（20×14） */
const OPEN = [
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

const rngHalf = (): number => 0.5;

// ============================================================
describe("敵T「トラッカー」（偏差射撃型）", () => {
  const stage = makeStage(OPEN);

  it("止まっている標的は現在位置をそのまま狙う（出会い頭に見当違いを撃たない）", () => {
    const e = createTracker(5 * T, 5 * T, rngHalf);
    const target = { x: 12 * T, y: 5 * T, alive: true };
    for (let i = 0; i < 10; i++) observeTarget(e, target, 1 / 60);
    const aim = leadPoint(e, target, BALANCE.BULLET.TRACKER_BULLET_SPEED);
    expect(aim.x).toBeCloseTo(target.x, 3);
    expect(aim.y).toBeCloseTo(target.y, 3);
  });

  it("まっすぐ走る標的は**進行方向の先**を狙われる（等速直線移動は読まれる）", () => {
    const e = createTracker(5 * T, 5 * T, rngHalf);
    const target = { x: 12 * T, y: 5 * T, alive: true };
    const dt = 1 / 60;
    for (let i = 0; i < 60; i++) {
      target.y += BALANCE.PLAYER.SPEED * dt; // 下へ等速
      observeTarget(e, target, dt);
    }
    const aim = leadPoint(e, target, BALANCE.BULLET.TRACKER_BULLET_SPEED);
    expect(aim.y, "標的の進む先（下）を狙う").toBeGreaterThan(target.y);
    expect(aim.x).toBeCloseTo(target.x, 3); // 横には動いていないのでずらさない
  });

  it("予測のずらし幅には上限がある（遠距離で盤外を狙って永久に当たらないのを防ぐ）", () => {
    const e = createTracker(1 * T, 1 * T, rngHalf);
    const target = { x: 18 * T, y: 12 * T, alive: true };
    // ありえない速さで動かして上限に張り付かせる
    e.estVx = 5000;
    e.estVy = 5000;
    const aim = leadPoint(e, target, BALANCE.BULLET.TRACKER_BULLET_SPEED);
    const lead = Math.hypot(aim.x - target.x, aim.y - target.y);
    expect(lead).toBeLessThanOrEqual(BALANCE.TRACKER.LEAD_MAX_TILES * T + 1e-6);
  });

  it("向きを切り返すと狙いがすぐには追従しない（＝蛇行が対処法になる）", () => {
    const e = createTracker(5 * T, 5 * T, rngHalf);
    const target = { x: 12 * T, y: 5 * T, alive: true };
    const dt = 1 / 60;
    for (let i = 0; i < 60; i++) {
      target.y += BALANCE.PLAYER.SPEED * dt; // まず下へ
      observeTarget(e, target, dt);
    }
    for (let i = 0; i < 3; i++) {
      target.y -= BALANCE.PLAYER.SPEED * dt; // 切り返して上へ（3フレームぶん）
      observeTarget(e, target, dt);
    }
    const aim = leadPoint(e, target, BALANCE.BULLET.TRACKER_BULLET_SPEED);
    expect(aim.y, "切り返した直後はまだ「下」を狙っている＝外れる").toBeGreaterThan(target.y);
  });

  it("撃った弾は 250px/s で飛ぶ（GDD §6 の値）", () => {
    const e = createTracker(5 * T, 5 * T, rngHalf);
    e.state = "AIM";
    e.fireTimer = 0;
    const target = { x: 12 * T, y: 5 * T, alive: true };
    const bullets: Bullet[] = [];
    const ctx = { players: [target], bullets, stage, grace: 0, rng: rngHalf };
    for (let i = 0; i < 200 && bullets.length === 0; i++) updateTracker(e, 1 / 60, ctx);
    expect(bullets).toHaveLength(1);
    expect(Math.hypot(bullets[0]!.vx, bullets[0]!.vy)).toBeCloseTo(
      BALANCE.BULLET.TRACKER_BULLET_SPEED,
      6,
    );
  });
});

// ============================================================
/** 予備動作（WINDUP）を経て突進（DASH）に入るまで進める。入れなければテストを落とす */
function enterDash(e: ReturnType<typeof createLancer>, ctx: LancerUpdateContext): void {
  updateLancer(e, 1 / 60, ctx);
  expect(e.state, "まず予備動作に入る").toBe("WINDUP");
  const frames = Math.ceil(BALANCE.LANCER.WINDUP_TIME * 60) + 2;
  for (let i = 0; i < frames && e.state === "WINDUP"; i++) updateLancer(e, 1 / 60, ctx);
  expect(e.state).toBe("DASH");
}

describe("敵L「ランサー」（突進型）", () => {
  function ctxFor(stage: ReturnType<typeof makeStage>, target: { x: number; y: number }) {
    const bullets: Bullet[] = [];
    const ctx: LancerUpdateContext = {
      players: [{ ...target, alive: true }],
      bullets,
      blockers: [],
      stage,
      grace: 0,
      rng: rngHalf,
    };
    return { ctx, bullets };
  }

  it("普段はゆっくり寄る（通常速度は突進速度よりずっと遅い）", () => {
    const stage = makeStage(OPEN);
    const e = createLancer(3 * T, 5 * T, rngHalf);
    const { ctx } = ctxFor(stage, { x: 15 * T, y: 5 * T });
    const x0 = e.x;
    for (let i = 0; i < 10; i++) updateLancer(e, 1 / 60, ctx); // 突進前の 0.17s
    const moved = e.x - x0;
    expect(moved).toBeGreaterThan(0); // 寄ってはいる
    expect(moved).toBeLessThan(BALANCE.LANCER.DASH_SPEED * (10 / 60)); // でも突進ほど速くない
  });

  it("突進は開始時の向きへ直進し、途中で曲がらない", () => {
    const stage = makeStage(OPEN);
    const e = createLancer(3 * T, 5 * T, rngHalf);
    const target = { x: 15 * T, y: 5 * T };
    const { ctx } = ctxFor(stage, target);
    e.dashTimer = 0; // すぐ突進させる
    enterDash(e, ctx);
    const dashAngle = e.dashAngle;
    // 突進中に標的が真上へ移動しても、突進の向きは変わらない
    ctx.players = [{ x: 15 * T, y: 1 * T, alive: true }];
    const y0 = e.y;
    for (let i = 0; i < 10; i++) updateLancer(e, 1 / 60, ctx);
    expect(e.dashAngle).toBe(dashAngle);
    expect(e.y).toBeCloseTo(y0, 3); // 横（この場合は縦）へは曲がらない
  });

  it("突進中は撃たない（撃ちながら突っ込んでこない）", () => {
    const stage = makeStage(OPEN);
    const e = createLancer(3 * T, 5 * T, rngHalf);
    const { ctx, bullets } = ctxFor(stage, { x: 15 * T, y: 5 * T });
    e.dashTimer = 0;
    e.fireTimer = 99; // 通常射撃は混ぜない（突進中の発砲だけを見る）
    enterDash(e, ctx);
    const before = bullets.length;
    for (let i = 0; i < 20; i++) {
      if (e.state !== "DASH") break;
      updateLancer(e, 1 / 60, ctx);
    }
    // DASH を抜ける瞬間の一撃は許すが、突進の最中に増えてはいけない
    expect(bullets.length).toBeLessThanOrEqual(before + 1);
  });

  /** 予備動作の間に標的が横へ逃げ、突進が空振りして右の壁に当たる状況を作る */
  function dashIntoWall() {
    const stage = makeStage(OPEN);
    const e = createLancer(14 * T, 5 * T, rngHalf);
    const { ctx } = ctxFor(stage, { x: 18 * T, y: 5 * T });
    e.dashTimer = 0;
    updateLancer(e, 1 / 60, ctx);
    expect(e.state).toBe("WINDUP");
    ctx.players = [{ x: 18 * T, y: 11 * T, alive: true }]; // 予備動作を見て横へ避けた
    for (let i = 0; i < 120 && e.state !== "STUN"; i++) updateLancer(e, 1 / 60, ctx);
    return { e, ctx };
  }

  it("避けられて壁に激突すると硬直する（＝反撃の窓ができる）", () => {
    const { e, ctx } = dashIntoWall();
    expect(e.state, "壁にぶつかったら硬直する").toBe("STUN");
    expect(e.stunLeft).toBeGreaterThan(0);
    // 硬直中は動かない
    const x0 = e.x;
    updateLancer(e, 1 / 60, ctx);
    expect(e.x).toBeCloseTo(x0, 6);
  });

  it("硬直が明けたら接近に戻る", () => {
    const { e, ctx } = dashIntoWall();
    expect(e.state).toBe("STUN");
    const steps = Math.ceil(BALANCE.LANCER.STUN_TIME * 60) + 2;
    for (let i = 0; i < steps; i++) updateLancer(e, 1 / 60, ctx);
    expect(e.state).toBe("APPROACH");
  });

  it("予備動作の間は動かず撃たない（＝見てから横へずれる時間がある）", () => {
    const stage = makeStage(OPEN);
    const e = createLancer(3 * T, 5 * T, rngHalf);
    const { ctx, bullets } = ctxFor(stage, { x: 15 * T, y: 5 * T });
    e.dashTimer = 0;
    e.fireTimer = 0;
    updateLancer(e, 1 / 60, ctx);
    expect(e.state).toBe("WINDUP");
    const x0 = e.x;
    const shots0 = bullets.length;
    const frames = Math.floor(BALANCE.LANCER.WINDUP_TIME * 60) - 2;
    for (let i = 0; i < frames; i++) updateLancer(e, 1 / 60, ctx);
    expect(e.state, "予備動作は WINDUP_TIME のあいだ続く").toBe("WINDUP");
    expect(e.x).toBe(x0);
    expect(bullets.length).toBe(shots0);
  });

  it("避けなかった相手には体当たりが届き、硬直せずその場で撃つ", () => {
    // 「避けなかったら相手が勝手に硬直する」では突進の意味が無い
    const stage = makeStage(OPEN);
    const e = createLancer(8 * T, 5 * T, rngHalf);
    const player = { x: 12 * T, y: 5 * T, half: BALANCE.PLAYER.SIZE / 2, alive: true };
    const bullets: Bullet[] = [];
    const ctx: LancerUpdateContext = {
      players: [player],
      bullets,
      blockers: [player], // 実ゲームと同じく、プレイヤーは通り抜けできない障害物でもある
      stage,
      grace: 0,
      rng: rngHalf,
    };
    e.dashTimer = 0;
    e.fireTimer = 99;
    enterDash(e, ctx);
    for (let i = 0; i < 120 && e.state === "DASH"; i++) updateLancer(e, 1 / 60, ctx);
    expect(e.state, "硬直しない").toBe("APPROACH");
    expect(bullets, "至近から1発撃っている").toHaveLength(1);
  });

  it("開幕グレース中は突進しない（開幕即突進で理不尽にしない）", () => {
    const stage = makeStage(OPEN);
    const e = createLancer(3 * T, 5 * T, rngHalf);
    const { ctx } = ctxFor(stage, { x: 15 * T, y: 5 * T });
    ctx.grace = 1.0;
    e.dashTimer = 0;
    for (let i = 0; i < 30; i++) updateLancer(e, 1 / 60, ctx);
    expect(e.state).toBe("APPROACH");
  });
});

// ============================================================
describe("敵Y「ミラー」（反射装甲型）", () => {
  it("装甲の正面から来た弾だけを反射する", () => {
    const e = createMirror(10 * T, 5 * T, rngHalf);
    e.armorAngle = 0; // 装甲は右を向いている
    // 右から左へ飛んでくる弾＝装甲の正面から来ている
    expect(armorReflects(e, makeBullet({ vx: -200, vy: 0 }))).toBe(true);
    // 左から右へ飛ぶ弾＝背面から来ている
    expect(armorReflects(e, makeBullet({ vx: 200, vy: 0 }))).toBe(false);
    // 真上から降ってくる弾＝側面（90°）は守備範囲（±50°）の外
    expect(armorReflects(e, makeBullet({ vx: 0, vy: 200 }))).toBe(false);
  });

  it("反射すると弾は**消えずに**向きが反転し、装甲の外へ押し出される", () => {
    const e = createMirror(10 * T, 5 * T, rngHalf);
    const b = makeBullet({ x: e.x - e.radius, y: e.y, vx: 200, vy: 0 });
    reflectBullet(e, b);
    expect(b.dead, "消えない＝返ってくる").toBe(false);
    expect(b.vx).toBe(-200);
    expect(b.vy).toBe(-0);
    // 押し出されて、もう本体と重なっていない
    expect(Math.hypot(b.x - e.x, b.y - e.y)).toBeGreaterThan(e.radius + b.radius);
  });

  it("反射しても発射者は変わらない＝正面から撃つと自分に返ってくる", () => {
    const e = createMirror(10 * T, 5 * T, rngHalf);
    const owner = { x: 0, y: 0 };
    const b = makeBullet({ x: e.x, y: e.y, vx: 200, vy: 0, owner, ownerIsPlayer: true });
    reflectBullet(e, b);
    expect(b.owner).toBe(owner);
    expect(b.ownerIsPlayer).toBe(true);
  });

  it("反射で壁の反射回数は消費しない（跳ねる余力を奪わない）", () => {
    const e = createMirror(10 * T, 5 * T, rngHalf);
    const b = makeBullet({ x: e.x, y: e.y, vx: 200, vy: 0, bounces: 0 });
    reflectBullet(e, b);
    expect(b.bounces).toBe(0);
  });

  it("装甲はシールダーより遅く追従する（＝横へ回り込む時間がある）", () => {
    expect(BALANCE.MIRROR.ARMOR_TURN_SPEED).toBeLessThan(BALANCE.SHIELDER.SHIELD_TURN_SPEED);
  });

  it("装甲はプレイヤー方向へ追従するが、1フレームでは向ききらない", () => {
    const stage = makeStage(OPEN);
    const e = createMirror(10 * T, 5 * T, rngHalf);
    e.armorAngle = Math.PI; // 左を向いている
    const bullets: Bullet[] = [];
    const ctx: MirrorUpdateContext = {
      players: [{ x: 18 * T, y: 5 * T, alive: true }], // 右にいる
      bullets,
      stage,
      grace: 99, // 撃たせない（装甲の向きだけを見る）
      rng: rngHalf,
    };
    updateMirror(e, 1 / 60, ctx);
    expect(Math.abs(e.armorAngle)).toBeLessThan(Math.PI); // 右へ向き始めた
    expect(Math.abs(e.armorAngle)).toBeGreaterThan(0.1); // でもまだ向ききっていない
  });
});

// ============================================================
describe("新しい敵もステージ記号から生成できる", () => {
  it("記号 T / L / Y が敵として解釈される", () => {
    const stage = makeStage([
      "##########",
      "#P.......#",
      "#..T.....#",
      "#....L...#",
      "#......Y.#",
      "##########",
    ]);
    expect(stage.spawns.tracker).toHaveLength(1);
    expect(stage.spawns.lancer).toHaveLength(1);
    expect(stage.spawns.mirror).toHaveLength(1);
    // 敵の湧きタイルは床に置き換わる（既存の仕様）
    expect(stage.grid[2]![3]).toBe(".");
  });
});

// ============================================================
// v0.24.1：レビューで見つかった不具合の再発防止
// ============================================================

/** 決定的な擬似乱数（実プレイに近い散らばりで動かしたいテスト用） */
function lcg(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}

describe("ランサー：突進の締めの一撃（v0.24.1）", () => {
  it("通常射撃のタイマーが残っていても、突進を撃ち切ったら必ず撃つ", () => {
    // 以前は締めの一撃が通常射撃と同じタイマーを見ていて、43回中3回しか出なかった
    const stage = makeStage(OPEN);
    const e = createLancer(3 * T, 6 * T, rngHalf);
    const bullets: Bullet[] = [];
    const ctx: LancerUpdateContext = {
      players: [{ x: 16 * T, y: 6 * T, alive: true }],
      bullets,
      blockers: [],
      stage,
      grace: 0,
      rng: rngHalf,
    };
    e.dashTimer = 0;
    e.fireTimer = 99; // 通常射撃は当分撃てない状態
    enterDash(e, ctx);
    for (let i = 0; i < 120 && e.state === "DASH"; i++) updateLancer(e, 1 / 60, ctx);
    expect(e.state, "壁に当たらず撃ち切った").toBe("APPROACH");
    expect(bullets, "締めの一撃が出ている").toHaveLength(1);
    expect(Math.hypot(bullets[0]!.vx, bullets[0]!.vy)).toBeCloseTo(
      BALANCE.BULLET.LANCER_BULLET_SPEED,
      6,
    );
  });

  it("通常射撃も GDD どおり 200px/s で撃つ（以前は別の弾速 225px/s を使っていた）", () => {
    const stage = makeStage(OPEN);
    const e = createLancer(3 * T, 6 * T, rngHalf);
    const bullets: Bullet[] = [];
    const ctx: LancerUpdateContext = {
      players: [{ x: 16 * T, y: 6 * T, alive: true }],
      bullets,
      blockers: [],
      stage,
      grace: 0,
      rng: rngHalf,
    };
    e.dashTimer = 99; // 突進はさせない
    e.fireTimer = 0;
    for (let i = 0; i < 120 && bullets.length === 0; i++) updateLancer(e, 1 / 60, ctx);
    expect(bullets).toHaveLength(1);
    expect(Math.hypot(bullets[0]!.vx, bullets[0]!.vy)).toBeCloseTo(
      BALANCE.BULLET.LANCER_BULLET_SPEED,
      6,
    );
  });
});

describe("ランサー：壁のある盤面での動き（v0.24.1）", () => {
  /** 中央に縦の壁。上下の端だけ通れる */
  const WALLED = [
    "####################",
    "#P.................#",
    "#..................#",
    "#.........#........#",
    "#.........#........#",
    "#.........#........#",
    "#.........#........#",
    "#.........#........#",
    "#.........#........#",
    "#.........#........#",
    "#.........#........#",
    "#..................#",
    "#..................#",
    "####################",
  ];

  it("射線が通っていない間は突進を始めない（壁へ突っ込んで硬直し続けない）", () => {
    const stage = makeStage(WALLED);
    const e = createLancer(4 * T, 6.5 * T, rngHalf);
    const player = { x: 16 * T, y: 6.5 * T, alive: true };
    expect(hasLineOfSight(stage, e.x, e.y, player.x, player.y)).toBe(false);
    const ctx: LancerUpdateContext = {
      players: [player],
      bullets: [],
      blockers: [],
      stage,
      grace: 0,
      rng: rngHalf,
    };
    e.dashTimer = 0;
    for (let i = 0; i < 30; i++) {
      updateLancer(e, 1 / 60, ctx);
      if (!hasLineOfSight(stage, e.x, e.y, player.x, player.y)) {
        expect(e.state, "射線が無いのに突進しない").not.toBe("DASH");
      }
    }
  });

  it("壁を回り込んで射線を取り、突進に持ち込める（一直線に進んで張り付かない）", () => {
    // 以前は「プレイヤーへ一直線」だったので、壁に張り付いたまま60秒間1発も撃てない面があった
    const stage = makeStage(WALLED);
    let reached = 0;
    for (let seed = 1; seed <= 5; seed++) {
      const rng = lcg(seed);
      const e = createLancer(4 * T, 6.5 * T, rng);
      const player = { x: 16 * T, y: 6.5 * T, alive: true };
      const ctx: LancerUpdateContext = {
        players: [player],
        bullets: [],
        blockers: [],
        stage,
        grace: 0,
        rng,
      };
      for (let i = 0; i < 60 * 60; i++) {
        updateLancer(e, 1 / 60, ctx);
        ctx.bullets.length = 0;
        if (e.state === "DASH") {
          reached++;
          break;
        }
      }
    }
    expect(reached, "5回とも60秒以内に射線を取って突進できる").toBe(5);
  });
});

describe("トラッカー：観測が途切れない・飛びを速度と取り違えない（v0.24.1）", () => {
  it("跳弾狙撃モードの間も標的の観測を続ける", () => {
    // 以前は直接射撃のときしか観測せず、跳弾狙撃から戻った瞬間に狙いが大きく外れた
    const stage = makeStage([
      "##########",
      "#P.......#",
      "#........#",
      "#....#...#",
      "#....#...#",
      "#....#...#",
      "#....#...#",
      "##########",
    ]);
    const rngZero = (): number => 0; // 跳弾狙撃の抽選に必ず当たる
    const e = createTracker(7.5 * T, 4.5 * T, rngZero);
    e.state = "AIM";
    e.fireTimer = 99;
    const target = { x: 2.5 * T, y: 5.5 * T, alive: true };
    const ctx = { players: [target], bullets: [] as Bullet[], stage, grace: 0, rng: rngZero };
    for (let i = 0; i < 60; i++) {
      target.y -= 1;
      updateTracker(e, 1 / 60, ctx);
    }
    expect(e.ricochetMode, "跳弾狙撃モードに入っている").toBe(true);
    expect(e.seenY, "その間も標的の位置を追えている").toBeCloseTo(target.y, 6);
  });

  it("標的の位置が飛んだら推定を捨てる（2人プレイで標的が切り替わった瞬間など）", () => {
    const e = createTracker(5 * T, 5 * T, rngHalf);
    const target = { x: 12 * T, y: 5 * T, alive: true };
    for (let i = 0; i < 30; i++) observeTarget(e, target, 1 / 60);
    target.y += 200; // 1フレームで 200px＝戦車の動きではありえない
    observeTarget(e, target, 1 / 60);
    expect(e.estVx).toBe(0);
    expect(e.estVy).toBe(0);
    const aim = leadPoint(e, target, BALANCE.BULLET.TRACKER_BULLET_SPEED);
    expect(Math.hypot(aim.x - target.x, aim.y - target.y), "狙いは飛ばない").toBeCloseTo(0, 6);
  });

  it("ふつうの速さの動きは捨てずに追い続ける（しきい値が低すぎない）", () => {
    const e = createTracker(5 * T, 5 * T, rngHalf);
    const target = { x: 12 * T, y: 5 * T, alive: true };
    for (let i = 0; i < 60; i++) {
      target.y += BALANCE.PLAYER.SPEED / 60;
      observeTarget(e, target, 1 / 60);
    }
    expect(e.estVy).toBeGreaterThan(BALANCE.PLAYER.SPEED * 0.8);
    expect(BALANCE.TRACKER.LEAD_RESET_SPEED).toBeGreaterThan(BALANCE.PLAYER.SPEED * 2);
  });
});

describe("ミラー：ワールドを通した反射（v0.24.1 で追加。world.ts の分岐を通す）", () => {
  const GRID = ["###############", "#.............#", "#.P.........Y.#", "#.............#", "###############"];

  /** 自機にミラーを撃たせ、決着がつくまで回して起きた出来事を返す */
  function shootAtMirror(forceArmorAngle: number | null): { events: Set<string>; mirrorAlive: boolean } {
    const w = new GameWorld([{ name: "t", grid: GRID }], rngHalf, 1, "normal");
    const mirror = w.enemies[0] as MirrorTank;
    const events = new Set<string>();
    let fired = false;
    let playing = 0;
    for (let i = 0; i < 60 * 14; i++) {
      w.grace = 5; // 敵には撃たせない（反射だけを見る）
      if (forceArmorAngle !== null) mirror.armorAngle = forceArmorAngle;
      const input = idlePlayerInput();
      input.aim = { mode: "cursor", x: mirror.x, y: mirror.y };
      if (w.status === "playing") {
        playing += 1 / 60;
        // 装甲がこちらを向ききるのを待ってから1発だけ撃つ
        if (playing > 6 && !fired) {
          input.fire = true;
          fired = true;
        }
      }
      w.update(1 / 60, [input]);
      for (const ev of w.events) events.add(ev);
      if (events.has("playerHit") || events.has("tankDestroyed")) break;
    }
    return { events, mirrorAlive: mirror.alive };
  }

  it("正面から撃つと弾が返ってきて自分に当たる", () => {
    const r = shootAtMirror(null); // 装甲は自機の方を向いている
    expect(r.events.has("armorReflect")).toBe(true);
    expect(r.events.has("playerHit"), "返ってきた弾で自滅する").toBe(true);
    expect(r.mirrorAlive).toBe(true);
  });

  it("装甲が向いていない側から当たれば普通に倒せる", () => {
    const r = shootAtMirror(0); // 装甲は右向き＝左にいる自機に背を向けている
    expect(r.events.has("armorReflect")).toBe(false);
    expect(r.events.has("tankDestroyed")).toBe(true);
    expect(r.mirrorAlive).toBe(false);
  });
});

// ============================================================
describe("ランサー：角で減速しない（v0.24.2）", () => {
  it("幅1の通路の角を2つ曲がっても、ほぼ道のりどおりの時間で着く", () => {
    // 以前は「次の1マス」へ 8px 手前で着いたことにして次へ曲がっていたので、
    // 車体の角が壁に掛かり、角ごとに 0.7 秒ほど壁をこすって減速していた
    const stage = makeStage([
      "##########",
      "#........#",
      "########.#",
      "#P.......#",
      "##########",
    ]);
    const e = createLancer(1.5 * T, 1.5 * T, rngHalf);
    const player = { x: 1.5 * T, y: 3.5 * T, alive: true };
    const ctx: LancerUpdateContext = {
      players: [player],
      bullets: [],
      blockers: [],
      stage,
      grace: 99, // 撃たせず動きだけを見る
      rng: rngHalf,
    };
    let seconds = 0;
    while (!hasLineOfSight(stage, e.x, e.y, player.x, player.y) && seconds < 20) {
      updateLancer(e, 1 / 60, ctx);
      seconds += 1 / 60;
    }
    // 射線が通るのは下の通路へ降りきる手前。そこまでの道のりは 右へ7マス＋下へ約1.5マス
    const ideal = (8.5 * T) / BALANCE.LANCER.SPEED;
    expect(seconds).toBeGreaterThan(ideal * 0.9);
    expect(seconds).toBeLessThan(ideal * 1.15);
  });
});
