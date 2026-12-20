import { test, expect } from './fixtures';
test.describe('shop', () => {
  test('products page loads', async ({ page }) => {
    await page.goto('/products');
    await expect(page.getByText('Products')).toBeVisible();
  });
});
