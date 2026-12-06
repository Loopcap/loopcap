import type { Provider, ProviderName } from "../types.js";
import { anthropic } from "./anthropic.js";
import { openai } from "./openai.js";

export const providers: Record<ProviderName, Provider> = { anthropic, openai };
