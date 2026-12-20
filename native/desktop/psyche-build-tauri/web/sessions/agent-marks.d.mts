export interface AgentMark {
  readonly id: string;
  readonly label: string;
  readonly tint?: string;
  readonly path: string;
}

export declare const AGENT_MARKS: Readonly<Record<string, AgentMark>>;
export declare function agentMark(id: unknown): AgentMark | null;
export declare function createAgentMark(doc: Document, id: unknown): SVGSVGElement | null;
