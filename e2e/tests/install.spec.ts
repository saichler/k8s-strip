import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '../lib/fixtures';
import * as kube from '../lib/kube';

const MANIFEST = '../k8s/k8s-strip.yaml';
const CONFIG = '../k8s/k8s-strip-config.yaml';

function secret(name: string): object {
  const { type, data } = kube.getJson(['secret', name, '-n', kube.SELF]);
  return { apiVersion: 'v1', kind: 'Secret', metadata: { name, namespace: kube.SELF }, type, data };
}

function namespaceObject(): object {
  return { apiVersion: 'v1', kind: 'Namespace', metadata: { name: kube.SELF } };
}

test('E14 without the admin Secret k8s-strip does not start', async () => {
  const admin = secret('k8s-strip-admin');
  kube.kubectl(['-n', kube.SELF, 'delete', 'secret', 'k8s-strip-admin']);
  try {
    kube.kubectl(['-n', kube.SELF, 'rollout', 'restart', 'deployment/k8s-strip']);
    await expect.poll(() => {
      const events = kube.getJson(['events', '-n', kube.SELF, '--field-selector', 'reason=FailedMount']).items;
      return events.some((event: any) => event.message.includes('"k8s-strip-admin" not found'));
    }, { timeout: 60_000 }).toBe(true);
    expect(kube.getJson(['deployment', 'k8s-strip', '-n', kube.SELF]).status.readyReplicas ?? 0).toBe(0);
  } finally {
    kube.apply(admin);
  }
  kube.waitSelfReady();
});

test('E14 outside a cluster k8s-strip stops and says why', async () => {
  const image = kube.getJson(['deployment', 'k8s-strip', '-n', kube.SELF]).spec.template.spec.containers[0].image;
  const admin = mkdtempSync(join(tmpdir(), 'k8s-strip-e2e-'));
  try {
    for (const key of ['username', 'password']) writeFileSync(join(admin, key), 'e2e');
    chmodSync(admin, 0o755);
    const run = spawnSync('docker', ['run', '--rm', '-v', `${admin}:/etc/k8s-strip/admin:ro`, image], { encoding: 'utf8' });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('k8s-strip has to run inside a cluster');
  } finally {
    rmSync(admin, { recursive: true });
  }
});

test('E11 upgrade keeps the namespaces, uninstall leaves nothing blocked', async ({ newNamespace }) => {
  const namespace = newNamespace('install');
  kube.apply(kube.deployment(namespace, 'app', 1));
  await kube.waitRunning(namespace, 1);
  await kube.configure([namespace]);
  const webhooks = () => kube.getJson(['mutatingwebhookconfiguration', 'k8s-strip']).webhooks ?? [];

  kube.kubectl(['apply', '-f', MANIFEST]);
  kube.waitSelfReady();
  expect(webhooks()).toHaveLength(1);
  expect(kube.readConfig()).toContain(namespace);
  kube.kubectl(['-n', namespace, 'scale', 'deployment/app', '--replicas=2']);
  expect((await kube.waitRunning(namespace, 2)).flatMap(kube.computeOf)).toEqual([]);

  const admin = secret('k8s-strip-admin');
  try {
    kube.kubectl(['delete', '-f', MANIFEST, '--timeout=120s']);
    kube.kubectl(['-n', namespace, 'rollout', 'restart', 'deployment/app']);
    kube.kubectl(['-n', namespace, 'rollout', 'status', 'deployment/app', '--timeout=60s']);
    await expect.poll(() => kube.pods(namespace).map((pod) => kube.computeOf(pod).length)).toEqual([4, 4]);
  } finally {
    kube.apply(namespaceObject());
    kube.apply(admin);
    kube.kubectl(['apply', '-f', CONFIG]);
    kube.kubectl(['apply', '-f', MANIFEST]);
    kube.waitSelfReady();
  }
});
