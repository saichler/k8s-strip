import { execFileSync } from 'node:child_process';
import { expect } from '@playwright/test';

const CLUSTER = process.env.CLUSTER_NAME ?? 'k8s-strip-e2e';
export const CONTEXT = `kind-${CLUSTER}`;
export const SELF = 'k8s-strip';
const CONFIG_MAP = 'k8s-strip-config';
const ROLLOUT_MS = 120_000;
export const PAUSE_IMAGE = 'registry.k8s.io/pause:3.10';

/** Runs kubectl, always against the test cluster. */
export function kubectl(args: string[], input?: string): string {
  return execFileSync('kubectl', ['--context', CONTEXT, ...args], { input, encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 << 20 });
}

export function getJson(args: string[]): any {
  return JSON.parse(kubectl(['get', ...args, '-o', 'json']));
}

export function apply(...objects: object[]): void {
  kubectl(['apply', '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'List', items: objects }));
}

// --- Pods ---

export interface Pod {
  metadata: { name: string; uid: string; deletionTimestamp?: string; ownerReferences?: { kind: string }[] };
  spec: { containers: any[]; initContainers?: any[]; nodeName?: string };
  status: { phase: string; qosClass: string };
}

export function pods(namespace: string): Pod[] {
  return getJson(['pods', '-n', namespace]).items.filter((pod: Pod) => !pod.metadata.deletionTimestamp);
}

export function podUids(namespace: string): string[] {
  return pods(namespace).map((pod) => pod.metadata.uid).sort();
}

/** Waits until the namespace has exactly `count` Running pods, none of them in `replaced`. */
export async function waitRunning(namespace: string, count: number, replaced: string[] = []): Promise<Pod[]> {
  await expect.poll(() => {
    const current = pods(namespace);
    const fresh = current.filter((pod) => pod.status.phase === 'Running' && !replaced.includes(pod.metadata.uid));
    return `${fresh.length} of ${current.length}`;
  }, { timeout: ROLLOUT_MS, message: `running pods in ${namespace}` }).toBe(`${count} of ${count}`);
  return pods(namespace);
}

/** The cpu and memory settings left in a pod. */
export function computeOf(pod: Pod): string[] {
  const found: string[] = [];
  for (const container of [...(pod.spec.initContainers ?? []), ...pod.spec.containers]) {
    for (const kind of ['requests', 'limits']) {
      for (const name of ['cpu', 'memory']) {
        if (container.resources?.[kind]?.[name]) found.push(`${container.name} ${kind}.${name}`);
      }
    }
  }
  return found;
}

// --- Config ---

export function configYaml(namespaces: string[]): string {
  return `namespaces: ${JSON.stringify(namespaces)}\n`;
}

/** Changes the config file as `kubectl edit` does. */
export function writeConfig(yaml: string): void {
  kubectl(['-n', SELF, 'patch', 'configmap', CONFIG_MAP, '--type=merge', '-p', JSON.stringify({ data: { 'config.yaml': yaml } })]);
}

export function readConfig(): string {
  return getJson(['configmap', CONFIG_MAP, '-n', SELF]).data['config.yaml'];
}

/** Waits until k8s-strip has finished applying this namespace list. */
export async function waitApplied(namespaces: string[]): Promise<void> {
  await expect.poll(() => {
    const applied = getJson(['configmap', CONFIG_MAP, '-n', SELF]).metadata.annotations?.['k8s-strip.io/applied'];
    return applied ? (JSON.parse(applied).namespaces ?? []).sort() : [];
  }, { timeout: ROLLOUT_MS, message: 'applied config' }).toEqual([...namespaces].sort());
}

export async function configure(namespaces: string[]): Promise<void> {
  writeConfig(configYaml(namespaces));
  await waitApplied(namespaces);
}

/**
 * Adds another webhook, called before k8s-strip's and unreachable, so that no
 * pod in the namespace gets to k8s-strip. Returns once it is in effect.
 * Call the returned function to remove it.
 */
export async function blockWebhook(namespace: string): Promise<() => void> {
  const name = 'aaa-e2e-broken';
  apply({
    apiVersion: 'admissionregistration.k8s.io/v1', kind: 'MutatingWebhookConfiguration', metadata: { name },
    webhooks: [{
      name: 'broken.e2e.test', sideEffects: 'None', admissionReviewVersions: ['v1'], failurePolicy: 'Fail', timeoutSeconds: 1,
      clientConfig: { service: { namespace, name: 'missing', path: '/' } },
      rules: [{ operations: ['CREATE'], apiGroups: [''], apiVersions: ['v1'], resources: ['pods'] }],
      namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': namespace } },
    }],
  });
  const remove = () => { kubectl(['delete', 'mutatingwebhookconfiguration', name, '--ignore-not-found']); };
  try {
    await expect.poll(() => {
      try {
        kubectl(['create', '--dry-run=server', '-f', '-'], JSON.stringify(barePod(namespace, 'check')));
        return 'created';
      } catch (error) {
        return String(error);
      }
    }).toContain('failed calling webhook');
  } catch (error) {
    remove();
    throw error;
  }
  return remove;
}

/** Makes Kubernetes refuse to delete pods. Call the returned function to undo it. */
export function forbidPodDeletion(namespace: string): () => void {
  const apiVersion = 'admissionregistration.k8s.io/v1';
  const metadata = { name: 'e2e-protected' };
  apply(
    { apiVersion, kind: 'ValidatingAdmissionPolicy', metadata, spec: {
      failurePolicy: 'Fail',
      matchConstraints: { resourceRules: [{ apiGroups: [''], apiVersions: ['v1'], operations: ['DELETE'], resources: ['pods'] }] },
      validations: [{ expression: 'false', message: 'deletion is not allowed' }],
    } },
    { apiVersion, kind: 'ValidatingAdmissionPolicyBinding', metadata, spec: {
      policyName: metadata.name, validationActions: ['Deny'],
      matchResources: { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': namespace } } },
    } },
  );
  return () => { kubectl(['delete', 'validatingadmissionpolicybinding,validatingadmissionpolicy', metadata.name]); };
}

/** Gives a node a static pod. Call the returned function to remove it. */
export function runStaticPod(pod: object): () => void {
  const node = `${CLUSTER}-control-plane`;
  const file = '/etc/kubernetes/manifests/e2e-static.json';
  const onNode = (args: string[], input?: string) => execFileSync('docker', ['exec', '-i', node, ...args], { input, stdio: 'pipe' });
  onNode(['sh', '-c', `cat > ${file}`], JSON.stringify(pod));
  return () => { onNode(['rm', '-f', file]); };
}

// --- k8s-strip itself ---

export function waitSelfReady(): void {
  kubectl(['-n', SELF, 'rollout', 'status', 'deployment/k8s-strip', '--timeout=120s']);
}

export function adminPassword(): string {
  return Buffer.from(getJson(['secret', 'k8s-strip-admin', '-n', SELF]).data.password, 'base64').toString();
}

// --- Test objects ---

export const HEAVY = { requests: { cpu: '100m', memory: '64Mi' }, limits: { cpu: '200m', memory: '128Mi' } };

export function pauseContainer(resources: object = HEAVY, name = 'main'): object {
  return { name, image: PAUSE_IMAGE, resources };
}

export function podSpec(...containers: object[]): any {
  return { terminationGracePeriodSeconds: 1, containers };
}

export function workload(kind: string, namespace: string, name: string, spec: object, extra: object = {}): object {
  const labels = { app: name };
  return {
    apiVersion: 'apps/v1', kind, metadata: { name, namespace },
    spec: { selector: { matchLabels: labels }, template: { metadata: { labels }, spec }, ...extra },
  };
}

export function deployment(namespace: string, name = 'app', replicas = 2): object {
  return workload('Deployment', namespace, name, podSpec(pauseContainer()), { replicas });
}

export function job(namespace: string, name: string, spec: object): object {
  return {
    apiVersion: 'batch/v1', kind: 'Job', metadata: { name, namespace },
    spec: { template: { spec: { ...spec, restartPolicy: 'Never' } } },
  };
}

export function barePod(namespace: string, name: string): object {
  return { apiVersion: 'v1', kind: 'Pod', metadata: { name, namespace }, spec: podSpec(pauseContainer()) };
}
