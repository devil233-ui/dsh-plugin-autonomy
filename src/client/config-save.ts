/** Keep the configuration draft unless the save callback truly succeeds. */
export async function performConfigSave(
  save: () => Promise<void> | void,
  onSuccess: () => void,
  onFailure: (message: string) => void,
): Promise<void> {
  try {
    await save();
    onSuccess();
  } catch (error) {
    onFailure(error instanceof Error ? error.message : String(error));
  }
}
