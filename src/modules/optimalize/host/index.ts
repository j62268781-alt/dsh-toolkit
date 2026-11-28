export const name = 'dsh-toolkit-optimalize'
export const inject: string[] = []

// The bundle patch owns the Host cache setting. This entry mounts the client.
export function apply(): void {}

export default { name, inject, apply }
