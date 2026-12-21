import type { APIRequestContext } from '@playwright/test';
import { expect, test } from '../lib/fixtures';
import * as kube from '../lib/kube';

// E29: the UI's API, called directly, as someone who bypasses the UI could.

async function logIn(request: APIRequestContext, url: string): Promise<void> {
  const response = await request.post(`${url}/api/login`, { data: { username: 'admin', password: kube.adminPassword() } });
  expect(response.status()).toBe(204);
}

async function expectError(response: Awaited<ReturnType<APIRequestContext['get']>>, status: number, message: string): Promise<void> {
  expect(response.status(), message).toBe(status);
  expect((await response.json() as { error: string }).error).toContain(message);
}

test('E29 the API checks its input', async ({ request, uiUrl }) => {
  await expectError(await request.post(`${uiUrl}/api/login`, { data: 'not json', headers: { 'Content-Type': 'application/json' } }), 400, 'invalid request');
  await expectError(await request.post(`${uiUrl}/api/logout`), 401, 'login required');
  await logIn(request, uiUrl);
  const add = (data: unknown, headers: Record<string, string> = {}) =>
    request.post(`${uiUrl}/api/namespaces`, { data: typeof data === 'string' ? data : JSON.stringify(data), headers: { 'Content-Type': 'application/json', ...headers } });
  await expectError(await add({ name: 'kube-system' }), 400, 'system namespace');
  await expectError(await add({ name: 'k8s-strip' }), 400, 'system namespace');
  await expectError(await add({ name: 'Bad_Name' }), 400, 'invalid namespace name');
  await expectError(await add({ name: '' }), 400, 'invalid namespace name');
  await expectError(await add({ name: 'a', extra: 1 }), 400, 'unknown field');
  await expectError(await add('not json'), 400, 'invalid request');
  await expectError(await add({ name: 'a'.repeat(5000) }), 400, 'too large');
  expect((await add({ name: 'a' }, { Origin: 'https://other.example' })).status(), 'other sites cannot use the session').toBe(403);
  await expectError(await request.get(`${uiUrl}/api/affected-namespaces?add=kube-system`), 400, 'system namespace');
  await expectError(await request.get(`${uiUrl}/api/affected-namespaces?add=`), 400, 'invalid namespace name');
  expect((await request.get(`${uiUrl}/api/unknown`)).status()).toBe(404);
  expect((await request.put(`${uiUrl}/api/namespaces`, { data: {} })).status()).toBe(405);
  expect(kube.readConfig()).toBe(kube.configYaml([]));
});

test('E29 entries are added and removed, also at the same time', async ({ request, uiUrl }) => {
  await logIn(request, uiUrl);
  const add = (name: string) => request.post(`${uiUrl}/api/namespaces`, { data: { name } });
  const remove = (name: string) => request.delete(`${uiUrl}/api/namespaces/${encodeURIComponent(name)}`);
  // None of these namespaces exists, so nothing restarts.
  const names = ['e2e-none-a', 'e2e-none-b', 'e2e-none-c', 'e2e-none-d'];
  for (const response of await Promise.all(names.map(add))) expect(response.status()).toBe(204);
  await kube.waitApplied(names);
  await expectError(await add(names[0]), 409, 'is already in the list');
  for (const response of await Promise.all(names.map(remove))) expect(response.status()).toBe(204);
  await expectError(await remove(names[0]), 404, 'is not in the list');
  await kube.waitApplied([]);
});

test('E29 pages are protected, and the health check needs no login', async ({ request, uiUrl }) => {
  const page = await request.get(uiUrl);
  expect(page.headers()).toMatchObject({
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff', 'cache-control': 'no-store',
  });
  expect((await request.get(`${uiUrl}/healthz`)).status()).toBe(200);
});
