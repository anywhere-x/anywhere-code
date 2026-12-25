/** Product-owned question payload; the engine transports this JSON unchanged. */
export interface ProductQuestionItem {
  id: string;
  title: string;
  type: "single_select" | "multi_select" | "text";
  options?: string[];
}

export interface ProductQuestion {
  title: string;
  questions: ProductQuestionItem[];
}

/** Serialized into the engine's wait-result content, preserving each question's identity. */
export interface ProductQuestionAnswer {
  answers: Array<{ id: string; answer: string | string[] }>;
}

/** Product session ID and verified main agent that initiated an app-control delivery. */
export interface AnywhereMessageSource {
  kind: "anywhere_code";
  session_id: string;
  agent_id: string;
}

/** Receipt carried in the public text result of the APP session tool. */
export interface AppSessionDelivery {
  status: "delivered" | "unconfirmed";
  request_id: string;
  code?: string;
}

export interface AppSessionCreated {
  session_id: string;
  connection_id: string;
  project_id: string | null;
  title: string;
  status: string;
  model_id: string;
  message: AppSessionDelivery;
}
export interface AppSessionSent extends AppSessionDelivery {
  session_id: string;
  title: string;
  status: "delivered";
}

/** The model supplies only names and a destination. Values never use question answers. */
export type EnvironmentRequest = { keys: string[] } & (
  | { scope: "public"; device_id?: never }
  | { scope: "device"; device_id: string }
);
export type EnvironmentForm = EnvironmentRequest & {
  form: "environment";
  replacing: string[];
  proof: string;
};
export interface EnvironmentSubmission {
  session_id: string;
  block_id: string;
  values: Record<string, string>;
}
