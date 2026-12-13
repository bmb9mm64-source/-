/**
 * 敵L「ランサー」（突進型）のAI（GDD §6 v0.24／v0.24.1 修正）。
 *
 * 「距離を取る」が正解にならない唯一の敵。普段は寄ってくるだけだが、
 * 射線が通ると**プレイヤー方向へ高速直進**し、突進を撃ち切った直後に至近から1発撃つ。
 *
 *   APPROACH … 壁を回り込む最短の道順でプレイヤーへ寄る。砲塔を向け、通常の射撃もする
 *   WINDUP   … 突進の予備動作。止まって向きを固定する（＝ここで横へずれれば避けられる）
 *   DASH     … 予備動作で決めた向きへ 330px/s で直進。**曲がれない・撃たない**
 *   STUN     … 突進中に壁へぶつかったときの硬直。動かない・撃たない・砲塔も回らない
 *
 * 突進がプレイヤーに届いた（体当たりで止められた）ときは硬直せず、その場で締めの一撃を撃つ。
 * 「避けなかったら相手が勝手に硬直する」では突進の意味が無くなるため。
 *
 * 対処法は「突進の線から横へ1歩ずれる」こと。避けると壁に激突して硬直するので、
 * そこが反撃の窓になる。離れるほど助走が伸びて突進が速く届くため、
 * 距離を取るだけでは解決しない。
 *
 * v0.24.1 で直した3点（レビュー指摘）：
 *   1. 締めの一撃を通常射撃のタイマーから切り離した。同じタイマーを使っていたため、
 *      通常射撃のたびに約3.5秒へ戻され、締めの時点でほぼ必ず残っていた（43回中3回しか出なかった）
 *   2. 突進は**射線が通っているときだけ**始める。射線が無いまま突進して壁に激突し続けていた
 *   3. 普段の移動を「プレイヤーへ一直線」から**経路探索**（pathfind.ts。マス目の上で最短の道順を
 *      求める）に変えた。一直線だと壁の多い面で張り付いたまま動けなかった。
 *      敵F の「周辺の床タイルを目標に選び、行き詰まったら引き直す」方式も試したが、
 *      目標が壁の向こうにある限り何度引き直しても越えられなかった
 *
 * Phaser 非依存の純粋 TS。乱数は Rng を注入してテスト可能にする。
 */
import { BALANCE } from "../config/balance";
import {
  type Bullet,
  LANCER_BULLET_CFG,
  liveBulletCount,
  scaleBulletSpeed,
  spawnBullet,
} from "./bullet";
import { type DifficultyMods, NORMAL_MODS } from "./difficulty";
import {
  createEnemyBody,
  type PathState,
  rollFireInterval,
  stepAlongPath,
  tryEnemyFire,
} from "./enemyAi";
import { type Rng, rotateToward } from "./mathUtils";
import type { ParsedStage } from "./stage";
import { moveTank, type TankBlocker } from "./tank";
import { nearestAlive, selectTarget, type TargetInfo } from "./targeting";

/** ランサーの状態名 */
export type LancerFsmState = "APPROACH" | "WINDUP" | "DASH" | "STUN";

/** ランサー戦車 */
export interface LancerTank extends PathState {
  kind: "lancer";
  state: LancerFsmState;
  fireTimer: number; // 通常射撃の残り時間 [s]
  dashTimer: number; // 次の突進までの残り時間 [s]（APPROACH 中に減る。0 になっても射線が通るまで待つ）
  windupLeft: number; // 予備動作の残り時間 [s]（WINDUP 中に減る）
  dashLeft: number; // 突進の残り時間 [s]（DASH 中に減る）
  dashAngle: number; // 突進の向き [rad]（開始時に固定＝途中で曲がれない）
  stunLeft: number; // 硬直の残り時間 [s]
}

/** 次回突進までの間隔（平均±ゆらぎ）を引く */
export function lancerNextDashInterval(rng: Rng): number {
  const c = BALANCE.LANCER;
  return c.DASH_INTERVAL_MEAN + (rng() * 2 - 1) * c.DASH_INTERVAL_VAR;
}

/** ランサーを生成する（初期は下向き・APPROACH から始まる。目標は自位置＝初回更新で引き直される） */
export function createLancer(
  x: number,
  y: number,
  rng: Rng,
  mods: DifficultyMods = NORMAL_MODS,
): LancerTank {
  return {
    ...createEnemyBody("lancer", x, y, BALANCE.LANCER),
    kind: "lancer",
    state: "APPROACH",
    fireTimer: rollFireInterval(rng, BALANCE.LANCER, mods.fireIntervalMult),
    dashTimer: lancerNextDashInterval(rng),
    windupLeft: 0,
    dashLeft: 0,
    dashAngle: 0,
    stunLeft: 0,
    target: { x, y },
    goal: { x, y },
    retargetTimer: 0,
    stuckTimer: 0,
  };
}

/** updateLancer に渡す周辺情報 */
export interface LancerUpdateContext {
  players: readonly TargetInfo[];
  bullets: Bullet[];
  blockers: readonly TankBlocker[];
  stage: ParsedStage;
  grace: number;
  rng: Rng;
  mods?: DifficultyMods;
}

/**
 * 突進の締めの一撃（GDD §6）。**通常射撃のタイマーを見ない**のが要点で、
 * 条件は「グレース明け・射線あり・同時発射数に空きあり」だけ。
 * 撃ったら通常射撃のタイマーを引き直す（締めの直後に通常の1発が重ならないように）。
 */
function fireDashShot(
  e: LancerTank,
  ctx: LancerUpdateContext,
  aimAngle: number,
  hasLos: boolean,
  mods: DifficultyMods,
): void {
  const c = BALANCE.LANCER;
  if (ctx.grace > 0 || !hasLos) return;
  if (liveBulletCount(ctx.bullets, e) >= c.MAX_BULLETS) return;
  e.turretAngle = aimAngle; // 至近なので砲塔は向け直してから撃つ
  spawnBullet(
    ctx.bullets,
    e,
    e.turretAngle,
    scaleBulletSpeed(LANCER_BULLET_CFG, mods.bulletSpeedMult),
    ctx.stage,
  );
  e.fireTimer = rollFireInterval(ctx.rng, c, mods.fireIntervalMult);
}

/** ランサーの更新（1フレーム分。dt は秒） */
export function updateLancer(e: LancerTank, dt: number, ctx: LancerUpdateContext): void {
  const c = BALANCE.LANCER;
  const mods = ctx.mods ?? NORMAL_MODS;

  // --- 硬直：何もしない（砲塔も回らない＝ここが反撃の窓） ---
  if (e.state === "STUN") {
    e.stunLeft -= dt;
    if (e.stunLeft <= 0) {
      e.stunLeft = 0;
      e.state = "APPROACH";
      e.dashTimer = lancerNextDashInterval(ctx.rng);
      e.retargetTimer = 0; // 激突した場所から動き直すため目標を引き直す
    }
    return;
  }

  const pick = selectTarget(ctx.stage, e.x, e.y, ctx.players);
  if (!pick) return; // 生存者なし（同フレーム内でリセットされる）
  const p = pick.target;
  const toPlayer = Math.atan2(p.y - e.y, p.x - e.x);

  // --- 予備動作：止まって向きを固定する。動かない・撃たない（描画側が予告線を出す） ---
  if (e.state === "WINDUP") {
    e.windupLeft -= dt;
    if (e.windupLeft <= 0) {
      e.state = "DASH";
      e.dashLeft = c.DASH_TIME;
    }
    return;
  }

  // --- 突進中：予備動作で決めた向きへ直進する。曲がれない・撃たない ---
  if (e.state === "DASH") {
    const beforeX = e.x;
    const beforeY = e.y;
    const step = c.DASH_SPEED * dt;
    moveTank(e, Math.cos(e.dashAngle) * step, Math.sin(e.dashAngle) * step, ctx.blockers, ctx.stage);
    const moved = Math.hypot(e.x - beforeX, e.y - beforeY);
    e.dashLeft -= dt;
    // ほとんど進めていない＝何かにぶつかった
    if (moved < step * c.DASH_BLOCKED_RATIO) {
      if (pick.hasLos && Math.hypot(p.x - e.x, p.y - e.y) <= c.RAM_DIST) {
        // プレイヤーに届いた：硬直せず、その場で締めの一撃（避けなかった側が損をする）
        fireDashShot(e, ctx, toPlayer, true, mods);
        e.state = "APPROACH";
        e.dashTimer = lancerNextDashInterval(ctx.rng);
        e.retargetTimer = 0;
      } else {
        // 壁（か他の戦車）に激突：硬直＝反撃の窓（GDD §6 v0.24）
        e.state = "STUN";
        e.stunLeft = c.STUN_TIME;
      }
      return;
    }
    if (e.dashLeft <= 0) {
      fireDashShot(e, ctx, toPlayer, pick.hasLos, mods);
      e.state = "APPROACH";
      e.dashTimer = lancerNextDashInterval(ctx.rng);
      e.retargetTimer = 0; // 突進で位置が大きく変わったので目標を引き直す
    }
    return;
  }

  // --- 接近：壁を回り込む最短の道順で寄りながら砲塔を向け、通常射撃もする ---
  e.turretAngle = rotateToward(e.turretAngle, toPlayer, c.TURN_SPEED * dt);
  const anchor = nearestAlive(e.x, e.y, ctx.players);
  // 射線が通っていて十分近いなら、それ以上は詰めない（密着しても突進の助走が無くなるだけ）
  const closeEnough =
    pick.hasLos && Math.hypot(p.x - e.x, p.y - e.y) <= c.APPROACH_STOP_TILES * ctx.stage.tile;
  if (anchor && !closeEnough) {
    // 目的地は標的のいまの位置。壁を回り込みながら向かい、1.0〜2.0 s ごとに位置を取り直す
    // （v0.24.2 でチェイサーと同じ stepAlongPath に揃えた。以前は「次の1マス」を目標にして直進する
    //   方式で、角を曲がるたびに車体が壁に掛かって 0.7 秒ほど減速していた）
    stepAlongPath(
      e,
      dt,
      c,
      ctx.blockers,
      ctx.stage,
      ctx.rng,
      () => ({ x: anchor.x, y: anchor.y }),
      () => false, // 標的は動くので、時間切れのたびに位置を取り直す
    );
  }
  tryEnemyFire(
    e,
    dt,
    ctx,
    toPlayer,
    pick.hasLos,
    c,
    scaleBulletSpeed(LANCER_BULLET_CFG, mods.bulletSpeedMult),
    mods.fireIntervalMult,
  );

  // --- 突進の開始 ---
  // グレース中は突進しない（開幕即突進で理不尽にしない）。
  // 間隔を消化しても**射線が通るまで待つ**（壁へ向かって突進しても激突して硬直するだけ）
  if (ctx.grace > 0) return;
  e.dashTimer = Math.max(0, e.dashTimer - dt);
  if (e.dashTimer <= 0 && pick.hasLos) {
    e.state = "WINDUP";
    e.windupLeft = c.WINDUP_TIME;
    e.dashAngle = toPlayer; // ここで固定＝予備動作の間に横へずれれば突進は外れる
    e.bodyAngle = toPlayer;
    e.turretAngle = toPlayer;
  }
}
