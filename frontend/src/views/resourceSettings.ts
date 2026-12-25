export async function applyResourceToggle(
  stateKey: string,
  enabled: boolean,
  submit: (stateKey: string, enabled: boolean) => Promise<unknown>,
  reload: () => Promise<unknown>,
): Promise<void> {
  await submit(stateKey, enabled);
  await reload();
}
