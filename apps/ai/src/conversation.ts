export interface StdioMcpServer {
  name: string;
  command: string;
  args: string[];
}

export interface AgentImage {
  path: string;
  mimeType: string;
}

export type AgentImageInput =
  { type: 'attachments'; count: number } | { type: 'tool'; name: string; arguments: string };

export interface AgentPrompt {
  text: string;
  images?: AgentImage[];
  onImageInput?: (input: AgentImageInput) => void;
  includeBasePrompt?: boolean;
  reportsProgress?: boolean;
  responseFormat?: 'json';
  signal?: AbortSignal;
  history?: { question: string; contextVersion: string };
  /** A turn in the continuous visual reader, anchored by its latest full screen. */
  screenFrame?: 'full' | 'regions';
}

export interface AgentInteraction {
  title: string;
  detail: string;
  choices: { id: string; title: string }[];
  acceptsText: boolean;
  initialText?: string;
}

export interface AgentAnswer {
  kind: 'choice' | 'text' | 'cancelled';
  value?: string;
}

export interface Conversation {
  onInteractionPending?: (waiting: boolean) => void;
  start(mcp?: StdioMcpServer): Promise<void>;
  respond(prompt: AgentPrompt): Promise<string>;
  stop(): void;
  close(): Promise<void>;
}

export interface ManagedConversation extends Conversation {
  readonly provider: string;
  readonly supportsImages: boolean;
  onInteraction?: (interaction: AgentInteraction, answer: (value: AgentAnswer) => void) => void;
  onProgress?: (text: string) => void;
  onScreenCleanupProgress?: () => void;
  onDisconnect?: (error: Error) => void;
  onClosed?: () => void;
}
