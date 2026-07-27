import { expect } from 'vitest';

import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

interface ServiceErrorLike extends Error {
  code: string;
}

export interface CloseableTestServer {
  close(): void | Promise<unknown>;
}

type DefaultServerModule = typeof import('../src/index.js');

export interface TestServerOptions<
  ServerModule = DefaultServerModule,
  Server extends CloseableTestServer = FastifyInstance,
> {
  loadServer?: () => Promise<ServerModule>;
  buildServer?: (serverModule: ServerModule) => Server | Promise<Server>;
}

export interface ParsedResponse<Body> {
  response: LightMyRequestResponse;
  statusCode: number;
  body: Body;
}

export interface SignUpBody {
  user: {
    id: string;
    email: string;
    name: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface SignedUpUser extends ParsedResponse<SignUpBody> {
  userId: string;
  cookie: string;
}

export interface WorkspaceBody {
  id: string;
  name: string;
  slug: string;
  [key: string]: unknown;
}

export interface ProjectBody {
  id: string;
  name: string;
  slug: string;
  workspaceId: string;
  [key: string]: unknown;
}

const serverRegistryKey = Symbol.for('app-starter.server-test.instances');

function serverRegistry(): Set<CloseableTestServer> {
  const globals = globalThis as typeof globalThis & {
    [serverRegistryKey]?: Set<CloseableTestServer>;
  };
  return (globals[serverRegistryKey] ??= new Set());
}

export function trackTestServer<Server extends CloseableTestServer>(server: Server): Server {
  serverRegistry().add(server);
  return server;
}

export async function closeTestServers(): Promise<void> {
  const servers = [...serverRegistry()];
  serverRegistry().clear();
  const results = await Promise.allSettled(servers.map(async (server) => server.close()));
  const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));

  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Multiple test servers failed to close');
}

export async function createTestServer<
  ServerModule = DefaultServerModule,
  Server extends CloseableTestServer = FastifyInstance,
>(options: TestServerOptions<ServerModule, Server> = {}): Promise<Server> {
  const loadServer =
    options.loadServer ?? (async () => import('../src/index.js') as Promise<ServerModule>);
  const serverModule = await loadServer();
  const buildServer =
    options.buildServer ??
    ((module: ServerModule) => (module as DefaultServerModule).buildServer() as unknown as Server);

  return trackTestServer(await buildServer(serverModule));
}

export function expectServiceError(
  error: unknown,
  code: string,
  options?: { messageIncludes?: string },
): ServiceErrorLike {
  expect(error).toBeInstanceOf(Error);

  const serviceError = error as Error & { code?: unknown };
  expect(serviceError.name).toBe('ServiceError');
  expect(serviceError.code).toBe(code);

  if (options?.messageIncludes) {
    expect(serviceError.message).toContain(options.messageIncludes);
  }

  return serviceError as ServiceErrorLike;
}

export function parseJsonBody<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

// Assert the status before touching the body. Parsing first turns any unexpected
// status into "Unexpected end of JSON input" and hides what actually broke.
export function expectStatus(response: LightMyRequestResponse, label: string) {
  return expect(response.statusCode, `${label} body: ${JSON.stringify(response.body)}`);
}

// Parses unconditionally, so calling this on a response you only need the status
// from turns every non-2xx into "SyntaxError: Unexpected end of JSON input" and
// hides what actually broke. If a test only needs the status, read
// `response.statusCode` directly and assert it first.
export function parseResponse<Body>(response: LightMyRequestResponse): ParsedResponse<Body> {
  return {
    response,
    statusCode: response.statusCode,
    body: parseJsonBody<Body>(response),
  };
}

function firstCookie(response: LightMyRequestResponse): string {
  const header = response.headers['set-cookie'];
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) throw new Error('Sign-up response did not set a session cookie');
  return value.split(';', 1)[0] as string;
}

export async function signUp(
  server: FastifyInstance,
  email: string,
  name: string,
  password = 'password123',
): Promise<SignedUpUser> {
  const response = await server.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    headers: { 'content-type': 'application/json' },
    payload: { email, password, name },
  });
  expectStatus(response, 'sign-up').toBe(200);
  const parsed = parseResponse<SignUpBody>(response);

  return {
    ...parsed,
    userId: parsed.body.user.id,
    cookie: firstCookie(parsed.response),
  };
}

export async function createWorkspaceViaHttp(
  server: FastifyInstance,
  cookie: string,
  name: string,
): Promise<ParsedResponse<WorkspaceBody>> {
  const response = await server.inject({
    method: 'POST',
    url: '/api/workspaces',
    headers: { 'content-type': 'application/json', cookie },
    payload: { name },
  });
  expectStatus(response, 'create workspace').toBeLessThan(300);

  return parseResponse<WorkspaceBody>(response);
}

export async function createProjectViaHttp(
  server: FastifyInstance,
  cookie: string,
  workspaceSlug: string,
  name: string,
): Promise<ParsedResponse<ProjectBody>> {
  const response = await server.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { 'content-type': 'application/json', cookie },
    payload: { workspaceSlug, name },
  });
  expectStatus(response, 'create project').toBeLessThan(300);

  return parseResponse<ProjectBody>(response);
}

export async function createWorkspaceViaService(name: string, ownerUserId: string) {
  const { createWorkspace } = await import('../src/workspaces/service.js');
  return createWorkspace({ name, ownerUserId });
}

export async function createProjectViaService(
  name: string,
  workspaceId: string,
  ownerUserId: string,
) {
  const { createProject } = await import('../src/projects/service.js');
  return createProject({ name, workspaceId, ownerUserId });
}
