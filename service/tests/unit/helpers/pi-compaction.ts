import { InMemoryCredentialStore, type Api, type Model } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { onTestFinished } from "vitest";
import { testDirectory } from "./temp-directory";

export async function offlineRuntime() {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  onTestFinished(() => runtime.dispose());
  return runtime;
}

export async function compactionSession(
  modelRuntime: ModelRuntime,
  model: Model<Api>,
  extension: ExtensionFactory,
  keepRecentTokens: number,
  systemPrompt?: string,
) {
  const cwd = testDirectory("pi-compact-");
  const settingsManager = SettingsManager.inMemory({
    compaction: { keepRecentTokens },
    retry: { enabled: false },
  });
  const options = { cwd, agentDir: cwd, settingsManager };
  const resourceLoader = new DefaultResourceLoader({
    ...options,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    systemPrompt,
    extensionFactories: [extension],
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({
    ...options,
    modelRuntime,
    model,
    resourceLoader,
    sessionManager,
    tools: ["read"],
  });
  onTestFinished(() => session.dispose());
  const notices: string[] = [];
  await session.bindExtensions({
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      notify: (text, level) => notices.push(`${level} ${text}`),
    },
  });
  return { session, sessionManager, notices };
}
