// A browser has no secure store: the preview keeps nothing.
export async function getItemAsync(): Promise<string | null> { return null; }
export async function setItemAsync(): Promise<void> {}
export async function deleteItemAsync(): Promise<void> {}
