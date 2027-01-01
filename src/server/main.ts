import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { z } from 'zod';
import { loadConfig } from './config.ts';
import { createAuth } from './auth.ts';
import { openDatabase } from './database.ts';
import { buildApp } from './app.ts';
import { productMigrations } from './migrations.ts';
import { loadHarnesses } from './harness-config.ts';
import { createWorkbenchStore, type WorkbenchChange } from './workbench-store.ts';
import { Workbench } from './workbench.ts';
import { createWorkbenchHttp } from './workbench-http.ts';
import { WorkspaceRegistry } from './workspace-registry.ts';
import { loadWorkspaceArchives } from './workspace-archives.ts';
import { createPluginManagement } from './plugins.ts';
import { createPush } from './push.ts';
import { createPushTriggers } from './push-triggers.ts';
import { createHarnessAccounts } from './harness-accounts.ts';
import { createAgentNotifications } from './agent-notifications.ts';
import { createHistoryTool } from './history/tool.ts';
import { createAgentTools } from './agent-tools.ts';
import { sichenRoutes } from './sichen-api.ts';
import { createAutomations } from './automations.ts';

const metadataSchema = z.object({ name: z.literal('zhongshu'), version: z.string().max(64), revision: z.string().regex(/^(development|[a-f0-9]{40})$/) });

async function main() {
  const config = loadConfig();
  // The password lives in configuration only; children of this process never inherit it.
  delete process.env.ZHONGSHU_ADMIN_PASSWORD;
  let metadata;
  try { metadata = metadataSchema.parse(JSON.parse(await readFile(new URL('../version.json', import.meta.url), 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('invalid_build_metadata'); }
  const db = openDatabase(config.dataDirectory, productMigrations);
  if (config.adminPassword) {
    try { await createAuth(db).apply(config.adminPassword); } catch (error) { db.close(); throw error; }
  }
  let workbench: Workbench | undefined;
  let transport: ReturnType<typeof createWorkbenchHttp> | undefined;
  let plugins: ReturnType<typeof createPluginManagement> | undefined;
  let triggers: ReturnType<typeof createPushTriggers> | undefined;
  let accounts: ReturnType<typeof createHarnessAccounts> | undefined;
  let automations: ReturnType<typeof createAutomations> | undefined;
  let tools: ReturnType<typeof createAgentTools> | undefined;
  const push = createPush(db, { origin: config.origin, log: event => app?.log.info(event), badge: () => workbench?.attention().unread });
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    const harnesses = await loadHarnesses(process.env.ZHONGSHU_HARNESS_CONFIG, config.dataDirectory);
    plugins = createPluginManagement(db, harnesses.plugins);
    const store = createWorkbenchStore(db, { onChange: (change: WorkbenchChange) => { transport?.changed(change); triggers?.changed(change); }, storageBudget: config.storageBudget });
    const registry = new WorkspaceRegistry(db, harnesses.workspaces, harnesses.workspaceRoots, await loadWorkspaceArchives(config.dataDirectory));
    workbench = new Workbench(store, harnesses.workspaces, harnesses.adapters, registry);
    transport = createWorkbenchHttp(workbench);
    accounts = createHarnessAccounts([...harnesses.adapters.values()], { notify: event => { void push.notify(event); }, log: event => app?.log.info(event) });
    const source = workbench;
    const notifications = createAgentNotifications(db, { push: event => { void push.notify(event); }, title: id => source.store.getConversation(id)?.title });
    automations = createAutomations(db, workbench, harnesses.adapters, notifications, event => app?.log.info(event));
    // The agent tool endpoint exists only where the operator configured it beside the native Hosts (ADR 0021).
    if (harnesses.agentTools) tools = createAgentTools({ token: harnesses.agentTools.token, port: harnesses.agentTools.port, version: metadata?.version ?? 'development', notify: (summary, file) => notifications.notify(summary, file),
      history: createHistoryTool({ registry, store, adapters: harnesses.adapters }, metadata?.version ?? 'development'),
      record: summary => automations!.results.record(summary),
      routes: sichenRoutes({ operations: automations.operations, workbench, version: metadata?.version ?? 'development', ...(metadata?.revision ? { revision: metadata.revision } : {}) }),
      ...(harnesses.agentTools.browser ? { browser: true } : {}) });
    triggers = createPushTriggers({
      conversation: id => source.store.getConversation(id), unread: values => source.unread(values), isReading: id => source.isReading(id),
      isScheduledRun: (id, runId) => store.isScheduledRun(id, runId),
      active: () => source.attention().conversations.map(entry => entry.conversation),
    }, event => { void push.notify(event); });
    app = await buildApp({ db, origin: config.origin, metadata, assetsDirectory: import.meta.url.endsWith('.ts') ? undefined : fileURLToPath(new URL('../public/', import.meta.url)), logger: true,
      privateRoutes: async (scope, context) => {
        await transport!.routes(scope, context);
        await scope.register(plugins!.routes, { prefix: '/workbench' });
        await scope.register(push.routes, { prefix: '/push' });
        await scope.register(accounts!.routes, { prefix: '/accounts' });
        await scope.register(automations!.routes, { prefix: '/workbench' });
      }, onLogout: transport.logout });
    let closing = false;
    const stop = async () => {
      if (closing) return;
      closing = true;
      const timeout = setTimeout(() => process.exit(1), 10_000).unref();
      try { await tools?.close(); await automations?.close(); accounts?.close(); triggers?.close(); push.close(); transport!.close(); await plugins!.close(); await workbench!.close(); await app!.close(); db.close(); clearTimeout(timeout); }
      catch { process.exitCode = 1; }
    };
    process.once('SIGINT', () => { void stop(); });
    process.once('SIGTERM', () => { void stop(); });
    await workbench.start();
    accounts.start();
    await automations.start();
    await tools?.listen();
    await app.listen({ port: config.port, host: config.host });
  } catch (error) { await tools?.close(); await automations?.close(); accounts?.close(); triggers?.close(); push.close(); transport?.close(); await plugins?.close(); await workbench?.close(); await app?.close(); db.close(); throw error; }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { console.error(JSON.stringify({ event: 'startup_failed' })); process.exitCode = 1; });
}
