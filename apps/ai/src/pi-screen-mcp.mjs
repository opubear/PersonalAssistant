// Loaded only by the main Pi process of a summary-first screen session.
export default function registerScreenMcp(pi) {
  const { name, command, args } = JSON.parse(process.env.QIYI_SESSION_MCP_SERVER);
  pi.registerMcpServer(name, { command, args, exposure: 'direct' });
}
