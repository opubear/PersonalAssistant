import { WorkerApiConversation } from './worker-api-conversation.js';
import { isApiProvider } from './chat-completions.js';
import { type ManagedConversation } from './conversation.js';
import { AgentSession } from './agent-session.js';
import { type AgentConfiguration } from './configuration.js';

export function createConversation(
  config: AgentConfiguration,
  directory: string,
): ManagedConversation {
  if (isApiProvider(config.provider))
    return new WorkerApiConversation(config.provider, config.basePrompt, config.model);
  return new AgentSession(config, directory);
}
