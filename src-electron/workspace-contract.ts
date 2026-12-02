import type { NimiAIConfigEffectiveSelection } from '@nimiplatform/sdk/ai';

export function supportsWorkspaceTools(selection: NimiAIConfigEffectiveSelection | undefined) {
  if (selection?.state !== 'ready' || !selection.resource) return false;
  const resource = selection.resource;
  const target = resource.oneofKind === 'local' ? resource.local
    : resource.oneofKind === 'cloud' ? resource.cloud.target : resource.external.target;
  const tools = target.textBehaviors?.find(behavior =>
    behavior.kind === 'tool-use' && behavior.configurationState === 'configured'
  )?.configuredToolUse;
  return !!tools?.supportsSync && tools.supportsToolResultRoundTrip &&
    tools.supportedToolSpecKinds.includes('function') && tools.supportedToolChoiceModes.includes('auto');
}

/** Public Workspace business vocabulary. No arbitrary URL, header, or Nimi method input. */
export const WORKSPACE_INTEGRATION_ID = 'io.github.nimiplatform.anything-llm.workspace.v1';
export const CHUNK_BYTES = 128 * 1024;
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const WORKSPACE_ROUTES = [
  { name: 'anythingllm.workspace.config', method: 'GET', path: '/setup-complete' },
  { name: 'anythingllm.workspace.health', method: 'GET', path: '/ping' },
  { name: 'anythingllm.workspace.footer', method: 'GET', path: '/system/footer-data' },
  { name: 'anythingllm.workspace.logo', method: 'GET', path: '/system/logo' },
  { name: 'anythingllm.workspace.title', method: 'GET', path: '/system/custom-app-name' },
  { name: 'anythingllm.workspace.default_logo', method: 'GET', path: '/system/is-default-logo' },
  { name: 'anythingllm.workspaces.list', method: 'GET', path: '/workspaces' },
  { name: 'anythingllm.workspaces.create', method: 'POST', path: '/workspace/new' },
  { name: 'anythingllm.workspaces.get', method: 'GET', path: '/workspace/{slug}' },
  { name: 'anythingllm.workspaces.update', method: 'POST', path: '/workspace/{slug}/update' },
  { name: 'anythingllm.chat.history', method: 'GET', path: '/workspace/{slug}/chats' },
  { name: 'anythingllm.chat.send', method: 'POST', path: '/workspace/{slug}/stream-chat' },
  { name: 'anythingllm.chat.capabilities', method: 'GET', path: '/workspace/{slug}/llm-capabilities' },
  { name: 'anythingllm.documents.upload', method: 'POST', path: '/workspace/{slug}/upload' },
  { name: 'anythingllm.documents.index', method: 'POST', path: '/workspace/{slug}/update-embeddings' },
  { name: 'anythingllm.documents.queue', method: 'GET', path: '/workspace/{slug}/embed-queue' },
  { name: 'anythingllm.documents.list', method: 'GET', path: '/system/local-files' },
  { name: 'anythingllm.threads.list', method: 'GET', path: '/workspace/{slug}/threads' },
  { name: 'anythingllm.threads.create', method: 'POST', path: '/workspace/{slug}/thread/new' },
  { name: 'anythingllm.threads.history', method: 'GET', path: '/workspace/{slug}/thread/{thread}/chats' },
  { name: 'anythingllm.threads.send', method: 'POST', path: '/workspace/{slug}/thread/{thread}/stream-chat' },
  { name: 'anythingllm.workspace.prompts', method: 'GET', path: '/workspace/{slug}/suggested-messages' },
] as const;
export const TRANSFER_OPERATIONS = ['anythingllm.upload.begin', 'anythingllm.upload.append', 'anythingllm.transfer.read', 'anythingllm.transfer.close'] as const;
export type WorkspaceRequest = { params?: Record<string, string>; query?: Record<string, string>; body?: unknown; bodyUploadId?: string; form?: Array<{ name: string; value?: string; uploadId?: string; textUploadId?: string }> };
export function findWorkspaceRoute(method: string, pathname: string) {
  for (const route of WORKSPACE_ROUTES) {
    if (route.method !== method.toUpperCase()) continue;
    const names = [...route.path.matchAll(/\{(\w+)\}/g)].map(match => match[1]);
    const match = new RegExp('^' + route.path.replace(/\{\w+\}/g, '([^/]+)') + '$').exec(pathname);
    if (match) return { route, params: Object.fromEntries(names.map((name, i) => [name, decodeURIComponent(match[i + 1])])) };
  }
  throw new Error('WORKSPACE_OPERATION_UNAVAILABLE');
}
