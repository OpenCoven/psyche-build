import type { AgentName } from './agentLaunch.js';

type AgentPlan = { kind: 'choose' } | { kind: 'ready'; agent: AgentName | undefined };

/** The caller can request a shell even when a default agent is configured. */
export function planPaneAgent(
  requested: AgentName | undefined,
  skipAgentSelection: boolean,
  defaultAgent: AgentName | '' | undefined,
  availableAgents: readonly AgentName[],
): AgentPlan {
  if (requested || skipAgentSelection) return { kind: 'ready', agent: requested };
  if (defaultAgent && availableAgents.includes(defaultAgent)) return { kind: 'ready', agent: defaultAgent };
  if (availableAgents.length > 1) return { kind: 'choose' };
  return { kind: 'ready', agent: availableAgents[0] };
}
