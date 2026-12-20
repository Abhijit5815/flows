import { defineConfig } from '@playwright/test';
// Uses the Google Chrome you already have, so nothing else is downloaded.
export default defineConfig({ testDir: './e2e', use: { baseURL: 'http://127.0.0.1:4173', channel: 'chrome' } });
