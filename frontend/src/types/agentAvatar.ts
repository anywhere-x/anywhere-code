import type { AvatarIcon } from "../assets/icons/avatar";

/** A character's look: one avatar icon on one palette colour. Presentation only, never sent to the engine. */
export type AvatarColor = 'black' | 'brown' | 'red' | 'orange' | 'amber' | 'green' | 'teal' | 'blue'
  | 'violet' | 'pink' | 'gray' | 'purple'
export interface AgentAvatarConfig { icon: AvatarIcon; color: AvatarColor }
