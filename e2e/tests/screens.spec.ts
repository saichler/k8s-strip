import type { Locator, Page } from '@playwright/test';
import { addEntry, entry, expect, login, namespaceRow, startAdd, submitAdd, test } from '../lib/fixtures';
import * as kube from '../lib/kube';

// E16: every element of every screen that the scenarios in ui.spec.ts do not
// cover. COVERAGE.md maps each element to its test. Runs on desktop and phone.

const ROLLOUT = { timeout: 90_000 };

test('E16 login: fields are required, Enter submits, errors are shown and cleared', async ({ page, uiUrl }) => {
  await page.goto(uiUrl);
  const username = page.getByLabel('Username');
  const password = page.getByLabel('Password');
  const error = page.locator('#login-error');
  await expect(page).toHaveTitle('k8s-strip');
  await expect(page.getByRole('heading', { name: 'k8s-strip' })).toBeVisible();
  await expect(page.locator('#app-view')).toBeHidden();
  await expect(username).toBeFocused();
  await expect(password).toHaveAttribute('type', 'password');

  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.locator('#username:invalid')).toBeVisible();
  await username.fill('admin');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.locator('#password:invalid')).toBeFocused();
  await expect(error).toBeEmpty();

  await username.fill('somebody');
  await password.fill(kube.adminPassword());
  await password.press('Enter');
  await expect(error).toHaveText('wrong username or password');

  await username.fill('admin');
  await password.press('Enter');
  await expect(page.getByRole('heading', { name: 'Configured' })).toBeVisible();
  await expect(page.locator('#login-view')).toBeHidden();

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Configured' }), 'a reload keeps the session').toBeVisible();
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(username, 'no credentials are left in the form').toHaveValue('');
  await expect(password).toHaveValue('');
  await expect(error).toBeEmpty();
});

test('E16 login: five failures lock the login for a minute', async ({ page, uiUrl }) => {
  test.setTimeout(180_000);
  await page.goto(uiUrl);
  const error = page.locator('#login-error');
  let unlocked = false;
  try {
    const failed = () => page.waitForResponse((response) => response.url().endsWith('/api/login'));
    for (let attempt = 1; attempt <= 5; attempt++) {
      const response = failed();
      await login(page, 'wrong');
      expect((await response).status()).toBe(401);
    }
    const locked = Date.now();
    await login(page, kube.adminPassword());
    await expect(error).toHaveText('too many failed logins, try again in a minute');
    await expect(page.locator('#app-view')).toBeHidden();

    // The right password keeps being refused, without extending the lockout,
    // until the minute is over.
    await expect(async () => {
      await login(page, kube.adminPassword());
      await expect(page.getByRole('heading', { name: 'Configured' })).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 90_000, intervals: [5_000] });
    unlocked = true;
    const waited = Date.now() - locked;
    expect(waited, 'locked for about a minute').toBeGreaterThan(55_000);
    expect(waited).toBeLessThan(80_000);
    await expect(page.locator('#login-view')).toBeHidden();
  } finally {
    if (!unlocked) {
      // Ends the lockout for the next tests.
      kube.kubectl(['-n', kube.SELF, 'rollout', 'restart', 'deployment/k8s-strip']);
      kube.waitSelfReady();
    }
  }
});

test('E16 main page: empty state, titles and the add field', async ({ app, newNamespace }) => {
  const namespace = newNamespace('field');
  const field = app.getByLabel('Add a namespace');
  const error = app.locator('#add-error');
  await expect(app.getByText('No namespaces yet. Nothing is stripped.')).toBeVisible();
  await expect(app.getByText('Add a namespace to see its pods here.')).toBeVisible();
  await expect(app.getByRole('heading', { name: 'Pods' })).toBeVisible();
  for (const banner of ['#connection-error', '#applying', '#errors']) await expect(app.locator(banner)).toBeHidden();

  const suggestions = () => app.locator('#candidates option').evaluateAll(
    (options) => options.map((option) => (option as HTMLOptionElement).value));
  await field.focus();
  await expect.poll(suggestions).toEqual(expect.arrayContaining(['*', 'default', namespace]));
  expect(await suggestions()).not.toContain('kube-system');

  await app.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(app.locator('#add-name:invalid')).toBeVisible();
  await expect(app.getByRole('dialog')).toBeHidden();
  await submitAdd(app, 'Not_Valid');
  await expect(error).toContainText('invalid namespace name "Not_Valid"');
  await expect(app.getByRole('dialog')).toBeHidden();

  await field.fill(`  ${namespace}  `);
  await field.press('Enter');
  await expect(app.getByRole('dialog'), 'spaces around the name are ignored').toContainText(`Add ${namespace}?`);
  await expect(error, 'the old error is gone').toBeEmpty();
  await app.getByRole('button', { name: 'Add and restart' }).click();
  await expect(entry(app, namespace)).toBeVisible();
  await expect(field, 'the field is ready for the next name').toHaveValue('');
  await field.blur();
  await field.focus();
  await expect.poll(suggestions, 'configured names are not suggested').not.toContain(namespace);
  await expect(namespaceRow(app, namespace)).toContainText('0 of 0 stripped');
});

test('E16 popup: cancel, Escape, no affected namespace and an error', async ({ app, newNamespace, reserveName }) => {
  const namespace = newNamespace('popup');
  const missing = reserveName('missing');
  const dialog = app.getByRole('dialog');

  await startAdd(app, missing);
  await expect(dialog).toContainText('No existing namespace is affected, so no pods will restart.');
  await expect(dialog.getByRole('listitem')).toHaveCount(0);
  await app.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  expect(kube.readConfig()).not.toContain(missing);

  // Somebody else adds the same namespace while the popup is open.
  await startAdd(app, namespace);
  await expect(dialog).toContainText('The pods in these namespaces will restart now:');
  await kube.configure([namespace]);
  await app.getByRole('button', { name: 'Add and restart' }).click();
  await expect(dialog.locator('#confirm-error')).toHaveText(`"${namespace}" is already in the list`);
  await expect(app.getByRole('button', { name: 'Add and restart' })).toBeEnabled();
  await app.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();

  const remove = app.getByRole('button', { name: `Remove ${namespace}`, exact: true });
  await remove.click();
  await expect(dialog).toContainText(`Remove ${namespace}?`);
  await expect(dialog.getByRole('listitem')).toHaveText([namespace]);
  await expect(dialog.locator('#confirm-error'), 'the old error is gone').toBeEmpty();
  await app.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  await expect(entry(app, namespace)).toBeVisible();
  expect(kube.readConfig()).toContain(namespace);
});

test('E16 popup: a session that ends while it is open leads to the login', async ({ app, context, reserveName }) => {
  const name = reserveName('ended');
  await startAdd(app, name);
  const [cookie] = await context.cookies();
  await context.addCookies([{ ...cookie, value: 'ended' }]);
  await expect(app.getByRole('button', { name: 'Log in' })).toBeVisible();
  await expect(app.getByRole('dialog')).toBeHidden();
  await expect(app.locator('#app-view')).toBeHidden();
  expect(kube.readConfig()).not.toContain(name);
});

test('E16 popup: confirming after the session ended changes nothing and leads to the login', async ({ app, context, reserveName }) => {
  const name = reserveName('late');
  await startAdd(app, name);
  // Keep the page from noticing by itself, so that the click finds out.
  const stale = await (await app.request.get(new URL('/api/status', app.url()).href)).text();
  await app.route('**/api/status', (route) => route.fulfill({ contentType: 'application/json', body: stale }));
  const [cookie] = await context.cookies();
  await context.addCookies([{ ...cookie, value: 'ended' }]);
  await app.getByRole('button', { name: 'Add and restart' }).click();
  await expect(app.getByRole('button', { name: 'Log in' })).toBeVisible();
  await expect(app.getByRole('dialog')).toBeHidden();
  expect(kube.readConfig()).not.toContain(name);
});

test('E16 the * entry is explained, and * is suggested only once', async ({ app }) => {
  await addEntry(app, '*');
  await expect(entry(app, '*')).toContainText('* (all except system namespaces)');
  await app.getByLabel('Add a namespace').focus();
  await expect.poll(() => app.locator('#candidates option').count()).toBeGreaterThan(0);
  await expect.poll(() => app.locator('#candidates option[value="*"]').count()).toBe(0);
});

test('E16 a pod that cannot be fully stripped is explained', async ({ app, newNamespace }) => {
  const namespace = newNamespace('notes');
  await addEntry(app, namespace);
  await kube.waitApplied([namespace]);
  const container = { ...kube.pauseContainer(), args: ['-Xms64m'] };
  kube.apply({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'only-xms', namespace }, spec: kube.podSpec(container) });
  const notes = namespaceRow(app, namespace).locator('.notes');
  await expect(notes).toContainText('Not fully stripped', ROLLOUT);
  await expect(notes).toContainText('only-xms: container main: -Xms kept, it is the only argument');
  await expect(namespaceRow(app, namespace)).toContainText('0 of 1 stripped');
});

test('E16 banner: the connection is lost and comes back', async ({ app, context }) => {
  const banner = app.locator('#connection-error');
  await context.setOffline(true);
  await expect(banner).toContainText('Cannot load the status');
  await submitAdd(app, 'anything');
  await expect(app.locator('#add-error')).not.toBeEmpty();
  await context.setOffline(false);
  await expect(banner).toBeHidden();
});

test('E16 banner: a change is shown while it is being applied', async ({ app, newNamespace }) => {
  const namespace = newNamespace('slow');
  const unblock = await kube.blockWebhook(namespace);
  try {
    await addEntry(app, namespace);
    await expect(app.locator('#applying')).toHaveText('Applying the change and restarting pods…');
  } finally {
    unblock();
  }
  await kube.waitApplied([namespace]);
  await expect(app.locator('#applying')).toBeHidden();
  await expect(app.locator('#errors')).toBeEmpty();
});

// Every text and control colour, on the backgrounds it is used on, in both themes.
const COLOUR_PAIRS: [string, string, number][] = [
  ['--text', '--page', 4.5], ['--text', '--surface', 4.5], ['--muted', '--page', 4.5], ['--muted', '--surface', 4.5],
  ['--on-accent', '--accent', 4.5], ['--error', '--page', 4.5], ['--error', '--surface', 4.5],
  ['--error', '--error-surface', 4.5], ['--warning', '--surface', 4.5], ['--text', '--info-surface', 4.5],
  // Outlines, borders of the primary button.
  ['--accent', '--page', 3], ['--accent', '--surface', 3],
];

async function contrasts(page: Page): Promise<string[]> {
  return page.evaluate((pairs) => {
    const probe = document.createElement('div');
    document.body.append(probe);
    const resolve = (variable: string) => {
      probe.style.color = `var(${variable})`;
      return getComputedStyle(probe).color.match(/[\d.]+/g)!.slice(0, 3).map(Number);
    };
    const luminance = (rgb: number[]) => {
      const [r, g, b] = rgb.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const failures: string[] = [];
    for (const [fg, bg, minimum] of pairs) {
      const [a, b] = [luminance(resolve(fg)), luminance(resolve(bg))];
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      if (ratio < minimum) failures.push(`${fg} on ${bg}: ${ratio.toFixed(2)}`);
    }
    probe.remove();
    return failures;
  }, COLOUR_PAIRS);
}

function background(locator: Locator): Promise<string> {
  return locator.evaluate((element) => getComputedStyle(element).backgroundColor);
}

test.describe('E16 dark theme', () => {
  test.use({ colorScheme: 'dark' });

  test('E16 dark theme: every screen follows the system setting and stays readable', async ({ page, uiUrl, reserveName }) => {
    await page.goto(uiUrl);
    const dark = 'rgb(20, 23, 28)';
    const darkSurface = 'rgb(29, 33, 40)';
    await expect(page.getByLabel('Username')).toBeVisible();
    expect(await background(page.locator('body'))).toBe(dark);
    expect(await page.locator('body').evaluate((element) => getComputedStyle(element).color)).toBe('rgb(230, 233, 238)');
    expect(await background(page.getByLabel('Username'))).toBe(dark);
    expect(await background(page.getByRole('button', { name: 'Log in' }))).toBe('rgb(138, 180, 245)');
    expect(await contrasts(page), 'dark colours with too little contrast').toEqual([]);

    await login(page, kube.adminPassword());
    await expect(page.getByRole('heading', { name: 'Configured' })).toBeVisible();
    for (const section of await page.locator('section').all()) expect(await background(section)).toBe(darkSurface);
    expect(await background(page.getByRole('button', { name: 'Log out' }))).toBe(darkSurface);

    await startAdd(page, reserveName('dark'));
    expect(await background(page.getByRole('dialog'))).toBe(darkSurface);
    await page.getByRole('button', { name: 'Cancel' }).click();

    await page.emulateMedia({ colorScheme: 'light' });
    expect(await background(page.locator('body')), 'the theme follows a change of the setting').toBe('rgb(246, 247, 249)');
    expect(await contrasts(page), 'light colours with too little contrast').toEqual([]);
  });
});
