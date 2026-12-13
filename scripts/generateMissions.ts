/**
 * 拡張ミッション M17〜M50 の生成ツール（開発時のみ実行。ゲーム本体からは import しない）。
 *
 * 手作業では担保しきれない量のステージを、**全条件を機械検証したうえで**生成する。
 * 出力先は src/stages/missionsGen.ts（静的データとしてコミットし、実行時に生成はしない）。
 *
 * 生成物が満たす条件（すべて自動検証。1つでも欠ければ作り直す）：
 *   1. 25×17・外周は全て `#`
 *   2. `P` がちょうど1つ／`P` の隣に床がある（2P の出現位置）
 *   3. 開幕時、P と 2P の位置から全敵への**直接射線が通らない**（開幕即死の防止）
 *   4. 敵E・敵G（跳弾狙撃を常時使用）は、開幕時に P・2P への**外周壁1回反射の射線も持たない**
 *   5. プレイヤーが到達できる全マスから見て、**各敵に攻撃手段がある**（直射または跳弾）
 *   6. 敵E・敵G に対して**安全に立てるマスが1割以上**残っている（逃げ場の確保）
 *   7. プレイヤーの到達範囲が十分広い（閉じ込め防止）
 *   8. 移動する敵（B・D・F・S・L）の周囲に動ける床がある（袋小路の禁止。動かない敵は壁として数える）
 *   9. 地雷が活きる：移動する敵が1体以上／**爆破する価値のある** X が2つ以上／幅1の隘路が6マス以上
 *  10. 敵Y（ミラー）には、装甲の範囲の外に届く跳弾の位置がある
 *  11. 檻の型（cages）では、敵が1体以上、檻の中にいる
 *
 * 9〜11 の物差しは scripts/stageMetrics.ts にあり、出荷データのテストからも同じ関数で測り直す。
 *
 * 実行方法： npm run generate:missions
 * （通常の `npm test` は tests/ しか拾わないので、専用の設定 scripts/vitest.gen.config.ts で走らせる）
 */
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BALANCE } from "../src/config/balance";
import { allEnemySpawns } from "../src/core/enemyKinds";
import { hasLineOfSight } from "../src/core/los";
import { findOuterWallRicochet } from "../src/core/ricochetAim";
import { findNearbyFloor, parseStage } from "../src/core/stage";
import {
  cellKey,
  cellsOf,
  countNarrowCells,
  isCagedCell,
  isUsefulBreach,
  MIN_MOVER_AREA,
  MIN_NARROW_CELLS,
  MIN_USEFUL_X,
  mirrorFlankable,
  moverArea,
  MOVERS,
  reachableFrom,
  STATIONARY,
  type TerrainKind,
  terrainFor,
  usefulXCells,
} from "./stageMetrics";

const COLS = BALANCE.COLS;
const ROWS = BALANCE.ROWS;
const T = BALANCE.TILE;

/** 決定的な擬似乱数（同じ種なら常に同じステージが出る） */
function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Grid = string[][];

/** 内側が床・外周が壁の空盤面 */
function emptyGrid(): Grid {
  return Array.from({ length: ROWS }, (_, r) =>
    Array.from({ length: COLS }, (_, c) =>
      r === 0 || r === ROWS - 1 || c === 0 || c === COLS - 1 ? "#" : ".",
    ),
  );
}

const gridToLines = (g: Grid): string[] => g.map((row) => row.join(""));
const randInt = (rand: () => number, lo: number, hi: number): number =>
  lo + Math.floor(rand() * (hi - lo + 1));

/** 矩形ブロックを置く（内側1マスの余白は残す） */
function placeBlock(g: Grid, rand: () => number, ch: string): void {
  const w = randInt(rand, 1, 5);
  const h = randInt(rand, 1, 4);
  const c0 = randInt(rand, 2, COLS - 2 - w);
  const r0 = randInt(rand, 2, ROWS - 2 - h);
  for (let r = r0; r < r0 + h; r++) {
    for (let c = c0; c < c0 + w; c++) g[r]![c] = ch;
  }
}

/** 指定の矩形を塗る（盤面の内側にはみ出さないようクリップする） */
function fillRect(g: Grid, c0: number, r0: number, w: number, h: number, ch: string): void {
  for (let r = Math.max(1, r0); r < Math.min(ROWS - 1, r0 + h); r++) {
    for (let c = Math.max(1, c0); c < Math.min(COLS - 1, c0 + w); c++) g[r]![c] = ch;
  }
}

/**
 * 外周から伸びる1本の薄い隔壁を足す（GDD §7 v0.24.1）。
 *
 * 島や柱だけの型（open・pillars など）には「壊すと近道になる壁」がそもそも無く、
 * X を置いても飾りにしかならなかった（レビュー指摘 5）。片端が外周に付いた長い壁なら、
 * 向こう側へ行くには先端まで回るしかないので、根元寄りの1マスを X にすると確実に近道になる。
 */
function addPartition(g: Grid, rand: () => number): void {
  if (rand() < 0.5) {
    const len = randInt(rand, 6, 9);
    const c = randInt(rand, 4, COLS - 5);
    fillRect(g, c, rand() < 0.5 ? 1 : ROWS - 1 - len, 1, len, "#");
  } else {
    const len = randInt(rand, 9, 13); // 盤面は横長なので横向きは長めにする
    const r = randInt(rand, 4, ROWS - 5);
    fillRect(g, rand() < 0.5 ? 1 : COLS - 1 - len, r, len, 1, "#");
  }
}

/**
 * 地形の型（GDD §7 v0.24）。
 *
 * v0.23 までは「ランダムな矩形ブロックを4〜8個置く」だけだったため、
 * 34面が全部同じ顔になっていた（オーナー指摘「ステージが単調」）。
 * 面ごとに型を選び、その型に沿って地形を組み立てる。
 *
 * どの型も**通路の幅を1タイル以上**確保する。生成後の検証（到達範囲・攻撃手段・
 * 安全地帯・移動域）は型によらず全て通すので、型が増えても保証は変わらない。
 * 型の一覧と巡回順は scripts/stageMetrics.ts（テストからも参照するため）。
 *
 * ここで作るのは恒久壁と穴だけ。檻と破壊可能壁 X は、置く位置に条件があるので後段で足す。
 */
function buildTerrainOf(kind: TerrainKind, rand: () => number): Grid {
  const g = emptyGrid();
  switch (kind) {
    case "open": {
      // 従来の形。まばらな島を置くだけ
      for (let i = 0; i < randInt(rand, 4, 7); i++) placeBlock(g, rand, "#");
      addPartition(g, rand);
      break;
    }
    case "corridor": {
      // 縦横の隔壁を等間隔に並べ、1マスずつ開けて格子状の通路にする。
      // 曲がり角が多く、**幅1の通路＝地雷が効く**
      const stepC = randInt(rand, 4, 6);
      const stepR = randInt(rand, 4, 5);
      for (let c = 2 + randInt(rand, 0, 1); c < COLS - 2; c += stepC) {
        fillRect(g, c, 1, 1, ROWS - 2, "#");
        const gap = randInt(rand, 1, ROWS - 3); // 通り抜けの穴を2つ開ける
        const gap2 = randInt(rand, 1, ROWS - 3);
        g[gap]![c] = ".";
        g[gap2]![c] = ".";
      }
      for (let r = 2 + randInt(rand, 0, 1); r < ROWS - 2; r += stepR) {
        fillRect(g, 1, r, COLS - 2, 1, "#");
        g[r]![randInt(rand, 1, COLS - 2)] = ".";
        g[r]![randInt(rand, 1, COLS - 2)] = ".";
      }
      break;
    }
    case "rooms": {
      // 十字の隔壁で4部屋に分け、各壁に1つずつ出入口を開ける。
      // **出入口が必ず幅1の隘路になる＝地雷が最も効く型**
      const midC = Math.floor(COLS / 2) + randInt(rand, -2, 2);
      const midR = Math.floor(ROWS / 2) + randInt(rand, -1, 1);
      fillRect(g, midC, 1, 1, ROWS - 2, "#");
      fillRect(g, 1, midR, COLS - 2, 1, "#");
      g[randInt(rand, 1, midR - 1)]![midC] = "."; // 上半分の出入口
      g[randInt(rand, midR + 1, ROWS - 2)]![midC] = "."; // 下半分の出入口
      g[midR]![randInt(rand, 1, midC - 1)] = "."; // 左半分の出入口
      g[midR]![randInt(rand, midC + 1, COLS - 2)] = "."; // 右半分の出入口
      // 各部屋の中にも遮蔽物を置く。何も無いと部屋がただの広場になり、
      // 隘路が出入口の4マスしか無くなって「地雷が活きる」条件を満たせない
      for (let i = 0; i < randInt(rand, 3, 5); i++) placeBlock(g, rand, "#");
      break;
    }
    case "pillars": {
      // 1×1 の柱を散らす。直射がほとんど通らず**跳弾の宝庫**になる
      const stepC = randInt(rand, 3, 4);
      const stepR = randInt(rand, 3, 4);
      for (let r = 2; r < ROWS - 2; r += stepR) {
        for (let c = 2; c < COLS - 2; c += stepC) {
          if (rand() < 0.8) g[r]![c] = "#";
        }
      }
      addPartition(g, rand);
      break;
    }
    case "fortress": {
      // 中央に壁で囲った小部屋。四方に1マスずつ入口を開ける。
      // 中に置かれた敵は跳弾でしか狙えない
      const w = randInt(rand, 6, 9);
      const h = randInt(rand, 4, 5);
      const c0 = Math.floor((COLS - w) / 2);
      const r0 = Math.floor((ROWS - h) / 2);
      fillRect(g, c0, r0, w, 1, "#");
      fillRect(g, c0, r0 + h - 1, w, 1, "#");
      fillRect(g, c0, r0, 1, h, "#");
      fillRect(g, c0 + w - 1, r0, 1, h, "#");
      g[r0]![c0 + randInt(rand, 1, w - 2)] = ".";
      g[r0 + h - 1]![c0 + randInt(rand, 1, w - 2)] = ".";
      g[r0 + randInt(rand, 1, h - 2)]![c0] = ".";
      g[r0 + randInt(rand, 1, h - 2)]![c0 + w - 1] = ".";
      for (let i = 0; i < randInt(rand, 2, 3); i++) placeBlock(g, rand, "#");
      addPartition(g, rand);
      break;
    }
    case "serpentine": {
      // 左右交互に伸びる長い隔壁。一本道を押し上げていく形になる
      const stepR = randInt(rand, 3, 4);
      let fromLeft = rand() < 0.5;
      for (let r = 2 + randInt(rand, 0, 1); r < ROWS - 2; r += stepR) {
        const len = randInt(rand, COLS - 8, COLS - 5);
        if (fromLeft) fillRect(g, 1, r, len, 1, "#");
        else fillRect(g, COLS - 1 - len, r, len, 1, "#");
        fromLeft = !fromLeft;
      }
      break;
    }
    case "moat": {
      // 穴 H の帯で盤面を分断する（戦車は渡れず弾だけが通る）。撃ち合い専用の間合い
      const vertical = rand() < 0.5;
      if (vertical) {
        const c = Math.floor(COLS / 2) + randInt(rand, -3, 3);
        fillRect(g, c, 1, 1, ROWS - 2, "H");
        fillRect(g, c, randInt(rand, 1, ROWS - 4), 1, 2, "."); // 1箇所だけ渡れる
      } else {
        const r = Math.floor(ROWS / 2) + randInt(rand, -2, 2);
        fillRect(g, 1, r, COLS - 2, 1, "H");
        fillRect(g, randInt(rand, 1, COLS - 4), r, 2, 1, ".");
      }
      for (let i = 0; i < randInt(rand, 3, 5); i++) placeBlock(g, rand, "#");
      addPartition(g, rand);
      break;
    }
    case "cages": {
      // 土台は島と隔壁だけ。檻そのものは、中に入れる敵の数が決まってから placeCages で置く
      for (let i = 0; i < randInt(rand, 2, 4); i++) placeBlock(g, rand, "#");
      addPartition(g, rand);
      break;
    }
  }
  return g;
}

/** 檻の大きさ（3×3 の壁の輪。中央の1マスだけが床） */
const CAGE_SIZE = 3;
/** 檻どうしの中心の最小間隔 [マス]（輪＋出入口の外の1マスが重ならない距離） */
const CAGE_SPACING = 5;
/** 檻1つあたりの置き直し回数 */
const CAGE_TRIES = 30;

/**
 * 檻を置く（GDD §7 v0.24.1）。戻り値は檻の中央マス（敵を入れる場所）。置けなければ null。
 *
 * v0.24 の檻は四方を完全に閉じていたため、中に敵を入れると弾が一切届かず
 * 「全敵に攻撃手段がある」の検証で必ず落ちた。結果、採用された盤面の檻は全部空だった
 * （レビュー指摘 4）。そこで**出入口を1マスだけ**開ける。
 *
 * 出入口は**いちばん近い外周壁の側**に向け、そこから外周までの床を空ける。
 * こうすると中の敵は盤面の中央からは見えず、狙うには
 *   - 外周沿いの通り道に出て正面から撃ち合う（敵の射線に身を晒す）
 *   - 外周壁に弾を当てて、出入口へ跳ね返す
 * のどちらかになる＝このゲームの題材（跳弾）がそのまま攻略法になる。
 */
function placeCages(g: Grid, rand: () => number, count: number): [number, number][] | null {
  const centers: [number, number][] = [];
  const lanes: [number, number][][] = [];
  const half = Math.floor(CAGE_SIZE / 2);
  for (let i = 0; i < count; i++) {
    for (let attempt = 0; attempt < CAGE_TRIES; attempt++) {
      const cc = randInt(rand, 2 + half, COLS - 3 - half);
      const cr = randInt(rand, 2 + half, ROWS - 3 - half);
      const apart = centers.every(
        ([oc, or]) => Math.max(Math.abs(cc - oc), Math.abs(cr - or)) >= CAGE_SPACING,
      );
      if (!apart) continue;
      fillRect(g, cc - half, cr - half, CAGE_SIZE, CAGE_SIZE, "#");
      g[cr]![cc] = ".";
      // 出入口：最寄りの外周壁へ向け、外周の手前まで床にする
      const toWall: [number, number, number][] = [
        [cc, -1, 0], // 左の外周までの距離
        [COLS - 1 - cc, 1, 0],
        [cr, 0, -1],
        [ROWS - 1 - cr, 0, 1],
      ];
      const [dist, dc, dr] = toWall.reduce((best, cur) => (cur[0] < best[0] ? cur : best));
      const lane: [number, number][] = [];
      for (let k = 1; k < dist; k++) lane.push([cc + dc * k, cr + dr * k]);
      for (const [c, r] of lane) g[r]![c] = ".";
      centers.push([cc, cr]);
      lanes.push(lane);
      break;
    }
  }
  // 後から置いた檻が、先に置いた檻の輪や通り道を壊していないか確かめる（壊れていたら作り直し）
  const intact =
    centers.length === count &&
    centers.every(([c, r]) => isCagedCell(g, c, r)) &&
    lanes.every((lane) => lane.every(([c, r]) => g[r]![c] === "."));
  return intact ? centers : null;
}

/** X どうしの最小間隔 [マス]（隣り合わせに置くと1発の爆風で両方消えて、1か所分の意味しか無い） */
const X_SPACING = 3;

/**
 * 破壊可能壁 X を置く（GDD §7 v0.24.1）。置けた数を返す。
 *
 * v0.24 は「壁マスから無作為に2〜4個」だったので、厚い壁の内側や、すぐ横を回れる島に入った
 * X が4割あった（壊しても何も変わらない。レビュー指摘 5）。
 * ここでは**壊すと近道になる／行き止まりが開通する**壁マスだけを候補にする（isUsefulBreach）。
 */
function placeUsefulX(g: Grid, rand: () => number, reach: Set<string>): number {
  const candidates = cellsOf(g, "#").filter(([c, r]) => isUsefulBreach(g, c, r, reach));
  const want = randInt(rand, MIN_USEFUL_X, MIN_USEFUL_X + 2);
  const placed: [number, number][] = [];
  while (placed.length < want && candidates.length > 0) {
    const [c, r] = candidates.splice(randInt(rand, 0, candidates.length - 1), 1)[0]!;
    const apart = placed.every(
      ([oc, or]) => Math.max(Math.abs(c - oc), Math.abs(r - or)) >= X_SPACING,
    );
    if (!apart) continue;
    g[r]![c] = "X";
    placed.push([c, r]);
  }
  return placed.length;
}

/**
 * 左右対称にしてよい型（GDD §7 v0.24）。
 *
 * 回廊・四部屋・要塞・堀は「隔壁に開けた1マスの出入口」で通行を成立させているので、
 * 左半分を右へ写すと**右側の出入口が塞がってしまう**（実際に、生成した回廊の1行が
 * 丸ごと壁になって上部が孤立した）。出入口に依存しない型だけ対称化する。
 */
const SYMMETRIC_OK: readonly TerrainKind[] = ["open", "pillars", "cages"];

/** 盤面の地形（恒久壁と穴）を作る（型に沿って組み立て、許される型だけ左右対称にする） */
function buildTerrain(kind: TerrainKind, rand: () => number, symmetric: boolean): Grid {
  const g = buildTerrainOf(kind, rand);
  if (symmetric && SYMMETRIC_OK.includes(kind)) {
    for (let r = 1; r < ROWS - 1; r++) {
      for (let c = 1; c < Math.floor(COLS / 2); c++) g[r]![COLS - 1 - c] = g[r]![c]!;
    }
  }
  return g;
}

/** 床タイルの一覧 */
function floorTiles(g: Grid): [number, number][] {
  const out: [number, number][] = [];
  for (let r = 1; r < ROWS - 1; r++) {
    for (let c = 1; c < COLS - 1; c++) if (g[r]![c] === ".") out.push([c, r]);
  }
  return out;
}

const center = (c: number, r: number) => ({ x: c * T + T / 2, y: r * T + T / 2 });

/** 生成した盤面が全条件を満たすか検証する */
function validate(g: Grid, kinds: string[], terrain: TerrainKind): boolean {
  const lines = gridToLines(g);
  let stage: ReturnType<typeof parseStage>;
  try {
    stage = parseStage(lines);
  } catch {
    return false;
  }
  const p1 = stage.playerSpawn;
  const p2 = findNearbyFloor(stage, p1);
  if (p2.x === p1.x && p2.y === p1.y) return false; // 2P の出現位置がない

  const enemies = allEnemySpawns(stage.spawns);
  if (enemies.length !== kinds.length) return false;

  // 開幕：全敵への直接射線が通らない
  for (const e of enemies) {
    for (const p of [p1, p2]) if (hasLineOfSight(stage, p.x, p.y, e.x, e.y)) return false;
  }
  // 開幕：E・G は反射射線も持たない
  const alwaysRicochet = [...stage.spawns.reflector, ...stage.spawns.prism];
  for (const e of alwaysRicochet) {
    for (const p of [p1, p2]) if (findOuterWallRicochet(stage, e.x, e.y, p.x, p.y)) return false;
  }

  // プレイヤーの到達範囲
  const reach = reachableFrom(g, Math.floor(p1.x / T), Math.floor(p1.y / T));
  if (reach.size < 110) return false; // 閉じ込め防止
  const reachPts = [...reach].map((k) => {
    const [c, r] = k.split(",").map(Number);
    return center(c!, r!);
  });

  // 各敵に攻撃手段があるか／E・G には逃げ場が残っているか
  for (const e of enemies) {
    const canHit = reachPts.some(
      (p) => hasLineOfSight(stage, p.x, p.y, e.x, e.y) || findOuterWallRicochet(stage, p.x, p.y, e.x, e.y),
    );
    if (!canHit) return false;
  }
  for (const e of alwaysRicochet) {
    const safe = reachPts.filter(
      (p) => !hasLineOfSight(stage, e.x, e.y, p.x, p.y) && !findOuterWallRicochet(stage, e.x, e.y, p.x, p.y),
    ).length;
    if (safe < reachPts.length * 0.1) return false; // 逃げ場が1割未満なら没
  }

  // 敵S「シールダー」は正面からの直射では絶対に倒せないため、
  // **跳弾で当てられる位置が必ず存在すること**を必須条件にする（GDD §6 v0.14）
  for (const e of stage.spawns.shielder) {
    const canRicochet = reachPts.some((p) => findOuterWallRicochet(stage, p.x, p.y, e.x, e.y));
    if (!canRicochet) return false;
  }

  // 敵Y「ミラー」は正面からの直射が返ってくる。装甲はプレイヤーの方を向くので、
  // **装甲の範囲の外に着弾する跳弾**が撃てる位置を必須にする（GDD §7 v0.24.1）。
  // v0.24 の検証は「跳弾が届くか」しか見ておらず、届いた弾が正面に当たる配置でも通していた
  for (const e of stage.spawns.mirror) {
    if (!mirrorFlankable(stage, e, reachPts)) return false;
  }

  // 移動する敵（B・D・F・S・L）は動ける床の広がりが必要
  const movers = [
    ...stage.spawns.rover,
    ...stage.spawns.minelayer,
    ...stage.spawns.chaser,
    ...stage.spawns.shielder,
    ...stage.spawns.lancer,
  ];
  for (const m of movers) {
    // 動かない敵のいるマスは壁として測る（出入口に居座られると奥の敵が出られない。GDD §7 v0.24.2）
    if (moverArea(g, Math.floor(m.x / T), Math.floor(m.y / T)) < MIN_MOVER_AREA) return false;
  }

  // --- 地雷が活きる条件（GDD §7 v0.24） ---
  // 1. 移動する敵が1体以上（置いた地雷を踏む相手がいなければ接近起爆は死に機能）
  if (movers.length === 0) return false;
  // 2. **爆破する価値のある** X が2箇所以上（数だけ数えると飾りの X でも通ってしまう）
  if (usefulXCells(g, reach).length < MIN_USEFUL_X) return false;
  // 3. 幅1の隘路が一定数ある（敵が必ず通る場所＝地雷を置く価値のある地形）
  if (countNarrowCells(g, reach) < MIN_NARROW_CELLS) return false;

  // --- 檻の型は、檻の中に敵が1体以上いること（GDD §7 v0.24.1） ---
  if (terrain === "cages") {
    const caged = enemies.filter((e) => isCagedCell(g, Math.floor(e.x / T), Math.floor(e.y / T)));
    if (caged.length === 0) return false;
  }
  return true;
}

/** ミッション番号に応じた敵構成（難易度曲線） */
function compositionFor(n: number): string[] {
  const ALL = ["A", "B", "C", "D", "E", "F", "G", "S", "V", "M", "T", "L", "Y"];
  const pools: [number, string[]][] = [
    [22, ["A", "B", "C", "D"]], // M17-22：既知の4種で3体
    [26, ["A", "B", "C", "D", "E", "F", "V", "M"]], // M23-26：E/F・V/M が混ざる4体
    [30, ["A", "B", "C", "D", "E", "F", "V", "M", "T", "L"]], // M27-30：新種 T/L のお披露目
    [40, ALL], // M31-40：全13種から5体
    [49, ALL], // M41-49：6体
  ];
  const count = n <= 22 ? 3 : n <= 30 ? 4 : n <= 40 ? 5 : 6;
  if (n === 50) return ALL; // 最終面は全13種が1体ずつ
  const pool = pools.find(([hi]) => n <= hi)![1];
  const rand = rng(n * 7919);
  // 種類が偏らないよう、プールを一巡させてから残りを埋める
  const shuffled = [...pool].sort(() => rand() - 0.5);
  const out: string[] = [];
  for (let i = 0; i < count; i++) out.push(shuffled[i % shuffled.length]!);
  // 移動する敵が1体も入らなかったら1枠を差し替える（地雷が死に機能にならないように）
  if (!out.some((k) => MOVERS.includes(k))) {
    const candidates = pool.filter((k) => MOVERS.includes(k));
    if (candidates.length > 0) out[out.length - 1] = candidates[randInt(rand, 0, candidates.length - 1)]!;
  }
  // 檻の型は、檻に入れる「動かない敵」が1体は要る（先頭の枠を差し替える。末尾は上の移動枠なので触らない）
  if (terrainFor(n) === "cages" && !out.some((k) => STATIONARY.includes(k))) {
    const candidates = pool.filter((k) => STATIONARY.includes(k));
    if (candidates.length > 0) out[0] = candidates[randInt(rand, 0, candidates.length - 1)]!;
  }
  return out;
}

/** 檻の数の上限（盤面が檻だらけにならないように） */
const MAX_CAGES = 3;
/** 自機と敵の最小距離 [マス] */
const MIN_ENEMY_DIST = 7;
/** 敵どうしの最小距離 [マス] */
const MIN_ENEMY_SPACING = 3;
/** 盤面に必要な床の数（狭すぎる盤面は捨てる） */
const MIN_FLOOR_TILES = 140;
/** 1ミッションあたりの試行回数の上限 */
const MAX_ATTEMPTS = 4000;

/** 1ミッションを生成する（地形の型は番号で決まる。条件を満たすまで種を変えて試行） */
function generateMission(n: number): { name: string; grid: string[] } | null {
  const kinds = compositionFor(n);
  const terrain = terrainFor(n);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const rand = rng(n * 100003 + attempt);
    const g = buildTerrain(terrain, rand, rand() < 0.3);

    // 檻の型：動かない敵の数だけ檻を作り、先にその中へ入れる（空の檻を作らない）
    const rest = [...kinds];
    const placed: [number, number][] = [];
    if (terrain === "cages") {
      const stationary = kinds.filter((k) => STATIONARY.includes(k));
      const cages = placeCages(g, rand, Math.min(MAX_CAGES, stationary.length));
      if (!cages) continue;
      for (const [i, [c, r]] of cages.entries()) {
        g[r]![c] = stationary[i]!;
        rest.splice(rest.indexOf(stationary[i]!), 1);
        placed.push([c, r]);
      }
    }

    const spots = floorTiles(g);
    if (spots.length < MIN_FLOOR_TILES) continue;

    // 自機は、すでに置いた敵（檻の中）から十分離れた床に置く
    const pSpots = spots.filter(([c, r]) =>
      placed.every(([oc, or]) => Math.hypot(c - oc, r - or) >= MIN_ENEMY_DIST),
    );
    if (pSpots.length === 0) continue;
    const [pc, pr] = pSpots[randInt(rand, 0, pSpots.length - 1)]!;
    g[pr]![pc] = "P";
    placed.push([pc, pr]);
    let ok = true;
    for (const kind of rest) {
      const candidates = spots.filter(([c, r]) => {
        if (g[r]![c] !== ".") return false;
        const far = Math.hypot(c - pc, r - pr) >= MIN_ENEMY_DIST; // 自機から十分離す
        const spaced = placed.every(([oc, or]) => Math.hypot(c - oc, r - or) >= MIN_ENEMY_SPACING);
        return far && spaced;
      });
      if (candidates.length === 0) {
        ok = false;
        break;
      }
      const [c, r] = candidates[randInt(rand, 0, candidates.length - 1)]!;
      g[r]![c] = kind;
      placed.push([c, r]);
    }
    if (!ok) continue;

    // 破壊可能壁 X は最後に置く（自機の位置が決まらないと「近道になるか」が測れない）
    const reach = reachableFrom(g, pc, pr);
    if (!reach.has(cellKey(pc, pr)) || placeUsefulX(g, rand, reach) < MIN_USEFUL_X) continue;
    if (!validate(g, kinds, terrain)) continue;
    return { name: `M${n}: 第${n}層`, grid: gridToLines(g) };
  }
  return null;
}

describe("拡張ミッションの生成", () => {
  it("M17〜M50 を生成して src/stages/missionsGen.ts に書き出す", () => {
    const missions: { name: string; grid: string[] }[] = [];
    const failed: number[] = [];
    for (let n = 17; n <= 50; n++) {
      const m = generateMission(n);
      if (m) missions.push(m);
      else failed.push(n);
    }
    console.log(`生成成功 ${missions.length}/34　失敗: ${failed.join(",") || "なし"}`);
    expect(failed).toEqual([]);

    const body = missions
      .map(
        (m) =>
          `  {\n    name: ${JSON.stringify(m.name)},\n    grid: [\n${m.grid
            .map((row) => `      ${JSON.stringify(row)},`)
            .join("\n")}\n    ],\n  },`,
      )
      .join("\n");
    const out = `/**
 * 拡張ミッション M17〜M50（GDD §7 v0.13）。
 *
 * **このファイルは scripts/generateMissions.ts が生成した静的データです。手で編集しないでください。**
 * 生成時に以下をすべて機械検証済み：25×17・外周壁／P と 2P 出現位置／開幕の直接射線が全敵に対し
 * 遮蔽されていること／敵E・G は開幕の外周1回反射の射線も持たないこと／全敵に攻撃手段があること／
 * 敵E・G に対する安全地帯が到達範囲の1割以上あること／移動する敵の可動域があること／
 * 爆破する価値のある破壊可能壁が2つ以上あること／敵Y に側面から届く跳弾があること／
 * 檻の型では敵が檻の中にいること（最後の3つは tests/missionsGenMetrics.test.ts でも測り直す）。
 */
export const MISSIONS_GEN: { name: string; grid: string[] }[] = [
${body}
];
`;
    writeFileSync(new URL("../src/stages/missionsGen.ts", import.meta.url), out);
  }, 600000);
});
