import { defineConfig } from "vitest/config";

// Пакет живёт внутри репо PingPoint — без своего конфига vitest наследует
// корневой (coverage-v8 другой мажорной версии) и падает на старте.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    coverage: { enabled: false },
    testTimeout: 30000,
  },
});
