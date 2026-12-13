/**
 * 出荷している M17〜M50 を、生成器と同じ物差し（scripts/stageMetrics.ts）で測り直す（GDD §7 v0.24.1）。
 *
 * 生成器の中の検証は「生成のときに通ったはず」という保証でしかなく、v0.24 では
 * 物差しそのものが甘かった（X は数だけ・檻は空でも通る・ミラーは跳弾が届けば通る）。
 * ここでは**コミットされたデータそのもの**を測るので、物差しを緩めたり、データを手で直したりすると落ちる。
 */
import { describe, expect, it } from "vitest";
import {
  cellsOf,
  countNarrowCells,
  FIRST_GENERATED_MISSION,
  isCagedCell,
  isUsefulBreach,
  MIN_MOVER_AREA,
  MIN_NARROW_CELLS,
  MIN_USEFUL_X,
  mirrorFlankable,
  moverArea,
  MOVERS,
  reachableFrom,
  TERRAIN_CYCLE,
  terrainFor,
  usefulXCells,
} from "../scripts/stageMetrics";
import { BALANCE } from "../src/config/balance";
import { allEnemySpawns } from "../src/core/enemyKinds";
import { parseStage } from "../src/core/stage";
import { MISSIONS_GEN } from "../src/stages/missionsGen";

const T = BALANCE.TILE;
const tileOf = (p: { x: number; y: number }): [number, number] => [
  Math.floor(p.x / T),
  Math.floor(p.y / T),
];

/** 1面ぶんの測定に必要なものをまとめて用意する */
function measure(grid: string[]) {
  const stage = parseStage(grid);
  const [pc, pr] = tileOf(stage.playerSpawn);
  const reach = reachableFrom(grid, pc, pr);
  const reachPts = [...reach].map((key) => {
    const [c, r] = key.split(",").map(Number) as [number, number];
    return { x: c * T + T / 2, y: r * T + T / 2 };
  });
  return { stage, reach, reachPts, enemies: allEnemySpawns(stage.spawns) };
}

describe("出荷データ M17〜M50 の測り直し", () => {
  const cases = MISSIONS_GEN.map((m, i) => ({ n: FIRST_GENERATED_MISSION + i, grid: m.grid }));

  it.each(cases)("M$n：X は全て爆破する価値があり、2つ以上ある", ({ grid }) => {
    const { reach } = measure(grid);
    const all = cellsOf(grid, "X");
    const useful = usefulXCells(grid, reach);
    expect(useful.length).toBeGreaterThanOrEqual(MIN_USEFUL_X);
    expect(useful.length).toBe(all.length); // 飾りの X（壊しても何も変わらない）が1つも無い
  });

  it.each(cases)("M$n：移動する敵がいて、隘路が足りている（地雷の使いどころ）", ({ grid }) => {
    const { reach } = measure(grid);
    const symbols = grid.join("");
    expect(MOVERS.some((k) => symbols.includes(k))).toBe(true);
    expect(countNarrowCells(grid, reach)).toBeGreaterThanOrEqual(MIN_NARROW_CELLS);
  });

  it.each(cases)("M$n：移動する敵は、動かない敵に出口を塞がれていない", ({ grid }) => {
    grid.forEach((row, r) => {
      [...row].forEach((ch, c) => {
        if (!MOVERS.includes(ch)) return;
        expect(moverArea(grid, c, r), `${ch}(${c},${r})`).toBeGreaterThanOrEqual(MIN_MOVER_AREA);
      });
    });
  });

  it.each(cases)("M$n：ミラーがいれば、装甲の外に届く跳弾の位置がある", ({ grid }) => {
    const { stage, reachPts } = measure(grid);
    for (const mirror of stage.spawns.mirror) {
      expect(mirrorFlankable(stage, mirror, reachPts)).toBe(true);
    }
  });

  it("檻の型の面は、必ず檻の中に敵がいる（空の檻だけの面が無い）", () => {
    const cageMissions = cases.filter(({ n }) => terrainFor(n) === "cages");
    expect(cageMissions.length).toBeGreaterThanOrEqual(4);
    for (const { n, grid } of cageMissions) {
      const { enemies } = measure(grid);
      const caged = enemies.filter((e) => isCagedCell(grid, ...tileOf(e)));
      expect(caged.length, `M${n}`).toBeGreaterThanOrEqual(1);
    }
  });

  it("地形の型は8種すべてが使われている", () => {
    const used = new Set(cases.map(({ n }) => terrainFor(n)));
    expect(used.size).toBe(TERRAIN_CYCLE.length);
  });
});

describe("物差しそのものの確認", () => {
  // 左の区画と右の区画を1枚の壁が隔てる。上端の1マスだけ開いている
  const divided = [
    "#########",
    "#P..#...#",
    "#...#...#",
    "#...#...#",
    "#...#...#",
    "#...#...#",
    "#...#...#",
    "#.......#",
    "#########",
  ];

  it("回り道が長い壁マスは価値あり、開口のすぐ隣は価値なし", () => {
    const reach = reachableFrom(divided, 1, 1);
    expect(isUsefulBreach(divided, 4, 1, reach)).toBe(true); // 下端まで回る＝14歩
    expect(isUsefulBreach(divided, 4, 6, reach)).toBe(false); // 1マス下が開いている＝4歩
  });

  it("厚い壁の内側（両隣が床でない）は価値なし", () => {
    const thick = [
      "########",
      "#P.##..#",
      "#..##..#",
      "#......#",
      "########",
    ];
    const reach = reachableFrom(thick, 1, 1);
    expect(isUsefulBreach(thick, 3, 1, reach)).toBe(false);
    expect(isUsefulBreach(thick, 4, 1, reach)).toBe(false);
  });

  it("行き止まりの区画は、十分な広さがあるときだけ開通の価値がある", () => {
    const sealed = [
      "##########",
      "#P..#....#",
      "#...#....#",
      "#...#....#",
      "#...######",
      "#...#.####",
      "##########",
    ];
    const reach = reachableFrom(sealed, 1, 1);
    expect(isUsefulBreach(sealed, 4, 2, reach)).toBe(true); // 向こうは 4×3＝12マス
    expect(isUsefulBreach(sealed, 4, 5, reach)).toBe(false); // 向こうは1マスだけ
  });

  it("プレイヤーが近づけない場所の壁は数えない", () => {
    const reach = new Set<string>(); // どこにも立てない想定
    expect(isUsefulBreach(divided, 4, 1, reach)).toBe(false);
  });

  it("可動域：出入口に動かない敵がいると、奥の敵は外へ出られない", () => {
    const room = (door: string): string[] => [
      "#########",
      "#F..#...#",
      `#...${door}...#`,
      "#...#...#",
      "#########",
    ];
    expect(moverArea(room("."), 1, 1)).toBe(19); // 左 9 ＋ 出入口 1 ＋ 右 9
    expect(moverArea(room("A"), 1, 1)).toBe(9); // 出入口に砲台が居座る＝左の部屋だけ
    expect(moverArea(room("B"), 1, 1)).toBe(19); // 動く敵はどいてくれるので塞がない
  });

  it("檻の判定：出入口が上下左右に1つだけの小部屋", () => {
    const cage = [
      "#######",
      "#.....#",
      "#.###.#",
      "#.#...#",
      "#.###.#",
      "#.....#",
      "#######",
    ];
    expect(isCagedCell(cage, 3, 3)).toBe(true); // 右だけ開いている
    expect(isCagedCell(cage, 4, 3)).toBe(false); // 出入口のマス自体は檻の中ではない
    expect(isCagedCell(cage, 1, 1)).toBe(false);
  });

  /** 盤面全体が床の 25×17 に、指定のマスだけ書き込んだ盤面 */
  function board(put: Record<string, string>, fill = "."): string[] {
    return Array.from({ length: BALANCE.ROWS }, (_, r) =>
      Array.from({ length: BALANCE.COLS }, (_, c) => {
        const edge = r === 0 || r === BALANCE.ROWS - 1 || c === 0 || c === BALANCE.COLS - 1;
        return put[`${c},${r}`] ?? (edge ? "#" : fill);
      }).join(""),
    );
  }

  it("ミラー：開けた盤面なら跳弾で側面を取れる", () => {
    const grid = board({ "1,1": "P", "12,8": "Y" });
    const { stage, reachPts } = measure(grid);
    expect(mirrorFlankable(stage, stage.spawns.mirror[0]!, reachPts)).toBe(true);
  });

  it("ミラー：横一本の筒の中では、跳弾も正面にしか届かないので取れない", () => {
    // 1行だけが床の筒。弾は右からしか入らず、外周で返った弾も同じ線を戻る＝必ず装甲の正面に当たる
    const tube: Record<string, string> = { "1,8": "Y", "23,8": "P" };
    for (let c = 2; c < 23; c++) tube[`${c},8`] = ".";
    const grid = board(tube, "#");
    const { stage, reachPts } = measure(grid);
    expect(reachPts.length).toBeGreaterThan(20);
    expect(mirrorFlankable(stage, stage.spawns.mirror[0]!, reachPts)).toBe(false);
  });
});
