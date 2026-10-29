import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		testTimeout: 20_000,
		include: ["test/**/*.test.ts"],
		globalSetup: ["test/support/global_setup.ts"],
	},
});
