import { addEntry, entry, expect, login, namespaceRow, portForward, startAdd, submitAdd, test } from '../lib/fixtures';
import * as kube from '../lib/kube';

// E23-E27: the config file, starting up, and what can go wrong around them.

const ROLLOUT = { timeout: 90_000 };

test('E23 every mistake in the config file is reported and changes nothing', async ({ app, newNamespace }) => {
  const namespace = newNamespace('mistakes');
  kube.apply(kube.deployment(namespace));
  const original = (await kube.waitRunning(namespace, 2)).map((pod) => pod.metadata.uid);
  await kube.configure([namespace]);
  await kube.waitRunning(namespace, 2, original);
  const before = kube.podUids(namespace);
  const errors = app.locator('#errors');
  const mistakes: [string, string][] = [
    ['', 'config is empty'],
    ['namespace: [a]', 'unknown field'],
    ['namespaces: [a', 'invalid config'],
    ['namespaces: [A_b]', 'invalid namespace name "A_b"'],
    ["namespaces: ['a*']", 'invalid namespace name "a*"'],
    ['namespaces: [a, a]', 'namespace "a" is listed twice'],
    ['namespaces: [kube-system]', '"kube-system" is a system namespace'],
    ['namespaces: [k8s-strip]', '"k8s-strip" is a system namespace'],
  ];
  for (const [yaml, message] of mistakes) {
    kube.writeConfig(yaml);
    await expect(errors, yaml).toContainText(message);
  }
  // Without the key, without the whole ConfigMap, and with a damaged record of
  // what was applied.
  const configMap = kube.getJson(['configmap', 'k8s-strip-config', '-n', kube.SELF]);
  const self = ['-n', kube.SELF];
  kube.kubectl([...self, 'patch', 'configmap', 'k8s-strip-config', '--type=json', '-p', '[{"op":"remove","path":"/data/config.yaml"}]']);
  await expect(errors).toContainText('has no key config.yaml');
  const { name, annotations } = configMap.metadata;
  const recreated = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name, namespace: kube.SELF, annotations }, data: { 'config.yaml': kube.configYaml([namespace]) } };
  kube.kubectl([...self, 'delete', 'configmap', 'k8s-strip-config']);
  try {
    const missing = 'cannot read ConfigMap k8s-strip/k8s-strip-config';
    await expect(errors).toContainText(missing);
    await submitAdd(app, 'another');
    await expect(app.locator('#add-error')).toContainText(missing);
    const direct = await app.request.post(new URL('/api/namespaces', app.url()).href, { data: { name: 'another' } });
    expect(direct.status()).toBe(500);
    expect((await direct.json()).error).toContain(missing);
  } finally {
    kube.apply(recreated);
  }
  await expect(errors).toBeEmpty();
  const annotate = (value: string) => kube.kubectl([...self, 'annotate', '--overwrite', 'configmap', 'k8s-strip-config', `k8s-strip.io/applied=${value}`]);
  annotate('damaged');
  try {
    await expect(errors).toContainText('invalid annotation k8s-strip.io/applied');
    await submitAdd(app, 'another');
    await expect(app.locator('#add-error')).toContainText('invalid annotation k8s-strip.io/applied');
  } finally {
    annotate(annotations['k8s-strip.io/applied']);
  }
  await expect(errors).toBeEmpty();
  await expect(entry(app, namespace)).toBeVisible();
  expect(kube.podUids(namespace), 'no pod was ever restarted').toEqual(before);
});

/** Restarts k8s-strip and waits until it has failed with the message. */
async function expectStartFails(message: string): Promise<void> {
  const self = ['-n', kube.SELF];
  kube.kubectl([...self, 'rollout', 'restart', 'deployment/k8s-strip']);
  await expect.poll(() => {
    for (const pod of kube.pods(kube.SELF)) {
      const state = (pod.status as any).containerStatuses?.[0];
      if ((state?.lastState.terminated ?? state?.state.terminated)?.exitCode !== 1) continue;
      for (const args of [[], ['--previous']]) {
        try {
          const logs = kube.kubectl([...self, 'logs', pod.metadata.name, ...args]);
          if (logs.includes(message)) return message;
        } catch { /* that container is gone already */ }
      }
    }
    return 'not failed yet';
  }, { timeout: 90_000 }).toBe(message);
  expect(kube.getJson(['deployment', 'k8s-strip', ...self]).status.readyReplicas ?? 0).toBe(0);
}

/** Recreates the pod, as a crashing one would wait before its next attempt. */
function restartSelf(): void {
  kube.kubectl(['-n', kube.SELF, 'rollout', 'restart', 'deployment/k8s-strip']);
  kube.waitSelfReady();
}

test('E24 k8s-strip does not start with an invalid config', async () => {
  try {
    kube.writeConfig('namespaces: [kube-system]\n');
    await expectStartFails('is a system namespace');
  } finally {
    kube.writeConfig(kube.configYaml([]));
    restartSelf();
  }
});

test('E24 k8s-strip does not start without its ConfigMap or its webhook registration', async () => {
  const configMap = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'k8s-strip-config', namespace: kube.SELF }, data: { 'config.yaml': kube.configYaml([]) } };
  try {
    kube.kubectl(['-n', kube.SELF, 'delete', 'configmap', 'k8s-strip-config']);
    await expectStartFails('cannot read ConfigMap k8s-strip/k8s-strip-config');
    kube.apply(configMap);
    kube.kubectl(['delete', 'mutatingwebhookconfiguration', 'k8s-strip']);
    await expectStartFails('cannot update MutatingWebhookConfiguration k8s-strip');
  } finally {
    kube.apply(configMap);
    kube.kubectl(['apply', '-f', '../k8s/k8s-strip.yaml']);
    restartSelf();
  }
});

test('E24 the admin credentials: empty ones are refused, a final newline does not matter', async ({ page }) => {
  const original = kube.getJson(['secret', 'k8s-strip-admin', '-n', kube.SELF]).data;
  const write = (data: object) => kube.kubectl(['-n', kube.SELF, 'patch', 'secret', 'k8s-strip-admin', '--type=merge', '-p', JSON.stringify({ data })]);
  const encode = (text: string) => Buffer.from(text).toString('base64');
  try {
    for (const key of ['username', 'password']) {
      write({ [key]: null });
      await expectStartFails(`cannot read the admin ${key}`);
      write(original);
    }
    write({ password: encode('\n') });
    await expectStartFails('the admin password is empty');
    write({ username: encode('operator\n'), password: encode('e2e only\n') });
    restartSelf();
    const forward = await portForward('k8s-strip-ui');
    try {
      await page.goto(forward.url);
      await login(page, 'e2e only');
      await expect(page.locator('#login-error'), 'admin is not a user any more').toHaveText('wrong username or password');
      await page.getByLabel('Username').fill('operator');
      await page.getByRole('button', { name: 'Log in' }).click();
      await expect(page.getByRole('heading', { name: 'Configured' })).toBeVisible();
    } finally {
      forward.stop();
    }
  } finally {
    write(original);
    restartSelf();
  }
});

test('E25 sessions last 8 hours, or as long as configured, and then lead to the login', async ({ page }) => {
  const configure = (value: string) => kube.kubectl(['-n', kube.SELF, 'set', 'env', 'deployment/k8s-strip', `SESSION_LIFETIME${value}`]);
  const open = async () => {
    const forward = await portForward('k8s-strip-ui');
    await page.goto(forward.url);
    await login(page, kube.adminPassword());
    await expect(page.getByRole('heading', { name: 'Configured' })).toBeVisible();
    const [cookie] = await page.context().cookies();
    return { forward, cookie };
  };
  const byDefault = await open();
  byDefault.forward.stop();
  expect(byDefault.cookie.expires - Date.now() / 1000).toBeGreaterThan(8 * 3600 - 60);
  expect(byDefault.cookie.expires - Date.now() / 1000).toBeLessThanOrEqual(8 * 3600);
  try {
    for (const [value, message] of [['soon', 'invalid SESSION_LIFETIME'], ['0s', 'it has to be at least 1s']]) {
      configure(`=${value}`);
      await expectStartFails(message);
    }
    configure('=8s');
    kube.waitSelfReady();
    const { forward, cookie } = await open();
    try {
      await expect(page.getByRole('button', { name: 'Log in' }), 'the page notices by itself').toBeVisible();
      // The browser drops the cookie. The server must not accept it either.
      const headers = { Cookie: `${cookie.name}=${cookie.value}` };
      const response = await page.request.get(`${forward.url}/api/status`, { headers });
      expect(response.status()).toBe(401);
      await login(page, kube.adminPassword());
      await expect(page.getByRole('heading', { name: 'Configured' })).toBeVisible();
    } finally {
      forward.stop();
    }
  } finally {
    configure('-');
    kube.waitSelfReady();
  }
});

test('E26 a missing webhook registration is reported and repaired by the manifest', async ({ app, newNamespace }) => {
  const namespace = newNamespace('unregistered');
  kube.apply(kube.deployment(namespace));
  const before = (await kube.waitRunning(namespace, 2)).map((pod) => pod.metadata.uid);
  kube.kubectl(['delete', 'mutatingwebhookconfiguration', 'k8s-strip']);
  try {
    await addEntry(app, namespace);
    await expect(app.locator('#errors')).toContainText('cannot update MutatingWebhookConfiguration k8s-strip');
    expect(kube.podUids(namespace)).toEqual([...before].sort());
  } finally {
    kube.kubectl(['apply', '-f', '../k8s/k8s-strip.yaml']);
  }
  kube.waitSelfReady();
  await kube.waitApplied([namespace]);
  expect((await kube.waitRunning(namespace, 2, before)).flatMap(kube.computeOf)).toEqual([]);
});

test('E26 pods that cannot be restarted are reported and retried', async ({ app, newNamespace }) => {
  const namespace = newNamespace('protected');
  kube.apply(kube.deployment(namespace));
  const before = (await kube.waitRunning(namespace, 2)).map((pod) => pod.metadata.uid);
  const remove = kube.forbidPodDeletion(namespace);
  try {
    await expect.poll(() => {
      try {
        return kube.kubectl(['-n', namespace, 'delete', 'pod', '--all', '--dry-run=server']);
      } catch (error) {
        return String(error);
      }
    }, { timeout: 30_000 }).toContain('deletion is not allowed');
    await addEntry(app, namespace);
    await expect(app.locator('#errors')).toContainText(`cannot restart pod ${namespace}/app-`, { timeout: 30_000 });
    expect(kube.podUids(namespace)).toEqual([...before].sort());
  } finally {
    remove();
  }
  expect((await kube.waitRunning(namespace, 2, before)).flatMap(kube.computeOf)).toEqual([]);
  await kube.waitApplied([namespace]);
  await expect(app.locator('#errors')).toBeEmpty();
});

test('E27 finished pods and namespaces that are being deleted are left out', async ({ app, newNamespace }) => {
  const finished = newNamespace('finished');
  const leaving = newNamespace('leaving');
  kube.apply(
    { ...kube.barePod(finished, 'done'), spec: { ...kube.podSpec({ name: 'main', image: 'busybox:1.37', command: ['true'], resources: kube.HEAVY }), restartPolicy: 'Never' } },
    { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'stays', namespace: leaving, finalizers: ['e2e.test/hold'] } },
  );
  await expect.poll(() => kube.pods(finished).map((pod) => pod.status.phase), ROLLOUT).toEqual(['Succeeded']);
  const before = kube.podUids(finished);
  kube.kubectl(['delete', 'namespace', leaving, '--wait=false']);
  try {
    await expect.poll(() => kube.getJson(['namespace', leaving]).status.phase).toBe('Terminating');
    await startAdd(app, leaving);
    await expect(app.getByRole('dialog')).toContainText('No existing namespace is affected');
    await app.getByRole('button', { name: 'Add and restart' }).click();
    await expect(app.getByRole('dialog')).toBeHidden();
    await addEntry(app, finished);
    await kube.waitApplied([leaving, finished]);
    await expect(namespaceRow(app, leaving)).toContainText('Not created yet');
    await expect(namespaceRow(app, finished)).toContainText('0 of 0 stripped');
    expect(kube.podUids(finished)).toEqual(before);
  } finally {
    kube.kubectl(['-n', leaving, 'patch', 'configmap', 'stays', '--type=merge', '-p', '{"metadata":{"finalizers":null}}']);
  }
});

test('E27 a static pod is flagged, as only its node can change it', async ({ app, newNamespace }) => {
  const namespace = newNamespace('static');
  const agent = kube.barePod(namespace, 'agent');
  let remove = kube.runStaticPod(agent);
  try {
    const [pod] = await kube.waitRunning(namespace, 1);
    await addEntry(app, namespace);
    await kube.waitApplied([namespace]);
    const flagged = namespaceRow(app, namespace).locator('.manual-restart');
    await expect(flagged).toContainText(`${pod.metadata.name}: static pod, only its file on the node can change it`);
    expect(kube.podUids(namespace)).toEqual([pod.metadata.uid]);

    // Its limits still apply when it starts in a namespace that is covered, so
    // it must not be shown as stripped.
    remove();
    await expect.poll(() => kube.podUids(namespace), { timeout: 60_000 }).toEqual([]);
    remove = kube.runStaticPod(agent);
    const [again] = await kube.waitRunning(namespace, 1);
    expect(kube.computeOf(again)).toHaveLength(4);
    await expect(namespaceRow(app, namespace)).toContainText('0 of 1 stripped');
    await expect(flagged).toContainText('static pod');
  } finally {
    remove();
  }
});

test('E28 only policies that really block stripped pods are reported', async ({ app, newNamespace }) => {
  const compute = { cpu: '10', memory: '10Gi' };
  const limits = (item: object) => ({ kind: 'LimitRange', spec: { limits: [item] } });
  const quota = (spec: object) => ({ kind: 'ResourceQuota', spec });
  const cases: { label: string; policy: any; conflict?: string }[] = [
    { label: 'max', policy: limits({ type: 'Container', max: { memory: '1Gi' } }), conflict: 'LimitRange "policy" sets max memory' },
    { label: 'ratio', policy: limits({ type: 'Container', maxLimitRequestRatio: { cpu: '2' } }), conflict: 'LimitRange "policy" sets maxLimitRequestRatio cpu' },
    { label: 'pod', policy: limits({ type: 'Pod', min: { cpu: '10m', memory: '1Mi' } }), conflict: 'LimitRange "policy" sets min cpu, min memory' },
    { label: 'claims', policy: limits({ type: 'PersistentVolumeClaim', max: { storage: '1Gi' } }) },
    { label: 'all', policy: quota({ hard: { ...compute, 'limits.cpu': '10', 'limits.memory': '10Gi' } }), conflict: 'ResourceQuota "policy" limits cpu, memory, limits.cpu, limits.memory' },
    { label: 'count', policy: quota({ hard: { pods: '10' } }) },
    { label: 'scope', policy: quota({ hard: compute, scopes: ['NotBestEffort'] }) },
    { label: 'selector', policy: quota({ hard: compute, scopeSelector: { matchExpressions: [{ scopeName: 'NotBestEffort', operator: 'Exists' }] } }) },
    { label: 'terminating', policy: quota({ hard: compute, scopeSelector: { matchExpressions: [{ scopeName: 'NotTerminating', operator: 'Exists' }] } }), conflict: 'ResourceQuota "policy" limits cpu, memory' },
  ];
  const namespaces = cases.map(({ label }) => newNamespace(label));
  kube.apply(...cases.map(({ policy }, index) => ({ apiVersion: 'v1', metadata: { name: 'policy', namespace: namespaces[index] }, ...policy })));
  await kube.configure(namespaces);
  for (const [index, { label, conflict }] of cases.entries()) {
    const conflicts = namespaceRow(app, namespaces[index]).locator('.conflicts');
    const create = () => kube.apply(kube.barePod(namespaces[index], 'check'));
    // What is reported has to be what Kubernetes does. The quota's status has to
    // be calculated before Kubernetes admits a pod.
    if (conflict) {
      await expect(conflicts, label).toContainText(conflict);
      expect(create, label).toThrow(/must specify|usage per|limit to request ratio|No limit is specified|no request is specified/i);
    } else {
      await expect(async () => create()).toPass({ timeout: 15_000 });
      await expect(namespaceRow(app, namespaces[index]), label).toContainText('1 of 1 stripped', ROLLOUT);
      await expect(conflicts, label).toHaveCount(0);
    }
  }
});
