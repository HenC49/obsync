export async function requestUrl(): Promise<never> {
  throw new Error("obsidian.requestUrl should be mocked in tests");
}
