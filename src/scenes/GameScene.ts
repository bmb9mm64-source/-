/**
 * ゲームシーン — core の GameWorld を駆動し、結果を描画・発音するだけの薄い層（CLAUDE.md 規約）。
 * ロジック（移動・跳弾・AI・地雷・当たり判定・ミッション進行）はすべて src/core/ にあり、ここには置かない。
 * 描画はすべて Phaser Graphics のコード描画（外部アセット禁止・オリジナル配色）。
 * 効果音は src/audio/sfx.ts（Web Audio 自作合成）。ワールドのイベントを音に変換する。
 *
 * 入力（GDD §3・§12.5）：
 *   1P … WASD 移動＋マウス照準＋左クリック射撃＋スペース/右クリック地雷（従来どおり）。
 *   2P … ゲームパッド優先（毎フレーム接続確認・随時切替）。未接続時はキーボード分割：
 *         矢印キー移動・IJKL 8方向照準・Enter 射撃・右Shift 地雷。
 *   入力はすべて core の PlayerInput 型に正規化して GameWorld に渡す。
 */
import Phaser from "phaser";
import { SFX } from "../audio/sfx";
import { BALANCE, COLORS } from "../config/balance";
import { type Difficulty, DIFFICULTY_LABELS, loadDifficulty } from "../core/difficulty";
import { type Bullet, liveBulletCount } from "../core/bullet";
import { ENEMY_DEFS } from "../core/enemyRegistry";
import {
  ammoPips,
  chooseOverlayLayout,
  type ClearRow,
  formatClearRows,
  formatTotalRow,
  type OverlayLayout,
} from "../core/hudText";
import { eightWayAngle, type PlayerInput } from "../core/input";
import { liveMineCount } from "../core/mine";
import { missileShape, prismShape, sniperShape } from "../core/missileShape";
import {
  type AchievementDef,
  AchievementStore,
  buildRunSnapshot,
} from "../core/achievements";
import { type GameMode, MODE_LABELS, MODE_LIVES, shuffleMissions } from "../core/gameModes";
import { formatTime, Records, safeLocalStorageStore } from "../core/records";
import type { TankBody } from "../core/types";
import { GameWorld } from "../core/world";
import { GamepadPoller } from "../input/gamepad";
import {
  applyRenderScale,
  BOARD_H,
  BOARD_W,
  TEXT_RESOLUTION,
  toGameCoord,
  TOUCH_BAND_H,
  VIEW_H,
  VIEW_W,
} from "./renderScale";
import { drawFloorGrid } from "./sceneUi";
import { bindSceneAudio } from "./sceneAudio";
import {
  mineButtonRect,
  pauseButtonRect,
  TouchController,
  type TouchPointInput,
  type TouchResolved,
} from "../core/touch";
import { ALL_MISSIONS } from "../stages/allMissions";
import { TUTORIAL_MISSIONS } from "../stages/tutorial";

/** タイム表示用の等幅フォント（tabular＝桁幅が揃う描画にして桁ブレを防ぐ） */
const MONO_FONT = '"Consolas", "Menlo", "Courier New", monospace';

/** 噴射炎の明滅位相を弾ごとにずらす係数（座標に掛ける。全弾が同時に点滅しないようにするだけ） */
const MISSILE_PHASE_SCATTER = 0.1;

/**
 * ポーズ中に見せる操作一覧（GDD §8 v0.17）。
 * プレイ中に操作を確認できる場所が画面内に無かったため、ポーズ画面をその置き場にする。
 * タイトル画面と同じく入力環境で出し分ける（押せないキーを並べても迷わせるだけなので）。
 */
function pauseHelp(): string {
  const touchOnly =
    typeof window.matchMedia === "function" && window.matchMedia("(hover: none)").matches;
  return touchOnly
    ? "右上のポーズボタンで再開\n\n左半分をなぞって移動 ／ 右半分をタッチして照準・連射\n右下のボタンで地雷"
    : "Esc / P で再開\u3000\u3000T でタイトルへ\u3000\u3000R でやり直し\n\n" +
        "WASD: 移動 ／ マウス: 照準 ／ 左クリック: 射撃\n" +
        "スペース・右クリック: 地雷 ／ M: 消音 ／ B: BGM";
}

/** 爆発フラッシュ演出（見た目のみ。fromRadius→toRadius へ拡大しながらフェードアウト） */
interface ExplosionFx {
  x: number;
  y: number;
  age: number; // 経過時間 [s]
  fromRadius: number; // 開始半径 [px]
  toRadius: number; // 最終半径 [px]（地雷＝爆風半径／戦車撃破＝一回り小さい）
}

/** 撃破破片パーティクル（コード描画の矩形破片。見た目のみ。GDD §8.5） */
interface Particle {
  x: number;
  y: number;
  vx: number; // 速度 [px/s]
  vy: number;
  age: number; // 経過時間 [s]
  size: number; // 辺長 [px]
  color: number;
}

/** ミッションクリア演出の表示状態（GDD §8.5：タイム＋ベスト更新なら NEW RECORD!） */
interface ClearFx {
  time: number; // 確定クリアタイム [s]
  newRecord: boolean;
  timer: number; // 残り表示時間 [s]
}

export class GameScene extends Phaser.Scene {
  private world!: GameWorld;
  private playerCount = 1; // TitleScene から渡されるモード（1 or 2）
  private difficulty: Difficulty = "normal"; // 選択中の難易度（localStorage から復元。GDD §8.3）
  private customPlay = false; // エディタからのテストプレイ（記録対象外・終了後はエディタへ。GDD §12.7）
  private paused = false; // ポーズはシーン側の責務（ポーズ中は world.update を呼ばない）
  private fireRequested = false; // 1P：1クリック1発の発射要求フラグ
  private fireBuffer1 = 0; // 1P：射撃の先行入力バッファ残り時間 [s]（GDD §3 v0.10）
  private fireBuffer2 = 0; // 2P：同上（キーボード/パッド共通）
  private touch = new TouchController(); // タッチ操作（GDD §3.5 v0.11）
  private touchMode = false; // タッチ入力を検知したら true（以後、仮想コントロールを表示）
  private touchGfx!: Phaser.GameObjects.Graphics; // 仮想スティック・ボタンの描画
  private lastTouch: TouchResolved | null = null; // 直近フレームのタッチ解決結果（描画用）
  private mineRequested = false; // 1P：1押下1設置の地雷要求フラグ
  private fire2Requested = false; // 2P（キーボード Enter）
  private mine2Requested = false; // 2P（キーボード 右Shift）
  private gamepad = new GamepadPoller(); // 2P パッド（毎フレーム接続確認）
  private explosionsFx: ExplosionFx[] = [];
  private particles: Particle[] = []; // 撃破破片パーティクル（GDD §8.5）
  private lastStageVersion = -1; // 盤面描画キャッシュの版（X 破壊・ミッション切替で再描画）
  private records = new Records(safeLocalStorageStore()); // ベスト記録（localStorage。GDD §8.5）
  private newRecordMissions = new Set<number>(); // このランでベスト更新したミッション番号（1始まり。全クリア一覧の ★NEW! 表示用）
  private clearFx: ClearFx | null = null; // ミッションクリア演出（バナー中に CLEAR! を表示）
  private allClearText = ""; // 全クリア画面のタイム一覧（allClear イベント時に構築）
  private mode: GameMode = "campaign"; // 遊び方（GDD §8.7 v0.23）
  /** タイムアタックで遊んでいるミッション番号（1始まり）。記録の宛先に使う */
  private timeAttackMission = 1;
  private livesAtStart = 0; // ラン開始時の残機（実績「無傷の帰還」の判定用）
  private achievements = new AchievementStore(safeLocalStorageStore());
  private unlockedFx: AchievementDef[] = []; // このランで新たに解除した実績（終了画面で見せる）

  private keys!: {
    w: Phaser.Input.Keyboard.Key;
    a: Phaser.Input.Keyboard.Key;
    s: Phaser.Input.Keyboard.Key;
    d: Phaser.Input.Keyboard.Key;
  };
  private keys2!: {
    up: Phaser.Input.Keyboard.Key;
    left: Phaser.Input.Keyboard.Key;
    down: Phaser.Input.Keyboard.Key;
    right: Phaser.Input.Keyboard.Key;
    i: Phaser.Input.Keyboard.Key;
    j: Phaser.Input.Keyboard.Key;
    k: Phaser.Input.Keyboard.Key;
    l: Phaser.Input.Keyboard.Key;
  };

  private stageGfx!: Phaser.GameObjects.Graphics; // 盤面（版が変わった時のみ描き直し）
  private dynGfx!: Phaser.GameObjects.Graphics; // 戦車・弾・地雷・爆発（毎フレーム描き直し）
  private crosshairGfx!: Phaser.GameObjects.Graphics; // 十字カーソル（最前面）
  private hudLeft!: Phaser.GameObjects.Text;
  private hudRight!: Phaser.GameObjects.Text;
  private hudTime!: Phaser.GameObjects.Text; // 現ミッションの経過タイム（GDD §8.5）
  private overlayGfx!: Phaser.GameObjects.Graphics;
  private overlayTitle!: Phaser.GameObjects.Text;
  private overlaySub!: Phaser.GameObjects.Text;
  // オーバーレイの現在の版組・色（同じ値の再設定＝無駄な Text 再描画を避けるための記憶）
  private overlayLayout: OverlayLayout | null = null;
  private overlaySubColor = "";
  private readonly pauseHelpText = pauseHelp(); // ポーズ中の操作一覧（入力環境で内容が変わる）
  private hudAmmo1!: Phaser.GameObjects.Text; // 1P の残弾・残地雷（GDD §8 v0.17）
  private hudAmmo2!: Phaser.GameObjects.Text; // 2P の残弾・残地雷（2人プレイ時のみ）
  private hudHint!: Phaser.GameObjects.Text; // チュートリアルの一言（本編では常に空。GDD §8.8）

  constructor() {
    super({ key: "GameScene" });
  }

  create(
    data: {
      playerCount?: number;
      customStage?: string[];
      returnTo?: "editor";
      startMission?: number; // 「続きから」で開始するミッション番号（1始まり。GDD §8.6）
      mode?: GameMode; // 遊び方（省略時はキャンペーン。GDD §8.7）
    } = {},
  ): void {
    applyRenderScale(this); // 高解像度 canvas を論理座標系へ戻す（GDD §9 v0.20）
    // シーンの部品はすべて盤面（800×544）の中に置く。
    // 縦持ちで下に伸びる操作帯（GDD §3.6）に置くのは仮想コントロールだけ。
    const w = BOARD_W;
    const h = BOARD_H;

    this.playerCount = data.playerCount === 2 ? 2 : 1;
    // エディタからのテストプレイ（GDD §12.7）：カスタム1ミッション構成・ベスト記録は対象外
    this.customPlay = data.returnTo === "editor" && Array.isArray(data.customStage);
    this.mode = this.customPlay ? "campaign" : (data.mode ?? "campaign");
    // デバッグ・プレイテスト用：URL の ?m=N（1始まり）で任意ミッションから開始できる（本編のみ）
    const mParam = Number(new URLSearchParams(window.location.search).get("m"));
    const start = Number.isInteger(data.startMission) ? data.startMission! : mParam;
    const validStart =
      Number.isInteger(start) && start >= 1 && start <= ALL_MISSIONS.length ? start : 0;
    this.timeAttackMission = validStart || 1;
    this.difficulty = loadDifficulty(safeLocalStorageStore());
    // モードごとにミッションの並びを決める（GDD §8.7）
    //   テストプレイ … エディタの1面だけ
    //   タイムアタック … 選んだ1面だけ（記録の宛先は timeAttackMission）
    //   サバイバル … 全50面をシャッフル
    //   キャンペーン … 従来どおりの並び
    const missions = this.customPlay
      ? [{ name: "カスタムステージ", grid: data.customStage! }]
      : this.mode === "tutorial"
        ? TUTORIAL_MISSIONS
        : this.mode === "timeAttack"
          ? [ALL_MISSIONS[this.timeAttackMission - 1]!]
          : this.mode === "survival"
            ? shuffleMissions(ALL_MISSIONS, Math.random)
            : ALL_MISSIONS;
    this.world = new GameWorld(
      missions,
      Math.random,
      this.playerCount,
      this.difficulty,
      MODE_LIVES[this.mode],
    );
    // キャンペーンだけは途中のミッションから始められる（他モードは並びを組み替え済み）
    if (!this.customPlay && this.mode === "campaign" && validStart) {
      this.world.loadMission(validStart - 1);
    }
    this.livesAtStart = this.world.lives;
    this.paused = false;
    this.fireRequested = false;
    this.mineRequested = false;
    this.fire2Requested = false;
    this.mine2Requested = false;
    this.fireBuffer1 = 0;
    this.fireBuffer2 = 0;
    this.gamepad = new GamepadPoller();
    this.touch.reset();
    this.touchMode = false;
    this.lastTouch = null;
    // マルチタッチ（移動＋照準＋ボタン）。addPointer はグローバルな InputManager に積まれ
    // シーン終了で戻らないため、必要数に足りないときだけ足す（再入場のたびに増やさない）
    if (this.input.manager.pointersTotal < BALANCE.TOUCH.MAX_POINTERS) {
      this.input.addPointer(BALANCE.TOUCH.MAX_POINTERS - this.input.manager.pointersTotal);
    }
    this.explosionsFx = [];
    this.particles = [];
    this.lastStageVersion = -1;
    this.records = new Records(safeLocalStorageStore(), this.difficulty); // ベスト記録は難易度別（GDD §8.3）
    this.achievements = new AchievementStore(safeLocalStorageStore());
    this.unlockedFx = [];
    this.newRecordMissions = new Set();
    this.clearFx = null;
    this.allClearText = "";

    this.input.setDefaultCursor("none"); // 自前の十字カーソルを描くため OS カーソルは隠す
    this.input.mouse?.disableContextMenu(); // 右クリック＝地雷設置のためコンテキストメニューを抑止

    // --- 縦持ちの操作帯の下地（GDD §3.6）。盤面と地続きに見えないよう暗く沈める ---
    if (TOUCH_BAND_H > 0) {
      const band = this.add.graphics().setDepth(0);
      band.fillStyle(COLORS.OVERLAY, 0.55);
      band.fillRect(0, BOARD_H, VIEW_W, TOUCH_BAND_H);
      band.lineStyle(2, COLORS.FLOOR_GRID, 1);
      band.lineBetween(0, BOARD_H + 1, VIEW_W, BOARD_H + 1);
    }

    // --- 盤面レイヤー（版が変わった時のみ描き直す） ---
    this.stageGfx = this.add.graphics().setDepth(0);

    // --- 動的レイヤー ---
    this.dynGfx = this.add.graphics().setDepth(1);
    this.crosshairGfx = this.add.graphics().setDepth(20);
    this.touchGfx = this.add.graphics().setDepth(15); // 仮想コントロール（HUD より下・十字より下）

    // --- HUD（ミッション番号・残機・撃破数＋2P 時は P1/P2 の生存状態。GDD §8・§12.5） ---
    const hudStyle = {
      fontFamily: "sans-serif",
      fontSize: "15px",
      fontStyle: "bold",
      color: COLORS.HUD_CSS,
      resolution: TEXT_RESOLUTION,
    };
    this.hudLeft = this.add.text(10, 16, "", hudStyle).setOrigin(0, 0.5).setDepth(5);
    this.hudRight = this.add.text(w - 10, 16, "", hudStyle).setOrigin(1, 0.5).setDepth(5);
    // 経過タイム（0.1秒単位。等幅フォント＝tabular 描画で桁ブレを防ぐ。GDD §8.5）
    this.hudTime = this.add
      .text(w / 2, 16, "", { ...hudStyle, fontFamily: MONO_FONT })
      .setOrigin(0.5, 0.5)
      .setDepth(5);
    // 残弾・残地雷（盤面の下外周に重ねる。同時5発・地雷2個の駆け引きを可視化する。GDD §8 v0.17）
    const ammoStyle = { ...hudStyle, fontSize: "14px" };
    this.hudAmmo1 = this.add.text(10, h - 16, "", ammoStyle).setOrigin(0, 0.5).setDepth(5);
    this.hudAmmo2 = this.add
      .text(w - 10, h - 16, "", { ...ammoStyle, color: COLORS.P2_CSS })
      .setOrigin(1, 0.5)
      .setDepth(5);
    // チュートリアルの一言（GDD §8.8）。盤面の上端に薄く重ね、プレイの邪魔をしない位置に置く。
    // 本編のミッションは hint を持たないので、通常プレイでは常に空＝画面は従来どおり
    this.hudHint = this.add
      .text(w / 2, 48, "", {
        ...hudStyle,
        fontSize: "15px",
        color: COLORS.RECORD_CSS,
        backgroundColor: "#11141ce6",
        padding: { x: 10, y: 5 },
      })
      .setOrigin(0.5, 0.5)
      .setDepth(5);

    // --- オーバーレイ（バナー・ポーズ・ゲームオーバー・全クリア） ---
    this.overlayGfx = this.add.graphics().setDepth(10).setVisible(false);
    this.overlayGfx.fillStyle(COLORS.OVERLAY, COLORS.OVERLAY_ALPHA);
    this.overlayGfx.fillRect(0, 0, VIEW_W, VIEW_H);
    this.overlayTitle = this.add
      .text(w / 2, h / 2 - 18, "", {
        fontFamily: "sans-serif",
        fontSize: "42px",
        fontStyle: "bold",
        color: COLORS.HUD_CSS,
        resolution: TEXT_RESOLUTION,
      })
      .setOrigin(0.5)
      .setDepth(11)
      .setVisible(false);
    this.overlaySub = this.add
      .text(w / 2, h / 2 + 26, "", {
        fontFamily: "sans-serif",
        fontSize: "16px",
        color: COLORS.HUD_CSS,
        resolution: TEXT_RESOLUTION,
      })
      .setOrigin(0.5)
      .setDepth(11)
      .setVisible(false);

    // --- 入力 ---
    const kb = this.input.keyboard;
    if (!kb) throw new Error("キーボード入力が利用できません");
    this.keys = {
      w: kb.addKey(Phaser.Input.Keyboard.KeyCodes.W),
      a: kb.addKey(Phaser.Input.Keyboard.KeyCodes.A),
      s: kb.addKey(Phaser.Input.Keyboard.KeyCodes.S),
      d: kb.addKey(Phaser.Input.Keyboard.KeyCodes.D),
    };
    // 2P キーボード分割（パッド未接続時のフォールバック。GDD §12.5）
    this.keys2 = {
      up: kb.addKey(Phaser.Input.Keyboard.KeyCodes.UP),
      left: kb.addKey(Phaser.Input.Keyboard.KeyCodes.LEFT),
      down: kb.addKey(Phaser.Input.Keyboard.KeyCodes.DOWN),
      right: kb.addKey(Phaser.Input.Keyboard.KeyCodes.RIGHT),
      i: kb.addKey(Phaser.Input.Keyboard.KeyCodes.I),
      j: kb.addKey(Phaser.Input.Keyboard.KeyCodes.J),
      k: kb.addKey(Phaser.Input.Keyboard.KeyCodes.K),
      l: kb.addKey(Phaser.Input.Keyboard.KeyCodes.L),
    };
    // キーの「1押下1回」を保証するヘルパ。
    // Phaser は Key 登録していないキーのオートリピートを抑制しないため、
    // 押しっぱなしで地雷が連続設置される／ポーズが高速トグルする等が起きる。
    // ネイティブの KeyboardEvent.repeat を見て弾く。
    const onKeyPress = (name: string, fn: (event: KeyboardEvent) => void): void => {
      kb.on(`keydown-${name}`, (event: KeyboardEvent) => {
        if (event.repeat) return;
        fn(event);
      });
    };

    // ポーズ切り替え（Esc / P）：プレイ中のみ有効
    const togglePause = (): void => {
      if (this.world.status === "playing") this.paused = !this.paused;
    };
    onKeyPress("ESC", togglePause);
    onKeyPress("P", togglePause);
    // R：全クリア画面ではタイトルへ、それ以外はゲーム全体をリスタート（M1・残機3）。
    // テストプレイ中はクリア/ゲームオーバーからエディタへ戻る（GDD §12.7）
    onKeyPress("R", () => {
      SFX.unlock();
      if (this.handleEndScreenInput()) return;
      this.restartRun(); // プレイ中の R はランのやり直し（M1 から）
    });
    // T：タイトルへ戻る（GDD §8 v0.17。従来はゲーム中にタイトルへ戻る手段が無かった）。
    // テストプレイ中は「戻る先」がエディタなのでそちらへ返す（GDD §12.7）
    onKeyPress("T", () => {
      SFX.unlock();
      this.scene.start(this.customPlay ? "EditorScene" : "TitleScene");
    });
    // スペース：1P 地雷設置（1押下1設置）
    onKeyPress("SPACE", () => {
      SFX.unlock();
      this.mineRequested = true;
    });
    // Enter：2P 射撃（1押下1発。2人プレイ時のみ）
    onKeyPress("ENTER", () => {
      if (this.playerCount !== 2) return;
      SFX.unlock();
      this.fire2Requested = true;
    });
    // 右Shift：2P 地雷設置（location===2 が右側の Shift。2人プレイ時のみ）
    onKeyPress("SHIFT", (event: KeyboardEvent) => {
      if (this.playerCount !== 2 || event.location !== 2) return;
      SFX.unlock();
      this.mine2Requested = true;
    });
    // 音（BGM 開始・M/B のミュート切替）は全シーン共通の結線を使う（GDD §9）
    bindSceneAudio(this, "game");

    // クリック：1P 射撃（左）／地雷（右）。終了画面では再開操作
    this.input.on("pointerdown", (pointer: Phaser.Input.Pointer) => {
      SFX.unlock(); // 自動再生制限の解除（ユーザー操作後の初期化）
      if (this.handleEndScreenInput()) return;
      // タッチは TouchController が扱う（仮想スティック・ボタンと二重に反応させない）
      if (pointer.wasTouch) {
        this.touchMode = true;
        return;
      }
      if (pointer.button === 0) {
        this.fireRequested = true;
        this.fireBuffer1 = BALANCE.PLAYER.FIRE_BUFFER; // クールダウン中でも短時間予約（先行入力。GDD §3 v0.10）
      } else if (pointer.button === 2) this.mineRequested = true;
    });
  }

  /**
   * タッチ入力を解決する（GDD §3.5 v0.11）。
   * タッチを未検知（PC）なら null を返し、従来の操作・描画に一切影響しない。
   * 座標は pointer.x/y（ゲーム内座標）を使う：カメラ揺れの影響を受けず、Scale.FIT の拡大も加味済み。
   */
  private resolveTouch(): TouchResolved | null {
    const points: TouchPointInput[] = [];
    for (const p of this.input.manager.pointers) {
      if (!p.isDown || !p.wasTouch) continue;
      this.touchMode = true;
      points.push({
        id: p.id,
        x: toGameCoord(p.x),
        y: toGameCoord(p.y),
        startX: toGameCoord(p.downX),
        startY: toGameCoord(p.downY),
      });
    }
    if (!this.touchMode) return null;
    // 縦持ちでは盤面の下の操作帯まで含めた canvas 全体をタッチ領域として使う（GDD §3.6）
    this.lastTouch = this.touch.resolve(points, VIEW_W, VIEW_H);
    return this.lastTouch;
  }

  /** 仮想コントロール（スティック・地雷ボタン・ポーズボタン）を描く。タッチ検知時のみ */
  private drawTouchUi(): void {
    const g = this.touchGfx;
    g.clear();
    if (!this.touchMode) return;
    const c = BALANCE.TOUCH;
    // ボタンの位置はタッチ判定（resolve）と同じ canvas 全体を基準にする。
    // 縦持ちでは地雷ボタンが操作帯の右下に降りる（GDD §3.6）
    const mine = mineButtonRect(VIEW_W, VIEW_H);
    g.fillStyle(COLORS.MINE, c.UI_ALPHA);
    g.fillRoundedRect(mine.x, mine.y, mine.w, mine.h, 12);
    g.lineStyle(2, COLORS.MINE_LAMP, c.UI_ALPHA + 0.25);
    g.strokeRoundedRect(mine.x, mine.y, mine.w, mine.h, 12);
    g.fillStyle(COLORS.MINE_LAMP, c.UI_ALPHA + 0.3);
    g.fillCircle(mine.x + mine.w / 2, mine.y + mine.h / 2, 13);

    const pause = pauseButtonRect(VIEW_W, VIEW_H);
    g.fillStyle(COLORS.WALL, c.UI_ALPHA);
    g.fillRoundedRect(pause.x, pause.y, pause.w, pause.h, 8);
    g.fillStyle(COLORS.CROSSHAIR, c.UI_ALPHA + 0.3);
    g.fillRect(pause.x + pause.w * 0.32, pause.y + pause.h * 0.28, 5, pause.h * 0.44);
    g.fillRect(pause.x + pause.w * 0.55, pause.y + pause.h * 0.28, 5, pause.h * 0.44);

    // 仮想スティック（指を置いている間だけ、その位置に出す）
    const stick = this.lastTouch?.stick;
    if (stick) {
      g.lineStyle(2, COLORS.CROSSHAIR, c.UI_ALPHA);
      g.strokeCircle(stick.baseX, stick.baseY, c.STICK_MAX_RADIUS);
      g.fillStyle(COLORS.PLAYER_TURRET, c.UI_ALPHA + 0.2);
      g.fillCircle(stick.tipX, stick.tipY, 22);
    }
  }

  /** 2P の入力を構築（パッド優先＋キーボード分割フォールバック。毎フレーム接続確認。GDD §12.5） */
  private buildP2Input(): PlayerInput {
    const pad = this.gamepad.poll();
    if (pad.connected) {
      return {
        moveX: pad.moveX,
        moveY: pad.moveY,
        aim: pad.aimAngle !== null ? { mode: "angle", angle: pad.aimAngle, instant: true } : { mode: "none" },
        fire: pad.firePressed,
        placeMine: pad.minePressed,
      };
    }
    // キーボードフォールバック：矢印移動＋IJKL 8方向照準（回転追従）＋Enter/右Shift
    const k = this.keys2;
    const aimAngle = eightWayAngle(k.i.isDown, k.j.isDown, k.k.isDown, k.l.isDown);
    return {
      moveX: (k.right.isDown ? 1 : 0) - (k.left.isDown ? 1 : 0),
      moveY: (k.down.isDown ? 1 : 0) - (k.up.isDown ? 1 : 0),
      aim: aimAngle !== null ? { mode: "angle", angle: aimAngle, instant: false } : { mode: "none" },
      fire: this.fire2Requested,
      placeMine: this.mine2Requested,
    };
  }

  override update(_time: number, deltaMs: number): void {
    // デルタタイム算出＋上限クランプ（フレームレート非依存・タブ復帰時の吹っ飛び防止）
    const dt = Math.min(deltaMs / 1000, BALANCE.DT_MAX);
    const pointer = this.input.activePointer;

    // タッチ操作の解決（GDD §3.5）。仮想スティック・照準・ボタンをキーボード入力に上書き合成する
    const touch = this.resolveTouch();
    if (touch?.pausePressed && this.world.status === "playing") this.paused = !this.paused;

    if (!this.paused) {
      const keyX = (this.keys.d.isDown ? 1 : 0) - (this.keys.a.isDown ? 1 : 0);
      const keyY = (this.keys.s.isDown ? 1 : 0) - (this.keys.w.isDown ? 1 : 0);
      const input1: PlayerInput = {
        moveX: touch && (touch.moveX !== 0 || touch.moveY !== 0) ? touch.moveX : keyX,
        moveY: touch && (touch.moveX !== 0 || touch.moveY !== 0) ? touch.moveY : keyY,
        aim: touch?.aim
          ? { mode: "cursor", x: touch.aim.x, y: touch.aim.y }
          : { mode: "cursor", x: toGameCoord(pointer.x), y: toGameCoord(pointer.y) }, // 揺れの影響を受けない画面座標
        fire: this.fireRequested || this.fireBuffer1 > 0 || (touch?.fire ?? false), // 先行入力バッファ（GDD §3 v0.10）
        placeMine: this.mineRequested || (touch?.minePressed ?? false),
      };
      const inputs: PlayerInput[] = [input1];
      if (this.playerCount === 2) {
        const input2 = this.buildP2Input();
        if (input2.fire) this.fireBuffer2 = BALANCE.PLAYER.FIRE_BUFFER; // パッド/キーボード共通で予約
        input2.fire = input2.fire || this.fireBuffer2 > 0;
        inputs.push(input2);
      }
      this.world.update(dt, inputs);
      // 先行入力バッファの消化（FIRE_INTERVAL 未満なので1クリックで2発は出ない）
      this.fireBuffer1 = Math.max(0, this.fireBuffer1 - dt);
      this.fireBuffer2 = Math.max(0, this.fireBuffer2 - dt);

      // ワールドの出来事を効果音・演出・記録更新に変換する
      for (const ev of this.world.events) {
        SFX.play(ev);
  if (ev === "missionClear" || ev === "allClear") this.onMissionCleared(ev === "allClear");
        if (ev === "gameOver") this.finishRun(false);
      }
      // 戦車撃破：破片パーティクル＋小フラッシュ（GDD §8.5）
      for (const d of this.world.lastDestroyedTanks) this.spawnDestroyFx(d.x, d.y);
      // 地雷爆発：爆風フラッシュ（地雷半径→爆風半径）
      for (const ex of this.world.lastExplosions) {
        this.explosionsFx.push({
          x: ex.x,
          y: ex.y,
          age: 0,
          fromRadius: BALANCE.MINE.RADIUS,
          toRadius: BALANCE.MINE.BLAST_RADIUS,
        });
      }
      // 画面揺れ：地雷爆発＝一回り大きい（優先・強制上書き）／撃破＝軽い揺れ（GDD §8.5）
      if (this.world.lastExplosions.length > 0) {
        this.cameras.main.shake(
          BALANCE.FX.SHAKE_MINE_DURATION * 1000,
          BALANCE.FX.SHAKE_MINE_INTENSITY,
          true,
        );
      } else if (this.world.lastDestroyedTanks.length > 0) {
        this.cameras.main.shake(
          BALANCE.FX.SHAKE_DESTROY_DURATION * 1000,
          BALANCE.FX.SHAKE_DESTROY_INTENSITY,
          false,
        );
      }
    }
    // 押下エッジ要求は毎フレーム消費（不発・ポーズ中・パッド切替時も持ち越さない）
    this.fireRequested = false;
    this.mineRequested = false;
    this.fire2Requested = false;
    this.mine2Requested = false;

    // 爆発フラッシュ・破片・クリア演出の経過（ポーズ中は進めない）
    if (!this.paused) {
      for (const fx of this.explosionsFx) fx.age += dt;
      this.explosionsFx = this.explosionsFx.filter((fx) => fx.age < BALANCE.FX.EXPLOSION_TIME);
      for (const p of this.particles) {
        p.age += dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
      }
      this.particles = this.particles.filter((p) => p.age < BALANCE.FX.PARTICLE_LIFE);
      if (this.clearFx) {
        this.clearFx.timer -= dt;
        // 表示時間終了か、バナーを抜けたら消す（残り時間で次の「MISSION n」バナーを見せる）
        if (this.clearFx.timer <= 0 || this.world.status !== "banner") this.clearFx = null;
      }
    }

    this.redraw(pointer);
  }

  /**
   * ミッションクリア時の記録更新と演出準備（GDD §8.5）。
   * ベスト更新判定は records（localStorage）へ提出して行い、
   * 通常クリアは CLEAR! 演出、全クリアはタイム一覧テキストを構築する。
   */
  private onMissionCleared(isAllClear: boolean): void {
    const idx = this.world.lastClearIndex;
    const time = this.world.lastClearTime;
    if (idx === null || time === null) return;
    // 記録の宛先はモードで変わる（GDD §8.7）。
    //   キャンペーン … クリアした添字＝ミッション番号。到達記録も更新する
    //   タイムアタック … 遊んでいる1面の番号。並びを組み替えているので添字は使えない
    //   サバイバル … 面ごとのタイムは残さない（シャッフルされた並びの記録に意味がないため）
    //   テストプレイ … 記録対象外（GDD §12.7）
    const missionNumber =
      this.mode === "timeAttack" ? this.timeAttackMission : idx + 1;
    const keepsMissionTime =
      !this.customPlay && this.mode !== "survival" && this.mode !== "tutorial";
    const newRecord = keepsMissionTime ? this.records.submitMissionTime(missionNumber, time) : false;
    if (!this.customPlay && this.mode === "campaign") this.records.submitReached(idx + 2);
    if (newRecord) this.newRecordMissions.add(missionNumber);
    if (isAllClear) {
      this.buildAllClearText();
      this.finishRun(true);
    } else {
      this.clearFx = { time, newRecord, timer: BALANCE.FX.CLEAR_BANNER_TIME };
    }
  }

  /**
   * ランの終了（全クリア／ゲームオーバー）で記録と実績をまとめて提出する（GDD §8.7）。
   * ここが実績の唯一の提出点＝「クリアの度に少しずつ解除される」ような散らばりを作らない。
   */
  private finishRun(allCleared: boolean): void {
    // テストプレイ（§12.7）と練習（§8.8）は記録・実績とも対象外
    if (this.customPlay || this.mode === "tutorial") return;
    const snapshot = buildRunSnapshot(
      this.mode,
      this.difficulty,
      this.playerCount,
      allCleared,
      {
        clearedTimes: this.world.clearedTimes,
        missionIndex: this.world.missionIndex,
        lives: this.world.lives,
        livesAtStart: this.livesAtStart,
        lastClearTime: this.world.lastClearTime,
        timeAttackMission: this.timeAttackMission,
      },
    );
    if (this.mode === "survival") this.records.submitSurvival(snapshot.clearedCount);
    this.unlockedFx = this.achievements.submit(snapshot);
  }

  /** 全クリア画面のタイム一覧（各ミッション・合計・ベスト比較）を構築する（GDD §8.5） */
  private buildAllClearText(): void {
    const world = this.world;
    if (this.customPlay) {
      // テストプレイ：タイム表示のみ（ベスト比較・記録提出なし。GDD §12.7）
      const t = world.clearedTimes[0];
      this.allClearText = t !== undefined ? `タイム ${formatTime(t)}s（記録対象外）` : "";
      return;
    }
    const rows: ClearRow[] = [];
    for (let i = 0; i < world.missions.length; i++) {
      const t = world.clearedTimes[i];
      if (t === undefined) continue; // 途中ミッション開始のデバッグランでは一部欠ける
      rows.push({
        missionNumber: i + 1,
        time: t,
        best: this.records.missionBest(i + 1),
        isNewRecord: this.newRecordMissions.has(i + 1),
      });
    }
    const lines = formatClearRows(rows, formatTime);
    const total = world.totalTime;
    if (total !== null) {
      // 通しトータルベストは M1 から全ミッションを通したランのみ対象（GDD §8.5）
      const totalNewRecord = this.records.submitTotalTime(total);
      lines.push("", formatTotalRow(total, this.records.totalBest(), totalNewRecord, formatTime));
    }
    this.allClearText = lines.join("\n");
  }

  /** 戦車撃破の演出：破片パーティクル＋小フラッシュを発生させる（コード描画のみ。GDD §8.5） */
  private spawnDestroyFx(x: number, y: number): void {
    const F = BALANCE.FX;
    this.explosionsFx.push({
      x,
      y,
      age: 0,
      fromRadius: BALANCE.BULLET.RADIUS,
      toRadius: F.DESTROY_FLASH_RADIUS,
    });
    for (let i = 0; i < F.DESTROY_PARTICLES; i++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = F.PARTICLE_SPEED_MIN + Math.random() * (F.PARTICLE_SPEED_MAX - F.PARTICLE_SPEED_MIN);
      const size = F.PARTICLE_SIZE_MIN + Math.random() * (F.PARTICLE_SIZE_MAX - F.PARTICLE_SIZE_MIN);
      this.particles.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        age: 0,
        size,
        color: COLORS.DEBRIS[Math.floor(Math.random() * COLORS.DEBRIS.length)]!,
      });
    }
  }

  /** 盤面（床・グリッド・壁・破壊可能壁・穴）の描画。X 破壊やミッション切替時に呼び直す */
  private drawStage(): void {
    const t = BALANCE.TILE;
    const gfx = this.stageGfx;
    gfx.clear();

    // 床＋薄いグリッド線（タイトル画面と同じ絵。sceneUi の共通部品）
    drawFloorGrid(gfx);

    // 壁・破壊可能壁・穴
    const stage = this.world.stage;
    for (let r = 0; r < stage.rows; r++) {
      for (let c = 0; c < stage.cols; c++) {
        const ch = stage.grid[r]![c]!;
        const x = c * t;
        const y = r * t;
        if (ch === "#") {
          gfx.fillStyle(COLORS.WALL, 1);
          gfx.fillRect(x, y, t, t);
          gfx.fillStyle(COLORS.WALL_EDGE, 1); // 上面ハイライトでブロック感を出す
          gfx.fillRect(x + 2, y + 2, t - 4, 5);
        } else if (ch === "X") {
          // 破壊可能壁：茶系の土嚢風（恒久壁と色で区別。地雷の爆風で消える）
          gfx.fillStyle(COLORS.WALL_X, 1);
          gfx.fillRect(x, y, t, t);
          gfx.fillStyle(COLORS.WALL_X_EDGE, 1);
          gfx.fillRect(x + 2, y + 2, t - 4, 5);
          gfx.fillRect(x + 2, y + t / 2, t - 4, 4);
        } else if (ch === "H") {
          gfx.fillStyle(COLORS.HOLE_EDGE, 1);
          gfx.fillRect(x, y, t, t);
          gfx.fillStyle(COLORS.HOLE, 1);
          gfx.fillRect(x + 3, y + 3, t - 6, t - 6);
        }
      }
    }
  }

  /** 戦車1台の描画（車体矩形＋キャタピラ＋砲塔円＋砲身矩形） */
  /** シールダーの盾（守っている角度の弧）を描く。跳弾で背後を狙う判断材料になる（GDD §6 v0.14） */
  /**
   * 残弾・残地雷の表示文字列（●＝いま使える／○＝場に出ていて使えない）。
   * 上限はプレイヤーごとに独立（GDD §12.5）なので owner 単位で数える。
   */
  private ammoText(index: number): string {
    const p = this.world.players[index];
    if (!p) return "";
    const label = this.playerCount === 2 ? `P${index + 1} ` : "";
    if (!p.alive) return `${label}—`; // 退場中は残量を出さない
    const bullets = liveBulletCount(this.world.bullets, p);
    const mines = liveMineCount(this.world.mines, p);
    return `${label}弾 ${ammoPips(bullets, BALANCE.PLAYER.MAX_BULLETS)}　地雷 ${ammoPips(mines, BALANCE.MINE.MAX_PER_OWNER)}`;
  }

  /**
   * 終了画面（全クリア／ゲームオーバー）での再開操作。処理したら true。
   * R キーとクリックの両方から呼ぶ（同じ分岐を2か所に書かないため）。
   */
  private handleEndScreenInput(): boolean {
    const status = this.world.status;
    const ended = status === "allclear" || status === "gameover";
    if (!ended) return false;
    if (this.customPlay) {
      this.scene.start("EditorScene"); // テストプレイ終了 → エディタへ戻る（GDD §12.7）
      return true;
    }
    // 練習は勝っても負けてもタイトルへ（本編へ送り出す。GDD §8.8）
    if (this.mode === "tutorial") {
      this.scene.start("TitleScene");
      return true;
    }
    // タイムアタックは1面ごとの遊びなので、勝っても負けても選択画面へ戻す（GDD §8.7）
    if (this.mode === "timeAttack") {
      this.scene.start("MissionSelectScene");
      return true;
    }
    if (status === "allclear") {
      this.scene.start("TitleScene");
      return true;
    }
    // サバイバルは残機1なのでやり直し＝シャッフルからやり直す（同じ並びを覚えて攻略させない）
    if (this.mode === "survival") {
      this.scene.start("GameScene", { mode: "survival", playerCount: this.playerCount });
      return true;
    }
    this.restartRun(); // ゲームオーバー → M1 から再スタート
    return true;
  }

  /** このランで新たに解除した実績の告知（無ければ空文字。GDD §8.7） */
  private unlockedText(): string {
    if (this.unlockedFx.length === 0) return "";
    return `実績解除！ ${this.unlockedFx.map((a) => `★${a.name}`).join("　")}\n\n`;
  }

  /** サバイバルの成績（クリア数と自己ベスト。GDD §8.7） */
  private survivalResultText(): string {
    const cleared = this.world.clearedTimes.filter((t) => t !== undefined).length;
    const best = this.records.survivalBest();
    return `${cleared} 面クリア／自己ベスト ${best} 面`;
  }

  /** ランを最初からやり直す（ポーズ・NEW 表示・クリア演出もリセット） */
  private restartRun(): void {
    this.world.resetGame();
    this.paused = false;
    this.newRecordMissions.clear(); // ランのやり直し＝NEW 表示もリセット
    this.clearFx = null;
  }

  /**
   * 敵L「ランサー」の突進の予告線（GDD §6 v0.24.1。見た目のみ）。
   * 予備動作で固定された向きへ、突進が届く距離ぶんの線を引く。残り時間が減るほど濃くなる。
   * 線の向きと長さは core の値（dashAngle・DASH_SPEED×DASH_TIME）をそのまま使うので、
   * 「予告と違う方向へ飛んでくる」は起きない。
   */
  private drawDashWarning(e: TankBody & { dashAngle: number; windupLeft: number }): void {
    const c = BALANCE.LANCER;
    const g = this.dynGfx;
    const reach = c.DASH_SPEED * c.DASH_TIME;
    const progress = 1 - Math.max(0, e.windupLeft) / c.WINDUP_TIME; // 0→1
    g.lineStyle(BALANCE.FX.DASH_WARNING_WIDTH, COLORS.LANCER_TURRET, 0.25 + 0.55 * progress);
    g.lineBetween(
      e.x,
      e.y,
      e.x + Math.cos(e.dashAngle) * reach,
      e.y + Math.sin(e.dashAngle) * reach,
    );
  }

  /**
   * 敵Y「ミラー」の反射装甲（GDD §6 v0.24）。
   * 盾（吸収）と見分けがつくよう、**二重の白い弧**で「鏡面」であることを示す。
   * 判定と同じ角度（ARMOR_ARC）で描くので、見た目と当たり判定がずれない。
   */
  private drawArmor(e: TankBody & { armorAngle: number }): void {
    const g = this.dynGfx;
    const arc = BALANCE.MIRROR.ARMOR_ARC;
    for (const [radius, width, alpha] of [
      [e.radius + 6, 4, 0.95],
      [e.radius + 11, 2, 0.55],
    ] as const) {
      g.lineStyle(width, COLORS.MIRROR_ARMOR, alpha);
      g.beginPath();
      g.arc(e.x, e.y, radius, e.armorAngle - arc, e.armorAngle + arc);
      g.strokePath();
    }
  }

  private drawShield(e: TankBody & { shieldAngle: number }): void {
    const g = this.dynGfx;
    const r = e.radius + 6;
    g.lineStyle(4, COLORS.SHIELDER_SHIELD, 0.95);
    g.beginPath();
    g.arc(e.x, e.y, r, e.shieldAngle - BALANCE.SHIELDER.SHIELD_ARC, e.shieldAngle + BALANCE.SHIELDER.SHIELD_ARC);
    g.strokePath();
  }

  /**
   * 弾を描く（GDD §5「弾の見た目」v0.16／v0.20。**見た目のみ**）。
   * 当たり判定は core 側の「中心 (x,y)・半径 b.radius の円」のままで、ここでは一切触らない。
   * 種別（b.style）で見た目を分ける。挙動の数値からは推測しない（数値を変えると絵が変わってしまうため）。
   */
  private drawBullet(b: Bullet): void {
    const gfx = this.dynGfx;
    gfx.save();
    gfx.translateCanvas(b.x, b.y);
    // 速度ゼロの弾（テストで直接置いた弾など）は atan2 が 0 を返して右向きになる
    const angle = Math.atan2(b.vy, b.vx);
    if (b.style === "prism") {
      this.drawPrismBullet(b); // 結晶は進行方向を持たない（自転する）
    } else {
      gfx.rotateCanvas(angle);
      if (b.style === "sniper") this.drawSniperBullet(b);
      else this.drawMissile(b);
    }
    gfx.restore();
  }

  /**
   * 通常弾・榴弾：ミサイル型。
   * 形状は core/missileShape.ts が持ち（弾頭の先端＝当たり判定の円の縁、という約束を
   * tests/missileShape.test.ts が担保する）、ここは塗るだけ。
   */
  private drawMissile(b: Bullet): void {
    const gfx = this.dynGfx;
    const isShell = b.style === "shell"; // 敵M「ボマー」の榴弾は暖色で区別する（GDD §6）
    const body = isShell ? COLORS.SHELL : COLORS.BULLET;
    const edge = isShell ? COLORS.SHELL_EDGE : COLORS.BULLET_EDGE;
    // 噴射炎は弾ごとに位相をずらして明滅させ、全弾が同時に点滅しないようにする
    const phase =
      (this.time.now / 1000) * BALANCE.FX.MISSILE_FLAME_HZ + (b.x + b.y) * MISSILE_PHASE_SCATTER;
    const shape = missileShape(b.radius, (Math.sin(phase) + 1) / 2);

    gfx.fillStyle(COLORS.MISSILE_FLAME, BALANCE.FX.MISSILE_FLAME_ALPHA);
    gfx.fillTriangle(...shape.flameTri);
    gfx.fillStyle(COLORS.MISSILE_FLAME_CORE, BALANCE.FX.MISSILE_FLAME_ALPHA);
    gfx.fillTriangle(...shape.flameCoreTri);

    gfx.fillStyle(edge, 1);
    for (const fin of shape.finTris) gfx.fillTriangle(...fin);

    gfx.fillStyle(body, 1);
    const r = shape.bodyRect;
    gfx.fillRect(r.x, r.y, r.w, r.h);
    gfx.fillTriangle(...shape.noseTri);
  }

  /**
   * 敵C「スナイパー」弾：細長い徹甲弾＋後方へ伸びる曳光（GDD §5 v0.20）。
   * 340px/s と最速なので「速くて細い」ことが一目で分かる形にする。
   * 形状は core/missileShape.ts が持ち、先端が当たり判定の縁に一致することをテストで担保する。
   */
  private drawSniperBullet(b: Bullet): void {
    const gfx = this.dynGfx;
    const s = sniperShape(b.radius);
    gfx.fillStyle(COLORS.SNIPER_TRAIL, BALANCE.FX.SNIPER_TRAIL_ALPHA);
    gfx.fillTriangle(...s.trailTri);
    gfx.fillStyle(COLORS.SNIPER_BULLET, 1);
    gfx.fillRect(s.bodyRect.x, s.bodyRect.y, s.bodyRect.w, s.bodyRect.h);
    gfx.fillTriangle(...s.tipTri);
  }

  /**
   * 敵G「プリズム」弾：自転する結晶＋残り反射回数ぶんの輪（GDD §5 v0.20）。
   * 3回反射して盤面を長く飛び回る弾なので、「あと何回跳ねるか」を輪の数で読めるようにする。
   * 結晶の実体は当たり判定と同じ大きさで、輪はその外側に薄く描く（実体が判定より大きく見えない）。
   */
  private drawPrismBullet(b: Bullet): void {
    const gfx = this.dynGfx;
    const spin =
      (this.time.now / 1000) * BALANCE.FX.PRISM_SPIN + (b.x + b.y) * MISSILE_PHASE_SCATTER;
    const left = Math.max(0, (b.maxBounces ?? BALANCE.BULLET.MAX_BOUNCES) - b.bounces);
    const s = prismShape(b.radius, spin, left);

    gfx.lineStyle(1, COLORS.PRISM_BULLET_EDGE, BALANCE.FX.PRISM_RING_ALPHA);
    for (const rr of s.ringRadii) gfx.strokeCircle(0, 0, rr);

    gfx.fillStyle(COLORS.PRISM_BULLET, 1);
    gfx.fillPoints(
      s.crystal.map(([x, y]) => new Phaser.Geom.Point(x, y)),
      true,
    );
    gfx.lineStyle(1, COLORS.PRISM_BULLET_EDGE, 1);
    for (const [x, y] of s.edges) gfx.lineBetween(0, 0, x, y);
  }

  private drawTank(tank: TankBody, body: number, track: number, turret: number): void {
    const gfx = this.dynGfx;
    const s = tank.half * 2;

    // 車体（bodyAngle で回転）
    gfx.save();
    gfx.translateCanvas(tank.x, tank.y);
    gfx.rotateCanvas(tank.bodyAngle);
    gfx.fillStyle(track, 1); // キャタピラ（左右の帯）
    gfx.fillRect(-s / 2, -s / 2, s, 7);
    gfx.fillRect(-s / 2, s / 2 - 7, s, 7);
    gfx.fillStyle(body, 1); // 車体中央
    gfx.fillRect(-s / 2, -s / 2 + 7, s, s - 14);
    gfx.restore();

    // 砲塔（turretAngle で回転）
    gfx.save();
    gfx.translateCanvas(tank.x, tank.y);
    gfx.rotateCanvas(tank.turretAngle);
    gfx.fillStyle(turret, 1);
    gfx.fillRect(0, -3, tank.half + 8, 6); // 砲身
    gfx.fillCircle(0, 0, 9); // 砲塔リング
    gfx.fillStyle(body, 1);
    gfx.fillCircle(0, 0, 5); // 砲塔中心
    gfx.restore();
  }

  /** 毎フレームの動的描画（盤面キャッシュ・戦車・弾・地雷・爆発・HUD・オーバーレイ・カーソル） */
  private redraw(pointer: Phaser.Input.Pointer): void {
    const world = this.world;

    // 盤面はワールドの版が変わった時のみ描き直す（ミッション切替・X 破壊）
    if (world.stageVersion !== this.lastStageVersion) {
      this.drawStage();
      this.lastStageVersion = world.stageVersion;
    }

    this.dynGfx.clear();

    // 地雷（本体＋点滅ランプ。起爆が近いことは点滅で伝える。
    // 形は共通で、プレイヤー設置＝従来色／敵（マインレイヤー）設置＝琥珀ランプの配色差で識別）
    for (const m of world.mines) {
      const isPlayerMine = m.ownerIsPlayer; // 設置時に確定している（毎フレームの owner 探索は不要）
      this.dynGfx.fillStyle(isPlayerMine ? COLORS.MINE : COLORS.ENEMY_MINE, 1);
      this.dynGfx.fillCircle(m.x, m.y, BALANCE.MINE.RADIUS);
      const blinkOn = Math.floor(m.fuse * BALANCE.FX.MINE_BLINK_HZ * 2) % 2 === 0;
      if (blinkOn) {
        this.dynGfx.fillStyle(isPlayerMine ? COLORS.MINE_LAMP : COLORS.ENEMY_MINE_LAMP, 1);
        this.dynGfx.fillCircle(m.x, m.y, BALANCE.MINE.RADIUS / 2);
      }
    }

    // 敵戦車（配色は enemyRegistry の1エントリから引く。退場者は描かない）
    for (const e of world.enemies) {
      if (!e.alive) continue;
      const col = ENEMY_DEFS[e.kind].colors;
      this.drawTank(e, col.body, col.track, col.turret);
      // 敵S「シールダー」だけは盾の弧も描く（守っている向きが一目で分かるように）
      if (e.kind === "shielder") this.drawShield(e);
      // 敵Y「ミラー」は反射装甲の弧を描く（正面から撃つと返ってくる向きが読めるように）
      if (e.kind === "mirror") this.drawArmor(e);
      // 敵L「ランサー」は予備動作のあいだ、突進する線を予告する（見てから横へずれられるように）
      if (e.kind === "lancer" && e.state === "WINDUP") this.drawDashWarning(e);
    }
    for (const p of world.players) {
      if (!p.alive) continue;
      if (p.index === 0) {
        this.drawTank(p, COLORS.PLAYER_BODY, COLORS.PLAYER_TRACK, COLORS.PLAYER_TURRET);
      } else {
        this.drawTank(p, COLORS.P2_BODY, COLORS.P2_TRACK, COLORS.P2_TURRET);
      }
    }

    // 弾（ミサイル型。当たり判定は従来どおり中心・半径 b.radius の円で、見た目は影響しない）
    for (const b of world.bullets) this.drawBullet(b);

    // 爆発フラッシュ（開始半径→最終半径へ拡大しながらフェードアウト。地雷＝爆風大／撃破＝小）
    for (const fx of this.explosionsFx) {
      const k = fx.age / BALANCE.FX.EXPLOSION_TIME; // 0→1
      const radius = fx.fromRadius + (fx.toRadius - fx.fromRadius) * k;
      this.dynGfx.fillStyle(COLORS.EXPLOSION, 1 - k);
      this.dynGfx.fillCircle(fx.x, fx.y, radius);
    }

    // 撃破破片パーティクル（矩形破片が飛び散りフェードアウト。GDD §8.5）
    for (const p of this.particles) {
      const alpha = 1 - p.age / BALANCE.FX.PARTICLE_LIFE;
      this.dynGfx.fillStyle(p.color, alpha);
      this.dynGfx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
    }

    // HUD（ミッション番号・難易度・残機・撃破数。2P 時は P1/P2 の生存状態も表示。GDD §8・§8.3・§12.5）
    // モード名はキャンペーン以外のときだけ出す（従来の表示を変えないため。GDD §8.7）
    const modeTag = this.mode === "campaign" || this.customPlay ? "" : `[${MODE_LABELS[this.mode]}]　`;
    const missionLabel =
      this.mode === "timeAttack"
        ? `MISSION ${this.timeAttackMission}`
        : `MISSION ${world.missionIndex + 1}/${world.missions.length}`;
    // 残機はキャンペーンのときだけ出す。タイムアタック・サバイバルは常に1機なので
    // 表示しても情報が無く、モード名を足したぶん中央の TIME 表示に食い込んでしまう
    const livesTag = this.mode === "campaign" ? `　残機: ${world.lives}` : "";
    let left = `${modeTag}${missionLabel}　[${DIFFICULTY_LABELS[this.difficulty]}]${livesTag}`;
    if (this.playerCount === 2) {
      // 中央のタイム表示と重ならないよう短い記号で示す（◆=生存 ✕=退場）
      const stateOf = (i: number): string => (world.players[i]?.alive ? "◆" : "✕");
      left += `　P1${stateOf(0)} P2${stateOf(1)}`;
    }
    this.hudLeft.setText(left);
    this.hudRight.setText(`撃破: ${world.kills}　敵: ${world.enemiesLeft()}${SFX.muted ? "　[消音]" : ""}`);
    // 現ミッションの経過タイム（0.1秒単位。固定幅にそろえて桁ブレを防ぐ。GDD §8.5）
    this.hudTime.setText(`TIME ${formatTime(world.missionTime).padStart(6, " ")}`);
    // 残弾・残地雷（●＝撃てる／○＝場に出ていて撃てない。GDD §8 v0.17）
    this.hudAmmo1.setText(this.ammoText(0));
    this.hudAmmo2.setText(this.playerCount === 2 ? this.ammoText(1) : "");
    // ミッションが hint を持つとき（＝チュートリアル）だけ一言を出す。GDD §8.8
    this.hudHint.setText(world.missions[world.missionIndex]?.hint ?? "");

    // オーバーレイ
    const h = BALANCE.TILE * BALANCE.ROWS;
    let title = "";
    let sub = "";
    let subColor: string = COLORS.HUD_CSS;
    if (this.paused) {
      title = "PAUSED";
      sub = this.pauseHelpText; // プレイ中に操作を確認できる唯一の場所（GDD §8 v0.17）
    } else if (world.status === "banner") {
      if (this.clearFx) {
        // ミッションクリア演出：タイム＋ベスト更新なら NEW RECORD!（GDD §8.5）
        title = "CLEAR!";
        sub = `タイム ${formatTime(this.clearFx.time)}s${this.clearFx.newRecord ? "　NEW RECORD!" : ""}`;
        if (this.clearFx.newRecord) subColor = COLORS.RECORD_CSS;
      } else {
        title = `MISSION ${world.missionIndex + 1}`;
        sub = world.missions[world.missionIndex]!.name;
      }
    } else if (world.status === "gameover") {
      title = "GAME OVER";
      sub = this.customPlay
        ? "R またはクリックでエディタへ戻る"
        : this.mode === "timeAttack"
          ? `${this.unlockedText()}R またはクリックでミッション選択へ`
          : this.mode === "survival"
            ? `${this.survivalResultText()}\n\n${this.unlockedText()}R またはクリックでもう一度（並びはシャッフルし直す）`
            : "R またはクリックで M1 から再スタート";
    } else if (world.status === "allclear") {
      if (this.mode === "tutorial") {
        title = "れんしゅう おわり";
        sub = "これで基本はすべてです。\n\nR またはクリックでタイトルへ（本編へどうぞ）";
      } else if (this.mode === "timeAttack") {
        title = "CLEAR!";
        sub =
          `M${this.timeAttackMission} タイム ${formatTime(world.lastClearTime ?? 0)}s\n\n` +
          `${this.unlockedText()}R またはクリックでミッション選択へ`;
      } else if (this.mode === "survival") {
        title = "SURVIVED!";
        sub = `${this.survivalResultText()}\n\n${this.unlockedText()}R またはクリックでタイトルへ`;
      } else {
        title = this.customPlay ? "CLEAR!" : "ALL CLEAR!";
        sub = this.customPlay
          ? `${this.allClearText}\n\nR またはクリックでエディタへ戻る`
          : `全ミッション制覇！ 撃破: ${world.kills}\n\n` +
            `${this.allClearText}\n\n` +
            `${this.unlockedText()}R またはクリックでタイトルへ`;
      }
    }
    const showOverlay = title !== "";
    // オーバーレイの版組は3種類（GDD §8.5・§8 v0.17）：
    //   allclear … タイム一覧が最大52行になるので上寄せ・等幅小フォント
    //   paused   … 操作一覧が複数行なので、中央寄せだとタイトルに食い込む。見出しの下へ上寄せする
    //   normal   … 1行の短い文なので従来どおり中央寄せ
    // setFontSize/setLineSpacing/setColor は Phaser 側に「同じ値なら無視」の判定がなく、
    // 呼ぶたびに Text の再描画＋テクスチャ再アップロードが走るため、変わったフレームだけ適用する。
    const layout = chooseOverlayLayout(this.paused, world.status);
    if (layout !== this.overlayLayout) {
      this.overlayLayout = layout;
      if (layout === "allclear") {
        this.overlayTitle.setY(64);
        this.overlaySub
          .setY(104)
          .setOrigin(0.5, 0)
          .setFontFamily(MONO_FONT)
          .setFontSize(15)
          .setLineSpacing(5);
      } else if (layout === "paused") {
        this.overlayTitle.setY(h / 2 - 60);
        this.overlaySub
          .setY(h / 2 - 20)
          .setOrigin(0.5, 0)
          .setFontFamily("sans-serif")
          .setFontSize(16)
          .setLineSpacing(6);
      } else {
        this.overlayTitle.setY(h / 2 - 18);
        this.overlaySub
          .setY(h / 2 + 26)
          .setOrigin(0.5, 0.5)
          .setFontFamily("sans-serif")
          .setFontSize(16)
          .setLineSpacing(0);
      }
    }
    if (subColor !== this.overlaySubColor) {
      this.overlaySubColor = subColor;
      this.overlaySub.setColor(subColor);
    }
    this.overlayGfx.setVisible(showOverlay);
    this.overlayTitle.setVisible(showOverlay).setText(title);
    this.overlaySub.setVisible(showOverlay).setText(sub);

    // 仮想コントロール（タッチ検知時のみ。GDD §3.5）
    this.drawTouchUi();

    // 十字カーソル（照準位置。タッチ中はタッチ点、それ以外はマウス。オーバーレイより前面）
    const gfx = this.crosshairGfx;
    gfx.clear();
    // オーバーレイ表示中（ポーズ・バナー・終了画面）は隠す。文字に重なって読めなくなるため（GDD §8 v0.17）
    if (this.paused || this.world.status !== "playing") return;
    const aim = this.lastTouch?.aim;
    const x = aim ? aim.x : toGameCoord(pointer.x);
    const y = aim ? aim.y : toGameCoord(pointer.y);
    gfx.lineStyle(1.5, COLORS.CROSSHAIR, 1);
    gfx.beginPath();
    gfx.moveTo(x - 10, y);
    gfx.lineTo(x - 4, y);
    gfx.moveTo(x + 4, y);
    gfx.lineTo(x + 10, y);
    gfx.moveTo(x, y - 10);
    gfx.lineTo(x, y - 4);
    gfx.moveTo(x, y + 4);
    gfx.lineTo(x, y + 10);
    gfx.strokePath();
    gfx.strokeCircle(x, y, 2);
  }
}
