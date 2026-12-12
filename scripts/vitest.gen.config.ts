// ステージ生成器（scripts/generateMissions.ts）だけを走らせるための Vitest 設定。
// 通常のテスト（vite.config.ts）は tests/ しか拾わないので、生成器は `npm run generate:missions` で明示的に動かす。
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["scripts/generateMissions.ts"],
  },
});
