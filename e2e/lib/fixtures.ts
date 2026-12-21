import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { test as base, expect, type Page } from '@playwright/test';
import { adminPassword, configure, CONTEXT, kubectl, SELF, waitSelfReady } from './kube';

/** Makes a Service of k8s-strip reachable from here, until k8s-strip restarts. */
export async function portForward(service: string): Promise<{ url: string; stop: () => void }> {
  const forward = spawn('kubectl', ['--context', CONTEXT, '-n', SELF, 'port-forward', `service/${service}`, ':443']);
  const port = await new Promise<string>((resolve, reject) => {
    let output = '';
    forward.stdout.on('data', (data) => {
      output += data;
      const match = /127\.0\.0\.1:(\d+)/.exec(output);
      if (match) resolve(match[1]);
    });
    forward.stderr.on('data', (data) => { output += data; });
    forward.on('exit', () => reject(new Error(`port-forward ended: ${output}`)));
  });
  return { url: `https://localhost:${port}`, stop: () => { forward.kill(); } };
}

interface Fixtures {
  /** Creates a namespace that is deleted after the test. */
  newNamespace: (label: string) => string;
  /** An unused namespace name whose namespace, if created, is deleted too. */
  reserveName: (label: string) => string;
  /** The UI's address, through a port-forward. */
  uiUrl: string;
  /** A page that is logged in. */
  app: Page;
  cleanConfig: void;
}

export const test = base.extend<Fixtures>({
  cleanConfig: [async ({}, use) => {
    waitSelfReady();
    await configure([]);
    await use();
    waitSelfReady();
    await configure([]);
  }, { auto: true }],

  reserveName: async ({}, use) => {
    const names: string[] = [];
    await use((label) => {
      const name = `e2e-${label}-${randomBytes(3).toString('hex')}`;
      names.push(name);
      return name;
    });
    if (names.length > 0) kubectl(['delete', 'namespace', ...names, '--ignore-not-found', '--wait=false']);
  },

  newNamespace: async ({ reserveName }, use) => {
    await use((label) => {
      const name = reserveName(label);
      kubectl(['create', 'namespace', name]);
      return name;
    });
  },

  uiUrl: async ({}, use) => {
    const forward = await portForward('k8s-strip-ui');
    await use(forward.url);
    forward.stop();
  },

  app: async ({ page, uiUrl }, use) => {
    await page.goto(uiUrl);
    await login(page, adminPassword());
    await expect(page.getByRole('heading', { name: 'Configured' })).toBeVisible();
    await use(page);
  },
});

export { expect };

export async function login(page: Page, password: string): Promise<void> {
  await page.getByLabel('Username').fill('admin');
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Log in' }).click();
}

export async function submitAdd(page: Page, name: string): Promise<void> {
  await page.getByLabel('Add a namespace').fill(name);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
}

/** Opens the confirmation for adding an entry. */
export async function startAdd(page: Page, name: string): Promise<void> {
  await submitAdd(page, name);
  await expect(page.getByRole('dialog')).toContainText(`Add ${name}?`);
}

export async function addEntry(page: Page, name: string): Promise<void> {
  await startAdd(page, name);
  await page.getByRole('button', { name: 'Add and restart' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
}

export async function removeEntry(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: `Remove ${name}`, exact: true }).click();
  await page.getByRole('button', { name: 'Remove and restart' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
}

export function entry(page: Page, name: string) {
  return page.locator(`#entries [data-entry="${name}"]`);
}

export function namespaceRow(page: Page, name: string) {
  return page.locator(`[data-namespace="${name}"]`);
}
