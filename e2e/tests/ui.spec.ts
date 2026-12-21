import { addEntry, entry, expect, login, namespaceRow, removeEntry, startAdd, submitAdd, test } from '../lib/fixtures';
import * as kube from '../lib/kube';

const ROLLOUT = { timeout: 90_000 };

test('E5 add and remove a namespace', async ({ app, newNamespace }) => {
  const namespace = newNamespace('ui');
  kube.apply(kube.deployment(namespace));
  const original = (await kube.waitRunning(namespace, 2)).map((pod) => pod.metadata.uid);

  await startAdd(app, namespace);
  await expect(app.getByRole('dialog').getByRole('listitem')).toHaveText([namespace]);
  await app.getByRole('button', { name: 'Cancel' }).click();
  await expect(entry(app, namespace)).toHaveCount(0);
  expect(kube.readConfig()).not.toContain(namespace);

  await addEntry(app, namespace);
  await expect(entry(app, namespace)).toBeVisible();
  expect(kube.readConfig()).toContain(namespace);
  const stripped = await kube.waitRunning(namespace, 2, original);
  expect(stripped.flatMap(kube.computeOf)).toEqual([]);
  await expect(namespaceRow(app, namespace)).toContainText('2 of 2 stripped', ROLLOUT);

  await submitAdd(app, namespace);
  await expect(app.getByText(`"${namespace}" is already in the list`)).toBeVisible();

  await kube.waitApplied([namespace]);
  await removeEntry(app, namespace);
  await expect(entry(app, namespace)).toHaveCount(0);
  const restored = await kube.waitRunning(namespace, 2, stripped.map((pod) => pod.metadata.uid));
  for (const pod of restored) expect(kube.computeOf(pod)).toHaveLength(4);
});

test('E5 the confirmation names every namespace even when the page is out of date', async ({ app, newNamespace }) => {
  const first = newNamespace('first');
  const second = newNamespace('second');
  const dialog = app.getByRole('dialog').getByRole('listitem');
  // Freeze the page in its current state, with nothing configured.
  const stale = await (await app.request.get(new URL('/api/status', app.url()).href)).text();
  await app.route('**/api/status', (route) => route.fulfill({ contentType: 'application/json', body: stale }));
  await kube.configure([first]);

  await startAdd(app, second);
  await expect(dialog).toHaveText([first, second]);
  await app.getByRole('button', { name: 'Cancel' }).click();

  await app.unroute('**/api/status');
  await expect(entry(app, first)).toBeVisible();
  const oneEntry = await (await app.request.get(new URL('/api/status', app.url()).href)).text();
  await app.route('**/api/status', (route) => route.fulfill({ contentType: 'application/json', body: oneEntry }));
  await kube.configure([first, second]);
  await app.getByRole('button', { name: `Remove ${first}`, exact: true }).click();
  await expect(dialog).toHaveText([first, second]);
});

test('E6 a change made with kubectl shows up and is applied', async ({ app, newNamespace, reserveName }) => {
  const namespace = newNamespace('edit');
  const missing = reserveName('missing');
  kube.apply(kube.deployment(namespace));
  const before = (await kube.waitRunning(namespace, 2)).map((pod) => pod.metadata.uid);
  kube.writeConfig(kube.configYaml([namespace, missing]));
  await expect(entry(app, namespace)).toBeVisible();
  await expect(namespaceRow(app, missing)).toContainText('Not created yet');
  expect((await kube.waitRunning(namespace, 2, before)).flatMap(kube.computeOf)).toEqual([]);
  await expect(namespaceRow(app, namespace)).toContainText('2 of 2 stripped', ROLLOUT);

  kube.kubectl(['create', 'namespace', missing]);
  kube.apply(kube.deployment(missing, 'late', 1));
  expect((await kube.waitRunning(missing, 1)).flatMap(kube.computeOf)).toEqual([]);
  await expect(namespaceRow(app, missing)).toContainText('1 of 1 stripped', ROLLOUT);
});

test('E7 an invalid config is reported and changes nothing', async ({ app, newNamespace }) => {
  const namespace = newNamespace('valid');
  kube.apply(kube.deployment(namespace));
  await kube.waitRunning(namespace, 2);
  await kube.configure([namespace]);
  await expect.poll(() => kube.pods(namespace).flatMap(kube.computeOf)).toEqual([]);
  await kube.waitRunning(namespace, 2);
  const before = kube.podUids(namespace);

  kube.writeConfig('namespaces: [kube-system]\n');
  await expect(app.locator('#errors')).toContainText('"kube-system" is a system namespace');
  await expect(app.locator('#errors')).toContainText('the previous one stays active');
  await expect(entry(app, namespace)).toBeVisible();
  expect(kube.podUids(namespace)).toEqual(before);
  await submitAdd(app, 'another');
  await expect(app.locator('#add-error')).toContainText('fix the ConfigMap first');
  await app.getByRole('button', { name: `Remove ${namespace}`, exact: true }).click();
  await expect(app.locator('#entries-error')).toContainText('fix the ConfigMap first');
  await expect(app.getByRole('dialog')).toBeHidden();

  kube.writeConfig(kube.configYaml([namespace]));
  await expect(app.locator('#errors')).toBeEmpty();
  expect(kube.podUids(namespace)).toEqual(before);
});

test('E8 LimitRange defaults are stripped, and blocking policies are shown', async ({ app, newNamespace }) => {
  const defaults = newNamespace('defaults');
  const quota = newNamespace('quota');
  const bounds = newNamespace('bounds');
  const policy = (kind: string, namespace: string, spec: object) =>
    ({ apiVersion: 'v1', kind, metadata: { name: 'policy', namespace }, spec });
  kube.apply(
    policy('LimitRange', defaults, { limits: [{ type: 'Container', default: { cpu: '1', memory: '1Gi' }, defaultRequest: { cpu: '1', memory: '1Gi' } }] }),
    policy('ResourceQuota', quota, { hard: { 'requests.cpu': '4' } }),
    policy('LimitRange', bounds, { limits: [{ type: 'Container', min: { cpu: '10m' } }] }),
  );
  kube.apply(...[defaults, quota, bounds].map((namespace) => kube.deployment(namespace, 'app', 1)));
  await Promise.all([defaults, quota, bounds].map((namespace) => kube.waitRunning(namespace, 1)));
  const before = kube.podUids(defaults);

  for (const namespace of [defaults, quota, bounds]) await addEntry(app, namespace);
  const [pod] = await kube.waitRunning(defaults, 1, before);
  expect(kube.computeOf(pod)).toEqual([]);
  expect(pod.status.qosClass).toBe('BestEffort');
  await expect(namespaceRow(app, defaults).locator('.conflicts')).toHaveCount(0);
  await expect(namespaceRow(app, quota).locator('.conflicts')).toContainText('ResourceQuota "policy" limits requests.cpu');
  await expect(namespaceRow(app, bounds).locator('.conflicts')).toContainText('LimitRange "policy" sets min cpu');
  // The reported conflicts are real: Kubernetes does refuse these pods.
  for (const namespace of [quota, bounds]) {
    expect(() => kube.apply(kube.barePod(namespace, 'refused'))).toThrow(/must specify|minimum cpu usage/);
  }
});

test('E9 a pod without a controller is not deleted but flagged', async ({ app, newNamespace }) => {
  const namespace = newNamespace('bare');
  kube.apply(kube.barePod(namespace, 'loner'));
  await kube.waitRunning(namespace, 1);
  const before = kube.podUids(namespace);
  await addEntry(app, namespace);
  await kube.waitApplied([namespace]);
  await expect(namespaceRow(app, namespace).locator('.manual-restart')).toContainText('Needs manual restart');
  await expect(namespaceRow(app, namespace).locator('.manual-restart')).toContainText('loner: no controller would recreate it');
  expect(kube.podUids(namespace)).toEqual(before);

  kube.kubectl(['-n', namespace, 'delete', 'pod', 'loner']);
  kube.apply(kube.barePod(namespace, 'loner'));
  await expect(namespaceRow(app, namespace)).toContainText('1 of 1 stripped', ROLLOUT);
  await expect(namespaceRow(app, namespace).locator('.manual-restart')).toHaveCount(0);
});

test('E9 a running Job is not disturbed but flagged', async ({ app, newNamespace }) => {
  const namespace = newNamespace('job');
  // The pause container exits cleanly when stopped: deleting its pod would
  // make Kubernetes report this unfinished Job as complete.
  kube.apply(kube.job(namespace, 'migration', kube.podSpec(kube.pauseContainer())));
  await kube.waitRunning(namespace, 1);
  const before = kube.podUids(namespace);
  await addEntry(app, namespace);
  await kube.waitApplied([namespace]);
  await expect(namespaceRow(app, namespace).locator('.manual-restart')).toContainText('running Job');
  expect(kube.podUids(namespace)).toEqual(before);
  const status = kube.getJson(['job', 'migration', '-n', namespace]).status;
  expect(status).toMatchObject({ active: 1 });
  expect(status.succeeded).toBeUndefined();
});

test('E12 system namespaces are refused', async ({ app }) => {
  await submitAdd(app, 'kube-system');
  await expect(app.locator('#add-error')).toContainText('"kube-system" is a system namespace and cannot be stripped');
  expect(kube.readConfig()).not.toContain('kube-system');
});

test('E13 * covers everything except the system namespaces', async ({ app, newNamespace, reserveName }) => {
  const system = ['kube-system', 'local-path-storage', kube.SELF];
  const systemBefore = system.map(kube.podUids);
  const namespace = newNamespace('star');
  kube.apply(kube.deployment(namespace));
  const original = (await kube.waitRunning(namespace, 2)).map((pod) => pod.metadata.uid);

  await startAdd(app, '*');
  await expect(app.getByRole('dialog')).toContainText(namespace);
  await expect(app.getByRole('dialog')).not.toContainText('kube-system');
  await app.getByRole('button', { name: 'Add and restart' }).click();
  const stripped = await kube.waitRunning(namespace, 2, original);
  expect(stripped.flatMap(kube.computeOf)).toEqual([]);
  await kube.waitApplied(['*']);
  await expect(namespaceRow(app, namespace)).toContainText('2 of 2 stripped', ROLLOUT);
  await expect(namespaceRow(app, 'kube-system')).toHaveCount(0);

  const later = reserveName('later');
  kube.kubectl(['create', 'namespace', later]);
  kube.apply(kube.deployment(later, 'app', 1));
  expect((await kube.waitRunning(later, 1)).flatMap(kube.computeOf)).toEqual([]);

  await removeEntry(app, '*');
  const restored = await kube.waitRunning(namespace, 2, stripped.map((pod) => pod.metadata.uid));
  for (const pod of restored) expect(kube.computeOf(pod)).toHaveLength(4);
  expect(system.map(kube.podUids), 'system pods were never restarted').toEqual(systemBefore);
});

test('E14 login, logout and ended sessions', async ({ page, uiUrl, context }) => {
  const refused = async () => {
    for (const [method, path] of [['GET', 'status'], ['GET', 'cluster-namespaces'], ['GET', 'affected-namespaces'], ['POST', 'namespaces'], ['DELETE', 'namespaces/a']]) {
      const response = await page.request.fetch(`${uiUrl}/api/${path}`, { method });
      expect(response.status(), `${method} ${path}`).toBe(401);
    }
  };
  await page.goto(uiUrl);
  await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible();
  await refused();
  await login(page, 'wrong');
  await expect(page.getByText('wrong username or password')).toBeVisible();
  await refused();

  await login(page, kube.adminPassword());
  await expect(page.getByRole('heading', { name: 'Configured' })).toBeVisible();
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible();
  await refused();

  // A session the server does not know (any more) leads back to the login.
  await login(page, kube.adminPassword());
  await expect(page.getByRole('heading', { name: 'Configured' })).toBeVisible();
  const [cookie] = await context.cookies();
  expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict' });
  await context.addCookies([{ ...cookie, value: 'ended' }]);
  await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible();
  await refused();
});

test('E18 a webhook change that does not take effect restarts nothing and is reported', async ({ app, newNamespace }) => {
  test.setTimeout(360_000);
  const namespace = newNamespace('stuck');
  kube.apply(kube.deployment(namespace));
  const original = (await kube.waitRunning(namespace, 2)).map((pod) => pod.metadata.uid);
  // k8s-strip never sees a pod of this namespace, so it cannot prove that its
  // webhook covers it.
  const unblock = await kube.blockWebhook(namespace);
  try {
    await addEntry(app, namespace);
    await expect(app.locator('#errors')).toContainText(`webhook change is not active in namespace ${namespace}`, { timeout: 120_000 });
    await expect(app.locator('#applying')).toBeHidden();
    expect(kube.podUids(namespace).sort(), 'no pod was restarted').toEqual([...original].sort());
    expect(kube.pods(namespace).flatMap(kube.computeOf)).toHaveLength(8);
  } finally {
    unblock();
  }
  // It retries by itself once the cause is gone.
  await kube.waitApplied([namespace]);
  const stripped = await kube.waitRunning(namespace, 2, original);
  expect(stripped.flatMap(kube.computeOf)).toEqual([]);
  await expect(app.locator('#errors')).toBeEmpty(ROLLOUT);
  await expect(namespaceRow(app, namespace)).toContainText('2 of 2 stripped', ROLLOUT);
});
