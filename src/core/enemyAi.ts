/**
 * 敵AI 10種で共通する部品（Phaser 非依存の純粋 TS）。
 *
 * 各敵モジュール（sentry / rover / …）に同じ形で書かれていた次の5つをここへ集約する。
 * 挙動は完全に不変で、**乱数（Rng）の消費順序も元の実装と同一**（回帰テストの前提）。
 *   1. 発射間隔の抽選            … rollFireInterval
 *   2. 敵戦車の共通初期状態      … createEnemyBody
 *   3. 照準ブレの引き直し        … rollAimJitter
 *   4. 発射判定＋発射            … tryEnemyFire
 *   5. 目標へ直進する移動        … stepToTarget（徘徊・追跡で共用）
 *   6. プレイヤー弾からの回避    … tryStartDodge / stepDodge
 *
 * 調整値（BALANCE.SENTRY など）はそのまま渡せるよう、必要なキーだけを要求する
 * 構造的な型で受ける（CLAUDE.md「調整値は balance.ts に集約」を崩さないため）。
 */
import { BALANCE } from "../config/balance";
import type { Bullet, BulletSpawnConfig } from "./bullet";
import { liveBulletCount, spawnBullet } from "./bullet";
import { angleDiff, randRange, type Rng, rotateToward } from "./mathUtils";
import { nextWaypoint } from "./pathfind";
import type { ParsedStage } from "./stage";
import { moveTank, type TankBlocker, tanksOverlap } from "./tank";
import type { TargetInfo } from "./targeting";
import type { TankBody, Vec2 } from "./types";

// --- 1. 発射間隔 ----------------------------------------------------------

/** 「平均±ゆらぎ」の間隔を持つ調整値 */
export interface IntervalConfig {
  FIRE_INTERVAL_MEAN: number;
  FIRE_INTERVAL_VAR: number;
}

/**
 * 次回発射間隔（平均±ゆらぎ）×難易度倍率 を引く（GDD §8.3：EASY×1.4／HARD×0.75）。
 * 敵10種すべてがこの式を使う。
 */
export function rollFireInterval(rng: Rng, cfg: IntervalConfig, intervalMult = 1): number {
  return (
    (cfg.FIRE_INTERVAL_MEAN + randRange(rng, -cfg.FIRE_INTERVAL_VAR, cfg.FIRE_INTERVAL_VAR)) *
    intervalMult
  );
}

// --- 2. 共通初期状態 ------------------------------------------------------

/** 車体サイズを持つ調整値 */
export interface BodyConfig {
  SIZE: number;
  RADIUS: number;
}

/**
 * 敵戦車の共通初期状態（車体・砲塔とも初期は下向き＝GDD の既定）。
 * 各 create* はこれを展開してから固有のタイマー・状態を足す。
 */
export function createEnemyBody<K extends string>(
  kind: K,
  x: number,
  y: number,
  cfg: BodyConfig,
): TankBody & { kind: K } {
  return {
    kind,
    x,
    y,
    bodyAngle: Math.PI / 2, // 車体の向き（固定砲台では見た目のみ）
    turretAngle: Math.PI / 2,
    half: cfg.SIZE / 2,
    radius: cfg.RADIUS,
    alive: true,
  };
}

// --- 3. 照準ブレ ----------------------------------------------------------

/** 照準ブレの調整値（持たない敵＝精密照準は cfg ごと渡さない） */
export interface JitterConfig {
  JITTER_MAX: number;
  JITTER_INTERVAL_MIN: number;
  JITTER_INTERVAL_MAX: number;
}

/** 照準ブレを持つ敵の状態 */
export interface JitterState {
  jitter: number; // 現在の照準ブレ [rad]
  jitterTimer: number; // 引き直しまでの残り時間 [s]
}

/** 引き直し時間が来ていればブレ量を引き直す（rng を2回消費：ブレ量→次回間隔） */
export function rollAimJitter(e: JitterState, dt: number, cfg: JitterConfig, rng: Rng): void {
  e.jitterTimer -= dt;
  if (e.jitterTimer <= 0) {
    e.jitter = randRange(rng, -cfg.JITTER_MAX, cfg.JITTER_MAX);
    e.jitterTimer = randRange(rng, cfg.JITTER_INTERVAL_MIN, cfg.JITTER_INTERVAL_MAX);
  }
}

// --- 4. 発射判定 ----------------------------------------------------------

/** 発射判定の調整値 */
export interface FireConfig extends IntervalConfig {
  MAX_BULLETS: number; // 同時発射数上限
  FIRE_ANGLE_TOL: number; // 発射許可の照準許容角 [rad]
}

/** 発射タイマーを持つ敵の状態 */
export interface FireState extends TankBody {
  fireTimer: number; // 次に撃てるまでの残り時間 [s]
}

/** tryEnemyFire が参照する周辺情報（各敵の UpdateContext がそのまま渡せる形） */
export interface FireContext {
  bullets: Bullet[];
  stage: ParsedStage;
  grace: number; // 開幕グレースの残り時間 [s]（>0 の間は撃たない）
  rng: Rng;
}

/**
 * 移動型の敵に共通する「発射判定＋発射」（GDD §6）。
 * 条件：開幕グレース明け・発射間隔消化・同時発射数に空きあり・標的への射線あり・
 *       砲塔が狙い方向 ±FIRE_ANGLE_TOL 以内。撃てば次回間隔を引き直して true を返す。
 */
export function tryEnemyFire(
  e: FireState,
  dt: number,
  ctx: FireContext,
  aimAngle: number,
  hasLos: boolean,
  cfg: FireConfig,
  bulletCfg: BulletSpawnConfig,
  intervalMult: number,
): boolean {
  e.fireTimer -= dt;
  if (e.fireTimer < 0) e.fireTimer = 0;
  const ready =
    ctx.grace <= 0 &&
    e.fireTimer <= 0 &&
    liveBulletCount(ctx.bullets, e) < cfg.MAX_BULLETS &&
    hasLos &&
    Math.abs(angleDiff(aimAngle, e.turretAngle)) < cfg.FIRE_ANGLE_TOL;
  if (!ready) return false;
  spawnBullet(ctx.bullets, e, e.turretAngle, bulletCfg, ctx.stage);
  e.fireTimer = rollFireInterval(ctx.rng, cfg, intervalMult);
  return true;
}

// --- 5. 目標へ直進する移動（徘徊・追跡で共用） ------------------------------

/** 目標追従移動の調整値 */
export interface MoveConfig {
  SPEED: number;
  BODY_TURN_SPEED: number;
  ARRIVE_DIST: number; // 目標到達とみなす距離 [px]
  STUCK_TIME: number; // 行き詰まりと判断するまでの時間 [s]
  RETARGET_INTERVAL_MIN: number;
  RETARGET_INTERVAL_MAX: number;
}

/** 目標追従移動を行う敵の状態 */
export interface MoveState extends TankBody {
  target: Vec2; // 現在の移動目標点（px）
  retargetTimer: number; // 目標を引き直すまでの残り時間 [s]
  stuckTimer: number; // 行き詰まり継続時間 [s]
}

/**
 * 目標点へ直進する移動（敵B・D・S 共通。敵F・L は v0.24.2 から stepAlongPath）。
 * 到達時・引き直し時間切れ・行き詰まり継続時に pickTarget() で目標を引き直す。
 * pickTarget が null を返した場合は引き直しを見送る（チェイサーで生存者がいないとき）。
 */
export function stepToTarget(
  e: MoveState,
  dt: number,
  cfg: MoveConfig,
  blockers: readonly TankBlocker[],
  stage: ParsedStage,
  rng: Rng,
  pickTarget: () => Vec2 | null,
): void {
  const retarget = (): void => {
    const next = pickTarget();
    if (!next) return;
    e.target = next;
    e.retargetTimer = randRange(rng, cfg.RETARGET_INTERVAL_MIN, cfg.RETARGET_INTERVAL_MAX);
  };

  e.retargetTimer -= dt;
  const distToTarget = Math.hypot(e.target.x - e.x, e.target.y - e.y);
  if (e.retargetTimer <= 0 || distToTarget < cfg.ARRIVE_DIST) retarget();

  // 壁・他戦車に阻まれてほとんど進めない状態が続いたら目標を引き直す
  advanceOrGiveUp(e, dt, cfg, cfg.ARRIVE_DIST, blockers, stage, () => {
    const before = e.retargetTimer;
    retarget();
    return e.retargetTimer !== before; // 引き直せたか
  });
}

/** 「ほとんど進めなかった」とみなす割合（進みたかった距離に対して） */
const BLOCKED_RATIO = 0.5;

/**
 * e.target へ1フレーム分進み、行き詰まりを数える（stepToTarget / stepAlongPath の共通部分）。
 * e.target まで arriveDist 以内なら着いたものとして動かない。進めない状態が STUCK_TIME 続いたら onStuck() を呼ぶ。onStuck が true（＝目標を変えられた）を
 * 返したときだけ計測をリセットする。
 */
function advanceOrGiveUp(
  e: MoveState,
  dt: number,
  cfg: MoveConfig,
  arriveDist: number,
  blockers: readonly TankBlocker[],
  stage: ParsedStage,
  onStuck: () => boolean,
): void {
  const dx = e.target.x - e.x;
  const dy = e.target.y - e.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= arriveDist) return;

  const step = Math.min(cfg.SPEED * dt, dist);
  const prevX = e.x;
  const prevY = e.y;
  moveTank(e, (dx / dist) * step, (dy / dist) * step, blockers, stage);
  e.bodyAngle = rotateToward(e.bodyAngle, Math.atan2(dy, dx), cfg.BODY_TURN_SPEED * dt);

  if (Math.hypot(e.x - prevX, e.y - prevY) < step * BLOCKED_RATIO) {
    e.stuckTimer += dt;
    if (e.stuckTimer >= cfg.STUCK_TIME && onStuck()) e.stuckTimer = 0;
  } else {
    e.stuckTimer = 0;
  }
}

/** 経路をたどって移動する敵の状態（target は「次の中継点」、goal が最終的な目的地） */
export interface PathState extends MoveState {
  goal: Vec2; // 目的地（px）。ここへの道順を解いて、target に次の中継点を入れる
}

/**
 * 目的地へ**壁を回り込みながら**進む移動（敵F・L。GDD §6 v0.24.2）。
 *
 * stepToTarget との違いは「目標へ一直線」ではなく道順をたどること。
 *   - 目的地（goal）は pickGoal() で決める。到達時・行き詰まり継続時に引き直す（stepToTarget と同じ）
 *   - 引き直し時間が切れたときは、**goalStillGood() が true なら目的地を変えない**。
 *     道順をたどる移動は、目的地まで何秒もかかることがある（長い壁を回り込むとき）。
 *     時間切れのたびに目的地を変えると、壁のこちら側と向こう側の目的地を行ったり来たりして
 *     いつまでも回り込めない（蛇行の面 M47 で、60秒かけても3回中2回はプレイヤーの列に入れなかった）。
 *     時間切れは「標的が動いて目的地が的外れになっていないか」を確かめる機会として使う
 *   - 進む先（target）は nextWaypoint() が返す中継点。中継点に着くたびに解き直す。
 *     中継点は**ぴったり**踏む（WAYPOINT_ARRIVE_DIST）。目的地と同じ粗さ（ARRIVE_DIST＝8px）で
 *     「着いた」ことにすると、通路の中心から数 px ずれたまま止まり、車体の角が壁に掛かって
 *     次のマスへ曲がれなくなる（車体 28px に対して通路は 32px＝余裕は片側 2px しか無い）
 *   - 目的地への道が無いとき（穴の向こうなど）は目的地へ直進する＝従来の動きに戻る。
 *     その場で目的地を引き直し続けると、道の無い面で毎フレーム乱数を消費してしまうため
 */
export function stepAlongPath(
  e: PathState,
  dt: number,
  cfg: MoveConfig,
  blockers: readonly TankBlocker[],
  stage: ParsedStage,
  rng: Rng,
  pickGoal: () => Vec2 | null,
  goalStillGood: () => boolean,
): void {
  const rollInterval = (): number =>
    randRange(rng, cfg.RETARGET_INTERVAL_MIN, cfg.RETARGET_INTERVAL_MAX);
  const steer = (): void => {
    // ほかの戦車は道をふさぐものとして解く。ただし目的地の上にいる戦車は数えない
    // （ランサーの目的地は標的そのもの。そこへ向かっているのに「ふさがれている」ことになってしまう）
    const others = blockers.filter(
      (b) => b !== e && b.alive && !tanksOverlap(e.goal.x, e.goal.y, 0, b),
    );
    e.target = nextWaypoint(stage, e.x, e.y, e.goal.x, e.goal.y, e.half, others) ?? e.goal;
  };
  const regoal = (): boolean => {
    const next = pickGoal();
    if (!next) return false;
    e.goal = next;
    e.retargetTimer = rollInterval();
    steer();
    return true;
  };

  e.retargetTimer -= dt;
  const within = (p: Vec2, d: number): boolean => Math.hypot(p.x - e.x, p.y - e.y) <= d;
  const waypointDist = BALANCE.PATH.WAYPOINT_ARRIVE_DIST;
  if (within(e.goal, cfg.ARRIVE_DIST)) {
    regoal();
  } else if (e.retargetTimer <= 0) {
    if (goalStillGood()) {
      // 目的地はそのまま。道順だけ解き直す（回避で道から外れた直後もここを通る）
      e.retargetTimer = rollInterval();
      steer();
    } else {
      regoal();
    }
  } else if (within(e.target, waypointDist)) {
    steer();
  }

  advanceOrGiveUp(e, dt, cfg, waypointDist, blockers, stage, regoal);
}

// --- 6. プレイヤー弾からの回避 --------------------------------------------

/** 回避行動の調整値 */
export interface DodgeConfig {
  SPEED: number;
  DODGE_DETECT_RADIUS: number; // プレイヤー弾の接近を検知する半径 [px]
  DODGE_TIME: number; // 回避移動の継続時間 [s]
  DODGE_COOLDOWN: number; // 回避判定のクールダウン [s]（毎フレーム抽選しない）
}

/** 回避行動を行う敵の状態 */
export interface DodgeState extends TankBody {
  dodgeTimer: number;
  dodgeDir: Vec2; // 回避方向（単位ベクトル）
  dodgeCooldown: number;
}

/** 弾がいずれかのプレイヤーの発射した弾か（参照比較。GDD §12.5：2P の弾も回避対象） */
function isPlayerBullet(b: Bullet, players: readonly TargetInfo[]): boolean {
  for (const p of players) if ((p as object) === b.owner) return true;
  return false;
}

/** 接近中のプレイヤー弾（回避のきっかけ）を探す。なければ null */
export function findThreatBullet(
  e: Vec2,
  bullets: readonly Bullet[],
  players: readonly TargetInfo[],
  detectRadius: number,
): Bullet | null {
  for (const b of bullets) {
    if (b.dead || !isPlayerBullet(b, players)) continue; // プレイヤーの弾のみ警戒（GDD §6）
    const dx = e.x - b.x;
    const dy = e.y - b.y;
    if (dx * dx + dy * dy > detectRadius * detectRadius) continue;
    if (dx * b.vx + dy * b.vy > 0) return b; // 弾がこちらへ向かっている
  }
  return null;
}

/**
 * 回避判定（敵B・F 共通。GDD §6）。クールダウンの消化もここで行う。
 * canStart が false（回避中など）ならクールダウンを進めるだけ。
 * 接近弾を見つけたら成否に関わらずクールダウンを置き、chance の抽選に当たれば
 * 弾道と垂直方向（左右ランダム）へ逃げる向きを決めて true を返す。
 */
export function tryStartDodge(
  e: DodgeState,
  dt: number,
  bullets: readonly Bullet[],
  players: readonly TargetInfo[],
  cfg: DodgeConfig,
  chance: number,
  rng: Rng,
  canStart: boolean,
): boolean {
  if (e.dodgeCooldown > 0) e.dodgeCooldown -= dt;
  if (!canStart || e.dodgeCooldown > 0) return false;
  const threat = findThreatBullet(e, bullets, players, cfg.DODGE_DETECT_RADIUS);
  if (!threat) return false;
  e.dodgeCooldown = cfg.DODGE_COOLDOWN; // 成功・失敗に関わらず判定間隔を空ける
  if (rng() >= chance) return false;
  const len = Math.hypot(threat.vx, threat.vy) || 1;
  const sign = rng() < 0.5 ? 1 : -1;
  e.dodgeDir = { x: (-threat.vy / len) * sign, y: (threat.vx / len) * sign };
  e.dodgeTimer = cfg.DODGE_TIME;
  return true;
}

/** 回避中の移動（1フレーム分）。回避時間が尽きたら true（呼び出し側が状態を戻す） */
export function stepDodge(
  e: DodgeState,
  dt: number,
  cfg: DodgeConfig,
  blockers: readonly TankBlocker[],
  stage: ParsedStage,
): boolean {
  moveTank(e, e.dodgeDir.x * cfg.SPEED * dt, e.dodgeDir.y * cfg.SPEED * dt, blockers, stage);
  e.dodgeTimer -= dt;
  return e.dodgeTimer <= 0;
}
