import { expect, test } from '../lib/fixtures';
import * as kube from '../lib/kube';

test('E1 a deployment that is too big for the node runs once stripped', async ({ newNamespace }) => {
  const namespace = newNamespace('big');
  const replicas = 10;
  const huge = { requests: { cpu: '8', memory: '16Gi' }, limits: { cpu: '8', memory: '16Gi' } };
  kube.apply(kube.workload('Deployment', namespace, 'big', kube.podSpec(kube.pauseContainer(huge)), { replicas }));
  await expect.poll(() => {
    const events = kube.getJson(['events', '-n', namespace, '--field-selector', 'reason=FailedScheduling']).items;
    return events.some((event: any) => /Insufficient (cpu|memory)/.test(event.message));
  }, { timeout: 60_000 }).toBe(true);
  expect(kube.pods(namespace).filter((pod) => pod.status.phase === 'Pending').length).toBeGreaterThan(0);

  await kube.configure([namespace]);
  for (const pod of await kube.waitRunning(namespace, replicas)) {
    expect(pod.status.qosClass).toBe('BestEffort');
  }
  const template = kube.getJson(['deployment', 'big', '-n', namespace]).spec.template;
  expect(template.spec.containers[0].resources.requests.cpu, 'the Deployment is not modified').toBe('8');
});

test('E2 all workload kinds are stripped and other resources are kept', async ({ newNamespace }) => {
  const namespace = newNamespace('kinds');
  const mixed = {
    requests: { cpu: '100m', memory: '64Mi', 'ephemeral-storage': '10Mi' },
    limits: { cpu: '200m', memory: '128Mi', 'ephemeral-storage': '20Mi' },
  };
  const spec = {
    ...kube.podSpec(kube.pauseContainer(mixed)),
    initContainers: [
      { name: 'init', image: 'busybox:1.37', command: ['true'], resources: mixed },
      { ...kube.pauseContainer(mixed, 'sidecar'), restartPolicy: 'Always' },
    ],
  };
  kube.apply(
    kube.workload('StatefulSet', namespace, 'set', spec, { replicas: 2, serviceName: 'set' }),
    kube.workload('DaemonSet', namespace, 'daemon', spec),
    // Too big to be scheduled until it is stripped.
    kube.job(namespace, 'waiting', { ...spec, containers: [kube.pauseContainer({ ...mixed, limits: { ...mixed.limits, cpu: '500' }, requests: { ...mixed.requests, cpu: '500' } })] }),
  );
  // Two of the StatefulSet, and one of the DaemonSet for every node it fits on.
  await expect.poll(() => kube.getJson(['daemonset', 'daemon', '-n', namespace]).status.desiredNumberScheduled).toBeGreaterThan(0);
  const running = 2 + kube.getJson(['daemonset', 'daemon', '-n', namespace]).status.desiredNumberScheduled;
  await expect.poll(() => kube.pods(namespace).map((pod) => pod.status.phase).sort(), { timeout: 60_000 })
    .toEqual(['Pending', ...Array(running).fill('Running')]);
  const before = kube.podUids(namespace);

  await kube.configure([namespace]);
  const after = await kube.waitRunning(namespace, running + 1, before);
  const owners = new Set(after.map((pod) => pod.metadata.ownerReferences?.[0].kind));
  expect([...owners].sort()).toEqual(['DaemonSet', 'Job', 'StatefulSet']);
  for (const pod of after) {
    expect(kube.computeOf(pod), pod.metadata.name).toEqual([]);
    for (const container of [...pod.spec.initContainers!, ...pod.spec.containers]) {
      expect(container.resources).toEqual({ requests: { 'ephemeral-storage': '10Mi' }, limits: { 'ephemeral-storage': '20Mi' } });
    }
  }
});

test('E3 a namespace that is not listed is left alone', async ({ newNamespace }) => {
  const listed = newNamespace('listed');
  const other = newNamespace('other');
  kube.apply(kube.deployment(listed), kube.deployment(other));
  const listedBefore = (await kube.waitRunning(listed, 2)).map((pod) => pod.metadata.uid);
  await kube.waitRunning(other, 2);
  const otherBefore = kube.podUids(other);

  await kube.configure([listed]);
  await kube.waitRunning(listed, 2, listedBefore);
  expect(kube.podUids(other)).toEqual(otherBefore);
  kube.apply(kube.deployment(other, 'later', 1));
  for (const pod of await kube.waitRunning(other, 3)) {
    expect(kube.computeOf(pod)).toHaveLength(4);
  }
});

test('E4 -Xms is removed from running JVMs and nothing else changes', async ({ newNamespace }) => {
  const namespace = newNamespace('java');
  const source = `public class Main { public static void main(String[] a) throws Exception {
    System.out.println("FLAGS " + java.lang.management.ManagementFactory.getRuntimeMXBean().getInputArguments());
    Thread.sleep(Long.MAX_VALUE); } }`;
  const opts = '-Xms300m -Xmx400m -Dkeep=me';
  const java = (name: string, container: object) => ({
    name, image: 'eclipse-temurin:21-jdk', volumeMounts: [{ name: 'src', mountPath: '/src' }], ...container,
  });
  const spec = {
    ...kube.podSpec(
      java('argument', { command: ['java', '-Xms300m', '-Xmx400m', '-Dkeep=me', '/src/Main.java'] }),
      java('shell', { command: ['sh', '-c', `exec java ${opts} /src/Main.java`] }),
      java('env', { command: ['sh', '-c', 'exec java $JAVA_OPTS /src/Main.java'], env: [{ name: 'JAVA_OPTS', value: opts }] }),
      java('configmap', { command: ['sh', '-c', 'exec java $JAVA_OPTS /src/Main.java'], envFrom: [{ configMapRef: { name: 'opts' } }] }),
    ),
    volumes: [{ name: 'src', configMap: { name: 'src' } }],
  };
  await kube.configure([namespace]);
  kube.apply(
    { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'src', namespace }, data: { 'Main.java': source } },
    { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'opts', namespace }, data: { JAVA_OPTS: opts } },
    kube.workload('Deployment', namespace, 'java', spec, { replicas: 1 }),
  );
  // Pulling the JDK image can take a while.
  kube.kubectl(['-n', namespace, 'rollout', 'status', 'deployment/java', '--timeout=280s']);
  const flagsOf = (container: string) =>
    /FLAGS \[(.*)\]/.exec(kube.kubectl(['-n', namespace, 'logs', 'deployment/java', '-c', container]))?.[1] ?? '';
  for (const container of ['argument', 'shell', 'env']) {
    await expect.poll(() => flagsOf(container), { timeout: 60_000 }).toContain('-Dkeep=me');
    expect(flagsOf(container), container).toContain('-Xmx400m');
    expect(flagsOf(container), container).not.toContain('-Xms');
  }
  // Documented limit: the webhook cannot see values that come from a ConfigMap.
  await expect.poll(() => flagsOf('configmap'), { timeout: 60_000 }).toContain('-Xms300m');
});

test('E10 restarting k8s-strip restarts no workload, and changes made meanwhile are applied', async ({ newNamespace }) => {
  const namespace = newNamespace('first');
  const second = newNamespace('second');
  kube.apply(kube.deployment(namespace), kube.deployment(second));
  await kube.waitRunning(namespace, 2);
  const secondBefore = (await kube.waitRunning(second, 2)).map((pod) => pod.metadata.uid);
  await kube.configure([namespace]);
  await expect.poll(() => kube.pods(namespace).flatMap(kube.computeOf)).toEqual([]);
  await kube.waitRunning(namespace, 2);
  const before = kube.podUids(namespace);

  kube.kubectl(['-n', kube.SELF, 'rollout', 'restart', 'deployment/k8s-strip']);
  kube.waitSelfReady();
  // The new instance handles pods with its new certificate.
  kube.kubectl(['-n', namespace, 'scale', 'deployment/app', '--replicas=3']);
  const after = await kube.waitRunning(namespace, 3);
  expect(after.flatMap(kube.computeOf)).toEqual([]);
  expect(kube.podUids(namespace)).toEqual(expect.arrayContaining(before));

  kube.kubectl(['-n', kube.SELF, 'scale', 'deployment/k8s-strip', '--replicas=0']);
  kube.kubectl(['-n', kube.SELF, 'wait', '--for=delete', 'pod', '-l', 'app=k8s-strip', '--timeout=60s']);
  expect(() => kube.apply(kube.barePod(namespace, 'blocked')), 'no pod is created unstripped').toThrow(/failed calling webhook/);
  kube.writeConfig(kube.configYaml([second]));
  kube.kubectl(['-n', kube.SELF, 'scale', 'deployment/k8s-strip', '--replicas=1']);
  await kube.waitApplied([second]);
  expect((await kube.waitRunning(second, 2, secondBefore)).flatMap(kube.computeOf)).toEqual([]);
  const restored = await kube.waitRunning(namespace, 3, kube.podUids(namespace).filter((uid) => before.includes(uid)));
  for (const pod of restored) expect(kube.computeOf(pod)).toHaveLength(4);
});

test('E17 a cluster policy that rejects unknown images does not block config changes', async ({ newNamespace }) => {
  const namespace = newNamespace('policy');
  kube.apply(kube.deployment(namespace));
  const before = (await kube.waitRunning(namespace, 2)).map((pod) => pod.metadata.uid);
  const metadata = { name: 'e2e-images' };
  const apiVersion = 'admissionregistration.k8s.io/v1';
  kube.apply(
    { apiVersion, kind: 'ValidatingAdmissionPolicy', metadata, spec: {
      failurePolicy: 'Fail',
      matchConstraints: { resourceRules: [{ apiGroups: [''], apiVersions: ['v1'], operations: ['CREATE'], resources: ['pods'] }] },
      validations: [{ expression: "object.spec.containers.all(c, c.image.startsWith('registry.k8s.io/'))", message: 'image is not allowed' }],
    } },
    { apiVersion, kind: 'ValidatingAdmissionPolicyBinding', metadata, spec: {
      policyName: 'e2e-images', validationActions: ['Deny'],
      matchResources: { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': namespace } } },
    } },
  );
  try {
    const foreign = { ...kube.barePod(namespace, 'foreign'), spec: kube.podSpec({ name: 'main', image: 'example.com/foreign' }) };
    await expect.poll(() => {
      try {
        kube.kubectl(['create', '--dry-run=server', '-f', '-'], JSON.stringify(foreign));
        return 'created';
      } catch (error) {
        return String(error);
      }
    }, { timeout: 30_000 }).toContain('image is not allowed');
    await kube.configure([namespace]);
    const stripped = await kube.waitRunning(namespace, 2, before);
    expect(stripped.flatMap(kube.computeOf)).toEqual([]);
    await kube.configure([]);
    const restored = await kube.waitRunning(namespace, 2, stripped.map((pod) => pod.metadata.uid));
    for (const pod of restored) expect(kube.computeOf(pod)).toHaveLength(4);
  } finally {
    kube.kubectl(['delete', 'validatingadmissionpolicybinding,validatingadmissionpolicy', 'e2e-images']);
  }
});
