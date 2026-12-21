import { addEntry, entry, expect, startAdd, test } from '../lib/fixtures';
import * as kube from '../lib/kube';

// E31: k8s-strip loses something it depends on, while it runs.

const SELF = ['-n', kube.SELF];

/** Changes the rules of a role. Call the returned function to restore them. */
function changeRules(role: string[], change: (rules: any[]) => any[]): () => void {
  const { rules } = kube.getJson(role);
  const write = (value: any[]) => { kube.kubectl(['patch', ...role, '--type=merge', '-p', JSON.stringify({ rules: value })]); };
  write(change(structuredClone(rules)));
  return () => write(rules);
}

async function waitAllowed(allowed: boolean, ...question: string[]): Promise<void> {
  await expect.poll(() => {
    try {
      return kube.kubectl(['auth', 'can-i', ...question, `--as=system:serviceaccount:${kube.SELF}:k8s-strip`]).trim();
    } catch (error: any) {
      return error.stdout.trim();
    }
  }).toBe(allowed ? 'yes' : 'no');
}

test('E31 missing permissions are reported, and work goes on once they are back', async ({ app, newNamespace }) => {
  const role = ['role', 'k8s-strip', ...SELF];
  const clusterRole = ['clusterrole', 'k8s-strip'];
  const without = (verb: string) => (rules: any[]) => rules.map((rule) => ({ ...rule, verbs: rule.verbs.filter((one: string) => one !== verb) }));
  const errors = app.locator('#errors');
  const namespace = newNamespace('rights');

  let restore = changeRules(role, without('update'));
  try {
    await waitAllowed(false, 'update', 'configmap/k8s-strip-config', ...SELF);
    await startAdd(app, namespace);
    await app.getByRole('button', { name: 'Add and restart' }).click();
    await expect(app.locator('#confirm-error')).toContainText('forbidden');
    await app.getByRole('button', { name: 'Cancel' }).click();
    await expect(entry(app, namespace)).toHaveCount(0);
  } finally {
    restore();
  }
  await waitAllowed(true, 'update', 'configmap/k8s-strip-config', ...SELF);

  restore = changeRules(role, without('patch'));
  try {
    await waitAllowed(false, 'patch', 'configmap/k8s-strip-config', ...SELF);
    await addEntry(app, namespace);
    await expect(errors).toContainText('cannot record the applied config');
  } finally {
    restore();
  }
  await kube.waitApplied([namespace]);
  await expect(errors).toBeEmpty();

  const steps: [string, string[], string][] = [
    ['namespaces', [], 'cannot list the namespaces'],
    ['pods', [namespace], `cannot list the pods of ${namespace}`],
  ];
  for (const [resource, entries, message] of steps) {
    restore = changeRules(clusterRole, (rules) => rules.map((rule) => (
      rule.verbs.includes('list') ? { ...rule, resources: rule.resources.filter((one: string) => one !== resource) } : rule
    )).filter((rule) => rule.resources.length > 0));
    try {
      await waitAllowed(false, 'list', resource, '-A');
      kube.writeConfig(kube.configYaml(entries));
      await expect(errors).toContainText(message);
    } finally {
      restore();
    }
    await kube.waitApplied(entries);
    await expect(errors).toBeEmpty();
  }
});

test('E31 a namespace that is deleted during a change does not hold it up', async ({ app, newNamespace }) => {
  const namespace = newNamespace('vanishing');
  const unblock = await kube.blockWebhook(namespace);
  try {
    await addEntry(app, namespace);
    await expect(app.locator('#applying')).toBeVisible();
    kube.kubectl(['delete', 'namespace', namespace]);
    await kube.waitApplied([namespace]);
    await expect(app.locator('#errors')).toBeEmpty();
  } finally {
    unblock();
  }
});
