import { addEntry, expect, namespaceRow, removeEntry, test } from '../lib/fixtures';
import * as kube from '../lib/kube';

test('E30 a hundred pods on several nodes are restarted, stripped and restored', async ({ app, newNamespace }) => {
  const namespaces = [newNamespace('many'), newNamespace('more')];
  const replicas = 50;
  const small = { requests: { cpu: '10m', memory: '8Mi' }, limits: { cpu: '20m', memory: '16Mi' } };
  kube.apply(...namespaces.map((namespace) => kube.workload('Deployment', namespace, 'app', kube.podSpec(kube.pauseContainer(small)), { replicas })));
  const uids = async (replaced: string[][]) => {
    const pods = await Promise.all(namespaces.map((namespace, index) => kube.waitRunning(namespace, replicas, replaced[index])));
    expect(new Set(pods.flat().map((pod) => pod.spec.nodeName)).size, 'nodes in use').toBeGreaterThan(1);
    return pods;
  };
  const original = await uids([[], []]);
  for (const namespace of namespaces) await addEntry(app, namespace);
  const stripped = await uids(original.map((pods) => pods.map((pod) => pod.metadata.uid)));
  expect(stripped.flat().flatMap(kube.computeOf)).toEqual([]);
  await kube.waitApplied(namespaces);
  for (const namespace of namespaces) {
    await expect(namespaceRow(app, namespace)).toContainText(`${replicas} of ${replicas} stripped`, { timeout: 30_000 });
  }
  for (const namespace of namespaces) await removeEntry(app, namespace);
  const restored = await uids(stripped.map((pods) => pods.map((pod) => pod.metadata.uid)));
  for (const pod of restored.flat()) expect(kube.computeOf(pod)).toHaveLength(4);
});
