/** A character's look: one of the drawn shapes in one palette colour. Presentation only, never sent to the engine. */
export type AvatarShape = 'blob' | 'pebble' | 'bean' | 'egg' | 'squircle' | 'tablet' | 'capsule' | 'cylinder'
  | 'hex' | 'gem' | 'crystal' | 'wedge' | 'shield' | 'dome' | 'arch' | 'cloud' | 'teardrop' | 'leaf'
  | 'square' | 'sparkle' | 'clover' | 'flower' | 'heart' | 'house' | 'star'
export type AvatarColor = 'black' | 'brown' | 'red' | 'orange' | 'amber' | 'green' | 'teal' | 'blue'
  | 'violet' | 'pink' | 'gray' | 'purple'
export interface AgentAvatarConfig { shape: AvatarShape; color: AvatarColor }
