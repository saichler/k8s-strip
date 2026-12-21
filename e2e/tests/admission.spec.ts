import { addEntry, expect, namespaceRow, portForward, test } from '../lib/fixtures';
import * as kube from '../lib/kube';

// E19-E22: everything the webhook can meet in a pod. The pods are really
// created; those that only have to be stored never need to be scheduled.

const parked = { nodeSelector: { 'e2e/no-such-node': 'true' }, automountServiceAccountToken: false };

function pod(namespace: string, name: string, spec: object): any {
  return { apiVersion: 'v1', kind: 'Pod', metadata: { name, namespace }, spec: { terminationGracePeriodSeconds: 1, ...spec } };
}

function stored(namespace: string, name: string): any {
  return kube.getJson(['pod', name, '-n', namespace]);
}

test('E19 -Xms is removed in every way it can be written', async ({ newNamespace }) => {
  const namespace = newNamespace('xms');
  await kube.configure([namespace]);
  const texts: [string, string][] = [
    ['-Xms4g -Xmx8g', '-Xmx8g'],
    ['-Xmx8g -Xms4g', '-Xmx8g'],
    ['-Xmx8g -Xms4g -XX:+UseG1GC', '-Xmx8g -XX:+UseG1GC'],
    ['-Xms4g', ''],
    ['-Xms1g -Xms2g -Xmx3g', '-Xmx3g'],
    ['exec java -Xms${HEAP}m -Xmx1g -jar a.jar', 'exec java -Xmx1g -jar a.jar'],
    ['java -Xms$HEAP -jar a.jar', 'java -jar a.jar'],
    ['java -Xms$(HEAP) -jar a.jar', 'java -jar a.jar'],
    ['java -Xms$((MEM / 2))m -jar a.jar', 'java -jar a.jar'],
    ['java -Xms"$HEAP" -jar a.jar', 'java -jar a.jar'],
    ['java "-Xms4g" "-Xmx8g" App', 'java "-Xmx8g" App'],
    ['JAVA_OPTS="-Xms4g" java App', 'JAVA_OPTS= java App'],
    ['JAVA_OPTS=-Xms4g java App', 'JAVA_OPTS= java App'],
    ['export OPTS="-Xms4g -Xmx8g"', 'export OPTS="-Xmx8g"'],
    ["export OPTS='-Xmx8g -Xms4g'; run", "export OPTS='-Xmx8g'; run"],
    ['java ${OPTS:--Xms4g -Xmx8g} App', 'java ${OPTS:--Xmx8g} App'],
    ['java \\\n  -Xms4g \\\n  -Xmx8g \\\n  App', 'java \\\n  \\\n  -Xmx8g \\\n  App'],
    ['-Xmx8g -XX:MaxMetaspaceSize=1g', '-Xmx8g -XX:MaxMetaspaceSize=1g'],
    ['foo-Xms4g', 'foo-Xms4g'],
  ];
  const env = texts.map(([value], index) => ({ name: `V${index}`, value }));
  const words: { command?: string[]; args?: string[]; want: { command?: string[]; args?: string[] } }[] = [
    { command: ['java', '-Xms4g', '-Xmx8g'], args: ['-jar', 'a.jar'], want: { command: ['java', '-Xmx8g'], args: ['-jar', 'a.jar'] } },
    { args: ['-Xms1g', '-Xms2g', 'App'], want: { args: ['App'] } },
    { command: ['sh', '-c'], args: ['java -Xms4g App'], want: { command: ['sh', '-c'], args: ['java App'] } },
    { command: ['java'], args: ['-Xms4g'], want: { command: ['java'] } },
    { command: ['java', '', '-Xms4g'], want: { command: ['java', ''] } },
    { args: ['-Xms4g'], want: { args: ['-Xms4g'] } },
    { command: ['-Xms4g'], want: { command: ['-Xms4g'] } },
  ];
  const container = (name: string, extra: object) => ({ name, image: kube.PAUSE_IMAGE, ...extra });
  kube.apply(pod(namespace, 'forms', {
    ...parked,
    initContainers: [container('init', { command: ['java', '-Xms4g', 'Init'] })],
    containers: [container('env', { env }), ...words.map(({ command, args }, index) => container(`words-${index}`, { command, args }))],
  }));

  const { spec } = stored(namespace, 'forms');
  expect(spec.initContainers[0].command).toEqual(['java', 'Init']);
  expect(spec.containers[0].env.map((variable: any) => variable.value ?? '')).toEqual(texts.map(([, want]) => want));
  words.forEach(({ want }, index) => {
    const { command, args } = spec.containers[index + 1];
    expect({ command, args }, `words-${index}`).toEqual({ command: want.command, args: want.args });
  });
});

test('E19 shell scripts still work after -Xms was cut out', async ({ newNamespace }) => {
  const namespace = newNamespace('shell');
  await kube.configure([namespace]);
  // A stand-in for java prints the arguments that the shell gives it.
  const java = 'java() { for a in "$@"; do printf "[%s]" "$a"; done; echo; }; HEAP=512; MEM=1024; ';
  const scripts: [string, string][] = [
    ['java -Xms${HEAP}m -Xmx1g App', '[-Xmx1g][App]'],
    ['java -Xms$HEAP App', '[App]'],
    ['java -Xms$((MEM / 2))m App', '[App]'],
    ['java -Xms"$HEAP" App', '[App]'],
    ['java "-Xms4g" "-Xmx8g" App', '[-Xmx8g][App]'],
    ["java '-Xms4g' App", '[App]'],
    ['OPTS="-Xms4g"; java $OPTS App', '[App]'],
    ['OPTS="-Xms4g -Xmx8g"; java $OPTS App', '[-Xmx8g][App]'],
    ['java ${NONE:--Xms4g -Xmx8g} App', '[-Xmx8g][App]'],
    ['java \\\n  -Xms4g \\\n  -Xmx8g \\\n  App', '[-Xmx8g][App]'],
    ['java "$(echo -Xmx1g)" -Xms`echo 4g` App', '[-Xmx1g][-Xms4g][App]'],
  ];
  kube.apply(pod(namespace, 'scripts', {
    restartPolicy: 'Never',
    containers: scripts.map(([script], index) => ({ name: `s${index}`, image: 'busybox:1.37', command: ['sh', '-c', java + script] })),
  }));
  await expect.poll(() => stored(namespace, 'scripts').status.phase, { timeout: 90_000 }).toMatch(/Succeeded|Failed/);
  scripts.forEach(([script, want], index) => {
    expect(kube.kubectl(['-n', namespace, 'logs', 'scripts', '-c', `s${index}`]).trim(), script).toBe(want);
  });
});

test('E20 only CPU and memory are removed, at every level of the pod', async ({ newNamespace }) => {
  const namespace = newNamespace('levels');
  const control = newNamespace('control');
  await kube.configure([namespace]);
  const container = (name: string, resources: object, extra: object = {}) => ({ name, image: kube.PAUSE_IMAGE, resources, ...extra });
  const compute = { requests: { cpu: '1', memory: '1Gi' }, limits: { cpu: '2', memory: '2Gi' } };
  kube.apply(
    pod(namespace, 'mixed', {
      ...parked,
      resources: { requests: { cpu: '6', memory: '9Gi' }, limits: { cpu: '8', memory: '12Gi' } },
      containers: [
        container('gpu', { requests: { cpu: '1' }, limits: { memory: '2Gi', 'example.com/gpu': '1' } }),
        container('requests-only', { requests: compute.requests }),
        container('limits-only', { limits: compute.limits }),
      ],
      initContainers: [container('init', compute), container('sidecar', compute, { restartPolicy: 'Always' })],
    }),
  );
  const mixed = stored(namespace, 'mixed');
  expect(mixed.spec.resources ?? {}).toEqual({});
  expect(kube.computeOf(mixed)).toEqual([]);
  expect(mixed.spec.containers[0].resources).toEqual({ requests: { 'example.com/gpu': '1' }, limits: { 'example.com/gpu': '1' } });
  expect(mixed.status.qosClass).toBe('BestEffort');

  // A pod with nothing to strip is stored exactly as without k8s-strip.
  const plain = (target: string) => pod(target, 'plain', {
    ...parked, containers: [container('main', { requests: { 'ephemeral-storage': '1Gi' } }, { args: ['-Xmx1g'] })],
  });
  kube.apply(plain(namespace), plain(control));
  expect(stored(namespace, 'plain').spec).toEqual(stored(control, 'plain').spec);
  expect(stored(namespace, 'plain').metadata.labels).toEqual(stored(control, 'plain').metadata.labels);
  expect(Object.keys(stored(namespace, 'mixed').metadata.annotations)).toEqual(['kubectl.kubernetes.io/last-applied-configuration']);
});

test('E21 pods with huge pages keep their resources, and the UI says why', async ({ app, newNamespace }) => {
  const namespace = newNamespace('huge');
  await addEntry(app, namespace);
  await kube.waitApplied([namespace]);
  const huge = { requests: { cpu: '1', memory: '1Gi' }, limits: { cpu: '1', memory: '1Gi', 'hugepages-2Mi': '64Mi' } };
  kube.apply(
    pod(namespace, 'container-level', { ...parked, containers: [{ name: 'main', image: kube.PAUSE_IMAGE, command: ['java', '-Xms1g', 'App'], resources: huge }] }),
    pod(namespace, 'pod-level', { ...parked, resources: huge, containers: [{ name: 'main', image: kube.PAUSE_IMAGE }] }),
  );
  const [main] = stored(namespace, 'container-level').spec.containers;
  expect(main.resources.limits).toEqual(huge.limits);
  expect(main.command, '-Xms is still removed').toEqual(['java', 'App']);
  expect(stored(namespace, 'pod-level').spec.resources.limits).toEqual(huge.limits);
  const row = namespaceRow(app, namespace);
  await expect(row).toContainText('0 of 2 stripped');
  for (const name of ['container-level', 'pod-level']) {
    await expect(row.locator('.notes')).toContainText(`${name}: CPU and memory kept: Kubernetes requires them alongside huge pages`);
  }
});

test('E22 the webhook refuses requests it cannot understand', async ({ request }) => {
  const forward = await portForward('k8s-strip-webhook');
  try {
    const send = (data: string) => request.post(`${forward.url}/mutate`, { data, headers: { 'Content-Type': 'application/json' } });
    for (const body of ['not json', '{}']) {
      const response = await send(body);
      expect(response.status(), body).toBe(400);
      expect(await response.text()).toContain('invalid AdmissionReview');
    }
    const review = (changes: object) => JSON.stringify({
      apiVersion: 'admission.k8s.io/v1', kind: 'AdmissionReview',
      request: { uid: 'e2e', kind: { version: 'v1', kind: 'Pod' }, operation: 'CREATE', object: { spec: {} }, ...changes },
    });
    const refused: [object, string][] = [
      [{ kind: { version: 'v1', kind: 'Service' } }, 'unexpected request: CREATE Service'],
      [{ operation: 'UPDATE' }, 'unexpected request: UPDATE Pod'],
      [{ object: undefined }, 'request has no pod'],
      [{ object: { spec: 'wrong' } }, 'cannot read the pod'],
    ];
    for (const [changes, message] of refused) {
      const { response } = await (await send(review(changes))).json();
      expect(response).toMatchObject({ uid: 'e2e', allowed: false });
      expect(response.status.message).toContain(message);
    }
    expect((await request.get(`${forward.url}/mutate`)).status()).toBe(405);
  } finally {
    forward.stop();
  }
});
