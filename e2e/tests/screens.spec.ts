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

test('E16 login: five failures lock the login', async ({ page, uiUrl }) => {
  await page.goto(uiUrl);
  const failed = () => page.waitForResponse((response) => response.url().endsWith('/api/login'));
  try {
    for (let attempt = 1; attempt <= 5; attempt++) {
      const response = failed();
      await login(page, 'wrong');
      expect((await response).status()).toBe(401);
    }
    await login(page, kube.adminPassword());
    await expect(page.locator('#login-error')).toHaveText('too many failed logins, try again in a minute');
    await expect(page.locator('#app-view')).toBeHidden();
  } finally {
    // Ends the lockout for the next tests.
    kube.kubectl(['-n', kube.SELF, 'rollout', 'restart', 'deployment/k8s-strip']);
    kube.waitSelfReady();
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
  // Another webhook, called first and unreachable, holds the change back.
  const broken = {
    apiVersion: 'admissionregistration.k8s.io/v1', kind: 'MutatingWebhookConfiguration', metadata: { name: 'aaa-e2e-broken' },
    webhooks: [{
      name: 'broken.e2e.test', sideEffects: 'None', admissionReviewVersions: ['v1'], failurePolicy: 'Fail', timeoutSeconds: 1,
      clientConfig: { service: { namespace, name: 'missing', path: '/' } },
      rules: [{ operations: ['CREATE'], apiGroups: [''], apiVersions: ['v1'], resources: ['pods'] }],
      namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': namespace } },
    }],
  };
  kube.apply(broken);
  try {
    await expect.poll(() => {
      try {
        kube.kubectl(['create', '--dry-run=server', '-f', '-'], JSON.stringify(kube.barePod(namespace, 'check')));
        return 'created';
      } catch (error) {
        return String(error);
      }
    }).toContain('failed calling webhook');
    await addEntry(app, namespace);
    await expect(app.locator('#applying')).toHaveText('Applying the change and restarting pods…');
  } finally {
    kube.kubectl(['delete', 'mutatingwebhookconfiguration', 'aaa-e2e-broken']);
  }
  await kube.waitApplied([namespace]);
  await expect(app.locator('#applying')).toBeHidden();
  await expect(app.locator('#errors')).toBeEmpty();
});
