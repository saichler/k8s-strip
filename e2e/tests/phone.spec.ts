import type { Page } from '@playwright/test';
import { entry, expect, login, namespaceRow, test } from '../lib/fixtures';
import * as kube from '../lib/kube';

async function expectFits(page: Page, view: string) {
  const overflow = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const outside = [...document.querySelectorAll('body *')].filter((node) => {
      const box = node.getBoundingClientRect();
      return box.width > 0 && (box.left < -0.5 || box.right > width + 0.5);
    });
    return outside.map((node) => `${node.tagName}#${node.id}`);
  });
  expect(overflow, `${view} fits the screen`).toEqual([]);
  const wrapped = await page.evaluate(() => [...document.querySelectorAll('button')].filter((button) => {
    const text = document.createRange();
    text.selectNodeContents(button);
    return new Set([...text.getClientRects()].map((line) => line.top)).size > 1;
  }).map((button) => button.textContent));
  expect(wrapped, `${view} button labels stay on one line`).toEqual([]);
  await page.screenshot({ path: `test-results/phone-${view}.png`, fullPage: true });
}

test('E15 the main flows work on a phone', async ({ page, uiUrl, newNamespace }) => {
  const namespace = newNamespace('phone-with-a-rather-long-namespace-name');
  kube.apply(kube.deployment(namespace), kube.barePod(namespace, 'a-pod-without-a-controller-and-a-long-name'));
  const before = (await kube.waitRunning(namespace, 3)).map((pod) => pod.metadata.uid);

  await page.goto(uiUrl);
  await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible();
  await expectFits(page, 'login');
  await login(page, kube.adminPassword());
  await expect(page.getByText('No namespaces yet')).toBeVisible();

  await page.getByLabel('Add a namespace').fill(namespace);
  await page.getByRole('button', { name: 'Add', exact: true }).tap();
  await expect(page.getByRole('dialog')).toContainText(namespace);
  await expectFits(page, 'confirm');
  await page.getByRole('button', { name: 'Add and restart' }).tap();
  await expect(namespaceRow(page, namespace)).toContainText('2 of 3 stripped', { timeout: 90_000 });
  await expect(namespaceRow(page, namespace)).toContainText('Needs manual restart');
  await expectFits(page, 'status');
  const restarted = kube.pods(namespace).filter((pod) => !before.includes(pod.metadata.uid));
  expect(restarted).toHaveLength(2);

  await kube.waitApplied([namespace]);
  await page.getByRole('button', { name: `Remove ${namespace}` }).tap();
  await page.getByRole('button', { name: 'Remove and restart' }).tap();
  await expect(entry(page, namespace)).toHaveCount(0);
  await expect(page.getByText('No namespaces yet')).toBeVisible();
});
